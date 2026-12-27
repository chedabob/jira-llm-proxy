import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { parseLaunch, unsafeRuntime } from "../src/launch.ts";
import { decode, encode } from "../src/secrets.ts";
import { siteName } from "../src/setup.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const args = (line: string) => line.split(" ");

describe("launch", () => {
  it("accepts a Space and a mode", () => {
    assert.deepEqual(parseLaunch(args("--space 10012 --mode read-only")), { space: "10012", mode: "read-only", files: undefined, port: 8787, allowFields: [] });
    assert.equal(parseLaunch(args("--space app --mode read-write --files x --port 9000 --allow-field customfield_1")).space, "APP");
  });

  it("stops on anything missing, misspelled or repeated", () => {
    for (const line of [
      "--space APP", "--mode read-only", "--space APP --mode readonly", "--space APP --mode READ-WRITE", "--space APP --mode write", "--space ../HR --mode read-only",
      "--space APP --mode read-only --mode read-write", "--space APP --mode read-only --space=HR", "--space APP --mode read-only HR", "--space APP --mode read-only --jql x",
      "--space APP --mode read-only --port 80", "--space APP --mode read-only --allow-field comment", "--space APP --mode read-only --host 0.0.0.0",
    ]) assert.throws(() => parseLaunch(args(line)), line);
  });

  it("refuses to run where the token could be read from memory", () => {
    const flag = ["--disable-sigusr1"];
    assert.equal(unsafeRuntime(flag, {}, false), null);
    assert.match(unsafeRuntime([], {}, false)!, /--disable-sigusr1/);
    assert.match(unsafeRuntime(flag, {}, true)!, /debugger/);
    assert.match(unsafeRuntime(flag, { NODE_TLS_REJECT_UNAUTHORIZED: "0" }, false)!, /certificate/);
  });

  it("really does refuse without the flag, before anything else", () => {
    const without = spawnSync(process.execPath, [cli, "--space", "APP", "--mode", "read-only"], { encoding: "utf8" });
    assert.equal(without.status, 1);
    assert.match(without.stderr, /--disable-sigusr1/);
    const debugged = spawnSync(process.execPath, ["--disable-sigusr1", "--inspect=127.0.0.1:0", cli, "--help"], { encoding: "utf8" });
    assert.match(debugged.stderr, /debugger is attached/);
    assert.match(spawnSync(process.execPath, ["--disable-sigusr1", cli, "--help"], { encoding: "utf8" }).stdout, /Usage/);
  });
});

describe("stored tokens", () => {
  const account = { site: "x", cloudId: "c-1", email: "é@x.test", token: 'a"b\\c $d' };
  it("survive storage, in characters safe for the Keychain command", () => {
    assert.match(encode(account), /^[A-Za-z0-9+/=]+$/);
    assert.deepEqual(decode(`${encode(account)}\n`), account);
  });
  it("never appear in the error when unreadable", () => {
    for (const bad of ["junk-secret", encode({ ...account, token: "" })]) {
      assert.throws(() => decode(bad), (e: Error) => !e.message.includes("junk") && /setup again/.test(e.message));
    }
  });
  it("go only to an atlassian.net site name", () => {
    for (const ok of ["acme", "acme.atlassian.net", "https://ACME.atlassian.net/"]) assert.equal(siteName(ok), "acme");
    for (const bad of ["evil.test", "acme.atlassian.net.evil.test", "a/b", "http://acme.atlassian.net", "", "acme@evil"]) assert.throws(() => siteName(bad), bad);
  });
});
