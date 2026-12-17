#!/usr/bin/env bash
# Morning setup for the read-only Things Cloud MCP Worker.
#
# Sets the Worker secrets with `wrangler secret put`, reading each value from
# this terminal and piping it straight to wrangler's stdin: nothing is written
# to disk, put in shell history or passed as a command-line argument. Every step
# can be skipped. Secrets apply immediately; no redeploy is needed.
#
#   ./setup-secrets.sh
#
# Steps:
#   1. MCP_BEARER_TOKEN   (generated: 32 random bytes, hex)  -> paste into Executor
#   2. THINGS_EMAIL + THINGS_PASSWORD (your Things Cloud login)
#   3. THINGS_TIMEZONE    (IANA zone for "today", default America/Phoenix)
#   4. CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD (optional Cloudflare Access check)
#   5. Optional: one warm-up call so the first (slow) full sync happens now.
set -euo pipefail
cd "$(dirname "$0")"

WRANGLER=(npx --no-install wrangler)
[ -d node_modules ] || npm ci --ignore-scripts

if ! "${WRANGLER[@]}" whoami >/dev/null 2>&1; then
  echo "wrangler is not logged in. Run: npx wrangler login" >&2
  exit 1
fi

put() { # name value
  printf '%s' "$2" | "${WRANGLER[@]}" secret put "$1" >/dev/null
  echo "  ✓ set $1"
}
yes_no() { # prompt -> 0 for yes
  local a
  read -r -p "$1 [y/N] " a
  [[ "$a" =~ ^[Yy]([Ee][Ss])?$ ]]
}

TOKEN=""
echo
echo "── 1/5  MCP bearer token (MCP_BEARER_TOKEN) ──"
echo "Every /mcp request must send 'Authorization: Bearer <token>'. Until it is set, /mcp answers 503."
if yes_no "Generate and set a new token now? (replaces any existing token; update Executor afterwards)"; then
  TOKEN="$(openssl rand -hex 32)"
  put MCP_BEARER_TOKEN "$TOKEN"
  if command -v pbcopy >/dev/null 2>&1 && yes_no "Copy it to the clipboard (instead of printing it)?"; then
    printf '%s' "$TOKEN" | pbcopy
    echo "  Copied. Paste it into the Executor account form (Bearer token). Clear your clipboard afterwards."
  else
    echo "  Token (shown once; paste it into the Executor account form, then clear your scrollback):"
    echo "  $TOKEN"
  fi
fi

echo
echo "── 2/5  Things Cloud login (THINGS_EMAIL, THINGS_PASSWORD) ──"
echo "Tool calls fail closed until both are set. Phase 1 is read-only: nothing is ever written to Things."
if yes_no "Set your Things Cloud email and password now?"; then
  read -r -p "  Things Cloud email: " THINGS_EMAIL_VALUE
  read -r -s -p "  Things Cloud password (hidden): " THINGS_PASSWORD_VALUE
  echo
  if [ -z "$THINGS_EMAIL_VALUE" ] || [ -z "$THINGS_PASSWORD_VALUE" ]; then
    echo "  Both are required; skipped." >&2
  else
    put THINGS_EMAIL "$THINGS_EMAIL_VALUE"
    put THINGS_PASSWORD "$THINGS_PASSWORD_VALUE"
  fi
  unset THINGS_EMAIL_VALUE THINGS_PASSWORD_VALUE
fi

echo
echo "── 3/5  Time zone (THINGS_TIMEZONE) ──"
read -r -p "  IANA time zone for 'today' [America/Phoenix] (or 'skip'): " TZ_VALUE
TZ_VALUE="${TZ_VALUE:-America/Phoenix}"
if [ "$TZ_VALUE" != "skip" ]; then
  if node -e 'new Intl.DateTimeFormat("en-US", { timeZone: process.argv[1] })' "$TZ_VALUE" 2>/dev/null; then
    put THINGS_TIMEZONE "$TZ_VALUE"
  else
    echo "  '$TZ_VALUE' is not a valid IANA time zone; skipped." >&2
  fi
fi

echo
echo "── 4/5  Cloudflare Access (optional: CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD) ──"
echo "Only once the Worker is on a custom domain behind an Access app with a Service Auth policy (README: Hardening)."
if yes_no "Require a valid Cloudflare Access JWT on every /mcp request?"; then
  read -r -p "  Team name or domain (e.g. myteam or myteam.cloudflareaccess.com): " TEAM_VALUE
  read -r -p "  Access application AUD tag: " AUD_VALUE
  if [ -z "$TEAM_VALUE" ] || [ -z "$AUD_VALUE" ]; then
    echo "  Both are required (a half-configured Access check makes /mcp answer 503); skipped." >&2
  else
    put CF_ACCESS_TEAM_DOMAIN "$TEAM_VALUE"
    put CF_ACCESS_AUD "$AUD_VALUE"
  fi
else
  echo "  Skipped. (To turn Access checking off later: npx wrangler secret delete CF_ACCESS_TEAM_DOMAIN && npx wrangler secret delete CF_ACCESS_AUD)"
fi

echo
echo "Secrets now set on the Worker (names only):"
"${WRANGLER[@]}" secret list 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{for(const x of JSON.parse(s))console.log("  - "+x.name)}catch{console.log(s)}})'

echo
echo "── 5/5  Warm-up (optional) ──"
echo "The first tool call downloads and parses your whole Things history (can take minutes on a big account)."
if yes_no "Run one read-only call (things_find_areas) now so later calls are fast?"; then
  read -r -p "  Worker /mcp URL (https://things-cloud-mcp-ro.<subdomain>.workers.dev/mcp): " URL_VALUE
  if [ -z "$TOKEN" ]; then
    read -r -s -p "  MCP bearer token (hidden): " TOKEN
    echo
  fi
  # New secrets take a few seconds to reach every Cloudflare isolate; until then
  # /mcp can still answer 503 server_not_configured. Wait for an authenticated ping.
  echo "  Waiting for the new secrets to propagate…"
  for _ in $(seq 1 30); do
    code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL_VALUE" \
      -H @<(printf 'Authorization: Bearer %s\nContent-Type: application/json\n' "$TOKEN") \
      --data '{"jsonrpc":"2.0","id":0,"method":"ping"}' || true)"
    [ "$code" = 200 ] && break
    sleep 2
  done
  [ "$code" = 200 ] || echo "  /mcp still answers $code (401: wrong token; 503: secrets not live yet). Trying anyway."
  echo "  Calling things_find_areas (waits up to 6 minutes)…"
  curl -sS --max-time 360 -X POST "$URL_VALUE" \
    -H @<(printf 'Authorization: Bearer %s\nContent-Type: application/json\n' "$TOKEN") \
    --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"things_find_areas","arguments":{}}}' |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const r=JSON.parse(s);const res=r.result;if(!res){console.log("  error:",JSON.stringify(r).slice(0,300));return}if(res.isError){console.log("  tool error:",res.content[0].text.slice(0,300));return}console.log("  ✓ synced; areas:",(res.structuredContent.data||[]).length)}catch{console.log("  unexpected response:",s.slice(0,300))}})'
fi
unset TOKEN

echo
echo "Next: deploy the Executor bridge (see README, 'Executor bridge'):"
echo "  THINGS_MCP_URL=https://things-cloud-mcp-ro.<subdomain>.workers.dev/mcp ./executor-bridge/deploy.sh"
