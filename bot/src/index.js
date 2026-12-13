import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  REST,
  Routes,
  SlashCommandBuilder
} from 'discord.js';
import { loadConfig, validateConfig } from './config.js';
import { detectMarketEvent, harvestTrashTalk, shouldCheckForEvent } from './gemini.js';
import { buildMarketDoc, uid } from './lmsr.js';
import { loadPersistedState, savePersistedState } from './state.js';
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_PATH = path.resolve(__dirname, '..', 'data', 'state.json');

const store = new RtgsStore(cfg);
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

/* Runtime state (persisted subset + in-memory buffers) */
const startedAt = Date.now();
const channelContext = new Map();       // channelId -> [{ author, content, t }]
const trashTalkBuffer = [];             // [{ author, content, channel, t }]
const recentTimestamps = [];            // timestamps for spike detection
const freezeCooldown = new Map();       // marketId -> timestamp
const freezingMarkets = new Set();      // in-flight lock preventing duplicate freeze alerts
const pendingProposals = new Map();     // propId -> { proposal, createdAt }
const warnedCutoffs = new Set();        // `${marketId}:${closesAt}`
const lockedCutoffs = new Set();        // `${marketId}:${closesAt}`
const seenTrades = new Set();           // tradeId
let lastHarvestAt = 0;
let lastDigestDayKey = '';
let harvesting = false;

function hydrateState() {
  const saved = loadPersistedState(STATE_PATH);
  if (!saved) return;
  const cutoff = Date.now() - 48 * 3600 * 1000;
  for (const [id, entry] of Object.entries(saved.pendingProposals || {})) {
    if (entry?.createdAt >= cutoff) pendingProposals.set(id, entry);
  }
  for (const k of saved.warnedCutoffs || []) warnedCutoffs.add(k);
  for (const k of saved.lockedCutoffs || []) lockedCutoffs.add(k);
  if (typeof saved.lastDigestDayKey === 'string') lastDigestDayKey = saved.lastDigestDayKey;
}

function persistState() {
  pruneProposals();
  savePersistedState(STATE_PATH, {
    pendingProposals: Object.fromEntries(pendingProposals.entries()),
    warnedCutoffs: Array.from(warnedCutoffs).slice(-200),
    lockedCutoffs: Array.from(lockedCutoffs).slice(-200),
    lastDigestDayKey
  });
}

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
    if (freezingMarkets.has(res.marketId)) return;
    const last = freezeCooldown.get(res.marketId) || 0;
    if (now - last < 15 * 60 * 1000) return;

    const market = store.markets[res.marketId];
    if (!market || market.status !== 'open') return;

    freezingMarkets.add(res.marketId);
    freezeCooldown.set(res.marketId, now);
    try {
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
    } finally {
      freezingMarkets.delete(res.marketId);
    }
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
    const countBefore = trashTalkBuffer.length;
    const slice = trashTalkBuffer.slice(0, countBefore);
    const proposals = await harvestTrashTalk({
      apiKey: cfg.geminiApiKey,
      model: cfg.geminiModel,
      messages: slice,
      existingMarkets: store.markets,
      leagueConfig: store.config
    });
    // Clear only the processed slice AFTER Gemini succeeds so transient API errors never lose banter.
    trashTalkBuffer.splice(0, countBefore);
    lastHarvestAt = Date.now();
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
    persistState();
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
  let stateChanged = false;

  for (const m of Object.values(store.markets)) {
    if (!m || m.status !== 'open' || !m.closesAt) continue;
    const key = `${m.id}:${m.closesAt}`;
    const diff = m.closesAt - now;

    if (diff > 0 && diff <= warnMs && !warnedCutoffs.has(key)) {
      warnedCutoffs.add(key);
      stateChanged = true;
      await sendToChannel(cfg.marketsChannelId, formatCutoffWarning(m, diff / 60000, cfg.siteUrl));
    } else if (diff <= 0 && diff > -10 * 60 * 1000 && !lockedCutoffs.has(key)) {
      lockedCutoffs.add(key);
      stateChanged = true;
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
    stateChanged = true;
    await runTrashTalkHarvest('daily-digest');
  }

  if (stateChanged) persistState();
}

