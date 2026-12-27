import type { Server } from "node:http";
import { newSessionToken } from "../src/access.ts";
import { FilesFolder } from "../src/files.ts";
import { JiraClient, type Json, type Mode } from "../src/jira.ts";
import { Logger } from "../src/log.ts";
import { LEGACY, MODERN } from "../src/mcp.ts";
import { listen } from "../src/server.ts";
import { Space } from "../src/space.ts";
import { TOOLS } from "../src/all-tools.ts";
import { createHost, type HostOptions } from "../src/tools.ts";
import { EMAIL, FakeJira, JIRA_TOKEN } from "./fake-jira.ts";

export interface Options extends Partial<Omit<HostOptions, "files">> { files?: string; mode?: Mode }

export interface Rig {
  jira: FakeJira;
  token: string;
  url: string;
  port: number;
  lines: string[];
  post(body: unknown, headers?: Record<string, string | undefined>): Promise<Response>;
  rpc(method: string, params?: Json): Promise<Json>;
  call(tool: string, args?: unknown): Promise<{ text: string; isError: boolean; json: () => any }>;
  stop(): void;
}

/** The real server, tools and Jira client, pointed at the fake. */
export async function rig(options: Options = {}): Promise<Rig> {
  const jira = await new FakeJira().start();
  const mode = options.mode ?? "read-only";
  const client = new JiraClient({ cloudId: "cloud-1", email: EMAIL, token: JIRA_TOKEN }, mode, jira.origin);
  const space = await Space.load(client, "APP");
  const token = newSessionToken();
  const lines: string[] = [];
  const logger = new Logger((l) => lines.push(l), [token, JIRA_TOKEN]);
  const files = options.files ? await FilesFolder.open(options.files) : null;
  const host = createHost({ tools: TOOLS, site: "acme", ...options, jira: client, space, mode, files }, logger);
  const { server, port }: { server: Server; port: number } = await listen(0, token, host);
  jira.calls = [];
  const url = `http://127.0.0.1:${port}/mcp`;

  const post: Rig["post"] = (body, headers = {}) => {
    const all: Record<string, string | undefined> = {
      authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": LEGACY, ...headers,
    };
    return fetch(url, {
      method: "POST",
      headers: Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) as Record<string, string>,
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  };
  const rpc: Rig["rpc"] = async (method, params = {}) => {
    const res = await post(modern(method, params), modernHeaders(method, params));
    return (await res.json()) as Json;
  };
  return {
    jira, token, url, port, lines, post, rpc,
    async call(tool, args = {}) {
      const reply = await rpc("tools/call", { name: tool, arguments: args });
      if (reply["error"]) return { text: reply["error"].message, isError: true, json: () => null };
      const text = reply["result"].content[0].text as string;
      return { text, isError: reply["result"].isError === true, json: () => JSON.parse(text) };
    },
    stop() {
      server.closeAllConnections();
      server.close();
      jira.stop();
    },
  };
}

export const modern = (method: string, params: Json = {}): Json => ({
  jsonrpc: "2.0", id: 1, method,
  params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} } },
});
export const modernHeaders = (method: string, params: Json = {}): Record<string, string> => ({
  "mcp-protocol-version": MODERN, "mcp-method": method,
  ...(method === "tools/call" && { "mcp-name": `=?base64?${Buffer.from(String(params["name"])).toString("base64")}?=` }),
});
