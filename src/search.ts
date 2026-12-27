import { randomUUID } from "node:crypto";
import { BoundaryError, Refusal } from "./errors.ts";
import type { JiraClient, Json } from "./jira.ts";
import type { Args, Params } from "./params.ts";
import type { Named, Space } from "./space.ts";
import { openSprints, placement, showPlacement, type Sprint } from "./sprints.ts";
import { allReleases, findRelease, type Release } from "./releases.ts";
import { fixVersions, person } from "./shape.ts";

const SORTS = {
  updated: "updated DESC",
  created: "created DESC",
  priority: "priority DESC, updated DESC",
  oldest: "created ASC",
} as const;

export const SEARCH_PARAMS: Params = {
  status: { kind: "strings", max: 100, description: "Status names from get_space. Any of these." },
  type: { kind: "strings", max: 100, description: "Ticket type names from get_space. Any of these." },
  assignee: {
    kind: "strings",
    max: 128,
    description: '"me", "nobody", or an account_id from a ticket. Any of these.',
  },
  label: { kind: "strings", max: 255, description: "Labels, exactly as written. Any of these." },
  text: {
    kind: "strings",
    max: 200,
    description: "Words to find in the summary, description or comments. Several values mean any of them.",
  },
  sprint: {
    kind: "strings",
    max: 255,
    description: '"active" for what is on the board now, "backlog" for unfinished tickets in no open sprint, "none" for all tickets in no open sprint, or a sprint name from get_space. Any of these.',
  },
  fix_version: { kind: "strings", max: 255, description: 'Release names from get_space, or "none" for tickets without one. Any of these.' },
  updated_since: { kind: "string", max: 10, description: "Only tickets changed on or after this date, as YYYY-MM-DD." },
  sort: { kind: "choice", options: Object.keys(SORTS), description: 'Order of results. "updated" (newest first) by default.' },
  limit: { kind: "integer", min: 1, max: 50, description: "Most tickets to return at once. 20 by default." },
  page: { kind: "string", max: 36, description: "next_page from an earlier result. Send it on its own." },
};

/** Writes a value as a quoted JQL string. */
export function quote(value: string): string {
  if (/[\p{Cc}\p{Cs}]/u.test(value)) throw new Refusal("Filters can't contain control characters");
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

/** Jira's text search has its own operators inside the quotes. Only plain words get through. */
export function plainWords(text: string): string {
  const words = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}_.@']+/gu, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(words)) throw new Refusal("text has nothing to search for");
  return words;
}

function idsFor(kind: string, names: string[], known: Named[]): string {
  const ids = names.flatMap((name) => {
    const match = known.find((k) => k.name.toLowerCase() === name.toLowerCase());
    if (!match) throw new Refusal(`unknown ${kind}; this Space has: ${known.map((k) => k.name).join(", ")}`, `unknown ${kind}`);
    return match.ids;
  });
  return ids.join(", ");
}

function assignees(values: string[], q: typeof quote): string {
  const clauses = values.map((v) => {
    if (v === "me") return "assignee = currentUser()";
    if (v === "nobody") return "assignee is EMPTY";
    if (!/^[A-Za-z0-9:_-]{8,128}$/.test(v)) throw new Refusal('assignee must be "me", "nobody" or an account_id');
    return `assignee = ${q(v)}`;
  });
  return clauses.join(" OR ");
}

/** Only sprint IDs reach the query, never names. */
function inSprints(values: string[], open: Sprint[]): string {
  const clauses = values.map((value) => {
    const v = value.toLowerCase();
    const all = open.map((s) => s.id).join(", ");
    const outside = `(sprint is EMPTY${all && ` OR sprint not in (${all})`})`;
    if (v === "none") return outside;
    if (v === "backlog") return `(statusCategory != Done AND ${outside})`;
    const ids = open.filter((s) => (v === "active" ? s.state === "active" : s.name.toLowerCase() === v)).map((s) => s.id);
    if (ids.length === 0) {
      const names = open.map((s) => `${s.name} (${s.state})`).join(", ") || "none";
      throw new Refusal(v === "active" ? "There is no active sprint" : `unknown sprint; open sprints: ${names}`, "unknown sprint");
    }
    return `sprint in (${ids.join(", ")})`;
  });
  return clauses.join(" OR ");
}

/** Only release IDs reach the query, never names. */
function inReleases(values: string[], releases: Release[]): string {
  const named = values.filter((v) => v.toLowerCase() !== "none").map((v) => findRelease(releases, v).id);
  const clauses = [...(named.length < values.length ? ["fixVersion is EMPTY"] : []), ...(named.length > 0 ? [`fixVersion in (${named.join(", ")})`] : [])];
  return clauses.join(" OR ");
}

