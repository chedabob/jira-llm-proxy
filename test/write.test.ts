import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { TOOLS } from "../src/all-tools.ts";
import { doc, para } from "./fake-jira.ts";
import { rig, type Rig } from "./harness.ts";

const WRITES = {
  set_description: { markdown: "New" },
  add_comment: { markdown: "Hello" },
  add_attachment: { file: "up.txt" },
  change_state: { state: "In Progress" },
  set_fix_versions: { add: "1.5.2" },
  move_to_board: {},
  move_to_backlog: {},
};

let r: Rig;
let dir: string;
before(async () => { dir = await mkdtemp(join(tmpdir(), "jira-proxy-")); await writeFile(join(dir, "up.txt"), "upload me"); });
after(() => rm(dir, { recursive: true, force: true }));
beforeEach(async () => { r = await rig({ files: dir, mode: "read-write" }); });
afterEach(() => r.stop());

const textOf = (n: any): string => (n.type === "text" ? n.text : (n.content ?? []).map(textOf).join(""));

describe("read-only mode and writes", () => {
  it("lists no write tools, and refuses them with no Jira call", async () => {
    const ro = await rig({ files: dir });
    try {
      const listed = (await ro.rpc("tools/list"))["result"].tools.map((t: any) => t.name);
      assert.deepEqual(Object.keys(TOOLS).filter((t) => TOOLS[t]!.writes), ["create_ticket", ...Object.keys(WRITES).slice(0, 2), "edit_comment", ...Object.keys(WRITES).slice(2)]);
      assert.ok(!listed.includes("edit_comment"));
      assert.equal((await ro.call("edit_comment", { ticket: "APP-12", comment_id: "1", markdown: "y" })).text, "This connection is read-only");
      assert.ok(!listed.includes("create_ticket"));
      assert.equal((await ro.call("create_ticket", { type: "Task", title: "x", markdown: "y" })).text, "This connection is read-only");
      for (const [tool, args] of Object.entries(WRITES)) {
        assert.ok(!listed.includes(tool));
        const reply = await ro.call(tool, { ticket: "APP-12", ...args });
        assert.deepEqual([reply.isError, reply.text], [true, "This connection is read-only"]);
      }
      assert.equal(ro.jira.calls.length, 0);
      assert.equal(ro.lines.filter((l) => /DENY .*read-only mode/.test(l)).length, 9);
    } finally { ro.stop(); }
  });
});

