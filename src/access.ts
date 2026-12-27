import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

function sameSecret(a: string, b: string): boolean {
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(a), hash(b));
}

export interface Denied {
  status: number;
  reason: string;
}

/** Check 1: may this connection talk to the proxy at all? */
export function checkAccess(req: IncomingMessage, port: number, sessionToken: string): Denied | null {
  const from = req.socket.remoteAddress;
  if (from !== "127.0.0.1") return { status: 403, reason: `connection from ${from ?? "unknown address"}` };

  const hosts = req.headersDistinct["host"] ?? [];
  if (hosts.length !== 1 || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(hosts[0]!.toLowerCase())) {
    return { status: 403, reason: "unexpected Host header" };
  }
  // Browsers send Origin on cross-site requests. Agents have no reason to.
  if (req.headersDistinct["origin"] !== undefined) return { status: 403, reason: "request came from a web page" };

  const auth = req.headersDistinct["authorization"] ?? [];
  if (auth.length === 0) return { status: 401, reason: "no session token" };
  const sent = auth.length === 1 ? /^Bearer +(\S+)$/i.exec(auth[0]!)?.[1] : undefined;
  if (sent === undefined || !sameSecret(sent, sessionToken)) return { status: 401, reason: "wrong session token" };
  return null;
}
