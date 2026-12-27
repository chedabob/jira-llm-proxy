import assert from "node:assert/strict";
import { request } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { after, before, beforeEach, describe, it } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Logger } from "../src/log.ts";
import { modern, modernHeaders, rig, type Rig } from "./harness.ts";
import { JIRA_TOKEN } from "./fake-jira.ts";

let r: Rig;
before(async () => { r = await rig(); });
after(() => r.stop());
beforeEach(() => { r.jira.calls = []; r.lines.length = 0; });

const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };

/** node:http, because fetch won't let a test set Host. */
function raw(headers: Record<string, string>, port = r.port): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: {
      authorization: `Bearer ${r.token}`, "content-type": "application/json", "mcp-protocol-version": "2025-11-25", ...headers,
    } }, (res) => { res.resume(); resolve(res.statusCode!); });
    req.on("error", reject);
    req.end(JSON.stringify(list));
  });
}

describe("local access", () => {
  it("accepts the session token", async () => assert.equal((await r.post(list)).status, 200));

  for (const [what, authorization] of Object.entries({
    missing: undefined, wrong: "Bearer nope", "empty": "Bearer ", "other scheme": "Basic abc",
  })) {
    it(`refuses a ${what} token, with one log line and no Jira call`, async () => {
      assert.equal((await r.post(list, { authorization })).status, 401);
      assert.equal(r.lines.length, 1);
      assert.match(r.lines[0]!, /DENY .*session token/);
      assert.equal(r.jira.calls.length, 0);
    });
  }

  it("refuses the token from an earlier launch", async () => {
    const other = await rig();
    try { assert.equal((await r.post(list, { authorization: `Bearer ${other.token}` })).status, 401); } finally { other.stop(); }
  });

  it("accepts only its own address as Host", async () => {
    assert.equal(await raw({ host: `localhost:${r.port}` }), 200);
    for (const host of ["evil.test", `evil.test:${r.port}`, "127.0.0.1", `127.0.0.1:${r.port + 1}`]) {
      assert.equal(await raw({ host }), 403, host);
    }
  });

  it("refuses anything from a web page, even with the token", async () => {
    for (const origin of ["http://evil.test", "null", `http://127.0.0.1:${r.port}`]) {
      assert.equal((await r.post(list, { origin })).status, 403, origin);
    }
  });

  it("is closed on every other network address", async () => {
    const others = Object.values(networkInterfaces()).flat().filter((n) => n && !n.internal && n.family === "IPv4").map((n) => n!.address);
    for (const host of [...others, "::1"]) {
      const open = await new Promise<boolean>((resolve) => {
        const s = connect({ host, port: r.port, timeout: 1000 });
        s.on("connect", () => { s.destroy(); resolve(true); });
        s.on("error", () => resolve(false));
        s.on("timeout", () => { s.destroy(); resolve(false); });
      });
      assert.equal(open, false, host);
    }
  });

  it("serves one address, POST only, JSON only, up to 1 MB", async () => {
    const auth = { authorization: `Bearer ${r.token}` };
    assert.equal((await fetch(r.url.replace("/mcp", "/rest/api/3/issue/APP-12"), { headers: auth })).status, 404);
    assert.equal((await fetch(`${r.url}?x=1`, { method: "POST", headers: auth })).status, 404);
    assert.equal((await fetch(r.url, { headers: auth })).status, 405);
    assert.equal((await fetch(r.url, { method: "DELETE", headers: auth })).status, 405);
    assert.equal((await r.post(list, { "content-type": "text/plain" })).status, 415);
    assert.equal((await r.post(JSON.stringify({ ...list, pad: "x".repeat(1024 * 1024) }))).status, 413);
    assert.equal(r.jira.calls.length, 0);
  });
});

describe("MCP messages", () => {
  const cases: [string, unknown, Record<string, string>, number, number][] = [
    ["broken JSON", "{", {}, 400, -32700],
    ["a batch", [list], {}, 400, -32600],
    ["no method", { jsonrpc: "2.0", id: 1 }, {}, 400, -32600],
    ["a null id", { ...list, id: null }, {}, 400, -32600],
    ["an unknown notification", { jsonrpc: "2.0", method: "x" }, {}, 400, -32600],
    ["an unknown method", modern("resources/list"), modernHeaders("resources/list"), 404, -32601],
    ["an unknown version", list, { "mcp-protocol-version": "1999-01-01" }, 400, -32022],
    ["a version that disagrees with its header", modern("tools/list"), { ...modernHeaders("tools/list"), "mcp-protocol-version": "2025-11-25" }, 400, -32020],
    ["a method that disagrees with its header", modern("tools/list"), modernHeaders("server/discover"), 400, -32020],
    ["a tool that disagrees with its header", modern("tools/call", { name: "add_comment" }), modernHeaders("tools/call", { name: "get_space" }), 400, -32020],
    ["no capabilities", { ...list, params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } }, modernHeaders("tools/list"), 400, -32602],
  ];
  for (const [what, body, headers, status, code] of cases) {
    it(`refuses ${what}`, async () => {
      const res = await r.post(body, headers);
      assert.equal(res.status, status);
      assert.equal(((await res.json()) as any).error.code, code);
      assert.equal(r.lines.length, 1);
      assert.equal(r.jira.calls.length, 0);
    });
  }

  it("refuses unknown tools, including names every object has", async () => {
    for (const name of ["delete_ticket", "constructor", "__proto__", "toString"]) {
      assert.equal((await r.rpc("tools/call", { name, arguments: {} }))["error"].code, -32602, name);
    }
    assert.equal(r.jira.calls.length, 0);
  });

  for (const mode of ["auto", "legacy"] as const) {
    it(`works with the official MCP client (${mode} version)`, async () => {
      const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
      await client.connect(new StreamableHTTPClientTransport(new URL(r.url), { requestInit: { headers: { authorization: `Bearer ${r.token}` } } }));
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name), ["get_space", "find_tickets", "read_ticket"]);
      for (const [name, args] of [["get_space", {}], ["find_tickets", {}], ["read_ticket", { ticket: "APP-12" }]] as const) {
        assert.notEqual((await client.callTool({ name, arguments: args })).isError, true, name);
      }
      await client.close();
    });
  }
});

describe("logs", () => {
  it("can't be forged with line breaks, escapes or direction marks", async () => {
    await r.call("read_ticket", { ticket: "APP-1\n10:00:00 ALLOW\u001b[2K\u202e\u2028x" });
    assert.equal(r.lines.length, 1);
    assert.doesNotMatch(r.lines[0]!, /[\p{Cc}\p{Cf}\u2028]/u);
  });

  it("never hold either token", async () => {
    await r.call(`x${JIRA_TOKEN}`, {});
    await r.call("read_ticket", { ticket: r.token });
    await r.call("read_ticket", { [JIRA_TOKEN]: 1 });
    const all = r.lines.join("\n");
    assert.equal(r.lines.length, 3);
    assert.ok(!all.includes(JIRA_TOKEN) && !all.includes(r.token));
    const out: string[] = [];
    new Logger((l) => out.push(l), ["s3cret"]).log({ outcome: "ERROR", action: "a", reason: "bad s3cret" });
    assert.ok(!out[0]!.includes("s3cret"));
  });
});