describe("writes", () => {
  it("lists all thirteen tools", async () => {
    assert.equal((await r.rpc("tools/list"))["result"].tools.length, 13);
  });

  it("each send exactly one write, to the numeric ticket ID", async () => {
    for (const [tool, args] of Object.entries(WRITES)) {
      r.jira.calls = [];
      const reply = await r.call(tool, { ticket: "APP-12", ...args });
      assert.equal(reply.isError, false, `${tool}: ${reply.text}`);
      assert.equal(r.jira.writes.length, 1);
      const [write] = r.jira.writes;
      if (tool === "move_to_board") assert.deepEqual([write!.path, write!.body], ["/agile/1.0/board/1/issue", { issues: ["20012"] }]);
      else if (tool === "move_to_backlog") assert.deepEqual([write!.path, write!.body], ["/agile/1.0/backlog/1/issue", { issues: ["20012"] }]);
      else assert.match(write!.path, /^\/issue\/20012(\/|$)/);
    }
  });

  it("never touch a ticket in another Space, or one that moved there", async () => {
    for (const [tool, args] of Object.entries(WRITES)) {
      for (const ticket of ["HR-7", "90007", "APP-30", "APP-999"]) {
        const reply = await r.call(tool, { ticket, ...args });
        assert.deepEqual([reply.isError, reply.text], [true, "Ticket not found in this Space"], `${tool} ${ticket}`);
      }
    }
    assert.equal(r.jira.writes.length, 0);
  });

  it("refuse every extra input, without calling Jira", async () => {
    const extras = { parent: "HR-7", project: "HR", visibility: { type: "role" }, update: {}, fields: {}, properties: [], notifyUsers: false, assignee: "x", transition: { id: "11" }, jsdPublic: true };
    for (const [tool, args] of Object.entries(WRITES)) {
      for (const [name, value] of Object.entries(extras)) {
        assert.match((await r.call(tool, { ticket: "APP-12", ...args, [name]: value })).text, /unknown input/, `${tool} ${name}`);
      }
    }
    assert.equal(r.jira.calls.length, 0);
  });

  it("send only the description, comment or state asked for", async () => {
    await r.call("set_description", { ticket: "APP-12", markdown: "New" });
    await r.call("add_comment", { ticket: "APP-12", markdown: "Hello" });
    await r.call("change_state", { ticket: "APP-12", state: "in progress" });
    assert.deepEqual(r.jira.writes.map((c) => c.body), [
      { fields: { description: doc({ type: "paragraph", content: [{ type: "text", text: "🤖 " }, { type: "text", text: "New" }] }) } },
      { body: doc({ type: "paragraph", content: [{ type: "text", text: "🤖 " }, { type: "text", text: "Hello" }] }) },
      { transition: { id: "11" } },
    ]);
  });

  it("start every comment and description with exactly one 🤖", async () => {
    const openings = ["Hi", "🤖 Hi", "**🤖 Hi**", "# Title", "```\ncode\n```", "| a |\n|---|\n| b |", "- item", "> quote", "---", "🤖", "    indented", "<b>x</b>"];
    for (const markdown of openings) {
      for (const tool of ["add_comment", "set_description"]) {
        r.jira.calls = [];
        assert.equal((await r.call(tool, { ticket: "APP-2", markdown })).isError, false, markdown);
        const { body } = r.jira.writes[0]!;
        const text = textOf(body.body ?? body.fields.description);
        assert.ok(text.startsWith("🤖"), `${tool}: ${markdown}`);
        assert.equal(text.split("🤖").length, 2, `${tool}: ${markdown}`);
      }
    }
  });

  it("return links, IDs and the description they replaced", async () => {
    const url = "https://acme.atlassian.net/browse/APP-12";
    assert.deepEqual((await r.call("add_comment", { ticket: "APP-12", markdown: "Hi" })).json(), { commented_on: "APP-12", comment_id: "77", url: `${url}?focusedCommentId=77` });
    assert.deepEqual((await r.call("set_description", { ticket: "APP-12", markdown: "New" })).json(), { updated: "APP-12", url, previous_description: "Details 12" });
    const { attachment_id, url: link } = (await r.call("add_attachment", { ticket: "APP-12", file: "up.txt" })).json();
    assert.deepEqual([attachment_id, link], ["501", url]);
  });

  it("refuse empty text", async () => {
    for (const markdown of ["", " \n ", "<!-- -->"]) assert.equal((await r.call("add_comment", { ticket: "APP-12", markdown })).isError, true);
    assert.equal(r.jira.writes.length, 0);
  });

  it("don't drop content Markdown can't hold unless told to", async () => {
    const special = [
      { type: "panel", attrs: { panelType: "info" }, content: [para("x")] },
      { type: "mediaSingle", content: [{ type: "media", attrs: { id: "1", type: "file" } }] },
      { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "mention", attrs: { id: "1", text: "@Sam" } }] }] }] },
      { type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "textColor", attrs: { color: "#f00" } }] }] },
      { type: "somethingNew" },
    ];
    for (const node of special) {
      r.jira.get("APP-12").fields["description"] = doc(para("a"), node);
      r.jira.calls = [];
      assert.match((await r.call("set_description", { ticket: "APP-12", markdown: "New" })).text, /would be lost/, node.type);
      assert.equal(r.jira.writes.length, 0);
    }
    assert.equal((await r.call("set_description", { ticket: "APP-12", markdown: "New", replace_special_content: true })).isError, false);
  });
});

describe("audit log", () => {
  const SECRET = "PRIVATE-TEXT";
  const last = () => r.lines.at(-1)!;

  it("says what each write did", async () => {
    await r.call("change_state", { ticket: "APP-12", state: "in progress" });
    assert.match(last(), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d ALLOW change_state +APP-12 +To Do -> In Progress \[\d+ ms\]$/);
    await r.call("change_state", { ticket: "APP-12", state: "Closed" });
    assert.match(last(), /DENY .*state is not reachable; to Closed/);
    await r.call("set_fix_versions", { ticket: "APP-12", add: "1.5.2" });
    assert.match(last(), /none -> 1\.5\.2/);
    await r.call("add_attachment", { ticket: "APP-12", file: "up.txt" });
    assert.match(last(), /up\.txt, 9 bytes, attachment 501/);
    await r.call("move_to_board", { ticket: "APP-12" });
    assert.match(last(), /backlog -> APP board/);
    await r.call("find_tickets", { status: ["To Do", "Done"], sort: "created" });
    assert.match(last(), /status=To Do \| Done, sort=created: \d found/);
  });

  it("never holds ticket text, search words or titles, whatever the outcome", async () => {
    r.jira.get("APP-12").fields["description"] = doc(para(SECRET));
    r.jira.get("APP-12").fields["summary"] = SECRET;
    const markdown = SECRET;
    for (const ticket of ["APP-12", "HR-7"]) {
      await r.call("read_ticket", { ticket });
      await r.call("add_comment", { ticket, markdown });
      assert.match(last(), /12 characters/);
      await r.call("edit_comment", { ticket, comment_id: "77", markdown });
      await r.call("set_description", { ticket, markdown });
    }
    await r.call("create_ticket", { type: "Task", title: SECRET, markdown });
    await r.call("create_ticket", { type: "Nope", title: SECRET, markdown });
    await r.call("find_tickets", { text: SECRET });
    r.jira.leakSearch = true;
    await r.call("find_tickets", { text: [SECRET, "x"] });
    assert.equal(r.lines.length, 12);
    assert.ok(!r.lines.join("\n").includes(SECRET));
  });
});