/* ---------- Discord Event Handlers ---------- */
client.on(Events.MessageCreate, async message => {
  if (!message || message.author?.bot || !message.content) return;
  if (!isWatchedChannel(message.channelId)) return;

  const authorName = message.member?.displayName || message.author.globalName || message.author.username;
  const now = Date.now();

  const ctx = channelContext.get(message.channelId) || [];
  const prevSlice = ctx.slice(-6);
  ctx.push({ author: authorName, content: message.content.slice(0, 400), t: now });
  if (ctx.length > 15) ctx.shift();
  channelContext.set(message.channelId, ctx);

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
    if (interaction.isAutocomplete()) {
      const cmd = interaction.commandName;
      if (cmd === 'rtgs-close' || cmd === 'rtgs-reopen') {
        const focused = (interaction.options.getFocused() || '').toLowerCase();
        const wantOpen = cmd === 'rtgs-close';
        const choices = Object.values(store.markets)
          .filter(m => m && m.status !== 'resolved' && (wantOpen ? m.status === 'open' : m.status === 'closed' || (m.closesAt && m.closesAt < Date.now())))
          .filter(m => !focused || m.title.toLowerCase().includes(focused) || m.id.toLowerCase().includes(focused))
          .slice(0, 25)
          .map(m => ({ name: m.title.slice(0, 100), value: m.id }));
        await interaction.respond(choices);
      }
      return;
    }

    if (interaction.isButton()) {
      if (!isCommissionerUser(interaction.user.id)) {
        await interaction.reply({ content: 'Only league commissioners can use these buttons.', flags: MessageFlags.Ephemeral });
        return;
      }

      const [action, arg1, arg2] = interaction.customId.split(':');

      if (action === 'resolve') {
        await interaction.deferUpdate();
        const winnerIdx = Number(arg2);
        const market = await store.getMarketFresh(arg1);
        if (!market) {
          await interaction.editReply({ content: 'Market no longer exists.', components: [] });
          return;
        }
        if (market.status === 'resolved') {
          const prevWinner = market.outcomes[market.winner] || 'resolved';
          await interaction.editReply({
            content: cleanDiscordText(`${interaction.message.content}\n\nALREADY RESOLVED as: ${prevWinner}.`),
            components: []
          });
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
        const m = await store.getMarketFresh(arg1);
        if (!m) {
          await interaction.editReply({ content: 'Market no longer exists.', components: [] });
          return;
        }
        if (m.status === 'resolved') {
          await interaction.editReply({
            content: cleanDiscordText(`${interaction.message.content}\n\nCannot reopen: market is already resolved.`),
            components: []
          });
          return;
        }
        const extra = m.closesAt && m.closesAt < Date.now() ? { closesAt: null } : {};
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
        persistState();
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
        persistState();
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
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      if (!isCommissionerUser(interaction.user.id)) {
        await interaction.reply({ content: 'Commissioner access required.', flags: MessageFlags.Ephemeral });
        return;
      }

      if (cmd === 'rtgs-suggest') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const count = await runTrashTalkHarvest('manual');
        await interaction.editReply(
          count > 0
            ? `Posted ${count} prop ${count === 1 ? 'idea' : 'ideas'} to the commissioner channel.`
            : 'Not enough recent chat banter yet (or no fresh prop ideas found).'
        );
        return;
      }

      if (cmd === 'rtgs-close' || cmd === 'rtgs-reopen') {
        const marketId = interaction.options.getString('market', true).trim();
        const m = await store.getMarketFresh(marketId);
        if (!m) {
          await interaction.reply({ content: `Market "${marketId}" not found.`, flags: MessageFlags.Ephemeral });
          return;
        }
        if (m.status === 'resolved') {
          await interaction.reply({ content: `"${m.title}" is already resolved and cannot be changed.`, flags: MessageFlags.Ephemeral });
          return;
        }
        const nextStatus = cmd === 'rtgs-close' ? 'closed' : 'open';
        const extra = nextStatus === 'open' && m.closesAt && m.closesAt < Date.now() ? { closesAt: null } : {};
        await store.setMarketStatus(marketId, nextStatus, extra);
        await interaction.reply({
          content: `${nextStatus === 'closed' ? 'Closed' : 'Reopened'} "${m.title}".`,
          flags: MessageFlags.Ephemeral
        });
      }
    }
  } catch (err) {
    console.error('[interaction] Error:', err.message);
    if (interaction.isRepliable()) {
      const msg = `Action failed: ${err.message}`;
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
      } else {
        await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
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
      .addStringOption(o =>
        o.setName('market').setDescription('Search market by name or ID').setRequired(true).setAutocomplete(true)
      ),
    new SlashCommandBuilder()
      .setName('rtgs-reopen')
      .setDescription('Reopen a closed market')
      .addStringOption(o =>
        o.setName('market').setDescription('Search closed market by name or ID').setRequired(true).setAutocomplete(true)
      )
  ].map(c => c.toJSON());

  const rest = new REST({ version: '10' }).setToken(cfg.discordToken);
  await rest.put(Routes.applicationGuildCommands(appId, cfg.discordGuildId), { body: commands });
  console.log(`[commands] Registered ${commands.length} guild slash commands.`);
}

client.once(Events.ClientReady, async readyClient => {
  console.log(`[bot] Logged in as ${readyClient.user.tag}`);

  const now = Date.now();
  let changed = false;
  for (const m of Object.values(store.markets)) {
    if (m?.closesAt && m.closesAt <= now) {
      const key = `${m.id}:${m.closesAt}`;
      if (!lockedCutoffs.has(key)) { lockedCutoffs.add(key); changed = true; }
      if (!warnedCutoffs.has(key)) { warnedCutoffs.add(key); changed = true; }
    }
  }
  if (changed) persistState();

  try {
    await registerSlashCommands(readyClient.application.id);
  } catch (err) {
    console.error('[commands] Registration failed:', err.message);
  }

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

  setInterval(() => checkCutoffsAndDigest().catch(e => console.error('[cutoff]', e.message)), 60 * 1000);
  setInterval(() => store.refresh().catch(e => console.error('[sync]', e.message)), 5 * 60 * 1000);
});

async function main() {
  hydrateState();
  console.log('[bot] Connecting to Supabase...');
  await store.init();
  console.log(`[bot] Loaded ${Object.keys(store.markets).length} markets and ${Object.keys(store.players).length} bettors.`);
  await client.login(cfg.discordToken);
}

function shutdown(sig) {
  console.log(`[bot] Received ${sig}, shutting down cleanly...`);
  persistState();
  try { client.destroy(); } catch {}
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

main().catch(err => {
  console.error('[bot] Fatal startup error:', err.message);
  process.exit(1);
});
