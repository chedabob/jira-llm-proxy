/**
 * Switches off each security check in turn, in a temporary copy, and confirms that a test fails.
 * A check that can be removed without any test noticing is reported.
 */
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
type Mutation = [what: string, file: string, find: string, replace: string];
const M: Mutation[] = [
  ["listen on 127.0.0.1 only", "server.ts", 'server.listen(port, "127.0.0.1", resolve)', 'server.listen(port, "0.0.0.0", resolve)'],
  ["Host header", "access.ts", '![`127.0.0.1:${port}`, `localhost:${port}`].includes(hosts[0]!.toLowerCase())', "false"],
  ["Origin header", "access.ts", 'if (req.headersDistinct["origin"] !== undefined)', "if (false)"],
  ["session token present", "access.ts", "if (auth.length === 0) return", "if (auth.length === 0) return null; if (false) return"],
  ["session token correct", "access.ts", "!sameSecret(sent, sessionToken)", "false"],
  ["one address", "server.ts", 'if (req.url !== "/mcp")', "if (false)"],
  ["POST only", "server.ts", 'if (req.method !== "POST")', "if (false)"],
  ["JSON only", "server.ts", "if (!/^application", "if (false && !/^application"],
  ["request size limit", "server.ts", "if (size > MAX_BODY)", "if (false)"],
  ["version header match", "mcp.ts", "if (sentVersion !== version)", "if (false)"],
  ["method header match", "mcp.ts", 'if (header(headers, "mcp-method") !== method)', "if (false)"],
  ["tool header match", "mcp.ts", 'if (method === "tools/call" && decodeName', "if (false && decodeName"],
  ["write tools hidden in read-only", "tools.ts", '(mode === "read-write" || !t.writes) &&', "true &&"],
  ["write tools refused in read-only", "tools.ts", 'if (tool.writes && mode !== "read-write")', "if (false)"],
  ["read-only Jira client", "jira.ts", 'if (this.mode !== "read-write" && method !== "GET")', "if (false)"],
  ["only known tools", "tools.ts", "if (!Object.hasOwn(tools, name))", "if (!(name in tools))"],
  ["only known inputs", "params.ts", "if (!Object.hasOwn(params, name)) throw", "if (false) throw"],
  ["input shapes", "params.ts", "if (wrong) throw", "if (false) throw"],
  ["ticket reference format", "tools.ts", "pattern: TICKET_REF, ", ""],
  ["ticket is in the Space", "space.ts", "if (!this.owns(issue)) throw", "if (false) throw"],
  ["missing Space counts as outside", "space.ts", 'return (typeof id === "string" || typeof id === "number") &&', "return id === undefined ||"],
  ["same reply for missing tickets", "space.ts", "(e.status === 404 || e.status === 403)", "false"],
  ["same reply, whatever the reason", "space.ts", 'new Refusal("Ticket not found in this Space", reason)', "new Refusal(reason)"],
  ["requested Space matches", "space.ts", "&& id !== idOrKey) throw", "&& false) throw"],
  ["Space confirmed again after reading", "tools.ts", "const now = await space.ticket(id,", "const now = await jira.issue(id,"],
  ["related tickets confirmed", "tools.ts", "const inSpace = await space.confirm(shape.related(now.fields));", "const inSpace = new Set(shape.related(now.fields).map((r) => r.id));"],
  ["related tickets' Space confirmed by Jira", "space.ts", "return new Set(issues.filter((i) => this.owns(i)).map((i) => String(i[\"id\"])));", "return new Set(ids);"],
  ["search limited to the Space", "search.ts", "const where = [`project = ${space.id}`];", 'const where = ["id >= 0"];'],
  ["search quotes escaped", "search.ts", 'value.replace(/[\\\\"]/g, "\\\\$&")', "value"],
  ["search words only", "search.ts", "plainWords(t) : t", "t : t"],
  ["search results checked", "search.ts", "if (!issues.every((issue) => this.#space.owns(issue)))", "if (false)"],
  ["real dates", "search.ts", "|| date.toISOString().slice(0, 10) !== value", ""],
  ["assignee format", "search.ts", "if (!/^[A-Za-z0-9:_-]{8,128}$/.test(v)) throw", "if (false) throw"],
  ["page tokens stay in the proxy", "search.ts", "nextPage = randomUUID();", 'nextPage = found["nextPageToken"] as string;'],
  ["attachment is on the ticket", "tools.ts", "if (!found) throw missing();", "if (!found) return { saved_as: String(await jira.attachment(wanted, 99)) };"],
  ["attachment still in the Space after download", "tools.ts", 'if (!listed((await space.ticket(ticket.id, ["attachment"])).fields)) throw missing();', ""],
  ["download size limit", "jira.ts", "if (size > limit) return null;", ""],
  ["attachments need a files folder", "tools.ts", "if (!offered(tool)) throw", "if (false) throw"],
  ["plain file names", "files.ts", "if (!plainName(name)) throw", "if (false) throw"],
  ["never overwrite", "files.ts", " | constants.O_EXCL", ""],
  ["hard links", "files.ts", "now.nlink > 1 || ", ""],
  ["files folder not swapped", "files.ts", 'if ((await realpath(this.path).catch(() => "")) !== this.path)', "if (false)"],
  ["files folder not home or root", "files.ts", "if (real === parse(real).root || real === (await realpath(homedir())))", "if (false)"],
  ["no emails", "shape.ts", 'account_id: user["accountId"] }', 'account_id: user["accountId"], email: user["emailAddress"] }'],
  ["custom fields only when named", "tools.ts", "[...shape.TICKET_FIELDS, ...allowFields, ...space.sprintFields]", '[...shape.TICKET_FIELDS, "customfield_10020"]'],
  ["redirects not followed", "jira.ts", 'redirect: "manual"', 'redirect: "follow"'],
  ["🤖 added", "marker.ts", "export function mark(doc: Json): Json {", "export function mark(doc: Json): Json {\n  if (doc) return doc;"],
  ["🤖 not doubled", "marker.ts", "if (openingText(first)?.trimStart().startsWith(MARKER)) return doc;", ""],
  ["special content kept", "write-tools.ts", "if (special.length > 0 &&", "if (false &&"],
  ["boards belong to the Space", "space.ts", 'String(b["location"]?.projectId) === this.id &&', ""],
  ["sprint names from other Spaces hidden", "sprints.ts", "return board ? showSprint(sprint) :", "return sprint ? showSprint(sprint) :"],
  ["other Spaces' sprints left alone", "write-tools.ts", "if (now.sprint && !now.board)", "if (false)"],
  ["sprints belong to the board", "sprints.ts", 'String(s["originBoardId"]) === board.id &&', ""],
  ["only comments posted since launch", "write-tools.ts", "if (!posted.has(`${ticket.id}/${id}`))", "if (false)"],
  ["comment belongs to that ticket", "write-tools.ts", "if (!posted.has(`${ticket.id}/${id}`))", "if (![...posted].some((p) => p.endsWith(`/${id}`)))"],
  ["restricted comments left alone", "write-tools.ts", 'if (now["visibility"]) throw', "if (false) throw"],
  ["releases belong to the Space", "releases.ts", 'String(v["projectId"]) === space.id &&', ""],
  ["archived releases not added", "write-tools.ts", "all.filter((r) => !r.archived);", "all;"],
  ["no subtasks", "space.ts", 'types.filter((t) => t["subtask"] !== true)', "types"],
  ["writes use the confirmed ticket ID", "write-tools.ts", "await jira.addComment(ticket.id, body)", 'await jira.addComment(args["ticket"] as string, body)'],
  ["safe links only", "markdown-to-adf.ts", '["http:", "https:", "mailto:"].includes(url.protocol) ? href : null', "href"],
  ["secrets removed from logs", "log.ts", "this.#secrets.reduce((out, secret) => out.replaceAll(secret, \"[secret]\"), text)", "text"],
  ["one line per log entry", "log.ts", 'text.replace(/[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Cs}]/gu, "?")', "text"],
  ["refusals logged", "tools.ts", 'refused: (action, reason) => logger.log({ outcome: "DENY", action, reason }),', "refused: () => {},"],
  ["debugger flag required", "launch.ts", 'if (!execArgv.includes("--disable-sigusr1"))', "if (false)"],
  ["mode is exact", "launch.ts", 'if (mode !== "read-only" && mode !== "read-write") throw', "if (!mode) throw"],
];