function realDate(value: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Refusal("updated_since must be a real date, as YYYY-MM-DD");
  }
  return value;
}

/** Builds the whole query. `q` is replaced only by the test that proves the result check stands alone. */
export function buildJql(space: Pick<Space, "id" | "statuses" | "types">, args: Args, q: typeof quote = quote, open: Sprint[] = [], releases: Release[] = []): string {
  const list = (name: string) => args[name] as string[] | undefined;
  const where = [`project = ${space.id}`];
  const status = list("status");
  const type = list("type");
  const assignee = list("assignee");
  const label = list("label");
  const text = list("text");
  if (status) where.push(`status in (${idsFor("status", status, space.statuses)})`);
  if (type) where.push(`issuetype in (${idsFor("type", type, space.types)})`);
  if (assignee) where.push(`(${assignees(assignee, q)})`);
  if (label) where.push(`labels in (${label.map(q).join(", ")})`);
  if (text) where.push(`(${text.map((t) => `text ~ ${q(q === quote ? plainWords(t) : t)}`).join(" OR ")})`);
  const sprint = list("sprint");
  if (sprint) where.push(`(${inSprints(sprint, open)})`);
  const release = list("fix_version");
  if (release) where.push(`(${inReleases(release, releases)})`);
  if (args["updated_since"]) where.push(`updated >= "${realDate(args["updated_since"] as string)}"`);
  const sort = (args["sort"] as keyof typeof SORTS | undefined) ?? "updated";
  return `${where.join(" AND ")} ORDER BY ${SORTS[sort]}`;
}

const FIELDS = ["project", "summary", "status", "issuetype", "priority", "assignee", "labels", "fixVersions", "created", "updated"];
const DEFAULT_LIMIT = 20;
const MAX_REMEMBERED = 200;

export class Search {
  readonly #jira: JiraClient;
  readonly #space: Space;
  readonly #quote: typeof quote;
  /** Jira's page tokens stay here. The agent gets a random name for each. */
  readonly #pages = new Map<string, { jql: string; limit: number; token: string }>();

  constructor(jira: JiraClient, space: Space, q: typeof quote = quote) {
    this.#jira = jira;
    this.#space = space;
    this.#quote = q;
  }

  async find(args: Args): Promise<Json> {
    const { sprintField, sprintFields } = this.#space;
    let query: { jql: string; limit: number; token?: string };
    if (args["page"] !== undefined) {
      if (Object.keys(args).length > 1) throw new Refusal("page must be sent on its own");
      const saved = this.#pages.get(args["page"] as string);
      if (!saved) throw new Refusal("unknown page; run the search again");
      query = saved;
    } else {
      let open: Sprint[] = [];
      if (args["sprint"]) {
        const byBoard = await Promise.all((await this.#space.boards()).map((b) => openSprints(this.#jira, b)));
        if (!sprintField || byBoard.every((s) => s === null)) throw new Refusal("This Space doesn't use sprints");
        open = byBoard.flatMap((s) => s ?? []);
      }
      const releases = args["fix_version"] ? await allReleases(this.#jira, this.#space) : [];
      query = { jql: buildJql(this.#space, args, this.#quote, open, releases), limit: (args["limit"] as number | undefined) ?? DEFAULT_LIMIT };
    }

    const found = await this.#jira.search(query.jql, [...FIELDS, ...sprintFields], query.limit, query.token);
    const issues = (found["issues"] ?? []) as Json[];
    if (!issues.every((issue) => this.#space.owns(issue))) {
      throw new BoundaryError("search returned a ticket outside the Space; page withheld");
    }

    const anySprint = sprintField && issues.some((i) => i["fields"]?.[sprintField]);
    const boards = anySprint ? await this.#space.boardsIfAllowed() : [];
    let nextPage: string | undefined;
    if (typeof found["nextPageToken"] === "string" && found["isLast"] !== true) {
      nextPage = randomUUID();
      this.#pages.set(nextPage, { jql: query.jql, limit: query.limit, token: found["nextPageToken"] });
      if (this.#pages.size > MAX_REMEMBERED) this.#pages.delete(this.#pages.keys().next().value!);
    }
    return {
      tickets: issues.map(({ key, fields: f }) => ({
        key,
        summary: f.summary,
        status: f.status?.name,
        type: f.issuetype?.name,
        priority: f.priority?.name,
        ...(sprintField && boards && { sprint: showPlacement(placement(this.#space, f, boards))?.["name"] ?? null }),
        assignee: person(f.assignee),
        labels: f.labels,
        fix_versions: fixVersions(f),
        created: f.created,
        updated: f.updated,
      })),
      ...(nextPage && { next_page: nextPage }),
    };
  }
}
