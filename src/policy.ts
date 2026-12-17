// Phase 1 tool policy: read-only. This list is the only source of truth for
// which tools exist on this server. It is enforced in three places: tools/list
// (http.ts), tools/call routing (http.ts and owner.ts), and Session itself
// (session.ts refuses write handlers and every commit). Enabling writes is a
// code change plus a redeploy, never an environment flag.

import TOOLS from "./tools.json";

export const READ_ONLY_TOOLS = [
  "things_find_tasks",
  "things_show_task",
  "things_show_project",
  "things_find_projects",
  "things_find_headings",
  "things_find_areas",
  "things_find_tags",
  "things_overview",
  "things_debug_raw",
  "things_diagnose",
] as const;

// Upstream write tools, never listed or dispatched here. Kept for tests and for
// the Phase 2 checklist in README.md.
export const WRITE_TOOLS = [
  "things_create_task",
  "things_create_project",
  "things_create_heading",
  "things_create_area",
  "things_create_tag",
  "things_edit_item",
  "things_edit_area",
  "things_delete_area",
  "things_edit_tag",
  "things_delete_tag",
  "things_add_checklist_item",
  "things_edit_checklist_item",
  "things_delete_checklist_item",
] as const;

const READ_ONLY_SET: ReadonlySet<string> = new Set(READ_ONLY_TOOLS);

export function isReadOnlyTool(name: unknown): name is (typeof READ_ONLY_TOOLS)[number] {
  return typeof name === "string" && READ_ONLY_SET.has(name);
}

// tools/list: the read-only definitions, in the order above.
export const TOOL_DEFINITIONS: readonly any[] = READ_ONLY_TOOLS.map((name) => {
  const def = (TOOLS as any[]).find((t) => t.name === name);
  if (!def) throw new Error(`tools.json has no definition for ${name}`);
  if (def.annotations?.readOnlyHint !== true) throw new Error(`${name} is not annotated readOnlyHint`);
  return def;
});
