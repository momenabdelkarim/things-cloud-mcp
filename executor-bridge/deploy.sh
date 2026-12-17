#!/usr/bin/env bash
# Deploy the Executor app that bridges to the read-only Things Worker.
#
#   THINGS_MCP_URL=https://things-cloud-mcp-ro.<subdomain>.workers.dev/mcp ./executor-bridge/deploy.sh
#
# Later deploys of the same app:
#   EXECUTOR_APP_ID=<id printed on first run> THINGS_MCP_URL=... ./executor-bridge/deploy.sh
#
# Needs the Executor CLI, signed in to Executor Cloud:
#   executor apps login            (app management)
#
# The real Worker URL is written only into a temporary staged copy (config.ts),
# never into this repository.
set -euo pipefail
cd "$(dirname "$0")"

: "${THINGS_MCP_URL:?Set THINGS_MCP_URL to the Worker endpoint, e.g. https://things-cloud-mcp-ro.<subdomain>.workers.dev/mcp}"
if ! [[ "$THINGS_MCP_URL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/mcp$ ]]; then
  echo "THINGS_MCP_URL must look like https://<host>/mcp" >&2
  exit 1
fi
if [[ "$THINGS_MCP_URL" == *".example."* ]]; then
  echo "THINGS_MCP_URL is still the placeholder; use your Worker's URL." >&2
  exit 1
fi
if ! command -v executor >/dev/null 2>&1; then
  echo "The Executor CLI is not installed. See https://executor.sh/docs (then: executor apps login)." >&2
  exit 1
fi

[ -d node_modules ] || npm ci --ignore-scripts

# 1. The pinned framework must match the host's, or rebuilds drift.
PINNED="$(node -p 'require("./package.json").dependencies.apps')"
HOST_FRAMEWORK="$(executor apps framework | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')"
if [ "$PINNED" != "$HOST_FRAMEWORK" ]; then
  echo "Executor's framework is $HOST_FRAMEWORK but package.json pins apps@$PINNED." >&2
  echo "Update dependencies.apps, run 'npm install && npm run check', and re-run." >&2
  exit 1
fi

# 2. Stage exactly the app's files, with the real URL, and typecheck that.
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp index.ts package.json "$STAGE/"
# Packaged agent skills (skills/<name>/SKILL.md): defineApp loads them because index.ts declares
# no explicit `skills`. Only git-tracked, regular, non-hidden files are copied, so untracked and
# Git-ignored files never reach the upload. An untracked file under skills/ is refused (git add or
# delete it), and so is any symlink, so nothing outside skills/ can be uploaded.
if [ -d skills ]; then
  if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo "deploy.sh stages only git-tracked skill files; run it from a git checkout of this repository." >&2
    exit 1
  fi
  if [ -n "$(find skills -type l -print -quit)" ]; then
    echo "executor-bridge/skills contains a symlink; refusing to deploy." >&2
    exit 1
  fi
  UNTRACKED_SKILLS="$(git ls-files --others --exclude-standard -- skills)"
  if [ -n "$UNTRACKED_SKILLS" ]; then
    echo "Untracked files under executor-bridge/skills would not be deployed:" >&2
    printf '%s\n' "$UNTRACKED_SKILLS" | sed 's/^/  /' >&2
    echo "Add them with 'git add' (or delete them), then deploy again." >&2
    exit 1
  fi
  while IFS= read -r -d '' file; do
    case "$file" in
      .*|*/.*) continue ;;
    esac
    [ -f "$file" ] && [ ! -L "$file" ] || { echo "Refusing to stage $file: not a regular file." >&2; exit 1; }
    mkdir -p "$STAGE/$(dirname "$file")"
    cp "$file" "$STAGE/$file"
  done < <(git ls-files -z -- skills)
fi
node -e 'process.stdout.write("export const THINGS_MCP_URL: string = " + JSON.stringify(process.argv[1]) + ";\n")' "$THINGS_MCP_URL" >"$STAGE/config.ts"
cp tsconfig.json "$STAGE/tsconfig.json"
ln -s "$PWD/node_modules" "$STAGE/node_modules"
npx --no-install tsc --noEmit -p "$STAGE"
rm "$STAGE/node_modules" "$STAGE/tsconfig.json"

# 3. Create (first run) and deploy.
if [ -z "${EXECUTOR_APP_ID:-}" ]; then
  EXECUTOR_APP_ID="$(executor apps create --name "Things (read-only)" --files "$STAGE" | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).id')"
  echo "Created Executor app $EXECUTOR_APP_ID  (keep it: EXECUTOR_APP_ID=$EXECUTOR_APP_ID for later deploys)"
fi
executor apps deploy --app "$EXECUTOR_APP_ID" --files "$STAGE" --message "Deploy read-only Things bridge"

cat <<EOF

Deployed. Finish in the Executor dashboard (app "Things (read-only)"):
  1. Settings → App access: keep "Only me".
  2. Accounts → link the app account "Things Cloud MCP (read-only)":
       - "Bearer token": paste MCP_BEARER_TOKEN, or
       - "Bearer token + Cloudflare Access service token" if the Worker is behind Access.
     The account check (mcpHealth) passes only if the Worker accepts the token
     and refuses requests without it.
  3. Tools tab: expect 10 tools (things_*), all read-only queries that run without
     an approval prompt; any other tool is denied.
  4. Connect agents through a scoped MCP connection limited to this app.
Try:  executor search --namespace things-read-only
EOF
