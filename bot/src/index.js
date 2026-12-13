import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  Events,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder
} from 'discord.js';
import { loadConfig, validateConfig } from './config.js';
import { detectMarketEvent, harvestTrashTalk, shouldCheckForEvent } from './gemini.js';
import { buildMarketDoc, uid } from './lmsr.js';
import { RtgsStore } from './supabase.js';
import {
  cleanDiscordText,
  formatCutoffLocked,
  formatCutoffWarning,
  formatFreezeAlert,
  formatNewMarketAnnouncement,
  formatProposalAlert,
  formatResolutionAnnouncement,
  formatStatusReply,
  formatWhaleAlert
} from './voice.js';

const cfg = loadConfig();
validateConfig(cfg);

const store = new RtgsStore(cfg);
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

/* Runtime state (in-memory buffers + deduplication sets) */
const startedAt = Date.now();
const channelContext = new Map();       // channelId -> [{ author, content, t }]
const trashTalkBuffer = [];             // [{ author, content, channel, t }]
const recentTimestamps = [];            // timestamps for spike detection
const freezeCooldown = new Map();       // marketId -> timestamp
const pendingProposals = new Map();     // propId -> { proposal, createdAt }
const warnedCutoffs = new Set();        // `${marketId}:${closesAt}`
const lockedCutoffs = new Set();        // `${marketId}:${closesAt}`
const seenTrades = new Set();           // tradeId
let lastHarvestAt = 0;
let lastDigestDayKey = '';
let harvesting = false;

function isCommissionerUser(userId) {
  if (cfg.commissionerUserIds.size === 0) return true;
  return cfg.commissionerUserIds.has(userId);
}

function isWatchedChannel(channelId) {
  if (channelId === cfg.commissionerChannelId) return false;
  if (cfg.watchChannelIds.size === 0) return true;
  return cfg.watchChannelIds.has(channelId);
}

async function sendToChannel(channelId, payload) {
  if (!channelId) return null;
  try {
    const ch = await client.channels.fetch(channelId);
    if (!ch || !ch.isTextBased()) return null;
    if (typeof payload === 'string') {
      return await ch.send(cleanDiscordText(payload));
    }
    if (payload.content) {
      payload = { ...payload, content: cleanDiscordText(payload.content) };
    }
    return await ch.send(payload);
  } catch (err) {
    console.error(`[discord] Failed to send to channel ${channelId}:`, err.message);
    return null;
  }
}

function getLocalClock(timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return {
    dayKey: `${map.year}-${map.month}-${map.day}`,
    hour: Number(map.hour) % 24
  };
}

function pruneProposals() {
  const cutoff = Date.now() - 48 * 3600 * 1000;
  for (const [id, entry] of pendingProposals.entries()) {
    if (entry.createdAt < cutoff) pendingProposals.delete(id);
  }
}

/* ---------- Loop 1: Anti-Past-Posting Freeze ---------- */
async function handleEventCheck(message, authorName, contextSlice) {
  const openMarkets = store.getOpenMarkets();
  if (!shouldCheckForEvent(message.content, openMarkets, isCommissionerUser(message.author.id))) {
    return;
  }
  try {
    const res = await detectMarketEvent({
      apiKey: cfg.geminiApiKey,
      model: cfg.geminiModel,
      author: authorName,
      content: message.content,
      recentContext: contextSlice,
      openMarkets
    });
    if (!res.matched || res.confidence < cfg.freezeConfidenceThreshold) return;

    const now = Date.now();
    const last = freezeCooldown.get(res.marketId) || 0;
    if (now - last < 15 * 60 * 1000) return;

    const market = store.markets[res.marketId];
    if (!market || market.status !== 'open') return;

    freezeCooldown.set(res.marketId, now);
    await store.setMarketStatus(res.marketId, 'closed');
    console.log(`[freeze] Froze ${market.id} ("${market.title}") confidence=${res.confidence}`);

    const isBin =
      market.outcomes.length === 2 &&
      market.outcomes[0] === 'Yes' &&
      market.outcomes[1] === 'No';

    const row = new ActionRowBuilder();
    if (isBin) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`resolve:${market.id}:0`)
          .setLabel('Resolve Yes')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`resolve:${market.id}:1`)
          .setLabel('Resolve No')
          .setStyle(ButtonStyle.Secondary)
      );
    } else if (res.suggestedOutcomeIdx != null) {
      const label = `Resolve: ${market.outcomes[res.suggestedOutcomeIdx]}`.slice(0, 78);
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`resolve:${market.id}:${res.suggestedOutcomeIdx}`)
          .setLabel(label)
          .setStyle(ButtonStyle.Primary)
      );
    }
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`reopen:${market.id}`)
        .setLabel('False Alarm - Reopen')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`keep:${market.id}`)
        .setLabel('Keep Closed')
        .setStyle(ButtonStyle.Secondary)
    );

    await sendToChannel(cfg.commissionerChannelId, {
      content: formatFreezeAlert({
        market,
        authorName,
        content: message.content,
        messageUrl: message.url,
        reason: res.reason,
        confidence: res.confidence,
        suggestedWinner: res.suggestedOutcomeIdx
      }),
      components: [row]
    });
  } catch (err) {
    console.error('[freeze] Event check failed:', err.message);
  }
}

