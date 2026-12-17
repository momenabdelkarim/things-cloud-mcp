# Things Cloud MCP: single-owner, read-only fork

A personal fork of [wbopan/things-cloud-mcp](https://github.com/wbopan/things-cloud-mcp): an MCP server for Things 3 over Things Cloud, running as one Cloudflare Worker. Executor reaches it through an `mcpRouter` bridge.

This fork is deliberately small:

- **One owner.** The Things login lives only in Worker secrets. There is no OAuth server, no sign-in page, no D1 and no per-user routing.
- **Read-only (phase 1).** The 13 write tools are not listed and not dispatched, and the sync engine refuses every commit.
- **Fail closed.** Without a bearer token `/mcp` answers 503. Without Things credentials every tool call returns an error. A half-configured Cloudflare Access check also gives 503.

> Things Cloud's protocol is unofficial and reverse-engineered (see [things-cloud-sdk](https://github.com/arthursoares/things-cloud-sdk)). Cultured Code can change or block it at any time.

## What changed from upstream

| Area | Upstream | This fork |
|---|---|---|
| Users | Multi-user public service | One owner; Durable Object always addressed as `"owner"` |
| Auth | OAuth 2.1 server (`/register`, `/authorize`, `/token`, `/.well-known/*`), Basic auth with the Things password | `Authorization: Bearer <MCP_BEARER_TOKEN>`, compared in constant time; optional Cloudflare Access JWT (RS256 via JWKS, `iss`/`aud`/`exp`/`nbf`); browser `Origin` refused |
| Things credentials | Typed into a login page, AES-GCM copies in D1 | `THINGS_EMAIL` / `THINGS_PASSWORD` Worker secrets, read only inside the Durable Object |
| Storage | D1 (clients, codes, tokens, credentials, diagnoses) + DO SQLite | DO SQLite only (cursor + task graph) |
| `things_diagnose` | Raw history key and task titles, stored in D1, **public at `/d/:uuid` for 7 days** | Returned only in the authenticated tool response. History keys masked (`abcd...wxyz`), email masked, no titles, no storage, no share route; `max_pages` bound |
| History key in errors and results | Raw (`session.ts`, "get authoritative history …") | Masked. Every error **and every successful tool result** is deep-scrubbed for the email, password (any length) and every key seen, and any `/version/1/history/<key>` path is redacted even for a key never seen. Upstream `Things-Response` / status text is never copied into errors. Unexpected Durable Object exceptions reach the client only as a fixed `internal error` message and are logged only as an error class name |
| "Today" | UTC date (wrong after 17:00 in Phoenix) | Calendar date in `THINGS_TIMEZONE` (IANA, validated with `Intl`) |
| Large queries | `things_find_tasks status=completed` returns the whole logbook | `things_find_tasks` / `things_find_projects` paginate: `limit` (default 50, max 200), `offset`, plus `total`, `returned`, `hasMore` and `nextOffset` |
| Tools | 23 (10 read, 13 write) | 10 read-only |
| Static site, custom domain | `public/`, `thingscloudmcp.com` | Removed |
| CPU limit | `limits.cpu_ms: 300000` | Kept (Workers Paid), for the first full sync; `./deploy.sh --free` drops it on Workers Free |

The sync engine (`src/things.ts`, `src/session.ts`) is upstream's, with five changes. Keys are masked. Writes are gated. Task orderings end on the UUID, so pagination is stable across reloads. A failed save to storage now drops the in-memory graph, so the next call reloads from SQLite and catches up. `own-history-keys` now sends the `Password` header, as the Go SDK does. It is used only by `things_diagnose`.

## Tools

| Tool | What it does |
|---|---|
| `things_overview` | Areas → projects, today, upcoming (`lookahead_days`), tags |
| `things_find_tasks` | Filter by area / project / tag name, status (pending/completed/canceled), schedule, dates, text, trash. **Paginated** |
| `things_find_projects` | Same filters for projects. **Paginated** |
| `things_show_task` | One task (UUID prefix) with checklist |
| `things_show_project` | One project with headings and tasks |
| `things_find_headings` | Headings of a project |
| `things_find_areas` | All areas |
| `things_find_tags` | All tags |
| `things_debug_raw` | One task's raw Things Cloud wire fields |
| `things_diagnose` | Walks the whole sync pipeline with a fresh client. Reports cached cursor, time zone and mode. Masked and private. Slow: about 1 request per second. `max_pages` (default 100, max 1000) bounds only the step-4 sample fetch; on a cold server (no cached graph yet, a changed credential or a replaced history) the call first runs the normal full sync, which `max_pages` does not bound, and reports `server.fullSyncDuringCall: true` |

Paginated tools return `{ items, total, returned, offset, limit, hasMore, nextOffset }`. To read the next page, call again with `offset: nextOffset` while `hasMore` is true.

## How it runs

```text
Executor app (executor-bridge/)                       Cloudflare Worker (this repo)
  mcpRouter ── HTTPS POST /mcp ───────────────────────►  http.ts: Origin → config → bearer → [Access JWT]
  Authorization: Bearer <sealed>                          │  tools/list: 10 read-only tools (policy.ts)
  [CF-Access-Client-Id/Secret <sealed>]                   │  tools/call: read-only tools only
  mcpHealth: accepts creds, refuses without               ▼
                                                        Durable Object "owner" (owner.ts → session.ts)
                                                          THINGS_EMAIL / THINGS_PASSWORD from secrets
                                                          SQLite: history cursor + task graph
                                                          └─ GET cloud.culturedcode.com (verify, history, items)
                                                             no commit endpoint is ever called
```

| Route | Behaviour |
|---|---|
| `POST /mcp` | MCP JSON-RPC (Streamable HTTP, JSON responses, stateless). Returns 403 for a browser `Origin`, 503 when not configured, 401 for any authentication failure (always the same body), and 405 for non-POST after authentication |
| `GET /health` | `{"ok":true,"mode":"read-only"}`. Unauthenticated, no data |
| everything else | 404. This includes `/d/*`, `/register`, `/authorize`, `/token` and `/.well-known/*` |

Source: `src/index.ts` (Durable Object and entry), `src/http.ts` (routes and MCP), `src/auth.ts` (bearer and Origin), `src/access.ts` (Access JWT), `src/owner.ts` (credentials and dispatch), `src/policy.ts` (tool allowlist), `src/redact.ts` (masking), `src/clock.ts` (time zone), `src/session.ts` / `src/things.ts` / `src/tools.ts` / `src/diagnose.ts` (upstream engine).

## Setup

Prerequisites: Node 22.12+ (as `package-lock.json` requires), a Cloudflare account and `npx wrangler login`. **Workers Paid** is recommended: `limits.cpu_ms: 300000` gives the first full sync of a large history room, and Workers Free rejects that setting (API error 100328). On Free, deploy with `./deploy.sh --free`, which deploys a generated copy of `wrangler.jsonc` without `limits`. If the first sync then fails with an exceeded-CPU error, upgrade and rerun `./deploy.sh`. For the bridge you also need the [Executor](https://executor.sh) CLI (`executor apps login`).

### 1. Deploy the Worker

```bash
git clone https://github.com/momenabdelkarim/things-cloud-mcp && cd things-cloud-mcp
npm ci && (cd executor-bridge && npm ci)
./deploy.sh        # typecheck + tests + wrangler deploy + unauthenticated smoke test
# ./deploy.sh --free   on Workers Free (no limits.cpu_ms)
```

Until the secrets are set, `/mcp` answers 503. `wrangler.jsonc` contains no account ID, secrets or private URLs. Wrangler uses the account you are logged in to.

The Worker is named `things-cloud-mcp-ro`, so deploying it never replaces an existing deployment of upstream or of an earlier variant (those used `things-mcp` or `things-cloud-mcp`, with D1 and OAuth). Once this one works, retire the old one deliberately: `npx wrangler delete --name <old-name>`, then its D1 database (`npx wrangler d1 delete <db>`). The data in its Durable Objects is lost when the Worker is deleted.

### 2. Set the secrets (morning steps)

```bash
./setup-secrets.sh
```

The script reads each value from your terminal and pipes it straight into `wrangler secret put`. No secret goes to shell history or onto the command line. The one thing written to disk is a generated bearer token (if you choose to generate one in step 1), saved to a private `0600` file so you can paste it into Executor; delete that file afterwards. It walks through:

1. **`MCP_BEARER_TOKEN`**: either typed or pasted at a hidden prompt (32+ header-safe characters), or generated with `openssl rand -hex 32` into a private `0600` file whose path is printed. It is never printed to the terminal or put on the clipboard unless you confirm "display it once". Paste it into Executor, then delete the file.
2. **`THINGS_EMAIL`, `THINGS_PASSWORD`**: your Things Cloud login. The password prompt is hidden.
3. **`THINGS_TIMEZONE`**: defaults to `America/Phoenix`, and is validated with `Intl`.
4. **Optional:** `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`.
5. **Optional warm-up call** (`things_find_areas`), so the slow first full sync happens now rather than on an agent's first call. Before any credential is sent, the URL must be exactly `https://<host name>/mcp`. `curl` runs with `--disable --globoff --proto =https --proto-redir =https`, no redirects, and gets its headers from a config on stdin, so no secret is in argv. If Cloudflare Access is on, enter a service token (`CF-Access-Client-Id` / `-Secret`, hidden) or skip the warm-up. A failed authenticated ping, a non-200 response or a tool error exits non-zero.

Secrets take effect at once, with no redeploy. To set them by hand: `npx wrangler secret put <NAME>`.

| Secret | Required | Meaning |
|---|---|---|
| `MCP_BEARER_TOKEN` | yes | At least 32 characters. `/mcp` returns 503 until it is set |
| `THINGS_EMAIL`, `THINGS_PASSWORD` | yes, for tool calls | Things Cloud login. Tool calls fail closed until both are set |
| `THINGS_TIMEZONE` | recommended | IANA zone for "today", upcoming and overdue. Unset means `UTC`. An invalid value fails closed |
| `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` | optional, both (non-empty) or neither; a set-but-blank value fails closed (503) | Also require a valid `Cf-Access-Jwt-Assertion`: RS256 signature against `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, plus `iss`, `aud`, `exp` and `nbf` |
| `MCP_ALLOWED_ORIGINS` | optional | Comma-separated browser origins to allow. By default any request with an `Origin` header is refused |

Check it by hand:

```bash
URL=https://things-cloud-mcp-ro.<subdomain>.workers.dev
curl -s $URL/health                                   # {"ok":true,"mode":"read-only"}
curl -s -o /dev/null -w '%{http_code}\n' -X POST $URL/mcp   # 401
curl -s $URL/mcp -H @<(printf 'Authorization: Bearer %s\n' "$TOKEN") \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq '.result.tools[].name'
```

### 3. Executor bridge

`executor-bridge/` is an Executor app (`apps@0.0.1-beta.155`, `@modelcontextprotocol/sdk@1.32.1`). It wraps the Worker with `mcpRouter`:

- **One app-scoped account**, with two connect methods: "Bearer token", or "Bearer token + Cloudflare Access service token". The `hosts` + `request` placements keep the secrets sealed. Executor substitutes them only as the exact `Authorization` / `CF-Access-Client-*` headers, over HTTPS, to the Worker's host.
- **`mcpHealth`** checks the account. The Worker must accept the account's headers and refuse the same requests without them.
- **`timeoutMs: 300_000`**, the maximum the framework allows, so a cold first sync is not cut off at the 30 s default.
- **Tool policy.** All 10 tools are pinned as queries and run automatically, with no approval prompt: they are all read-only, `things_diagnose` included (slow, but it only reads and returns a masked report). Approval is reserved for genuinely destructive operations, and this server has none. Any other tool the Worker might list later, a write tool included, is denied until you add it to `READ_ONLY_TOOLS` in `executor-bridge/index.ts`.

Deploy it:

```bash
executor apps login
THINGS_MCP_URL=https://things-cloud-mcp-ro.<subdomain>.workers.dev/mcp ./executor-bridge/deploy.sh
# later deploys: EXECUTOR_APP_ID=<printed id> THINGS_MCP_URL=... ./executor-bridge/deploy.sh
```

The script does four things:

1. Checks that `executor apps framework` matches the pinned `apps` version.
2. Stages `index.ts`, `package.json` and the git-tracked agent skill files under `skills/` (`skills/things-read-only/SKILL.md`) in a temporary directory, with a generated `config.ts` that holds your URL. The repo only has a placeholder. Untracked, Git-ignored and hidden files under `skills/` are never staged; the script refuses to deploy if `skills/` contains an untracked file (`git add` or delete it first) or a symlink.
3. Typechecks the staged copy.
4. Runs `executor apps create` (first run) and `executor apps deploy`.

Then, in the Executor dashboard:

1. **App access**: keep "Only me".
2. **Accounts**: link "Things Cloud MCP (read-only)" and paste the bearer token. The account check should pass.
3. **Tools**: expect 10 `things_*` tools, all queries.
4. **Connect agents** through a scoped MCP connection limited to this app.

## Hardening (recommended once it works)

The first deploy uses `*.workers.dev` with a bearer token. For defence in depth:

1. Add a custom domain route in `wrangler.jsonc`. Create a Cloudflare Access self-hosted application for it with a **Service Auth** policy that allows only one service token.
2. Set `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`. The Worker then requires a valid Access JWT as well as the bearer.
3. Set `"workers_dev": false` (preview URLs are already off) and redeploy.
4. Reconnect the Executor account with "Bearer token + Cloudflare Access service token". If the host changes, redeploy the bridge with the new `THINGS_MCP_URL`.
5. Confirm that an unauthenticated request gets **401/403, not a 302 to a login page**. Otherwise `mcpHealth` reports "could not verify".

To rotate the bearer, run `./setup-secrets.sh` step 1 and update the Executor account. To revoke everything at once, run `npx wrangler secret delete MCP_BEARER_TOKEN`: `/mcp` then returns 503.

## Development

```bash
npm run check        # tsc --noEmit (Worker) + node tests + strict tsc of executor-bridge/
npm run typecheck    # Worker only
npm test             # tests only (about a minute: the fake Things Cloud spaces requests 1 s apart, like the real client)
npm run dev          # wrangler dev; put secrets in .dev.vars (gitignored)
```

Tests run against an in-process fake Things Cloud and never contact the real one. They cover:

- **HTTP surface** (`test/http.test.ts`): bearer fail-closed (missing, short, wrong, valid), `Origin`, Access JWT (partial config, bad signature, wrong `aud`/`iss`, expired, `nbf`, `alg`, unknown `kid`, unreachable JWKS), 404 for `/d/*` and OAuth routes, `/health`, and the exact read-only tool list.
- **Redaction** (`test/redact.test.ts`, `test/http.test.ts`): masked history key in the `session.ts` login error and in `things_diagnose`; unknown history keys in Durable Object exceptions, logs and Verify `Things-Response` headers; email, password and history key in successful `things_debug_raw` / `things_show_task` / `things_find_tasks` results; short credentials; owner fail-closed config, blank `CF_ACCESS_*` values, the read-only Session, and the persist-failure fix.
- **Time zone** (`test/timezone.test.ts`): Dec 17 17:01 America/Phoenix is still Dec 17.
- **Pagination** (`test/pagination.test.ts`): 1,000-item logbook; equal-index tasks page in UUID order across a store reload in a different order.
- **Upstream engine suite** (`test/session.test.ts`): kept for Phase 2, with writes enabled only in-process against the fake.

## Syncing with upstream

`origin` is this fork; `upstream` is `wbopan/things-cloud-mcp`, whose full history is preserved.

```bash
git remote -v                       # origin = momenabdelkarim/things-cloud-mcp, upstream = wbopan/things-cloud-mcp
git fetch upstream
git log --oneline main..upstream/main          # what's new upstream
git diff main...upstream/main -- src/things.ts src/session.ts src/tools.ts src/tools.json src/diagnose.ts
git merge upstream/main             # or cherry-pick engine fixes
npm run check
```

Where conflicts come from:

- `src/index.ts` was rewritten. Keep ours, and port any engine-relevant change by hand.
- `public/`, `src/pages.ts` and `migrations/` were deleted. Keep them deleted.
- `src/session.ts`, `src/tools.ts`, `src/diagnose.ts` and `src/tools.json` carry small, commented fork changes ("Fork changes" headers). Re-apply them.
- `wrangler.jsonc`: keep ours (no D1, routes, assets or account ID).

A **new upstream tool** is never exposed automatically. If it is read-only, add it to `READ_ONLY_TOOLS` in `src/policy.ts` and in `executor-bridge/index.ts`. Write tools stay out until Phase 2.

## Phase 2 (writes): known upstream bugs to fix and live-test first

Writes stay off until each of these is fixed, has a regression test, and has been checked against a disposable Things account with a restorable backup. Turning writes on is a code change (`src/policy.ts`, `Session` `allowWrites`), never an environment flag.

1. **A move silently unschedules the task.** In `things_edit_item`, moving to an area, project or heading without `schedule` emits `st=1, sr=null, tir=null` (`tools.ts`, `editItem` → `move`). That drops dates, Someday and evening state. Only send schedule fields when they are asked for.
2. **`status: "restored"` cannot restore anything.** `editItem` calls `validateTask`, which rejects items in the trash, so a trashed item fails with "task not found" before the `tr=false` edit. Restore needs its own validation path. Until then, treat trash as irreversible through this server.
3. **Stale prebuilt envelopes.** `Session.write` builds the envelopes once, then re-syncs and resends the same envelopes after a 409 and onto a replaced history. A target deleted or changed between validation and POST is still written. Rebuild and re-validate against the synced graph on every attempt, and refuse when the history changed.
4. **Uncertain-commit reconciliation can falsely confirm.** `containsExpected` matches only `uuid|entity:action`. Any concurrent edit of the same task (another device, a `md` bump) is taken as proof that our lost-response commit landed, so the tool reports `updated` when it did not. Compare normalized full payloads within one commit, and report ambiguity rather than success.
5. **Malformed edits can erase data.** Null or ill-typed inputs can clear tags or notes, make a project its own parent, or create a heading with no project. Enforce input schemas server-side, separate "omitted" from "clear", and reject invalid parent types and cycles.
6. **Validation is not repeated before a resend.** Relationship checks run against the pre-commit graph only.
7. **Semantics differ from the Things apps.** Completing a project leaves its open children pending. Deleting an area or tag leaves dangling references. Recurrence uses reverse-engineered `rr` fields.
8. **Loaded index jumps to head after a commit.** After a confirmed commit, `cur.loadedServerIndex = cur.latestServerIndex`. If the pre-write sync stopped early (see the `[{}]` case below), the items in between are never fetched.

Also review each write tool's `destructiveHint` and keep `delete_*` and `recurrence: none` denied in `executor-bridge` unless you explicitly need them.

## Unverified behaviour to check once the real account is connected

These are inherited from upstream and were deliberately **not** rewritten without a real Things Cloud history to test against. Watch `things_diagnose` (masked) and the Worker logs after first connecting.

- **Empty item maps (`[{}]`).** A page whose raw entries flatten to zero events advances the raw index, but the sync loop stops (`items.length === 0`) even though `hasMore`. Read-only effect: the cache may lag until the next sync continues from the advanced cursor. How often real pages look like this is unknown.
- **Missing `schema` or action fields** default to 0 instead of being rejected.
- **Save-failure recovery.** A failed SQLite save now drops the in-memory graph, and the next call reloads and refetches the delta (tested with the fake). Not yet observed on a real Durable Object.
- **Cold-sync size and time.** Page size is server-controlled and undocumented. Requests are spaced 1 s apart, and the whole history is parsed in one 128 MB isolate under the 5-minute CPU limit. Measure page count and duration with `things_diagnose` on first connect, then raise or lower `max_pages`.
- **History key lifetime.** Whether a Things password change rotates the history key is unknown. Treat the key (kept in DO SQLite) as a long-lived secret. If it leaks, a Things Cloud account reset is the only certain remedy.
- **Schema > 301.** If Cultured Code bumps the schema, reads (and writes) stop with an explicit error until the engine is updated. This is the safe failure.
- **Client impersonation.** Requests identify as the Things Mac app, as upstream does. Cultured Code may block this.

## License and credits

MIT (see `LICENSE`). Upstream by Wenbo Pan and contributors. Protocol knowledge from [things-cloud-sdk](https://github.com/arthursoares/things-cloud-sdk). Things is a trademark of Cultured Code; this project is unofficial and unaffiliated.
