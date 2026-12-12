# RTGS Markets

Play-money prediction market for the RTGS golf season, styled after Polymarket.
One static page (`index.html`), no build step. Shared data lives in Supabase,
same project and same logins as ScratchPath.

## Hosting (Cloudflare Pages, same pattern as ScratchPath)

1. Cloudflare dashboard -> Workers & Pages -> Create -> Pages -> Connect to Git.
2. Pick this repo. Framework preset: None. Build command: empty. Output directory: `/`.
3. Deploy. Every push to `main` redeploys.

## Database (one time)

1. Supabase dashboard -> SQL Editor -> paste `schema.sql`.
2. Edit the last statement: replace `YOUR_EMAIL_HERE` with the email you sign in with.
   Sign up in the app first so the account exists.
3. Run it. Re-running is safe.
4. Open the site, sign in, go to Admin -> Load starter markets.

## Access model

| Visitor | Sees |
|---|---|
| Anyone with the link | Live board, odds, leaderboard, activity. Read only. |
| Signed-in account | $1,000 play money, can bet, shows on leaderboard |
| Listed in `rtgs_admins` | Admin tab: create, edit, close, resolve, cancel markets; edit teams; reset season |

Sign-up is email + password + handle. Existing ScratchPath accounts work as-is.

## How prices work

Each market runs a logarithmic market scoring rule (LMSR). Buying pushes the
price up along a curve set by the market's liquidity parameter; selling pushes
it back down. Winning shares pay $1.00 at resolution. Cancelled markets refund
cost basis.

## Editing teams and players

Admin -> League. One line per team: `Team name: Player, Player, Player, Player`.
New markets built from "All teams" or "All players" use that list. Existing
markets keep their outcome names; rename them with Edit on the market row.

## Also published as a Claude artifact

The same file runs inside Claude as an artifact, where it uses Claude's built-in
database instead of Supabase. The page picks the backend at load time.
