#!/usr/bin/env bash
# Typecheck, test and deploy the read-only Worker, then smoke-test it without
# credentials. Safe to run before any secret is set: the Worker fails closed.
#
#   ./deploy.sh          # Workers Paid: deploys wrangler.jsonc as is (limits.cpu_ms 300000)
#   ./deploy.sh --free   # Workers Free: deploys a generated copy without `limits`
#                        # (Free rejects cpu_ms; requests get Free's CPU limit instead)
set -euo pipefail
cd "$(dirname "$0")"

FREE=0
case "${1:-}" in
  "") ;;
  --free) FREE=1 ;;
  *) echo "usage: ./deploy.sh [--free]" >&2; exit 2 ;;
esac

# Never print account IDs or emails from wrangler output.
mask() { sed -E 's/[0-9a-f]{32}/<account-id>/g; s/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]+/<email>/g'; }

[ -d node_modules ] || npm ci --ignore-scripts
[ -d executor-bridge/node_modules ] || (cd executor-bridge && npm ci --ignore-scripts)

echo "── checks ──"
npm run check

echo "── deploy ──"
CONFIG=(--config wrangler.jsonc)
if [ "$FREE" = 1 ]; then
  # Same Worker name, bindings and migrations; only the `limits` line is dropped.
  # Generated next to wrangler.jsonc so relative paths resolve; gitignored.
  grep -v -E '^[[:space:]]*"limits"[[:space:]]*:' wrangler.jsonc > wrangler.free.jsonc
  CONFIG=(--config wrangler.free.jsonc)
  echo "  (--free: deploying without limits.cpu_ms)"
fi
if ! OUT="$(npx --no-install wrangler deploy "${CONFIG[@]}" 2>&1)"; then
  printf '%s\n' "$OUT" | mask >&2
  if printf '%s' "$OUT" | grep -q '100328'; then
    echo >&2
    echo "This account is on Workers Free, which rejects limits.cpu_ms. Either upgrade to" >&2
    echo "Workers Paid (recommended: the first full sync of a large Things history may need" >&2
    echo "more CPU than Free allows) and rerun ./deploy.sh, or deploy without it: ./deploy.sh --free" >&2
  fi
  exit 1
fi
printf '%s\n' "$OUT" | grep -v -i 'account id' | mask || true
URL="$(printf '%s\n' "$OUT" | grep -Eo 'https://[A-Za-z0-9.-]+\.workers\.dev' | head -1 || true)"
if [ -z "$URL" ]; then
  echo "Deployed, but no workers.dev URL found in the output (custom domain only?). Smoke-test it manually." >&2
  exit 0
fi

# A new workers.dev hostname can serve Cloudflare's placeholder 404 for a short while.
for _ in $(seq 1 30); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' "$URL/health")" = 200 ] && break
  sleep 2
done

echo "── smoke test (no credentials) ──"
check() { # label expected-status curl-args...
  local label="$1" want="$2"
  shift 2
  local got
  got="$(curl -s -o /dev/null -w '%{http_code}' "$@" || true)"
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
