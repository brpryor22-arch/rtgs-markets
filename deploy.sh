#!/usr/bin/env bash
# Redeploy index.html as the rtgs-markets Cloudflare Worker.
# Needs a Cloudflare API token with Workers Scripts edit, sent as Authorization: Bearer.
set -euo pipefail
ACC="${CLOUDFLARE_ACCOUNT_ID:-69717cc07cbb721d731bbc3476b430e6}"
TOKEN="${CLOUDFLARE_API_TOKEN:-proxy-injected}"
TMP="$(mktemp -d)"
node -e '
const fs=require("fs");const html=fs.readFileSync("index.html","utf8");
const js="const HTML="+JSON.stringify(html).replace(/<\/script/g,"<\\/script")+`;
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/" && url.pathname !== "/index.html") return new Response("Not found", {status: 404});
    return new Response(HTML, {headers: {"content-type": "text/html; charset=utf-8", "cache-control": "no-cache"}});
  }
};
`;fs.writeFileSync(process.argv[1]+"/worker.js",js);' "$TMP"
curl -sS -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/scripts/rtgs-markets" \
  -H "Authorization: Bearer $TOKEN" \
  -F 'metadata={"main_module":"worker.js","compatibility_date":"2024-09-01"};type=application/json' \
  -F "worker.js=@$TMP/worker.js;type=application/javascript+module" | python3 -c 'import sys,json;d=json.load(sys.stdin);print("deployed" if d["success"] else d["errors"])'
rm -rf "$TMP"
