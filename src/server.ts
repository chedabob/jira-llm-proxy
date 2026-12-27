import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { checkAccess } from "./access.ts";
import { handleMessage, type Reply, type ToolHost } from "./mcp.ts";

const MAX_BODY = 1024 * 1024;

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function send(res: ServerResponse, { status, body }: Reply, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    "Cache-Control": "no-store",
    ...(body && { "Content-Type": "application/json" }),
    ...(status >= 400 && { Connection: "close" }),
    ...headers,
  });
  res.end(body && JSON.stringify(body));
}

/** Listens on 127.0.0.1 only. The address is deliberately not configurable. */
export async function listen(port: number, sessionToken: string, host: ToolHost): Promise<{ server: Server; port: number }> {
  let actualPort = port;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const refuse = (status: number, reason: string, headers?: Record<string, string>) => {
      host.refused("connection", reason);
      send(res, { status, body: { error: status === 401 ? "A valid session token is required" : "Refused" } }, headers);
    };
    const denied = checkAccess(req, actualPort, sessionToken);
    if (denied) {
      return refuse(denied.status, denied.reason, denied.status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined);
    }
    if (req.url !== "/mcp") return refuse(404, "unknown address");
    if (req.method !== "POST") return refuse(405, `${req.method} is not supported`, { Allow: "POST" });
    if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return refuse(415, "body is not JSON");
    const body = await readBody(req);
    if (body === null) return refuse(413, "request is too large");
    send(res, await handleMessage(body, req.headersDistinct, host));
  };

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else send(res, { status: 500, body: { error: "Internal error" } });
    });
  });
  server.maxConnections = 64;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  actualPort = (server.address() as AddressInfo).port;
  return { server, port: actualPort };
}
