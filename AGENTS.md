# AGENTS.md

Things Cloud MCP, **single-owner read-only fork** of github.com/wbopan/things-cloud-mcp (remote `upstream`). One Cloudflare Worker, one Durable Object named `"owner"`, no OAuth, no D1, no static site. Executor reaches it through `executor-bridge/` (`mcpRouter`). See README.md for setup, the Phase 2 write blockers and the upstream sync workflow.

## Build, test, deploy

```bash
npm ci && (cd executor-bridge && npm ci)
npm run check     # tsc (Worker) + node tests against a fake Things Cloud + strict tsc of executor-bridge/
./deploy.sh       # check + wrangler deploy + unauthenticated smoke test
./setup-secrets.sh  # MCP_BEARER_TOKEN, THINGS_EMAIL, THINGS_PASSWORD, THINGS_TIMEZONE, optional CF_ACCESS_*
```

Never commit secrets, account IDs, emails or the Worker's workers.dev URL. `wrangler.jsonc` has no `account_id`; `executor-bridge/config.ts` is a placeholder and `executor-bridge/deploy.sh` writes the real URL only into a temporary staged copy.

## Layout

- `src/index.ts`: the `Account` Durable Object (SQLite store) and the Worker entry.
- `src/http.ts`: routes (`POST /mcp`, `GET /health`, everything else 404) and the stateless MCP JSON-RPC handler.
- `src/auth.ts`, `src/access.ts`: Origin check, bearer (constant time), optional Cloudflare Access JWT (RS256/JWKS, iss/aud/exp/nbf). All fail closed.
- `src/owner.ts`: per-call credential/time-zone config inside the Durable Object; dispatches `things_diagnose`.
- `src/policy.ts`: `READ_ONLY_TOOLS`, the only tools that exist. `WRITE_TOOLS` are never listed or dispatched.
- `src/redact.ts`: masking of history keys (first 4 + last 4), email, password (any length), and of every `/version/1/history/<key>` path; `errorCategory` for data-free logs. Session deep-scrubs results as well as errors; http.ts scrubs again and never forwards a Durable Object exception message.
- `src/clock.ts`: `THINGS_TIMEZONE` and the owner's calendar date ("today").
- `src/session.ts`, `src/things.ts`, `src/tools.ts`, `src/tools.json`, `src/diagnose.ts`: upstream engine with small commented fork changes.
- `executor-bridge/`: the Executor app (`apps@0.0.1-beta.155`).

## Fork rules

- Read-only: never add a write tool to `READ_ONLY_TOOLS`, never construct `Session` with `allowWrites` outside tests. Enabling writes is Phase 2 (README) and needs a code review, not an env flag.
- The history key is a read/write bearer credential. Never put it, the email or the password in a tool result, error or log; use `Redactor` / `maskSecret`.
- Things credentials come only from Worker secrets read inside the Durable Object, never from a request.
- Do not rewrite the reverse-engineered sync loop without a real Things Cloud history to test against; document unverified behaviour in README instead.

## Safety invariants

Every operation for one account runs alone (`Session.serialize`): history cursors and the task graph advance atomically. Do not break this up.

Synchronization is fail-closed:

- Use the history key returned by Verify; never pick a history by size.
- A credential different from the last verified one is verified against Things Cloud before the cached graph is read.
- Initial load builds the whole graph first; incremental sync fetches into a cloned cursor and applies the validated delta atomically.
- Never fall back to a full rebuild after an incremental error. The one exception is a replaced history (Things Cloud account reset): a 404 or a regressed cursor, confirmed by Verify returning a different history key or a head below our cursor.
- Reject unknown schema versions, entity kinds, actions, malformed payloads, cursor regression and no-progress pagination. `Settings<digits>` records and the Mail to Things queue (`Command`, `Command3`, exact versions only) are ignored on purpose.

Writes:

- Validate envelopes, UUIDs, relationships, dates, recurrence and destructive confirmations before POST.
- Active lists inherit container state: a pending child of a completed, canceled or trashed heading/project is not active. Creating or moving into an inactive destination is rejected before POST.
- A transport failure or malformed response after POST is an uncertain commit: reconcile by reading history, never retry.
- 409 OutdatedAncestor is a clean rejection: sync again and resend, up to 3 times.
- 429 AbusePrevention on a GET backs off and retries up to 3 times; commits never retry on 429.
- After a confirmed commit, apply the exact events locally.
- Recurring creation is one commit with the template and its visible instance; templates stay hidden from read tools.
- Permanent area, tag and checklist deletion needs `confirm=true`; stopping recurrence needs `confirm_destructive=true`.

Never log credentials, bearer tokens, keys or Things response bodies.

## Tools

10 read-only tools (`src/policy.ts`). Every tool returns `structuredContent` as `{ "data": ... }` and a text block with the same JSON; errors are `isError` results. `things_find_tasks` / `things_find_projects` are paginated (`limit` default 50, max 200; `offset`; `total`, `returned`, `hasMore`, `nextOffset`). A change to a tool updates `src/tools.json` and its handler together; a new read-only tool also goes into `executor-bridge/index.ts`.

## Testing

Never test against a real Things account from code or CI. `npm run check` uses an in-process fake. Production checks against the deployed Worker are read-only.
