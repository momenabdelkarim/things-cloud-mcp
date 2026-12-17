#!/usr/bin/env bash
# Morning setup for the read-only Things Cloud MCP Worker.
#
# Sets the Worker secrets with `wrangler secret put`, reading each value from
# this terminal and piping it straight to wrangler's stdin: no secret is put in
# shell history or passed as a command-line argument. The only thing written to
# disk is a generated bearer token (step 1, if you choose to generate one),
# saved to a private 0600 file whose path is printed so you can paste it into
# Executor and then delete it. Every step can be skipped. Secrets apply
# immediately; no redeploy is needed.
#
#   ./setup-secrets.sh
#
# Steps:
#   1. MCP_BEARER_TOKEN   (typed hidden, or generated into a 0600 file; never
#                          printed unless you ask)            -> paste into Executor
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

# A bearer token is 32-512 characters of a header-safe alphabet: no spaces,
# quotes or control characters, so it can never break out of a header line or
# a curl config entry.
#
# Lengths are checked with ${#1}, not a regex bound: macOS /bin/bash 3.2 uses
# the system regcomp, whose RE_DUP_MAX is 255, so {32,512} fails to compile.
valid_token() {
  (( ${#1} >= 32 && ${#1} <= 512 )) && [[ "$1" =~ ^[A-Za-z0-9._~+/=-]+$ ]]
}
# Cloudflare Access service-token Client Id (1-256) and Client Secret (1-512).
valid_access_id() {
  (( ${#1} >= 1 && ${#1} <= 256 )) && [[ "$1" =~ ^[A-Za-z0-9._-]+$ ]]
}
valid_access_secret() {
  (( ${#1} >= 1 && ${#1} <= 512 )) && [[ "$1" =~ ^[A-Za-z0-9._~+/=-]+$ ]]
}

TOKEN=""
TOKEN_FILE=""
echo
echo "── 1/5  MCP bearer token (MCP_BEARER_TOKEN) ──"
echo "Every /mcp request must send 'Authorization: Bearer <token>'. Until it is set, /mcp answers 503."
if yes_no "Set a new token now? (replaces any existing token; update Executor afterwards)"; then
  if yes_no "  Type or paste your own token (hidden) instead of generating one?"; then
    read -r -s -p "  Token (hidden, 32+ characters): " TOKEN
    echo
    if ! valid_token "$TOKEN"; then
      echo "  The token must be 32-512 characters of A-Z a-z 0-9 . _ ~ + / = -; nothing was set." >&2
      TOKEN=""
    fi
  else
    TOKEN="$(openssl rand -hex 32)"
    # Written to a private file, not the terminal or the clipboard.
    TOKEN_DIR="$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/things-mcp-token.XXXXXX")"
    TOKEN_FILE="$TOKEN_DIR/MCP_BEARER_TOKEN"
    (umask 077 && printf '%s\n' "$TOKEN" > "$TOKEN_FILE")
    chmod 600 "$TOKEN_FILE"
  fi
  if [ -n "$TOKEN" ]; then
    put MCP_BEARER_TOKEN "$TOKEN"
    if [ -n "$TOKEN_FILE" ]; then
      echo "  The generated token is in $TOKEN_FILE (mode 0600, readable only by you)."
      echo "  Paste it into the Executor account form (Bearer token), then delete it: rm -rf '$TOKEN_DIR'"
      if yes_no "  Also display it once on this screen? (it stays in your scrollback)"; then
        echo "  $TOKEN"
      fi
    fi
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
  read -r -p "  Worker /mcp URL (https://<host>/mcp): " URL_VALUE
  # Validated before any credential is sent: https only, a plain DNS host name
  # (no userinfo, port, spaces or control characters, nothing curl could read
  # as an option), and exactly the /mcp path.
  URL_RE='^https://([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}/mcp$'
  if [ "${#URL_VALUE}" -gt 270 ] || ! [[ "$URL_VALUE" =~ $URL_RE ]]; then
    echo "  Refusing: the URL must look like https://<host name>/mcp (HTTPS, no port, no credentials, no extra path)." >&2
    exit 1
  fi
  if [ -z "$TOKEN" ]; then
    read -r -s -p "  MCP bearer token (hidden): " TOKEN
    echo
  fi
  if ! valid_token "$TOKEN"; then
    echo "  Refusing: that is not a valid MCP bearer token." >&2
    exit 1
  fi

  # Headers go to curl through a config file on stdin (-K -), so no secret is
  # ever in argv (visible in ps). --disable ignores ~/.curlrc; --proto and
  # --proto-redir forbid anything but HTTPS; redirects are not followed.
  ACCESS_ID="" ACCESS_SECRET="" SKIP_WARMUP=0
  if yes_no "  Is the Worker behind Cloudflare Access (CF_ACCESS_* set)?"; then
    echo "  Access needs a service token on this call (CF-Access-Client-Id / CF-Access-Client-Secret)."
    if yes_no "  Enter the service token now? (No skips the warm-up)"; then
      read -r -p "  CF-Access-Client-Id: " ACCESS_ID
      read -r -s -p "  CF-Access-Client-Secret (hidden): " ACCESS_SECRET
      echo
      if ! valid_access_id "$ACCESS_ID" || ! valid_access_secret "$ACCESS_SECRET"; then
        echo "  Refusing: the Access Client Id / Secret contain unexpected characters." >&2
        exit 1
      fi
    else
      SKIP_WARMUP=1
      echo "  Skipped. The first tool call from Executor will do the full sync instead (it may take a few minutes)."
    fi
  fi

  if [ "$SKIP_WARMUP" = 0 ]; then
    curl_config() {
      printf 'header = "Authorization: Bearer %s"\n' "$TOKEN"
      printf 'header = "Content-Type: application/json"\n'
      if [ -n "$ACCESS_ID" ]; then
        printf 'header = "CF-Access-Client-Id: %s"\n' "$ACCESS_ID"
        printf 'header = "CF-Access-Client-Secret: %s"\n' "$ACCESS_SECRET"
      fi
    }
    mcp_post() { # max-seconds body-file json -> prints the HTTP status, body to the file
      curl_config | curl --disable --globoff --proto '=https' --proto-redir '=https' --max-redirs 0 \
        -sS --max-time "$1" -K - -o "$2" -w '%{http_code}' -X POST --data "$3" -- "$URL_VALUE"
    }
    BODY="$(umask 077 && mktemp "${TMPDIR:-/tmp}/things-mcp-warmup.XXXXXX")"
    trap 'rm -f "$BODY"' EXIT

    # New secrets take a few seconds to reach every Cloudflare isolate; until then
    # /mcp can still answer 503 (not configured) or 401 (old token).
    echo "  Waiting for an authenticated ping…"
    code=000
    for _ in $(seq 1 30); do
      code="$(mcp_post 15 "$BODY" '{"jsonrpc":"2.0","id":0,"method":"ping"}' 2>/dev/null)" || code=000
      [ "$code" = 200 ] && break
      sleep 2
    done
    if [ "$code" != 200 ]; then
      echo "  Authenticated ping failed: /mcp answers HTTP $code (000: network/TLS error; 401: wrong token or Access credentials; 403: Origin refused; 503: secrets not live or misconfigured). No warm-up was run." >&2
      exit 1
    fi
    echo "  Calling things_find_areas (waits up to 6 minutes)…"
    code="$(mcp_post 360 "$BODY" '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"things_find_areas","arguments":{}}}')" || code=000
    if [ "$code" != 200 ]; then
      echo "  Warm-up failed: HTTP $code." >&2
      exit 1
    fi
    node -e 'const fs=require("fs");let r;try{r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{console.error("  unexpected (non-JSON) response");process.exit(1)}const res=r&&r.result;if(!res){console.error("  JSON-RPC error:",JSON.stringify(r&&r.error).slice(0,300));process.exit(1)}if(res.isError){console.error("  tool error:",String(res.content&&res.content[0]&&res.content[0].text).slice(0,300));process.exit(1)}console.log("  ✓ synced; areas:",((res.structuredContent||{}).data||[]).length)' "$BODY"
    rm -f "$BODY"
    trap - EXIT
  fi
  unset ACCESS_ID ACCESS_SECRET
fi
unset TOKEN

echo
echo "Next: deploy the Executor bridge (see README, 'Executor bridge'):"
echo "  THINGS_MCP_URL=https://things-cloud-mcp-ro.<subdomain>.workers.dev/mcp ./executor-bridge/deploy.sh"
