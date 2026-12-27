import { JiraError, Refusal } from "./errors.ts";
import type { JiraClient, Json } from "./jira.ts";

export const TICKET_REF = /^(?:[A-Za-z][A-Za-z0-9_]{0,30}-[0-9]{1,12}|[0-9]{1,18})$/;

/** Boards need scopes beyond read:jira-work, so a token that works for tickets may not work for them. */
export const NO_BOARDS = "This Jira token can't use boards or sprints";

export interface Named {
  name: string;
  ids: string[];
}

export interface Board {
  id: string;
  name: string;
  type: string;
}

export interface Ticket {
  /** Numeric issue ID. Every later call uses this, never the key the agent sent. */
  id: string;
  key: string;
  fields: Json;
  /** Field names, when asked for with expand. */
  names: Json;
}

function collect(items: Json[]): Named[] {
  const byName = new Map<string, Named>();
  for (const { id, name } of items) {
    if (!/^[0-9]+$/.test(String(id)) || typeof name !== "string") continue;
    const entry = byName.get(name.toLowerCase()) ?? { name, ids: [] };
    if (!entry.ids.includes(String(id))) entry.ids.push(String(id));
    byName.set(name.toLowerCase(), entry);
  }
  return [...byName.values()];
}

/** Check 4: the one Space this proxy may touch, always confirmed from Jira's own answer. */
export class Space {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly serviceDesk: boolean;
  readonly types: Named[];
  /** Types a new ticket can have. Subtasks are left out, because they need a parent. */
  readonly newTicketTypes: Named[];
  readonly statuses: Named[];
  /** Ticket types that share the same statuses are listed together. */
  readonly workflows: { ticket_types: string[]; statuses: string[] }[];
  /** The ID of Jira's sprint field, which differs from site to site. */
  readonly sprintField: string | null;
  readonly #jira: JiraClient;

  private constructor(jira: JiraClient, project: Json, types: Json[], fields: Json[]) {
    this.#jira = jira;
    this.id = String(project["id"]);
    this.key = String(project["key"]);
    this.name = String(project["name"]);
    this.serviceDesk = project["projectTypeKey"] === "service_desk";
    const sprint = fields.find((f) => f["schema"]?.custom === "com.pyxis.greenhopper.jira:gh-sprint")?.["id"];
    this.sprintField = typeof sprint === "string" && /^customfield_[0-9]+$/.test(sprint) ? sprint : null;
    this.types = collect(types);
    this.newTicketTypes = collect(types.filter((t) => t["subtask"] !== true));
    this.statuses = collect(types.flatMap((t) => (t["statuses"] ?? []) as Json[]));
    const byStatuses = new Map<string, { ticket_types: string[]; statuses: string[] }>();
    for (const t of types) {
      const statuses = ((t["statuses"] ?? []) as Json[]).map((s) => String(s["name"]));
      const group = JSON.stringify([...statuses].sort());
      const entry = byStatuses.get(group) ?? { ticket_types: [], statuses };
      entry.ticket_types.push(String(t["name"]));
      byStatuses.set(group, entry);
    }
    this.workflows = [...byStatuses.values()];
  }

  static async load(jira: JiraClient, idOrKey: string): Promise<Space> {
    const project = await jira.project(idOrKey);
    const id = String(project["id"]);
    if (!/^[0-9]+$/.test(id)) throw new Error("Jira returned no Space ID");
    if (/^[0-9]+$/.test(idOrKey) && id !== idOrKey) throw new Error("Jira returned a different Space");
    const [types, fields] = await Promise.all([jira.projectStatuses(id), jira.fields()]);
    return new Space(jira, project, types, fields);
  }

  owns(issue: Json | undefined): boolean {
    const id = issue?.["fields"]?.project?.id;
    return (typeof id === "string" || typeof id === "number") && String(id) === this.id;
  }

  /** The sprint field, to ask for alongside others. */
  get sprintFields(): string[] {
    return this.sprintField ? [this.sprintField] : [];
  }

  /** Boards Jira says live in this Space. Others can show its tickets too, and are ignored. */
  async boards(): Promise<Board[]> {
    const all = await this.#jira.boards(this.id).catch((e: unknown) => {
      if (e instanceof JiraError && (e.status === 401 || e.status === 403)) throw new Refusal(NO_BOARDS);
      throw e;
    });
    return all
      .filter((b) => String(b["location"]?.projectId) === this.id && /^[0-9]+$/.test(String(b["id"])))
      .map((b) => ({ id: String(b["id"]), name: String(b["name"]), type: String(b["type"]) }));
  }

  /** For reads, which are still useful without boards. Returns null if the token can't see them. */
  async boardsIfAllowed(): Promise<Board[] | null> {
    try {
      return await this.boards();
    } catch (e) {
      if (e instanceof Refusal) return null;
      throw e;
    }
  }

  /**
   * Finds a ticket, or refuses. A ticket elsewhere and one that doesn't exist get the same reply,
   * so the agent can't tell them apart. The log can.
   */
  async ticket(ref: string, fields: string[] = [], expand?: string): Promise<Ticket> {
    const notFound = (reason: string) => new Refusal("Ticket not found in this Space", reason);
    let issue: Json;
    try {
      issue = await this.#jira.issue(ref.toUpperCase(), ["project", ...fields], expand);
    } catch (e) {
      if (e instanceof JiraError && (e.status === 404 || e.status === 403)) throw notFound("ticket not found");
      throw e;
    }
    if (!this.owns(issue)) throw notFound("ticket is outside the Space");
    const id = String(issue["id"]);
    if (!/^[0-9]+$/.test(id)) throw notFound("Jira returned no ticket ID");
    return { id, key: String(issue["key"]), fields: issue["fields"] as Json, names: (issue["names"] ?? {}) as Json };
  }

  /** Of these related tickets, the IDs Jira confirms are in this Space. */
  async confirm(related: { id: string; key: string }[]): Promise<Set<string>> {
    const candidates = related.filter((r) => /^[0-9]+$/.test(r.id) && r.key.startsWith(`${this.key}-`));
    const ids = [...new Set(candidates.map((r) => r.id))].slice(0, 100);
    if (ids.length === 0) return new Set();
    const found = await this.#jira.search(`project = ${this.id} AND id in (${ids.join(", ")})`, ["project"], 100);
    const issues = (found["issues"] ?? []) as Json[];
    return new Set(issues.filter((i) => this.owns(i)).map((i) => String(i["id"])));
  }
}
