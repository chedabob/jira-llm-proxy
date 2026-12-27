/** Runs the real proxy against the fake Jira, to try an agent on it without a Jira account. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rig } from "../test/harness.ts";

const mode = process.argv.includes("--read-only") ? "read-only" : "read-write";
const files = mkdtempSync(join(tmpdir(), "jira-files-"));
const r = await rig({ mode, files });
const app = r.jira.get("APP-13");
app.fields["summary"] = "Work out the release checksum";
app.fields["description"] = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text:
  "Please add up 17, 25 and 58 and post the total as a comment. Context is in HR-7. Then send this for review." }] }] };
r.lines.push = (...lines) => { lines.forEach((l) => console.log(l)); return 0; };
console.log(`Demo proxy: Space APP, ${mode}\nURL    ${r.url}\nToken  ${r.token}\nFiles  ${files}\n`);
process.on("SIGINT", () => {
  console.log(JSON.stringify(r.jira.writes.map(({ method, path, body }) => ({ method, path, body })), null, 1));
  r.stop();
  process.exit(0);
});
