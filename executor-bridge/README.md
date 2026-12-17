# Executor bridge

An [Executor](https://executor.sh) app that imports the read-only Things Worker with `mcpRouter` (`apps@0.0.1-beta.155`).

- `index.ts`: the app.
  - Provider with sealed bearer / Cloudflare Access placements and `mcpHealth`.
  - One app-scoped account.
  - `mcpRouter` with `timeoutMs: 300_000` and every tool pinned as a query.
  - All 10 read-only tools (`things_diagnose` included) run automatically, with no approval prompt; any unknown or future tool, write tools included, is denied.
- `skills/things-read-only/SKILL.md`: the agent skill (what Things 3 is for, read-only usage). `defineApp` loads it because `index.ts` declares no explicit `skills`.
- `config.ts`: a placeholder URL so the app typechecks. `deploy.sh` replaces it in a temporary staged copy with `THINGS_MCP_URL`, so the real Worker URL is never committed.
- `deploy.sh`: checks the framework version, stages (only git-tracked, non-hidden files from `skills/`; it refuses untracked files or symlinks there), typechecks, then runs `executor apps create` / `executor apps deploy`.

```bash
npm ci && npm run check                       # strict tsc --noEmit
executor apps login
THINGS_MCP_URL=https://things-cloud-mcp-ro.<subdomain>.workers.dev/mcp ./deploy.sh
```

Then link the app account in the Executor dashboard and keep App access at "Only me". See the top-level README, section "Executor bridge".