/* ---------- Loop 2: Trash-Talk Market Harvester ---------- */
async function runTrashTalkHarvest(triggerLabel = 'scheduled') {
  if (harvesting) return 0;
  if (trashTalkBuffer.length < 3) return 0;
  harvesting = true;
  try {
    pruneProposals();
    const slice = trashTalkBuffer.splice(0, trashTalkBuffer.length);
    lastHarvestAt = Date.now();
    const proposals = await harvestTrashTalk({
      apiKey: cfg.geminiApiKey,
      model: cfg.geminiModel,
      messages: slice,
      existingMarkets: store.markets,
      leagueConfig: store.config
    });
    if (!proposals.length) {
      console.log(`[harvest:${triggerLabel}] No new prop ideas from ${slice.length} messages.`);
      return 0;
    }
    for (const proposal of proposals) {
      const propId = uid();
      pendingProposals.set(propId, { proposal, createdAt: Date.now() });
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`pub:${propId}`)
          .setLabel('Publish to Board')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`drop:${propId}`)
          .setLabel('Dismiss')
          .setStyle(ButtonStyle.Secondary)
      );
      await sendToChannel(cfg.commissionerChannelId, {
        content: formatProposalAlert(proposal),
        components: [row]
      });
    }
    console.log(`[harvest:${triggerLabel}] Posted ${proposals.length} proposals to commissioner channel.`);
    return proposals.length;
  } catch (err) {
    console.error(`[harvest:${triggerLabel}] Failed:`, err.message);
    return 0;
  } finally {
    harvesting = false;
  }
}

/* ---------- Loop 3: Cutoff Warnings & Lock Announcements ---------- */
async function checkCutoffsAndDigest() {
  const now = Date.now();
  const warnMs = cfg.cutoffWarnMinutes * 60 * 1000;

  for (const m of Object.values(store.markets)) {
    if (!m || m.status !== 'open' || !m.closesAt) continue;
    const key = `${m.id}:${m.closesAt}`;
    const diff = m.closesAt - now;

    if (diff > 0 && diff <= warnMs && !warnedCutoffs.has(key)) {
      warnedCutoffs.add(key);
      await sendToChannel(cfg.marketsChannelId, formatCutoffWarning(m, diff / 60000, cfg.siteUrl));
    } else if (diff <= 0 && diff > -10 * 60 * 1000 && !lockedCutoffs.has(key)) {
      lockedCutoffs.add(key);
      await sendToChannel(cfg.marketsChannelId, formatCutoffLocked(m, cfg.siteUrl));
    }
  }

  // Daily trash-talk digest at configured local hour
  const clock = getLocalClock(cfg.timeZone);
  if (
    clock.hour === cfg.trashTalkDigestHour &&
    clock.dayKey !== lastDigestDayKey &&
    trashTalkBuffer.length >= cfg.trashTalkMinMessages
  ) {
    lastDigestDayKey = clock.dayKey;
    await runTrashTalkHarvest('daily-digest');
  }
}

/* ---------- Discord Event Handlers ---------- */
client.on(Events.MessageCreate, async message => {
  if (!message || message.author?.bot || !message.content) return;
  if (!isWatchedChannel(message.channelId)) return;

  const authorName = message.member?.displayName || message.author.globalName || message.author.username;
  const now = Date.now();

  // Rolling channel context (last 15 messages)
  const ctx = channelContext.get(message.channelId) || [];
  const prevSlice = ctx.slice(-6);
  ctx.push({ author: authorName, content: message.content.slice(0, 400), t: now });
  if (ctx.length > 15) ctx.shift();
  channelContext.set(message.channelId, ctx);

  // Rolling trash-talk buffer (cap 120)
  trashTalkBuffer.push({
    author: authorName,
    channel: message.channel?.name || 'chat',
    content: message.content.slice(0, 400),
    t: now
  });
  if (trashTalkBuffer.length > 120) trashTalkBuffer.shift();

  // Anti-past-posting check (runs immediately)
  handleEventCheck(message, authorName, prevSlice);

  // Chat-spike detector for trash-talk harvester
  recentTimestamps.push(now);
  const windowStart = now - 15 * 60 * 1000;
  while (recentTimestamps.length && recentTimestamps[0] < windowStart) {
    recentTimestamps.shift();
  }
  const cooldownMs = cfg.trashTalkCooldownMinutes * 60 * 1000;
  if (
    recentTimestamps.length >= cfg.trashTalkSpikeCount &&
    now - lastHarvestAt >= cooldownMs
  ) {
    runTrashTalkHarvest('chat-spike');
  }
});