describe("fix versions", () => {
  const set = (args: object) => r.call("set_fix_versions", { ticket: "APP-12", ...args });

  it("add and remove by name, leaving the others alone", async () => {
    const [v151, , old] = r.jira.versions;
    r.jira.get("APP-12").fields["fixVersions"] = [v151, old];
    const { before, after, changed } = (await set({ add: ["1.5.2"], remove: ["1.5.1"] })).json();
    assert.deepEqual([before, after, changed], [["1.5.1", "0.9"], ["0.9", "1.5.2"], true]);
    assert.deepEqual(r.jira.writes[0]!.body, { update: { fixVersions: [{ add: { id: "302" } }, { remove: { id: "301" } }] } });
    assert.deepEqual((await set({ remove: "0.9" })).json().after, ["1.5.2"]);
  });

  it("refuse unknown, archived and other Spaces' releases, listing the real ones", async () => {
    for (const args of [{ add: "9.9" }, { remove: "9.9" }, { add: "0.9" }, { remove: "0.9" }, { add: r.jira.versions[3]!["name"] }, { add: ["1.5.2", "9.9"] }]) {
      const { text } = await set(args);
      assert.match(text, /This Space has: 1\.5\.2, 1\.5\.1\./, JSON.stringify(args));
    }
    for (const args of [{}, { add: "1.5.2", remove: "1.5.2" }]) assert.equal((await set(args)).isError, true);
    assert.equal(r.jira.writes.length, 0);
  });

  it("write nothing when there is nothing to change", async () => {
    assert.equal((await set({ remove: "1.5.2" })).json().changed, false);
    assert.equal(r.jira.writes.length, 0);
  });
});

describe("comment edits", () => {
  const edit = (args: object = {}) => r.call("edit_comment", { ticket: "APP-12", comment_id: "77", markdown: "Fixed", ...args });
  const theirs = (reply: { text: string }) => assert.match(reply.text, /^Only comments you posted/);

  it("replace a comment the proxy posted, keeping one 🤖", async () => {
    await r.call("add_comment", { ticket: "APP-12", markdown: "Typpo" });
    const { edited, previous_text } = (await edit()).json();
    assert.deepEqual([edited, previous_text], ["77", "🤖 Typpo"]);
    const write = r.jira.writes[1]!;
    assert.deepEqual([write.method, write.path], ["PUT", "/issue/20012/comment/77"]);
    assert.deepEqual(write.body, { body: doc({ type: "paragraph", content: [{ type: "text", text: "🤖 " }, { type: "text", text: "Fixed" }] }) });
  });

  it("never touch any other comment", async () => {
    theirs(await edit({ comment_id: "1" }));
    // Marked 🤖 and from the same account, but posted before this launch.
    r.jira.get("APP-12").comments.push({ ...r.jira.get("APP-12").comments[0]!, id: "76", body: doc(para("🤖 older")) });
    theirs(await edit({ comment_id: "76" }));
    // The right ID on the wrong ticket.
    await r.call("add_comment", { ticket: "APP-2", markdown: "x" });
    r.jira.get("APP-12").comments.push({ ...r.jira.get("APP-12").comments[0]!, id: "77" });
    r.jira.calls = [];
    theirs(await edit());
    assert.equal(r.jira.writes.length, 0);
  });

  it("stop once the ticket has moved to another Space", async () => {
    await r.call("add_comment", { ticket: "APP-12", markdown: "x" });
    r.jira.get("APP-12").fields["project"] = r.jira.get("HR-7").fields["project"];
    assert.equal((await edit()).text, "Ticket not found in this Space");
    assert.equal(r.jira.writes.length, 1);
  });

  it("don't undo what a person has since done to it", async () => {
    await r.call("add_comment", { ticket: "APP-12", markdown: "x" });
    const comment = r.jira.get("APP-12").comments[1]!;
    comment["visibility"] = { type: "role", value: "Admins" };
    assert.match((await edit()).text, /restricted/);
    delete comment["visibility"];
    comment["body"] = doc({ type: "mediaSingle", content: [{ type: "media" }] });
    assert.match((await edit()).text, /embedded images/);
    assert.equal(r.jira.writes.length, 1);
  });
});

