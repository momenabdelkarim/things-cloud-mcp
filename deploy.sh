#!/usr/bin/env bash
# Typecheck, test and deploy the read-only Worker, then smoke-test it without
# credentials. Safe to run before any secret is set: the Worker fails closed.
#
#   ./deploy.sh
set -euo pipefail
cd "$(dirname "$0")"

[ -d node_modules ] || npm ci --ignore-scripts
[ -d executor-bridge/node_modules ] || (cd executor-bridge && npm ci --ignore-scripts)

echo "── checks ──"
npm run check

echo "── deploy ──"
OUT="$(npx --no-install wrangler deploy 2>&1)"
echo "$OUT" | grep -v -i -E 'account id|@' || true
URL="$(printf '%s\n' "$OUT" | grep -Eo 'https://[A-Za-z0-9.-]+\.workers\.dev' | head -1 || true)"
if [ -z "$URL" ]; then
  echo "Deployed, but no workers.dev URL found in the output (custom domain only?). Smoke-test it manually." >&2
  exit 0
fi

echo "── smoke test (no credentials) ──"
check() { # label expected-status curl-args...
  local label="$1" want="$2"
  shift 2
  local got
  got="$(curl -s -o /dev/null -w '%{http_code}' "$@")"
  if [[ " $want " == *" $got "* ]]; then echo "  ✓ $label → $got"; else echo "  ✗ $label → $got (expected $want)"; FAILED=1; fi
}
FAILED=0
check "GET  /health" "200" "$URL/health"
check "POST /mcp without a token" "401 503" -X POST "$URL/mcp" -H 'Content-Type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
check "POST /mcp with a wrong token" "401 503" -X POST "$URL/mcp" -H 'Authorization: Bearer wrong-token-wrong-token-wrong-token' --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
check "GET  /d/test (removed share route)" "404" "$URL/d/test"
check "GET  /authorize (removed OAuth)" "404" "$URL/authorize"
check "GET  / (removed static site)" "404" "$URL/"
[ "$FAILED" = 0 ] || exit 1
echo
echo "MCP endpoint: $URL/mcp   (/mcp answers 503 until MCP_BEARER_TOKEN is set: ./setup-secrets.sh)"
