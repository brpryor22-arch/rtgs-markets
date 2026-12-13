# RTGS Markets Discord Bot (`rtgs-bot`)

Always-on Discord monitor for RTGS Markets. Runs 24/7 over Discord's Gateway WebSocket, wired to Gemini 3.5 Flash Lite and your ScratchPath Supabase project (`wppihkrosdcixauvaytv`).

## What It Automates

1. **Anti-past-posting auto-freeze (< 2s):** Watches RTGS channels for messages reporting that an open market event just happened (hole-in-one, broke 80, club thrown, rainout, event results, etc.). Immediately sets `status = 'closed'` in Supabase, then posts the quote in `#commissioner` with 1-tap **Resolve**, **False Alarm - Reopen**, and **Keep Closed** buttons. Never pays out cash without a commissioner tap.
2. **Trash-talk prop generator:** Buffers banter and runs either at 8 PM PT daily (when >= 12 messages accumulate), on chat spikes (20+ messages in 15 min), or on demand via `/rtgs-suggest`. Drops 2 to 3 specific, resolvable Yes/No prop ideas into `#commissioner` with **Publish to Board** and **Dismiss** buttons.
3. **Live board announcements (`#rtgs-markets`):** Posts 30-minute tee-time cutoff warnings, lock notices when `closesAt` hits, big-bet whale alerts (>= $150 play money), newly published markets, and market settlements.
4. **Slash commands:** `/rtgs-status`, `/rtgs-suggest`, `/rtgs-close <market_id>`, and `/rtgs-reopen <market_id>`.

## Least-Privilege Security

The bot signs in with a commissioner account listed in `public.rtgs_admins` using the public anon key, NOT the Supabase `service_role` key. That means it has commissioner access to `rtgs_docs` and RTGS RPCs only, with zero bypass access to ScratchPath user tables.

## Setup (10 Minutes)

### 1. Create the Discord Bot
1. Go to https://discord.com/developers/applications -> **New Application** -> name it `RTGS Markets`.
2. Open **Bot** in the left menu:
   - Click **Reset Token** and save the token for `DISCORD_BOT_TOKEN`.
   - Scroll to **Privileged Gateway Intents** and turn ON **Message Content Intent** (required to read group chat and trash talk).
3. Open **OAuth2 -> URL Generator**:
   - Scopes: `bot`, `applications.commands`.
   - Bot Permissions: `View Channels`, `Send Messages`, `Read Message History`.
   - Open the generated invite URL and add the bot to your RTGS Discord server.
4. Create (or pick) two channels in your server:
   - `#rtgs-markets` (public channel for announcements)
   - `#commissioner` (private channel visible only to commissioners + the bot)
5. Turn on Discord **Developer Mode** (Settings -> Advanced -> Developer Mode), then right-click and copy:
   - Server ID -> `DISCORD_GUILD_ID`
   - `#rtgs-markets` ID -> `MARKETS_CHANNEL_ID`
   - `#commissioner` ID -> `COMMISSIONER_CHANNEL_ID`
   - Your own Discord User ID -> `COMMISSIONER_USER_IDS`

### 2. Create a Dedicated Bot Commissioner Account in Supabase
1. Sign up once on https://rtgs-markets.pages.dev with a bot email (e.g., `bot@yourdomain.com`) and strong password (you do not need to pick a handle, so it never appears on the leaderboard).
2. In Supabase SQL Editor, add that user to `rtgs_admins`:
   ```sql
   insert into public.rtgs_admins (user_id)
   select id from auth.users where lower(email) = lower('bot@yourdomain.com')
   on conflict do nothing;
   ```

### 3. Deploy 24/7 on Your OVH Server (Docker)
```bash
git clone https://github.com/brpryor22-arch/rtgs-markets.git
cd rtgs-markets/bot
cp .env.example .env
nano .env   # fill in tokens, channel IDs, bot login, and GEMINI_API_KEY
docker compose up -d --build
docker compose logs -f
```

### Or Deploy on Railway / Fly.io
- Point the service root directory to `bot/`.
- Add all variables from `.env.example` in the platform environment settings.
- Start command: `npm start`.

## Local Tests
```bash
cd bot
npm install
npm test
```