describe("new tickets", () => {
  const create = (args: object = {}) => r.call("create_ticket", { type: "task", title: "New one", markdown: "Why", ...args });

  it("are created in this Space only, with exactly what was asked for", async () => {
    assert.deepEqual((await create()).json(), { created: "APP-50", url: "https://acme.atlassian.net/browse/APP-50" });
    assert.equal(r.jira.writes.length, 1);
    assert.deepEqual([r.jira.writes[0]!.path, r.jira.writes[0]!.body], ["/issue", { fields: {
      project: { id: "10012" }, issuetype: { id: "7" }, summary: "New one",
      description: doc({ type: "paragraph", content: [{ type: "text", text: "🤖 " }, { type: "text", text: "Why" }] }),
    } }]);
    assert.match(r.lines.at(-1)!, /ALLOW create_ticket +APP-50/);
  });

  it("are refused with any other input, an unknown type or a bad title", async () => {
    for (const args of [
      { project: "HR" }, { space: "HR" }, { parent: "HR-7" }, { fields: {} }, { assignee: "x" }, { ticket: "APP-1" },
      { type: "Subtask" }, { type: "Nope" }, { title: " " }, { title: "a\nb" }, { title: "x".repeat(256) }, { markdown: "" }, { markdown: " " },
    ]) assert.equal((await create(args)).isError, true, JSON.stringify(args));
    assert.equal(r.jira.calls.length, 0);
  });

  it("warn against a second try when Jira's answer is unclear", async () => {
    r.jira.unclearCreate = true;
    const { created, note } = (await create()).json();
    assert.equal(created, null);
    assert.match(note, /don't create it again/);
  });
});

describe("state changes", () => {
  const move = (args: object) => r.call("change_state", { ticket: "APP-12", ...args });

  it("list the reachable states when the one asked for isn't", async () => {
    assert.match((await move({ state: "Closed" })).text, /Reachable states: In Progress, In Review, Done/);
    assert.equal(r.jira.writes.length, 0);
  });

  it("ask for a resolution when the move needs one", async () => {
    assert.match((await move({ state: "Done" })).text, /Choose from: Fixed, Won't Do/);
    assert.match((await move({ state: "Done", resolution: "Nope" })).text, /Choose from/);
    assert.match((await move({ state: "In Progress", resolution: "Fixed" })).text, /doesn't take a resolution/);
    assert.equal(r.jira.writes.length, 0);
    assert.equal((await move({ state: "done", resolution: "fixed" })).isError, false);
    assert.deepEqual(r.jira.writes[0]!.body, { transition: { id: "31" }, fields: { resolution: { id: "100" } } });
  });

  it("do nothing if the ticket is already there", async () => {
    assert.equal((await move({ state: "To Do" })).json().changed, false);
    assert.equal(r.jira.writes.length, 0);
  });

  it("refuse a move that needs other fields", async () => {
    r.jira.transitions[0]!["fields"] = { customfield_1: { name: "Root cause", required: true } };
    assert.match((await move({ state: "In Progress" })).text, /Root cause/);
    assert.equal(r.jira.writes.length, 0);
  });
});

describe("moves to the board", () => {
  const move = (args: object = {}) => r.call("move_to_board", { ticket: "APP-12", ...args });
  const sprint = (over: object = {}) => ({ id: 9, name: "Sprint 1", state: "active", originBoardId: 1, ...over });

  it("bring a ticket out of the backlog, and say so", async () => {
    const { changed, board, state } = (await move()).json();
    assert.deepEqual([changed, board, state], [true, "APP board", "To Do"]);
    assert.equal((await move()).json().changed, false);
    assert.equal(r.jira.writes.length, 1);
  });

  it("never use, or name, a board that belongs to another Space", async () => {
    const reply = await move({ board: r.jira.boards[1]!["name"] });
    assert.ok(reply.isError && !reply.text.includes("FORBIDDEN"));
    r.jira.boards.shift();
    assert.match((await move()).text, /no board/);
    r.jira.boards = [{ id: 3, name: "Personal", type: "kanban" }];
    assert.match((await move()).text, /no board/);
    assert.equal(r.jira.writes.length, 0);
  });

  it("ask which board when there are several", async () => {
    r.jira.boards.push({ id: 4, name: "Second", type: "kanban", location: { projectId: 10012 } });
    assert.match((await move()).text, /APP board, Second/);
    assert.equal((await move({ board: "second" })).json().board, "Second");
  });

  it("use the board's own active sprint when it has sprints", async () => {
    r.jira.boards[0]!["type"] = "scrum";
    for (const sprints of [[], [sprint({ originBoardId: 2 })], [sprint({ state: "future" })], [sprint(), sprint({ id: 10 })]]) {
      r.jira.sprints = sprints;
      assert.equal((await move()).isError, true);
    }
    assert.equal(r.jira.writes.length, 0);
    r.jira.sprints = [sprint(), sprint({ id: 11, originBoardId: 2 })];
    assert.equal((await move()).json().sprint.name, "Sprint 1");
    assert.equal(r.jira.writes[0]!.path, "/agile/1.0/sprint/9/issue");
  });

  it("bring in a ticket planned for a future sprint, which Jira leaves out of its backlog", async () => {
    r.jira.boards[0]!["type"] = "simple";
    r.jira.sprints = [sprint()];
    r.jira.backlog.clear();
    r.jira.inSprint["20012"] = "10";
    assert.deepEqual((({ changed, sprint }) => [changed, sprint.name])((await move()).json()), [true, "Sprint 1"]);
    assert.equal((await move()).json().changed, false);
    assert.equal(r.jira.writes.length, 1);
  });

  it("go into a named sprint, say where the ticket was, and can be reversed", async () => {
    r.jira.boards[0]!["type"] = "scrum";
    r.jira.sprints = [sprint(), sprint({ id: 10, name: "Sprint 2", state: "future" })];
    const back = () => r.call("move_to_backlog", { ticket: "APP-12" });
    assert.match((await move({ sprint: "Sprint 9" })).text, /Open sprints: Sprint 1 \(active\), Sprint 2 \(future\)/);
    assert.equal((await back()).json().changed, false);
    assert.equal(r.jira.writes.length, 0);
    assert.equal((await move({ sprint: "sprint 2" })).json().was_in, "backlog");
    assert.equal((await move()).json().was_in, "Sprint 2");
    assert.deepEqual((({ changed, was_in }) => [changed, was_in])((await back()).json()), [true, "Sprint 1"]);
    assert.equal(r.jira.inSprint["20012"], undefined);
    await move();
    r.jira.ignoreMoves = true;
    assert.equal((await back()).json().changed, false);
  });

  it("leave a ticket alone if it is in another Space's sprint", async () => {
    r.jira.boards[0]!["type"] = "scrum";
    r.jira.sprints = [sprint(), sprint({ id: 11, name: "FORBIDDEN", originBoardId: 2 })];
    r.jira.inSprint["20012"] = "11";
    for (const reply of [await move(), await r.call("move_to_backlog", { ticket: "APP-12" })]) {
      assert.ok(reply.isError && /another Space/.test(reply.text) && !reply.text.includes("FORBIDDEN"));
    }
    assert.equal(r.jira.writes.length, 0);
  });

  it("work on a team-managed board with sprints turned off", async () => {
    r.jira.boards[0]!["type"] = "simple";
    assert.equal((await move()).json().changed, true);
  });

  it("admit it when Jira accepts the move but nothing happens", async () => {
    r.jira.ignoreMoves = true;
    const { changed, note } = (await move()).json();
    assert.equal(changed, false);
    assert.match(note, /has not moved/);
  });
});

describe("uploads", () => {
  it("send the file's contents", async () => {
    assert.equal((await r.call("add_attachment", { ticket: "APP-12", file: "up.txt" })).isError, false);
    assert.match(r.jira.writes[0]!.body, /filename="up\.txt"[\s\S]*upload me/);
  });

  it("name the current folder when a file is missing, since a resumed conversation may have an old one", async () => {
    assert.ok((await r.call("add_attachment", { ticket: "APP-12", file: "gone.txt" })).text.endsWith(await realpath(dir)));
  });

  it("can't reach outside the files folder", async () => {
    await symlink("/etc/hosts", join(dir, "hosts"));
    for (const file of ["/etc/hosts", "../up.txt", "hosts", "gone.txt", "..", "a/b"]) {
      assert.equal((await r.call("add_attachment", { ticket: "APP-12", file })).isError, true, file);
    }
    assert.equal(r.jira.calls.length, 0);
  });
});
