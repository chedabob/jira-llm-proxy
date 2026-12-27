import { newSessionToken } from "./access.ts";
import { TOOLS } from "./all-tools.ts";
import { FilesFolder } from "./files.ts";
import { JiraClient } from "./jira.ts";
import { parseLaunch, unsafeRuntime, USAGE } from "./launch.ts";
import { Logger, oneLine } from "./log.ts";
import { loadAccount } from "./secrets.ts";
import { listen } from "./server.ts";
import { setup } from "./setup.ts";
import { Space } from "./space.ts";
import { createHost } from "./tools.ts";

async function main(argv: string[]): Promise<void> {
  const unsafe = unsafeRuntime();
  if (unsafe) throw new Error(unsafe);
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) return console.log(USAGE);
  if (argv[0] === "setup" && argv.length === 1) return setup();

  const { space: wanted, mode, files: folder, port, allowFields } = parseLaunch(argv);
  const files = folder === undefined ? null : await FilesFolder.open(folder);
  const account = await loadAccount(mode);
  const jira = new JiraClient(account, mode);
  const space = await Space.load(jira, wanted);
  if (space.serviceDesk && mode !== "read-only") {
    throw new Error("This is a service desk Space, where a comment could reach customers. Only --mode read-only is allowed.");
  }

  const token = newSessionToken();
  const basic = Buffer.from(`${account.email}:${account.token}`).toString("base64");
  const logger = new Logger((line) => console.log(line), [account.token, basic, token]);
  const host = createHost({ jira, space, mode, site: account.site, files, allowFields, tools: TOOLS }, logger);
  const { server, port: actual } = await listen(port, token, host);

  console.log(`Jira proxy: Space ${space.id} (${oneLine(space.key)}, ${oneLine(space.name)}), ${mode}
URL    http://127.0.0.1:${actual}/mcp
Token  ${token}
${files ? `Files  ${oneLine(files.path)}\n` : ""}
To connect Claude Code, run this in another terminal, paste the token, then start claude there:
  read -rs JIRA_PROXY_TOKEN && export JIRA_PROXY_TOKEN
`);

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      server.close();
      server.closeAllConnections();
      process.exit(0);
    });
  }
}

main(process.argv.slice(2)).catch((e: unknown) => {
  const code = (e as NodeJS.ErrnoException).code;
  console.error(code === "EADDRINUSE" ? "That port is in use. Choose another with --port." : `jira-proxy: ${oneLine(e instanceof Error ? e.message : "failed", 400)}`);
  process.exitCode = 1;
});
