// Worker routing and the stateless MCP endpoint (Streamable HTTP, JSON
// responses only). Kept free of cloudflare:* imports so it runs under node
// tests; index.ts wires it to the Durable Object.
//
// Routes:
//   POST /mcp     MCP JSON-RPC, behind auth.ts (bearer + optional Access JWT)
//   GET  /health  {"ok":true,"mode":"read-only"}, unauthenticated, no data
//   anything else 404 (there is no OAuth server, no /d/:uuid, no static site)

import { authenticate, AuthEnv, jsonResponse } from "./auth";
import { AccessDeps } from "./access";
import { TOOL_DEFINITIONS, isReadOnlyTool } from "./policy";
import { Redactor, errorCategory } from "./redact";

export interface ToolResponse {
  data?: any;
  error?: string;
}

export interface OwnerStub {
  callTool(name: string, args: Record<string, any>): Promise<ToolResponse>;
}

export interface WorkerEnv extends AuthEnv {
  ACCOUNT: { getByName(name: string): OwnerStub };
  THINGS_EMAIL?: string;
  THINGS_PASSWORD?: string;
}

// The one Durable Object this server ever addresses.
export const OWNER_OBJECT = "owner";

export const MAX_BODY_BYTES = 1 << 20;

const SERVER_INFO = { name: "Things Cloud MCP (read-only)", version: "2.0.0-ro.1" };
const INSTRUCTIONS =
  "Read-only Things 3 server (Things Cloud). Start with things_overview for today, upcoming items and the area/project tree. " +
  "Use things_find_tasks and things_find_projects with filters (area, project, tag, status, schedule, dates, contains_text); " +
  "results are paginated: pass offset=nextOffset while hasMore is true (limit defaults to 50, max 200). " +
  "Use things_show_task / things_show_project for details. things_debug_raw shows a task's raw wire fields; " +
  "things_diagnose walks the whole sync pipeline and is slow, so use it only to debug sync problems. " +
  "No tool on this server can create, edit, complete or delete anything.";
const PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];

const defaultDeps = (): AccessDeps => ({ fetch: (input, init) => fetch(input, init), now: () => Math.floor(Date.now() / 1000) });

const notFound = () => new Response("404 page not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
const methodNotAllowed = (allow: string) => new Response("Method not allowed\n", { status: 405, headers: { Allow: allow, "Cache-Control": "no-store" } });

export async function handleRequest(req: Request, env: WorkerEnv, deps: AccessDeps = defaultDeps()): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (path === "/health") {
    if (req.method !== "GET" && req.method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return jsonResponse(200, { ok: true, mode: "read-only" });
  }
  if (path !== "/mcp") return notFound();
  const denied = await authenticate(req, env, deps);
  if (denied) return denied;
  if (req.method !== "POST") return methodNotAllowed("POST");
  return mcp(req, env);
}

const rpcResult = (id: any, result: any) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: any, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function readBody(req: Request): Promise<string | null> {
  const declared = Number(req.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

// structuredContent is { data }; the text block repeats it exactly, so clients
// that read only text get the same JSON and Executor drops the duplicate.
export function toolResult(r: ToolResponse) {
  if (r.error !== undefined) return { content: [{ type: "text", text: r.error }], isError: true };
  const structuredContent = { data: r.data };
  return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
}

// The Durable Object already scrubs what it returns; the Worker scrubs it again
// (email, password and every /version/1/history/<key> path) before it leaves.
// An exception crossing the RPC boundary (object reset, storage failure,
// overload, a bug) is never forwarded: its message can carry a request URL with
// a history key or upstream text. The client gets a fixed message and the log
// gets only the tool name and a data-free category.
async function callTool(env: WorkerEnv, name: string, args: Record<string, any>) {
  const scrub = new Redactor().email(env.THINGS_EMAIL?.trim()).password(env.THINGS_PASSWORD);
  let r: ToolResponse;
  try {
    r = await env.ACCOUNT.getByName(OWNER_OBJECT).callTool(name, args);
  } catch (e) {
    console.error(`tool ${name} failed: ${errorCategory(e)}`);
    return toolResult({ error: "internal error: the tool call failed; retry, or run things_diagnose" });
  }
  const out: ToolResponse = {};
  if (r?.error !== undefined) out.error = scrub.text(r.error);
  else out.data = scrub.json(r?.data);
  return toolResult(out);
}

async function mcp(req: Request, env: WorkerEnv): Promise<Response> {
  const body = await readBody(req);
  if (body === null) return jsonResponse(413, rpcError(null, -32600, "Request too large"));
  let msg: any;
  try {
    msg = JSON.parse(body);
  } catch {
    return jsonResponse(400, rpcError(null, -32700, "Parse error"));
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return jsonResponse(400, rpcError(msg?.id ?? null, -32600, "Invalid Request"));
  }
  if (msg.id === undefined || msg.id === null) return new Response(null, { status: 202, headers: { "Cache-Control": "no-store" } }); // notification
  const id = msg.id;
  const params = msg.params && typeof msg.params === "object" ? msg.params : {};
  switch (msg.method) {
    case "initialize": {
      const requested = params.protocolVersion;
      const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : "2025-06-18";
      return jsonResponse(200, rpcResult(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS }));
    }
    case "ping":
      return jsonResponse(200, rpcResult(id, {}));
    case "tools/list":
      return jsonResponse(200, rpcResult(id, { tools: TOOL_DEFINITIONS }));
    case "tools/call": {
      const name = params.name;
      if (!isReadOnlyTool(name)) return jsonResponse(200, rpcError(id, -32602, `tool '${String(name).slice(0, 100)}' not found: tool not found`));
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
      return jsonResponse(200, rpcResult(id, await callTool(env, name, args)));
    }
    default:
      return jsonResponse(200, rpcError(id, -32601, "Method not found"));
  }
}