async function survives([what, file, find, replace]: Mutation): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), "mutation-"));
  try {
    for (const part of ["src", "test"]) cpSync(join(root, part), join(dir, part), { recursive: true });
    cpSync(join(root, "package.json"), join(dir, "package.json"));
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "junction");
    const path = join(dir, "src", file || "cli.ts");
    const source = readFileSync(path, "utf8");
    if (file && source.split(find).length !== 2) return `${what}: the code to switch off was not found once in ${file}`;
    writeFileSync(path, file ? source.replace(find, () => replace) : source);
    const started = performance.now();
    const code = await new Promise<number | null>((done) => {
      const child = spawn(process.execPath, ["--test", "--test-timeout=20000", "--test-reporter=tap", "test/**/*.test.ts"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"], timeout: 90_000 });
      let failed = false;
      let tail = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => {
        // One failing test is all we need to see. Checks nobody notices still get the whole run.
        if (!failed && /^\s*not ok /m.test((tail += d))) { failed = true; child.kill(); }
        tail = tail.slice(-200);
      });
      child.on("close", (code) => done(failed ? 1 : code));
    });
    if (process.argv.includes("--times")) console.log(`${Math.round(performance.now() - started)} ms  ${what}`);
    return code === 0 ? `${what}: no test noticed` : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Unless the untouched code passes, every removal would look caught.
if (!(await survives(["nothing", "", "", ""]))) {
  console.log("The tests fail with nothing switched off. Fix them first.");
  process.exit(1);
}

const queue = [...M];
const problems: string[] = [];
await Promise.all(
  Array.from({ length: Math.max(1, Math.floor(availableParallelism() / 3)) }, async () => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      const problem = await survives(m);
      if (problem) problems.push(problem);
    }
  }),
);
console.log(`${M.length} checks switched off in turn; ${M.length - problems.length} caught.`);
for (const p of problems) console.log(`  MISSED  ${p}`);
process.exitCode = problems.length > 0 ? 1 : 0;
