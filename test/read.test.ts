import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import * as fc from "fast-check";
import { FilesFolder, plainName } from "../src/files.ts";
import { JiraClient } from "../src/jira.ts";
import { buildJql, quote } from "../src/search.ts";
import { Space } from "../src/space.ts";
import { JIRA_TOKEN, MARKER, parseJql } from "./fake-jira.ts";
import { rig, type Rig } from "./harness.ts";

let r: Rig;
let dir: string;
before(async () => { dir = await mkdtemp(join(tmpdir(), "jira-proxy-")); });
after(() => rm(dir, { recursive: true, force: true }));
beforeEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir);
  r = await rig({ files: dir });
});
afterEach(() => r.stop());

describe("read-only mode", () => {
  it("lists only the read tools", async () => {
    const names = (await r.rpc("tools/list"))["result"].tools.map((t: any) => t.name);
    assert.deepEqual(names, ["get_space", "find_tickets", "read_ticket", "download_attachment"]);
  });

  it("has a Jira client that cannot send a write", async () => {
    const jira = new JiraClient({ cloudId: "cloud-1", email: "e", token: "t" }, "read-only", r.jira.origin) as any;
    const writes = Object.getOwnPropertyNames(JiraClient.prototype).filter((n) => /^(set|add|move|create)/.test(n));
    assert.equal(writes.length, 10);
    for (const name of writes) await assert.rejects(() => jira[name]("20012", ["1"], ["2"]), /read-only/, name);
    assert.equal(r.jira.calls.length, 0);
  });
});

describe("tickets", () => {
  it("reads a ticket in the Space", async () => {
    const t = (await r.call("read_ticket", { ticket: "app-12" })).json();
    assert.equal(t.key, "APP-12");
    assert.equal(t.description, "Details 12");
    assert.equal(t.comments[0].text, "Comment on 12");
    assert.deepEqual(t.next_states, ["In Progress", "In Review", "Done"]);
    assert.match(r.lines[0]!, /ALLOW read_ticket/);
  });

  const missing = "Ticket not found in this Space";
  for (const [what, ref] of [["another Space, by key", "HR-7"], ["another Space, by ID", "90007"], ["another Space, moved from this one", "APP-30"], ["nowhere", "APP-999"]] as const) {
    it(`gives the same reply for a ticket in ${what}, after one lookup`, async () => {
      for (const [tool, args] of [["read_ticket", {}], ["download_attachment", { attachment_id: "900" }]] as const) {
        r.jira.calls = [];
        const reply = await r.call(tool, { ticket: ref, ...args });
        assert.deepEqual([reply.isError, reply.text], [true, missing]);
        assert.equal(r.jira.calls.length, 1);
      }
      assert.equal(r.lines.length, 2);
      assert.ok(r.lines.every((l) => l.includes("DENY")));
    });
  }

  it("refuses a ticket that moves away while it is being read", async () => {
    r.jira.before = (c) => { if (c.path.endsWith("/comment")) r.jira.get("APP-12").fields["project"] = r.jira.get("HR-7").fields["project"]; };
    assert.equal((await r.call("read_ticket", { ticket: "APP-12" })).text, missing);
  });

  it("treats a ticket with no Space as outside it", async () => {
    delete r.jira.get("APP-12").fields["project"];
    assert.equal((await r.call("read_ticket", { ticket: "APP-12" })).text, missing);
  });

  it("refuses anything that isn't a ticket reference, without calling Jira", async () => {
    for (const ticket of ["../project/HR", "APP-12/../HR-7", "APP-12?x", "APP-12#", "HR", "", "APP-12\n", "%2e%2e", 12, null, ["APP-12"], {}]) {
      assert.equal((await r.call("read_ticket", { ticket })).isError, true, String(ticket));
    }
    for (const args of [null, [], "x", {}, { ticket: "APP-12", expand: "changelog" }, { ticket: "APP-12", comment_page: 0 }]) {
      assert.equal((await r.call("read_ticket", args)).isError, true, JSON.stringify(args));
    }
    assert.equal(r.jira.calls.length, 0);
  });

  it("refuses to load a Space other than the one named", async () => {
    const wrong = { project: async () => ({ id: "10099", key: "HR" }), projectStatuses: async () => [], fields: async () => [] } as any;
    await assert.rejects(() => Space.load(wrong, "10012"), /different Space/);
  });
});

