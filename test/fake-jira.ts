import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Json } from "../src/jira.ts";

/** Planted throughout the forbidden Space. It must never reach the agent. */
export const MARKER = "FORBIDDEN-MARKER-7f3a";
export const JIRA_TOKEN = "jira-secret-token-9c1e";
export const EMAIL = "me@example.test";

export const doc = (...content: Json[]): Json => ({ type: "doc", version: 1, content });
export const para = (text: string): Json => ({ type: "paragraph", content: [{ type: "text", text }] });
const user = (name: string): Json => ({
  accountId: `acct-${name.toLowerCase()}`, displayName: name, emailAddress: `${name.toLowerCase()}@private.test`,
});

const APP = { id: "10012", key: "APP", name: "App", projectTypeKey: "software" };
const HR = { id: "10099", key: "HR", name: `HR ${MARKER}`, projectTypeKey: "software" };
const STATUSES = [["1", "To Do"], ["3", "In Progress"], ["5", "In Review"], ["6", "Done"]].map(([id, name]) => ({ id, name }));

export interface FakeIssue { id: string; key: string; oldKeys: string[]; fields: Json; comments: Json[] }

function issue(project: Json, n: number, over: Json = {}): FakeIssue {
  const secret = project === HR ? ` ${MARKER}` : "";
  return {
    id: String((project === HR ? 90000 : 20000) + n),
    key: `${project["key"]}-${n}`,
    oldKeys: [],
    fields: {
      project, summary: `Ticket ${n}${secret}`, description: doc(para(`Details ${n}${secret}`)), status: STATUSES[0],
      issuetype: { id: "7", name: "Task" }, priority: { name: "High" }, resolution: null, labels: secret ? [MARKER] : ["web"],
      components: [], fixVersions: [], assignee: user("Sam"), reporter: user("Alex"), created: "2026-01-02T00:00:00.000+0000",
      updated: "2026-02-03T00:00:00.000+0000", duedate: null, subtasks: [], issuelinks: [], attachment: [],
      customfield_10016: 5, customfield_10020: MARKER, watches: { self: MARKER }, ...over,
    },
    comments: [{
      id: "1", author: user("Alex"), created: "x", updated: "x", body: doc(para(`Comment on ${n}${secret}`)), jsdPublic: true,
    }],
  };
}

export interface Call { method: string; path: string; query: URLSearchParams; body: any; auth: string | undefined }

const SPRINT_FIELD = "customfield_10030";

export class FakeJira {
  issues: FakeIssue[] = [];
  files: Record<string, Buffer> = { "500": Buffer.from("app file"), "900": Buffer.from(MARKER) };
  calls: Call[] = [];
  projectType = "software";
  /** Board 2 belongs to HR but also shows APP tickets. */
  boards: Json[] = [
    { id: 1, name: "APP board", type: "kanban", location: { projectId: 10012 } },
    { id: 2, name: `HR ${MARKER}`, type: "kanban", location: { projectId: 10099 } },
  ];
  /** null means the board has sprints turned off. Sprints are active or future, with an originBoardId. */
  sprints: Json[] | null = null;
  backlog = new Set(["20012", "20013"]);
  inSprint: Record<string, string> = {};
  ignoreMoves = false;
  unclearCreate = false;
  /** As with a token that has no board scopes. */
  noBoards = false;
  /** The last belongs to HR, as if Jira had answered for the wrong Space. */
  versions: Json[] = [
    { id: "301", name: "1.5.1", released: true, archived: false, releaseDate: "2026-01-05", projectId: 10012 },
    { id: "302", name: "1.5.2", released: false, archived: false, projectId: 10012 },
    { id: "300", name: "0.9", released: true, archived: true, projectId: 10012 },
    { id: "399", name: `HR ${MARKER}`, released: false, archived: false, projectId: 10099 },
  ];
  /** Makes search ignore the query and return everything, as if the query had been subverted. */
  leakSearch = false;
  redirectAll = false;
  strayRequests = 0;
  pageSize = 50;
  /** Runs before each call is answered, to change things mid-request. */
  before: (call: Call) => void = () => {};
  origin = "";
  readonly #server = createServer((req, res) => void this.#handle(req, res));

