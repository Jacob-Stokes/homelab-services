// Reads the MCP gateway's tool inventory (GET /api/tools): every backend,
// on or off, with its tools, input schemas and instructions. Read-only
// token (GATEWAY_TOOLS_TOKEN); the gateway refuses its main token here.
//
// Which catalog service a backend belongs to is written by hand in that
// service's catalog.yml (`mcp: <backend>`). The tool lists themselves come
// from the gateway, which already has them.

const GATEWAY_URL = process.env.GATEWAY_URL || "";
const GATEWAY_TOOLS_TOKEN = process.env.GATEWAY_TOOLS_TOKEN || "";

export interface GatewayTool {
  name: string;               // as the gateway advertises it (prefix included)
  originalName: string;
  description: string;
  inputSchema: any;
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  advertised: boolean;
  hidden?: "duplicate" | "too-long";
  shadowedBy?: string;
}

export interface GatewayBackend {
  name: string;
  host?: string;
  enabled: boolean;
  toolPrefix?: string;
  description?: string;
  status: "ok" | "error" | "pending" | "not-loaded";
  error?: string;
  fetchedAt?: string;
  server?: { name: string; version: string };
  instructions?: string;
  tools: GatewayTool[];
}

export interface GatewayInventory {
  generatedAt: string;
  backends: GatewayBackend[];
}

export const gatewayConfigured = () => !!(GATEWAY_URL && GATEWAY_TOOLS_TOKEN);

export async function fetchGatewayTools(): Promise<GatewayInventory> {
  const r = await fetch(`${GATEWAY_URL.replace(/\/$/, "")}/api/tools`, {
    headers: { Authorization: `Bearer ${GATEWAY_TOOLS_TOKEN}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`gateway /api/tools ${r.status}`);
  return (await r.json()) as GatewayInventory;
}

/** Rough tokens a tool adds to every request: its definition's JSON / 4. */
export function toolTokens(t: GatewayTool): number {
  return Math.ceil(JSON.stringify({ name: t.name, description: t.description, input_schema: t.inputSchema }).length / 4);
}

/** "read" | "write" | "unstated", from the MCP annotations. */
export function toolKind(t: GatewayTool): "read" | "write" | "unstated" {
  const a = t.annotations;
  if (a?.destructiveHint) return "write";
  if (a?.readOnlyHint === true) return "read";
  if (a?.readOnlyHint === false) return "write";
  return "unstated";
}