client.on(Events.InteractionCreate, async interaction => {
  try {
    if (interaction.isButton()) {
      if (!isCommissionerUser(interaction.user.id)) {
        await interaction.reply({ content: 'Only league commissioners can use these buttons.', ephemeral: true });
        return;
      }

      const [action, arg1, arg2] = interaction.customId.split(':');

      if (action === 'resolve') {
        await interaction.deferUpdate();
        const winnerIdx = Number(arg2);
        const market = store.markets[arg1];
        if (!market) {
          await interaction.editReply({ content: 'Market not found.', components: [] });
          return;
        }
        await store.resolveMarket(arg1, winnerIdx);
        const winnerName = market.outcomes[winnerIdx];
        await interaction.editReply({
          content: cleanDiscordText(
            `${interaction.message.content}\n\nRESOLVED by ${interaction.user.username}: ${winnerName}. Winners paid.`
          ),
          components: []
        });
        await sendToChannel(cfg.marketsChannelId, formatResolutionAnnouncement(market, winnerIdx, cfg.siteUrl));
        return;
      }

      if (action === 'reopen') {
        await interaction.deferUpdate();
        const m = store.markets[arg1];
        const extra = m?.closesAt && m.closesAt < Date.now() ? { closesAt: null } : {};
        await store.setMarketStatus(arg1, 'open', extra);
        await interaction.editReply({
          content: cleanDiscordText(
            `${interaction.message.content}\n\nREOPENED by ${interaction.user.username} (false alarm).`
          ),
          components: []
        });
        return;
      }

      if (action === 'keep') {
        await interaction.deferUpdate();
        await interaction.editReply({
          content: cleanDiscordText(
            `${interaction.message.content}\n\nKEPT CLOSED by ${interaction.user.username}. Resolve from Admin when ready: ${cfg.siteUrl}/#admin`
          ),
          components: []
        });
        return;
      }

      if (action === 'pub') {
        await interaction.deferUpdate();
        const entry = pendingProposals.get(arg1);
        if (!entry) {
          await interaction.editReply({ content: 'That proposal expired. Run /rtgs-suggest for fresh ones.', components: [] });
          return;
        }
        pendingProposals.delete(arg1);
        const p = entry.proposal;
        const doc = buildMarketDoc({
          title: p.title,
          cat: p.cat,
          outcomes: p.outcomes,
          probs: [p.yesProb, 1 - p.yesProb],
          b: 250,
          rules: p.rules
        });
        await store.createMarket(doc);
        await interaction.editReply({
          content: cleanDiscordText(
            `${interaction.message.content}\n\nPUBLISHED by ${interaction.user.username}: ${cfg.siteUrl}/#m-${doc.id}`
          ),
          components: []
        });
        await sendToChannel(cfg.marketsChannelId, formatNewMarketAnnouncement(doc, cfg.siteUrl, cfg.timeZone));
        return;
      }

      if (action === 'drop') {
        await interaction.deferUpdate();
        pendingProposals.delete(arg1);
        await interaction.editReply({
          content: cleanDiscordText(`${interaction.message.content}\n\nDISMISSED by ${interaction.user.username}.`),
          components: []
        });
        return;
      }
      return;
    }

    if (interaction.isChatInputCommand()) {
      const cmd = interaction.commandName;

      if (cmd === 'rtgs-status') {
        await store.refresh();
        await interaction.reply({
          content: formatStatusReply({
            markets: store.markets,
            players: store.players,
            siteUrl: cfg.siteUrl,
            timeZone: cfg.timeZone
          }),
          ephemeral: true
        });
        return;
      }

      if (!isCommissionerUser(interaction.user.id)) {
        await interaction.reply({ content: 'Commissioner access required.', ephemeral: true });
        return;
      }

      if (cmd === 'rtgs-suggest') {
        await interaction.deferReply({ ephemeral: true });
        const count = await runTrashTalkHarvest('manual');
        await interaction.editReply(
          count > 0
            ? `Posted ${count} prop ${count === 1 ? 'idea' : 'ideas'} to the commissioner channel.`
            : 'Not enough recent chat banter yet (or no fresh prop ideas found).'
        );
        return;
      }

      if (cmd === 'rtgs-close' || cmd === 'rtgs-reopen') {
        const marketId = interaction.options.getString('market_id', true).trim();
        const m = store.markets[marketId];
        if (!m) {
          await interaction.reply({ content: `Market "${marketId}" not found.`, ephemeral: true });
          return;
        }
        const nextStatus = cmd === 'rtgs-close' ? 'closed' : 'open';
        const extra = nextStatus === 'open' && m.closesAt && m.closesAt < Date.now() ? { closesAt: null } : {};
        await store.setMarketStatus(marketId, nextStatus, extra);
        await interaction.reply({
          content: `${nextStatus === 'closed' ? 'Closed' : 'Reopened'} "${m.title}".`,
          ephemeral: true
        });
      }
    }
  } catch (err) {
    console.error('[interaction] Error:', err.message);
    if (interaction.isRepliable()) {
      const msg = `Action failed: ${err.message}`;
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({ content: msg, ephemeral: true }).catch(() => {});
      } else {
        await interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
      }
    }
  }
});

