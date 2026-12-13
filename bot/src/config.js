import 'dotenv/config';

function csvSet(raw) {
  return new Set(
    String(raw || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  );
}

function numEnv(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export function loadConfig(env = process.env) {
  const cfg = {
    discordToken: (env.DISCORD_BOT_TOKEN || '').trim(),
    discordGuildId: (env.DISCORD_GUILD_ID || '').trim(),
    marketsChannelId: (env.MARKETS_CHANNEL_ID || '').trim(),
    commissionerChannelId: (env.COMMISSIONER_CHANNEL_ID || '').trim(),
    watchChannelIds: csvSet(env.WATCH_CHANNEL_IDS),
    commissionerUserIds: csvSet(env.COMMISSIONER_USER_IDS),

    supabaseUrl: (env.SUPABASE_URL || 'https://wppihkrosdcixauvaytv.supabase.co').trim(),
    supabaseAnonKey: (
      env.SUPABASE_ANON_KEY ||
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndwcGloa3Jvc2RjaXhhdXZheXR2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzU5MTEyOTAsImV4cCI6MjA5MTQ4NzI5MH0.SxyXPKMefCBbZM7l3A9Mf_cwo2C-1HS_PCjyeaLpx7U'
    ).trim(),
    supabaseBotEmail: (env.SUPABASE_BOT_EMAIL || '').trim(),
    supabaseBotPassword: (env.SUPABASE_BOT_PASSWORD || '').trim(),

    geminiApiKey: (env.GEMINI_API_KEY || '').trim(),
    geminiModel: (env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim(),

    siteUrl: (env.SITE_URL || 'https://rtgs-markets.pages.dev').replace(/\/+$/, ''),
    timeZone: (env.TIME_ZONE || 'America/Los_Angeles').trim(),

    freezeConfidenceThreshold: Math.min(0.99, Math.max(0.5, Number(env.FREEZE_CONFIDENCE_THRESHOLD) || 0.8)),
    cutoffWarnMinutes: numEnv('CUTOFF_WARN_MINUTES', 30),
    whaleAlertUsd: numEnv('WHALE_ALERT_USD', 150),
    trashTalkDigestHour: Number.isFinite(Number(env.TRASH_TALK_DIGEST_HOUR)) ? Number(env.TRASH_TALK_DIGEST_HOUR) : 20,
    trashTalkMinMessages: numEnv('TRASH_TALK_MIN_MESSAGES', 12),
    trashTalkSpikeCount: numEnv('TRASH_TALK_SPIKE_COUNT', 20),
    trashTalkCooldownMinutes: numEnv('TRASH_TALK_COOLDOWN_MINUTES', 240)
  };
  return cfg;
}

export function validateConfig(cfg) {
  const missing = [];
  if (!cfg.discordToken) missing.push('DISCORD_BOT_TOKEN');
  if (!cfg.marketsChannelId) missing.push('MARKETS_CHANNEL_ID');
  if (!cfg.commissionerChannelId) missing.push('COMMISSIONER_CHANNEL_ID');
  if (!cfg.supabaseBotEmail) missing.push('SUPABASE_BOT_EMAIL');
  if (!cfg.supabaseBotPassword) missing.push('SUPABASE_BOT_PASSWORD');
  if (!cfg.geminiApiKey) missing.push('GEMINI_API_KEY');
  if (missing.length) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
}