describe("responses", () => {
  it("never carry anything from the other Space", async () => {
    for (const reply of [await r.call("read_ticket", { ticket: "APP-12" }), await r.call("find_tickets"), await r.call("get_space")]) {
      assert.equal(reply.isError, false);
      assert.ok(!reply.text.includes(MARKER) && !reply.text.includes("HR-"));
    }
    const { related } = (await r.call("read_ticket", { ticket: "APP-12" })).json();
    assert.deepEqual(related.map((x: any) => [x.relation, x.key]), [["subtask", "APP-2"], ["is blocked by", "APP-2"]]);
  });

  it("drop a related ticket whose key looks right but whose Space is wrong", async () => {
    r.jira.get("APP-2").fields["project"] = r.jira.get("HR-7").fields["project"];
    assert.deepEqual((await r.call("read_ticket", { ticket: "APP-12" })).json().related, []);
  });

  it("give people a name and account ID, never an email address", async () => {
    const { text, json } = await r.call("read_ticket", { ticket: "APP-12" });
    assert.ok(!text.includes("private.test"));
    assert.deepEqual(json().assignee, { name: "Sam", account_id: "acct-sam" });
  });

  it("leave out custom fields unless named at launch", async () => {
    assert.ok(!(await r.call("read_ticket", { ticket: "APP-12" })).text.includes("custom"));
    const open = await rig({ allowFields: ["customfield_10016"] });
    try {
      const t = await open.call("read_ticket", { ticket: "APP-12" });
      assert.deepEqual(t.json().custom_fields, { "Story points": 5 });
      assert.ok(!t.text.includes(MARKER));
    } finally { open.stop(); }
  });

  it("never carry the Jira token, even if Jira echoes it", async () => {
    r.jira.get("APP-12").fields["summary"] = `oops ${JIRA_TOKEN}`;
    assert.ok(!(await r.call("read_ticket", { ticket: "APP-12" })).text.includes(JIRA_TOKEN));
  });
});

describe("Jira token", () => {
  it("is never sent on to a redirect", async () => {
    r.jira.redirectAll = true;
    assert.equal((await r.call("read_ticket", { ticket: "APP-12" })).isError, true);
    assert.equal(r.jira.strayRequests, 0);
  });
});