async function registerSlashCommands(appId) {
  if (!cfg.discordGuildId) {
    console.log('[commands] DISCORD_GUILD_ID not set; skipping slash command registration.');
    return;
  }
  const commands = [
    new SlashCommandBuilder()
      .setName('rtgs-status')
      .setDescription('Show open RTGS markets, volume, and next cutoff time'),
    new SlashCommandBuilder()
      .setName('rtgs-suggest')
      .setDescription('Generate new prop market ideas from recent Discord banter'),
    new SlashCommandBuilder()
      .setName('rtgs-close')
      .setDescription('Immediately freeze trading on a market')
      .addStringOption(o => o.setName('market_id').setDescription('Market ID (e.g. m04)').setRequired(true)),
    new SlashCommandBuilder()
      .setName('rtgs-reopen')
      .setDescription('Reopen a closed market')
      .addStringOption(o => o.setName('market_id').setDescription('Market ID (e.g. m04)').setRequired(true))
  ].map(c => c.toJSON());

  const rest = new REST({ version: '10' }).setToken(cfg.discordToken);
  await rest.put(Routes.applicationGuildCommands(appId, cfg.discordGuildId), { body: commands });
  console.log(`[commands] Registered ${commands.length} guild slash commands.`);
}

client.once(Events.ClientReady, async readyClient => {
  console.log(`[bot] Logged in as ${readyClient.user.tag}`);

  // Pre-mark already-expired cutoffs so restart never spams old lock messages
  const now = Date.now();
  for (const m of Object.values(store.markets)) {
    if (m?.closesAt && m.closesAt <= now) {
      lockedCutoffs.add(`${m.id}:${m.closesAt}`);
      warnedCutoffs.add(`${m.id}:${m.closesAt}`);
    }
  }

  try {
    await registerSlashCommands(readyClient.application.id);
  } catch (err) {
    console.error('[commands] Registration failed:', err.message);
  }

  // Subscribe to Supabase Realtime for live market cache sync + whale alerts
  store.subscribe({
    onTrade: async trade => {
      if (!trade?.id || seenTrades.has(trade.id)) return;
      seenTrades.add(trade.id);
      if ((trade.t || 0) < startedAt) return;
      if ((trade.amount || 0) >= cfg.whaleAlertUsd) {
        await sendToChannel(cfg.marketsChannelId, formatWhaleAlert(trade, cfg.siteUrl));
      }
    }
  });

  // Periodic sync + cutoff/digest checks
  setInterval(() => checkCutoffsAndDigest().catch(e => console.error('[cutoff]', e.message)), 60 * 1000);
  setInterval(() => store.refresh().catch(e => console.error('[sync]', e.message)), 5 * 60 * 1000);
});

async function main() {
  console.log('[bot] Connecting to Supabase...');
  await store.init();
  console.log(`[bot] Loaded ${Object.keys(store.markets).length} markets and ${Object.keys(store.players).length} bettors.`);
  await client.login(cfg.discordToken);
}

function shutdown(sig) {
  console.log(`[bot] Received ${sig}, shutting down cleanly...`);
  try { client.destroy(); } catch {}
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

main().catch(err => {
  console.error('[bot] Fatal startup error:', err.message);
  process.exit(1);
});
