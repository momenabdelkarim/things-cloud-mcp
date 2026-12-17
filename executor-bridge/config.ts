// The Worker's MCP endpoint. This committed value is a placeholder so the app
// typechecks; deploy.sh replaces this file in a temporary staged copy with
// THINGS_MCP_URL, so the real (private) Worker URL is never committed.
export const THINGS_MCP_URL: string = "https://things-cloud-mcp-ro.example.workers.dev/mcp";