  constructor() {
    const brief = (i: FakeIssue) => ({ id: i.id, key: i.key, fields: { summary: i.fields["summary"], status: i.fields["status"] } });
    const hr = [1, 2, 7].map((n) => issue(HR, n, { attachment: [{ id: "900", filename: `${MARKER}.txt`, size: 9 }] }));
    const app2 = issue(APP, 2);
    const app12 = issue(APP, 12, {
      parent: brief(hr[0]!),
      subtasks: [brief(app2), brief(hr[1]!)],
      issuelinks: [
        { type: { outward: "blocks", inward: "is blocked by" }, outwardIssue: brief(hr[2]!) },
        { type: { outward: "blocks", inward: "is blocked by" }, inwardIssue: brief(app2) },
      ],
      attachment: [{ id: "500", filename: "../../notes 1.txt", mimeType: "text/plain", size: 8, author: user("Sam"), created: "x", content: "http://x" }],
    });
    // Was APP-30, now lives in HR. Jira still answers to the old key.
    const moved = issue(HR, 30, { attachment: [{ id: "900", filename: "m.txt", size: 9 }] });
    moved.oldKeys.push("APP-30");
    this.issues = [app2, app12, issue(APP, 13, { labels: ['we"ird\\'], summary: "Login page" }), ...hr, moved];
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.#server.listen(0, "127.0.0.1", r));
    this.origin = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }
  stop(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }
  get(key: string): FakeIssue {
    return this.issues.find((i) => i.key === key)!;
  }
  get writes(): Call[] {
    return this.calls.filter((c) => c.method !== "GET");
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url!, "http://fake");
    if (url.pathname === "/stolen") { this.strayRequests++; res.end("{}"); return; }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("latin1");
    let body: any = text;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* a file upload */ }
    const path = url.pathname.replace("/ex/jira/cloud-1/rest/api/3", "").replace("/ex/jira/cloud-1/rest", "");
    const call = { method: req.method!, path, query: url.searchParams, body, auth: req.headers.authorization };
    this.calls.push(call);
    this.before(call);
    const send = (status: number, value?: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(value === undefined ? undefined : JSON.stringify(value));
    };
    if (this.redirectAll) { res.writeHead(302, { Location: `${this.origin}/stolen` }); res.end(); return; }
    if (call.auth !== `Basic ${Buffer.from(`${EMAIL}:${JIRA_TOKEN}`).toString("base64")}`) return send(401);
    try {
      const answer = this.#answer(call, url);
      if (Buffer.isBuffer(answer)) { res.writeHead(200); res.end(answer); return; }
      return answer === undefined ? send(204) : send(200, answer);
    } catch (e) {
      return typeof e === "number" ? send(e, { errorMessages: ["fake error"], errors: {} }) : send(500, { errorMessages: [String(e)] });
    }
  }

  #answer({ method, path, query, body }: Call, _url: URL): unknown {
    const parts = path.split("/").slice(1).map(decodeURIComponent);
    const route = `${method} ${parts[0]}`;
    if (path.startsWith("/agile/1.0/") || path.startsWith("/software/1.0/")) {
      if (this.noBoards) throw 401;
      const [api, , kind, id, action] = parts;
      const move = () => { if (!this.ignoreMoves) for (const i of body.issues) { this.backlog.delete(i); if (kind === "sprint") this.inSprint[i] = id!; } return undefined; };
      if (api === "agile" && method === "GET" && kind === "board" && !id) return { values: this.boards, isLast: true };
      if (api === "agile" && method === "GET" && action === "sprint") { if (!this.sprints) throw 400; return { values: this.sprints, isLast: true }; }
      if (api === "software" && method === "GET" && action === "backlog") {
        const wanted = parseJql(query.get("jql")!);
        return { issues: this.issues.filter((i) => this.backlog.has(i.id) && wanted(i)).map((i) => this.#pick(i, query)) };
      }
      if (api === "software" && method === "GET" && kind === "sprint") {
        const wanted = parseJql(query.get("jql")!);
        return { issues: this.issues.filter((i) => this.inSprint[i.id] === id && wanted(i)).map((i) => this.#pick(i, query)) };
      }
      if (api === "agile" && method === "POST" && kind === "backlog" && action === "issue") {
        if (!this.ignoreMoves) for (const i of body.issues) { this.backlog.add(i); delete this.inSprint[i]; }
        return undefined;
      }
      if (api === "agile" && method === "POST" && action === "issue") return move();
      throw 404;
    }
    if (route === "GET field") return [{ id: "summary" }, { id: SPRINT_FIELD, name: "Sprint", schema: { custom: "com.pyxis.greenhopper.jira:gh-sprint" } }];
    if (route === "GET project") {
      const project = [APP, HR].find((p) => p.id === parts[1] || p.key === parts[1]);
      if (!project) throw 404;
      if (parts[2] === "versions") return this.versions;
      if (parts[2] === "statuses") return [{ id: "7", name: "Task", statuses: STATUSES }, { id: "8", name: "Bug", statuses: STATUSES }, { id: "9", name: "Subtask", subtask: true, statuses: STATUSES }];
      return { ...project, projectTypeKey: this.projectType };
    }
    if (route === "GET search") {
      const jql = query.get("jql")!;
      const start = Number(query.get("nextPageToken") ?? 0);
      const hits = this.leakSearch ? this.issues : this.issues.filter(parseJql(jql, this.inSprint));
      const size = Math.min(this.pageSize, Number(query.get("maxResults")));
      const page = hits.slice(start, start + size);
      const more = hits.length > start + size;
      return { issues: page.map((i) => this.#pick(i, query)), isLast: !more, ...(more && { nextPageToken: String(start + size) }) };
    }
    if (route === "GET attachment" && parts[1] === "content") {
      if (query.get("redirect") !== "false") throw 303;
      return this.files[parts[2]!] ?? (() => { throw 404; })();
    }
    if (parts[0] !== "issue") throw 404;
    if (method === "POST" && parts.length === 1) {
      const made = issue([APP, HR].find((p) => p.id === body.fields.project.id)!, 50, { summary: body.fields.summary, description: body.fields.description });
      this.issues.push(made);
      return this.unclearCreate ? {} : { id: made.id, key: made.key, self: "x" };
    }
    const found = this.issues.find((i) => [i.id, i.key, ...i.oldKeys].includes(parts[1]!));
    if (!found) throw 404;
    const action = `${method} ${parts[2] ?? ""}`;
    if (action === "GET ") return this.#pick(found, query);
    if (parts[2] === "comment" && parts[3]) {
      const comment = found.comments.find((c) => c["id"] === parts[3]);
      if (!comment) throw 404;
      if (method === "PUT") comment["body"] = body.body;
      return comment;
    }
    if (action === "GET comment") return { comments: found.comments, total: found.comments.length };
    if (action === "GET transitions") {
      return { transitions: this.transitions };
    }
    if (action === "PUT " && body.update) {
      for (const op of body.update.fixVersions) {
        const id = (op.add ?? op.remove).id;
        found.fields["fixVersions"] = found.fields["fixVersions"].filter((v: Json) => v["id"] !== id);
        if (op.add) found.fields["fixVersions"].push(this.versions.find((v) => v["id"] === id));
      }
      return undefined;
    }
    if (action === "PUT ") { Object.assign(found.fields, body.fields); return undefined; }
    if (action === "POST comment") {
      const made = { id: String(76 + found.comments.length), author: user("Me"), created: "y", updated: "y", body: body.body };
      found.comments.push(made);
      return made;
    }
    if (action === "POST transitions") {
      const move = this.transitions.find((t) => t["id"] === body.transition.id);
      if (!move) throw 400;
      found.fields["status"] = move["to"];
      return undefined;
    }
    if (action === "POST attachments") return [{ id: "501", filename: "up.txt" }];
    throw 405;
  }

  transitions: Json[] = [
    { id: "11", name: "Start", to: STATUSES[1], fields: {} },
    { id: "21", name: "Send to review", to: STATUSES[2], fields: {} },
    {
      id: "31", name: "Finish", to: STATUSES[3],
      fields: { resolution: { name: "Resolution", required: true, hasDefaultValue: false, allowedValues: [{ id: "100", name: "Fixed" }, { id: "101", name: "Won't Do" }] } },
    },
  ];

  #pick(i: FakeIssue, query: URLSearchParams): Json {
    const wanted = (query.get("fields") ?? "").split(",");
    const sprint = this.inSprint[i.id];
    const raw = this.sprints?.find((s) => String(s["id"]) === sprint);
    const sprints = [{ id: 1, name: "Old", state: "closed", boardId: 1 }, ...(raw ? [{ ...raw, boardId: raw["originBoardId"] }] : [])];
    return {
      id: i.id, key: i.key, self: "x",
      fields: {
        ...Object.fromEntries(wanted.filter((f) => f in i.fields).map((f) => [f, i.fields[f]])),
        ...(wanted.includes(SPRINT_FIELD) && { [SPRINT_FIELD]: sprint ? sprints : null }),
      },
      ...(query.get("expand") === "names" && { names: { customfield_10016: "Story points" } }),
    };
  }
}

/** A small JQL reader with real precedence, so a successful injection really does change the results. */
export function parseJql(jql: string, inSprint: Record<string, string> = {}): (i: FakeIssue) => boolean {
  const tokens = [...jql.matchAll(/\s*(?:"((?:\\.|[^"\\])*)"|(>=|!=|[()=,~])|([^\s()=,~">!]+)|(\S))/gy)].map((m) => {
    if (m[4]) throw 400;
    return m[1] !== undefined ? { q: m[1].replace(/\\(.)/g, "$1") } : { w: (m[2] ?? m[3])! };
  }) as { q?: string; w?: string }[];
  let at = 0;
  const word = () => tokens[at]?.w?.toUpperCase();
  const eat = (w: string) => { if (word() !== w) throw 400; at++; };
  const value = () => { const t = tokens[at++]; if (!t || (t.w && /^[()=,~]$/.test(t.w))) throw 400; return t.q ?? t.w!; };
  type Test = (i: FakeIssue) => boolean;
  const or = (): Test => { let l = and(); while (word() === "OR") { at++; const a = l, b = and(); l = (i) => a(i) || b(i); } return l; };
  const and = (): Test => { let l = term(); while (word() === "AND") { at++; const a = l, b = term(); l = (i) => a(i) && b(i); } return l; };
  const term = (): Test => {
    if (word() === "(") { at++; const t = or(); eat(")"); return t; }
    const field = value().toLowerCase();
    const read = (i: FakeIssue): string[] => {
      const f = i.fields;
      switch (field) {
        case "project": return [f["project"].id, f["project"].key];
        case "id": return [i.id];
        case "status": return [f["status"].id];
        case "issuetype": return [f["issuetype"].id];
        case "assignee": return [f["assignee"].accountId];
        case "labels": return f["labels"];
        case "text": return [`${f["summary"]} ${JSON.stringify(f["description"])}`.toLowerCase()];
        case "sprint": return inSprint[i.id] ? [inSprint[i.id]!] : [];
        case "fixversion": return f["fixVersions"].map((v: Json) => v["id"]);
        case "statuscategory": return [f["status"].name === "Done" ? "Done" : "Open"];
        case "updated": return [f["updated"]];
        default: throw 400;
      }
    };
    const op = word();
    at++;
    if (op === "=") { let v = value(); if (word() === "(") { at++; eat(")"); v = "acct-sam"; } return (i) => read(i).includes(v); }
    if (op === "~") { const words = value().toLowerCase().split(" "); return (i) => words.every((w) => read(i)[0]!.includes(w)); }
    if (op === ">=") { const v = value(); return (i) => read(i)[0]! >= v; }
    if (op === "!=") { const v = value(); return (i) => !read(i).includes(v); }
    if (op === "IS") { eat("EMPTY"); return field === "sprint" || field === "fixversion" ? (i) => read(i).length === 0 : (i) => !i.fields["assignee"]; }
    if (op === "NOT") eat("IN");
    if (op === "IN" || op === "NOT") {
      eat("(");
      const all = [value()];
      while (word() === ",") { at++; all.push(value()); }
      eat(")");
      if (op === "NOT") return (i) => read(i).length > 0 && !read(i).some((r) => all.includes(r)); // like Jira, skips empty fields
      return (i) => read(i).some((r) => all.includes(r));
    }
    throw 400;
  };
  const test = or();
  if (word() === "ORDER") { at = tokens.length; }
  if (at !== tokens.length) throw 400;
  return test;
}
