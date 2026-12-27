import { createInterface } from "node:readline/promises";
import { JIRA_ORIGIN, type Mode } from "./jira.ts";
import { saveAccount } from "./secrets.ts";

export function siteName(input: string): string {
  const name = /^(?:https:\/\/)?([a-z0-9][a-z0-9-]*)(?:\.atlassian\.net)?\/?$/i.exec(input.trim())?.[1];
  if (!name) throw new Error("That should look like your-company.atlassian.net");
  return name.toLowerCase();
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Reads a line without showing it. */
function askHidden(question: string): Promise<string> {
  const { stdin, stdout } = process;
  stdout.write(question);
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write("\n");
      if (error) reject(error);
      else resolve(value.trim());
    };
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === "\r" || c === "\n") return finish();
        if (c === "\u0003" || c === "\u0004") return finish(new Error("Setup cancelled"));
        if (c === "\u007f" || c === "\b") value = value.slice(0, -1);
        else if (c > " ") value += c;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.resume();
  });
}

async function cloudIdFor(site: string): Promise<string> {
  const res = await fetch(`https://${site}.atlassian.net/_edge/tenant_info`, { redirect: "error", signal: AbortSignal.timeout(15_000) })
    .catch(() => null);
  const id = res?.ok ? ((await res.json().catch(() => null)) as { cloudId?: unknown } | null)?.cloudId : null;
  if (typeof id !== "string" || !/^[A-Za-z0-9-]+$/.test(id)) throw new Error(`No Jira Cloud site was found at ${site}.atlassian.net`);
  return id;
}

/** A quick look at the token before storing it. */
async function works(cloudId: string, email: string, token: string): Promise<boolean> {
  const res = await fetch(`${JIRA_ORIGIN}/ex/jira/${cloudId}/rest/api/3/project/search?maxResults=1`, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`, Accept: "application/json" },
  }).catch(() => null);
  await res?.body?.cancel();
  if (!res) throw new Error("Atlassian could not be reached");
  return res.ok;
}

export async function setup(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Run setup yourself, in a terminal");
  console.log(`Create the tokens at https://id.atlassian.com/manage-profile/security/api-tokens
Choose "Create API token with scopes", then Jira, then these scopes:
  read-only token    read:jira-work
  read+write token   read:jira-work and write:jira-work
`);
  const site = siteName(await ask("Jira site (your-company.atlassian.net): "));
  const cloudId = await cloudIdFor(site);
  const email = await ask("Atlassian account email: ");
  if (!/^[^\s:@]+@[^\s:@]+$/.test(email)) throw new Error("That doesn't look like an email address");

  let saved = 0;
  for (const mode of ["read-only", "read-write"] as Mode[]) {
    const token = await askHidden(`${mode} token (hidden; Enter to skip): `);
    if (!token) continue;
    if (!(await works(cloudId, email, token))) {
      throw new Error("Atlassian rejected that token, so it was not stored. Check the email, the scopes and the expiry date.");
    }
    await saveAccount(mode, { site, cloudId, email, token });
    console.log(`Stored the ${mode} token.`);
    saved++;
  }
  if (saved > 0 && process.platform === "darwin") {
    console.log("\nmacOS will ask at each launch. Choose Allow, never Always Allow: that would let any script read the token.");
  }
}