describe("searches", () => {
  const keys = async (args: object) => (await r.call("find_tickets", args)).json().tickets.map((t: any) => t.key);

  it("apply each filter", async () => {
    r.jira.get("APP-2").fields["status"] = { id: "3", name: "In Progress" };
    assert.deepEqual(await keys({}), ["APP-2", "APP-12", "APP-13"]);
    assert.deepEqual(await keys({ status: "in progress" }), ["APP-2"]);
    assert.deepEqual(await keys({ status: ["To Do", "In Progress"], type: "Task", assignee: "me" }), ["APP-2", "APP-12", "APP-13"]);
    assert.deepEqual(await keys({ text: "Login" }), ["APP-13"]);
    assert.deepEqual(await keys({ label: 'we"ird\\' }), ["APP-13"]);
    assert.deepEqual(await keys({ updated_since: "2026-03-01" }), []);
  });

  it("refuse unknown filters and bad values without calling Jira", async () => {
    for (const args of [
      { project: "HR" }, { jql: "project = HR" }, { status: "Nope" }, { type: "Epic" }, { sort: "updated; x" }, { assignee: "x OR y" },
      { updated_since: "2026-02-30" }, { updated_since: "-1d" }, { text: ")(" }, { label: "a\nb" }, { status: [] }, { page: "0" },
    ]) assert.equal((await r.call("find_tickets", args)).isError, true, JSON.stringify(args));
    assert.equal(r.jira.calls.length, 0);
  });

  it("never let a value become part of the query", async () => {
    const space = { id: "10012", statuses: [{ name: "To Do", ids: ["1"] }], types: [] };
    const nasty = fc.oneof(
      fc.string({ unit: "binary", minLength: 1, maxLength: 60 }),
      fc.array(fc.constantFrom('"', "\\", "'", ")", "(", " OR ", " AND ", "project = HR", "ORDER BY", "a", "\n", "\u201d", "HR", "~", "in"), { minLength: 1, maxLength: 12 }).map((p) => p.join("")),
    );
    let built = 0;
    await fc.assert(fc.property(nasty, nasty, fc.constantFrom("text", "label", "assignee", "both"), (a, b, where) => {
      const args = where === "both" ? { text: [a, b], label: [b] } : { [where]: [a, b] };
      let jql: string;
      try { jql = buildJql(space, args); } catch { return; }
      built++;
      assert.ok(jql.startsWith("project = 10012 AND "));
      const test = parseJql(jql); // throws if a quote was broken
      for (const i of r.jira.issues) if (test(i)) assert.equal(i.fields["project"].id, "10012");
    }), { numRuns: 5000 });
    assert.ok(built > 1000, `only ${built} queries were built`);
  });

  it("round-trip any label through the quotes unchanged", async () => {
    await fc.assert(fc.property(fc.string({ unit: "grapheme", minLength: 1 }), (s) => {
      let q: string;
      try { q = quote(s); } catch { return; }
      const labelled = { id: "1", key: "APP-1", oldKeys: [], comments: [], fields: { labels: [s] } };
      assert.equal(parseJql(`labels in (${q})`)(labelled), true);
    }), { numRuns: 2000 });
  });

  it("withhold the whole page if a forbidden ticket gets through", async () => {
    r.jira.leakSearch = true;
    const reply = await r.call("find_tickets");
    assert.equal(reply.isError, true);
    assert.ok(!reply.text.includes(MARKER) && !reply.text.includes("APP-"));
    assert.match(r.lines[0]!, /ERROR .*outside the Space/);
  });

  it("still withhold it when escaping is switched off", async () => {
    const open = await rig({ quote: (v) => `"${v}"` });
    try {
      const reply = await open.call("find_tickets", { text: 'x") OR (project = "HR' });
      assert.match(open.jira.calls[0]!.query.get("jql")!, /OR \(project = "HR"\)/); // the injection worked
      assert.equal(reply.isError, true);
      assert.ok(!reply.text.includes(MARKER));
    } finally { open.stop(); }
  });

  it("page through results, checking each page", async () => {
    r.jira.pageSize = 2;
    const first = (await r.call("find_tickets", { type: "Task" })).json();
    assert.notEqual(first.next_page, "2"); // Jira's own page token stays in the proxy
    assert.equal((await r.call("find_tickets", { page: first.next_page, status: "Done" })).isError, true);
    const second = (await r.call("find_tickets", { page: first.next_page })).json();
    assert.deepEqual(second.tickets.map((t: any) => t.key), ["APP-13"]);
    assert.equal(second.next_page, undefined);
    r.jira.leakSearch = true;
    assert.equal((await r.call("find_tickets", { page: first.next_page })).isError, true);
  });
});

describe("helpful details", () => {
  it("say where the files folder is, and group types that share statuses", async () => {
    const real = await realpath(dir);
    assert.deepEqual((await r.call("get_space")).json(), {
      key: "APP", name: "App", mode: "read-only", files_folder: real,
      workflows: [{ ticket_types: ["Task", "Bug", "Subtask"], statuses: ["To Do", "In Progress", "In Review", "Done"] }],
      boards: [{ board: "APP board", sprints: "not used" }],
      releases: [{ name: "1.5.2", released: false, release_date: null }, { name: "1.5.1", released: true, release_date: "2026-01-05" }],
    });
    const tools = (await r.rpc("tools/list"))["result"].tools;
    assert.ok(tools.find((t: any) => t.name === "download_attachment").description.includes(real));
  });

  it("link to each ticket", async () => {
    assert.equal((await r.call("read_ticket", { ticket: "APP-12" })).json().url, "https://acme.atlassian.net/browse/APP-12");
    assert.equal((await r.call("find_tickets", { text: "Login" })).json().tickets[0].url, "https://acme.atlassian.net/browse/APP-13");
  });

  it("keep to the limit asked for on every page", async () => {
    const first = (await r.call("find_tickets", { limit: 1 })).json();
    const second = (await r.call("find_tickets", { page: first.next_page })).json();
    assert.deepEqual([first, second].map((p) => p.tickets.map((t: any) => t.key)), [["APP-2"], ["APP-12"]]);
    for (const limit of [0, 51, "5"]) assert.equal((await r.call("find_tickets", { limit })).isError, true);
  });
});

