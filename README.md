# RTGS Markets

Play-money prediction market for the RTGS golf season, styled after Polymarket.
One static page (`index.html`), no build step. Shared data lives in Supabase,
same project and same logins as ScratchPath.

## Hosting

Live at https://rtgs-markets.brpryor22.workers.dev as a Cloudflare Worker that
serves `index.html`. Redeploy after editing the page:

```bash
CLOUDFLARE_API_TOKEN=... ./deploy.sh
```

To move to Cloudflare Pages with auto-deploy from GitHub (the ScratchPath
pattern): Workers & Pages -> Create -> Pages -> Connect to Git -> this repo,
no build command, output directory `/`. Then retire the Worker.

## Database

`schema.sql` has been applied to the ScratchPath Supabase project and the 20
starter markets are loaded. To add another commissioner, run the last
statement of `schema.sql` with their email in the SQL Editor. Re-running the
whole file is safe.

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
