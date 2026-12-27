/**
 * The small part of MCP this proxy needs: say who we are, list tools, call one.
 * Supports 2026-07-28 (every request describes itself) and 2025-11-25 (opens with `initialize`).
 * Nothing here knows about Jira.
 */
export const MODERN = "2026-07-28";
export const LEGACY = "2025-11-25";
const SERVER_INFO = { name: "jira-agent-proxy", version: "0.1.0" };
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";

const code = {
  parse: -32700,
  request: -32600,
  method: -32601,
  params: -32602,
  internal: -32603,
  headerMismatch: -32020,
  version: -32022,
} as const;

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export interface ToolHost {
  instructions: string;
  list(): object[];
  /** Returns null when there is no such tool. Never throws for a refused call. */
  call(name: string, args: unknown): Promise<ToolResult | null>;
  /** Told about every message refused before it reached a tool. */
  refused(what: string, reason: string): void;
}

export interface Reply {
  status: number;
  body?: object;
}

type Headers = Record<string, string[] | undefined>;
type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);

function header(headers: Headers, name: string): string | undefined {
  const values = headers[name];
  return values?.length === 1 ? values[0] : undefined;
}

function decodeName(value: string | undefined): string | undefined {
  const encoded = value === undefined ? null : /^=\?base64\?(.*)\?=$/.exec(value);
  return encoded ? Buffer.from(encoded[1]!, "base64").toString("utf8") : value;
}

export async function handleMessage(raw: string, headers: Headers, host: ToolHost): Promise<Reply> {
  let id: string | number | null = null;
  let what = "message";
  const fail = (status: number, c: number, message: string, data?: object): Reply => {
    host.refused(what, message);
    return { status, body: { jsonrpc: "2.0", id, error: { code: c, message, ...(data && { data }) } } };
  };

  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return fail(400, code.parse, "not valid JSON");
  }
  if (!isObj(msg) || msg["jsonrpc"] !== "2.0" || typeof msg["method"] !== "string") {
    return fail(400, code.request, "not a valid MCP message");
  }
  const method = msg["method"];
  what = method;

  if (!Object.hasOwn(msg, "id")) {
    // The only notifications either version sends here. They need no action.
    if (method === "notifications/initialized" || method === "notifications/cancelled") return { status: 202 };
    return fail(400, code.request, "unknown notification");
  }
  if (typeof msg["id"] !== "string" && !Number.isInteger(msg["id"])) return fail(400, code.request, "invalid id");
  id = msg["id"] as string | number;

  const params = msg["params"] ?? {};
  if (!isObj(params)) return fail(400, code.params, "params must be an object");
  const meta = isObj(params["_meta"]) ? params["_meta"] : {};
  const sentVersion = header(headers, "mcp-protocol-version");
  const unsupported = (requested: string) =>
    fail(400, code.version, "Unsupported protocol version", { supported: [MODERN, LEGACY], requested });

  const modern = Object.hasOwn(meta, VERSION_KEY);
  if (modern) {
    const version = meta[VERSION_KEY];
    if (typeof version !== "string") return fail(400, code.params, "invalid protocol version");
    if (sentVersion !== version) return fail(400, code.headerMismatch, "MCP-Protocol-Version header does not match");
    if (version !== MODERN) return unsupported(version);
    if (!isObj(meta[CAPABILITIES_KEY])) return fail(400, code.params, "missing client capabilities");
    if (header(headers, "mcp-method") !== method) {
      return fail(400, code.headerMismatch, "Mcp-Method header does not match");
    }
    if (method === "tools/call" && decodeName(header(headers, "mcp-name")) !== params["name"]) {
      return fail(400, code.headerMismatch, "Mcp-Name header does not match");
    }
  } else if (method !== "initialize") {
    if (sentVersion === undefined) return fail(400, code.headerMismatch, "MCP-Protocol-Version header is missing");
    if (sentVersion === MODERN) return fail(400, code.params, "missing protocol version in _meta");
    if (sentVersion !== LEGACY) return unsupported(sentVersion);
  }

  const ok = (result: object, cacheable = false): Reply => ({
    status: 200,
    body: {
      jsonrpc: "2.0",
      id,
      result: modern
        ? {
            resultType: "complete",
            ...result,
            // Never reused after a relaunch, which may change the mode.
            ...(cacheable && { ttlMs: 0, cacheScope: "private" }),
            _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO },
          }
        : result,
    },
  });

  const about = { capabilities: { tools: {} }, instructions: host.instructions };
  if (method === "server/discover" && modern) return ok({ supportedVersions: [MODERN, LEGACY], ...about }, true);
  if (method === "initialize" && !modern) return ok({ protocolVersion: LEGACY, serverInfo: SERVER_INFO, ...about });
  if (method === "ping" && !modern) return ok({});
  if (method === "tools/list") return ok({ tools: host.list() }, true);
  if (method === "tools/call") {
    if (typeof params["name"] !== "string") return fail(400, code.params, "missing tool name");
    try {
      const result = await host.call(params["name"], params["arguments"]);
      if (result) return ok(result);
      // The host has already logged this one, with the tool's name.
      return { status: modern ? 400 : 200, body: { jsonrpc: "2.0", id, error: { code: code.params, message: "Unknown tool" } } };
    } catch {
      return fail(500, code.internal, "internal error");
    }
  }
  return fail(modern ? 404 : 200, code.method, "Method not found");
}