describe("sprints", () => {
  beforeEach(() => {
    r.jira.boards[0]!["type"] = "scrum";
    r.jira.sprints = [
      { id: 9, name: "Sprint 1", state: "active", originBoardId: 1, startDate: "2020-01-01T00:00:00Z", endDate: "2020-01-14T00:00:00Z" },
      { id: 10, name: "Sprint 2", state: "future", originBoardId: 1 },
      { id: 11, name: `HR ${MARKER}`, state: "active", originBoardId: 2 },
    ];
    r.jira.inSprint = { 20012: "9", 20013: "11", 90007: "9" };
  });
  const first = { name: "Sprint 1", state: "active", start: "2020-01-01T00:00:00Z", end: "2020-01-14T00:00:00Z", overdue: true };

  it("are listed with dates, flagging one past its end", async () => {
    assert.deepEqual((await r.call("get_space")).json().boards, [
      { board: "APP board", sprints: [first, { name: "Sprint 2", state: "future", start: null, end: null }] },
    ]);
  });

  it("show on each ticket, without naming one from another Space", async () => {
    const sprint = async (ticket: string) => (await r.call("read_ticket", { ticket })).json().sprint;
    assert.deepEqual(await sprint("APP-12"), first);
    assert.equal(await sprint("APP-2"), null);
    assert.equal((await sprint("APP-13")).name, null);
    const found = await r.call("find_tickets");
    assert.ok(!found.text.includes(MARKER));
    assert.deepEqual(found.json().tickets.map((t: any) => t.sprint), [null, "Sprint 1", null]);
  });

  it("are left out, not fatal, when the token can't see boards", async () => {
    r.jira.noBoards = true;
    assert.match((await r.call("get_space")).json().boards, /can't use boards/);
    assert.match((await r.call("read_ticket", { ticket: "APP-12" })).json().sprint.note, /can't use boards/);
    assert.equal((await r.call("find_tickets")).json().tickets.length, 3);
    assert.match((await r.call("find_tickets", { sprint: "active" })).text, /can't use boards/);
  });

  it("filter searches, using sprint IDs only", async () => {
    const keys = async (args: object) => (await r.call("find_tickets", args)).json().tickets.map((t: any) => t.key);
    assert.deepEqual(await keys({ sprint: "active" }), ["APP-12"]);
    assert.deepEqual(await keys({ sprint: "active", status: "Done" }), []);
    assert.deepEqual(await keys({ sprint: "sprint 2" }), []);
    assert.deepEqual(await keys({ sprint: "backlog" }), ["APP-2", "APP-13"]);
    r.jira.get("APP-2").fields["status"] = { id: "6", name: "Done" };
    assert.deepEqual(await keys({ sprint: "backlog" }), ["APP-13"]);
    assert.deepEqual(await keys({ sprint: "none" }), ["APP-2", "APP-13"]);
    r.jira.get("APP-2").fields["status"] = { id: "1", name: "To Do" };
    assert.deepEqual(await keys({ sprint: ["active", "backlog"] }), ["APP-2", "APP-12", "APP-13"]);
    r.jira.calls = [];
    for (const sprint of ["Nope", `HR ${MARKER}`, '9) OR (project = "HR"']) {
      const reply = await r.call("find_tickets", { sprint });
      assert.match(reply.text, /open sprints: Sprint 1 \(active\), Sprint 2 \(future\)$/);
    }
    assert.ok(r.jira.calls.every((c) => c.path !== "/search/jql"));
    r.jira.sprints = null;
    assert.match((await r.call("find_tickets", { sprint: "active" })).text, /doesn't use sprints/);
  });
});

describe("releases", () => {
  it("filter searches by ID, and show in the results", async () => {
    r.jira.get("APP-12").fields["fixVersions"] = [r.jira.versions[1]];
    const find = async (fix_version: unknown) => (await r.call("find_tickets", { fix_version })).json().tickets.map((t: any) => [t.key, ...t.fix_versions]);
    assert.deepEqual(await find("1.5.2"), [["APP-12", "1.5.2"]]);
    assert.deepEqual(await find("none"), [["APP-2"], ["APP-13"]]);
    assert.deepEqual(await find(["1.5.2", "none"]), [["APP-2"], ["APP-12", "1.5.2"], ["APP-13"]]);
    r.jira.calls = [];
    for (const name of ["9.9", `HR ${MARKER}`, '302) OR (project = "HR"']) {
      assert.match((await r.call("find_tickets", { fix_version: name })).text, /This Space has: 1\.5\.2, 1\.5\.1\./);
    }
    assert.ok(r.jira.calls.every((c) => c.path !== "/search/jql"));
  });

  it("don't bury get_space under a long history", async () => {
    r.jira.versions = Array.from({ length: 30 }, (_, i) => ({ id: String(i), name: `v${i}`, released: true, projectId: 10012, releaseDate: `2026-01-${String(i + 1).padStart(2, "0")}` }));
    const s = (await r.call("get_space")).json();
    assert.deepEqual([s.releases.length, s.releases[0].name, s.older_releases_not_shown], [20, "v29", 10]);
  });
});

describe("downloads", () => {
  const get = (ticket: string, attachment_id: string) => r.call("download_attachment", { ticket, attachment_id });

  it("save into the files folder, whatever the file is called", async () => {
    const { saved_as } = (await get("APP-12", "500")).json();
    assert.deepEqual(await readdir(dir), [saved_as]);
    assert.equal(await readFile(join(dir, saved_as), "utf8"), "app file");
  });

  it("refuse a file that isn't on the named ticket, without fetching it", async () => {
    for (const id of ["900", "501"]) assert.match((await get("APP-12", id)).text, /no such attachment/);
    assert.match((await get("APP-2", "500")).text, /no such attachment/);
    assert.ok(r.jira.calls.every((c) => !c.path.startsWith("/attachment")));
  });

  it("save nothing if the ticket moves away during the download", async () => {
    r.jira.before = (c) => { if (c.path.startsWith("/attachment")) r.jira.get("APP-12").fields["project"] = r.jira.get("HR-7").fields["project"]; };
    assert.equal((await get("APP-12", "500")).text, "Ticket not found in this Space");
    assert.deepEqual(await readdir(dir), []);
  });

  it("never overwrite, or write through a link", async () => {
    const outside = join(dir, "..", `outside-${process.pid}`);
    await symlink(outside, join(dir, "APP-12_500_.._.._notes_1.txt"));
    assert.match((await get("APP-12", "500")).text, /already/);
    await assert.rejects(readFile(outside));
  });

  it("stop at 20 MB even if Jira understates the size", async () => {
    r.jira.files["500"] = Buffer.alloc(20 * 1024 * 1024 + 1);
    assert.match((await get("APP-12", "500")).text, /over 20 MB/);
    assert.deepEqual(await readdir(dir), []);
  });

  it("are not offered without a files folder", async () => {
    const none = await rig();
    try {
      assert.equal((await none.rpc("tools/list"))["result"].tools.length, 3);
      assert.equal((await none.call("download_attachment", { ticket: "APP-12", attachment_id: "500" })).isError, true);
      assert.equal(none.jira.calls.length, 0);
    } finally { none.stop(); }
  });
});

describe("files folder", () => {
  it("accepts plain names only", () => {
    for (const good of ["a.txt", "Report (1).pdf", "été.png"]) assert.ok(plainName(good), good);
    for (const bad of ["", ".", "..", ".env", "a/b", "a\\b", "/etc/passwd", "C:x", "a:b", "a\0", "a\n", "x.", "x ", "NUL", "con.txt", "x".repeat(300)]) {
      assert.ok(!plainName(bad), JSON.stringify(bad));
    }
  });

  it("won't read through links of either kind", async () => {
    const inner = join(dir, "files");
    await mkdir(inner);
    await writeFile(join(dir, "secret"), "secret");
    await symlink(join(dir, "secret"), join(inner, "soft"));
    await link(join(dir, "secret"), join(inner, "hard"));
    await mkdir(join(inner, "folder"));
    await writeFile(join(inner, "ok"), "fine");
    await writeFile(join(dir, "plain"), "outside");
    const folder = await FilesFolder.open(inner);
    assert.equal((await folder.load("ok")).toString(), "fine");
    for (const name of ["soft", "hard", "folder", "../plain", join(dir, "plain"), "gone"]) await assert.rejects(() => folder.load(name), { name: "Refusal" }, name);
  });

  it("stops working if the folder is swapped for a link", async () => {
    const inner = join(dir, "files");
    await mkdir(inner);
    const folder = await FilesFolder.open(inner);
    await rm(inner, { recursive: true });
    await writeFile(join(dir, "x"), "secret");
    await symlink(dir, inner);
    await assert.rejects(() => folder.load("x"), { name: "Refusal" });
  });

  it("can't be the home folder or a whole disk", async () => {
    await assert.rejects(() => FilesFolder.open(homedir()));
    await assert.rejects(() => FilesFolder.open("/"));
    await assert.rejects(() => FilesFolder.open(join(dir, "nope")));
  });
});
