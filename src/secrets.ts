import { spawn } from "node:child_process";
import type { JiraAccount, Mode } from "./jira.ts";

/** Stores one Jira token per mode in the system's own credential store, along with the account it belongs to. */

const SERVICE = "jira-agent-proxy";
export type StoredAccount = JiraAccount & { site: string };

function run(command: string, args: string[], input = ""): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    child.on("error", () => reject(new Error(`Could not run ${command}`)));
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export function encode(account: StoredAccount): string {
  return Buffer.from(JSON.stringify(account)).toString("base64");
}

export function decode(stored: string): StoredAccount {
  try {
    const a = JSON.parse(Buffer.from(stored.trim(), "base64").toString("utf8")) as Record<string, unknown>;
    const { site, cloudId, email, token } = a;
    if ([site, cloudId, email, token].every((v) => typeof v === "string" && v !== "")) {
      return { site, cloudId, email, token } as StoredAccount;
    }
  } catch {
    // Fall through: the message must not include what was stored.
  }
  throw new Error("The stored token is unreadable. Run npm start -- setup again.");
}

// ---- macOS Keychain ----

const SECURITY = "/usr/bin/security";

const mac = {
  async save(mode: Mode, value: string): Promise<void> {
    await run(SECURITY, ["delete-generic-password", "-a", mode, "-s", SERVICE]);
    // The value goes in on stdin, so it never shows in the process list. -T "" trusts no app,
    // which is what makes macOS ask you each time the token is read.
    const { code } = await run(SECURITY, ["-i"], `add-generic-password -a ${mode} -s ${SERVICE} -T "" -w ${value}\n`);
    if (code !== 0) throw new Error("The Keychain did not accept the token");
  },
  async load(mode: Mode): Promise<string | null> {
    const { code, out } = await run(SECURITY, ["find-generic-password", "-a", mode, "-s", SERVICE, "-w"]);
    if (code === 44) return null; // no such item
    if (code !== 0) throw new Error("The Keychain did not release the token");
    return out;
  },
};

// ---- Windows Credential Locker ----

const VAULT = `$ErrorActionPreference = 'Stop'
[void][Windows.Security.Credentials.PasswordVault, Windows.Security.Credentials, ContentType = WindowsRuntime]
$vault = New-Object Windows.Security.Credentials.PasswordVault
`;

function powershell(script: string, input = ""): Promise<{ code: number; out: string }> {
  // Windows PowerShell 5.1 comes with Windows. PowerShell 7 can't load this API.
  const exe = `${process.env["SystemRoot"] ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const encoded = Buffer.from(VAULT + script, "utf16le").toString("base64");
  return run(exe, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], input);
}

const windows = {
  async save(mode: Mode, value: string): Promise<void> {
    const { code } = await powershell(
      `$value = [Console]::In.ReadToEnd().Trim()
try { $vault.Remove($vault.Retrieve('${SERVICE}', '${mode}')) } catch {}
$vault.Add((New-Object Windows.Security.Credentials.PasswordCredential('${SERVICE}', '${mode}', $value)))`,
      value,
    );
    if (code !== 0) throw new Error("Credential Locker did not accept the token");
  },
  async load(mode: Mode): Promise<string | null> {
    const { code, out } = await powershell(
      `try { $c = $vault.Retrieve('${SERVICE}', '${mode}') } catch { exit 44 }
$c.RetrievePassword()
[Console]::Out.Write($c.Password)`,
    );
    if (code === 44) return null;
    if (code !== 0) throw new Error("Credential Locker did not release the token");
    return out;
  },
};

function store(): typeof mac {
  if (process.platform === "darwin") return mac;
  if (process.platform === "win32") return windows;
  throw new Error("Only macOS and Windows are supported");
}

export async function saveAccount(mode: Mode, account: StoredAccount): Promise<void> {
  const value = encode(account);
  if (value.length > 2500) throw new Error("That token is too long to store");
  await store().save(mode, value);
}

export async function loadAccount(mode: Mode): Promise<StoredAccount> {
  const value = await store().load(mode);
  if (value === null) throw new Error(`No ${mode} token is stored. Run npm start -- setup first.`);
  return decode(value);
}
