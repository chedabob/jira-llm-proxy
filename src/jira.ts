import { JiraError } from "./errors.ts";

export type Mode = "read-only" | "read-write";
export type Json = Record<string, any>;

export interface JiraAccount {
  cloudId: string;
  email: string;
  token: string;
}

type Api = "api/3" | "agile/1.0" | "software/1.0";

const TIMEOUT_MS = 30_000;
export const JIRA_ORIGIN = "https://api.atlassian.com";

/**
 * The only code that holds the Jira token. It sends it to one fixed address, never follows
 * redirects, and in read-only mode cannot send anything but GET.
 */
export class JiraClient {
  readonly mode: Mode;
  readonly #base: string;
  readonly #auth: string;

  /** `origin` is replaced only by tests. No launch option or environment variable reaches it. */
  constructor(account: JiraAccount, mode: Mode, origin: string = JIRA_ORIGIN) {
    if (!/^[A-Za-z0-9-]+$/.test(account.cloudId)) throw new Error("Invalid cloud ID");
    this.mode = mode;
    this.#base = `${origin}/ex/jira/${account.cloudId}/rest`;
    this.#auth = `Basic ${Buffer.from(`${account.email}:${account.token}`).toString("base64")}`;
  }

  /** Path parts are always encoded, so a value can never reach another address. */
  async #send(
    method: "GET" | "POST" | "PUT",
    path: string[],
    options: { query?: Record<string, string>; json?: Json; form?: FormData; api?: Api } = {},
  ): Promise<Response> {
    if (this.mode !== "read-write" && method !== "GET") throw new Error("Write attempted in read-only mode");
    if (path.some((part) => part === "" || part === "." || part === "..")) throw new Error("Invalid path");
    const url = new URL(`${this.#base}/${options.api ?? "api/3"}/${path.map(encodeURIComponent).join("/")}`);
    for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v);

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          Authorization: this.#auth,
          Accept: "application/json",
          ...(options.json && { "Content-Type": "application/json" }),
          ...(options.form && { "X-Atlassian-Token": "no-check" }),
        },
        ...(options.json && { body: JSON.stringify(options.json) }),
        ...(options.form && { body: options.form }),
      });
    } catch {
      throw new JiraError(0, "Jira could not be reached");
    }
    if (res.ok) return res;

    // Jira explains rejected writes, which helps the agent correct them. Reads get only the status.
    const detail = method === "GET" ? "" : await res.text().then(explain, () => "");
    if (method === "GET") await res.body?.cancel().catch(() => {});
    const known: Record<number, string> = {
      401: "Jira rejected the API token; it may have expired",
      403: "Jira does not allow this account to do that",
      404: "Jira could not find it",
      429: "Jira is limiting requests; try again later",
    };
    throw new JiraError(res.status, (known[res.status] ?? `Jira answered with status ${res.status}`) + detail);
  }

  async #get(path: string[], query: Record<string, string> = {}, api: Api = "api/3"): Promise<Json> {
    const res = await this.#send("GET", path, { query, api });
    try {
      return (await res.json()) as Json;
    } catch {
      throw new JiraError(res.status, "Jira sent an unreadable answer");
    }
  }

  project(idOrKey: string): Promise<Json> {
    return this.#get(["project", idOrKey]);
  }

  projectStatuses(id: string): Promise<Json[]> {
    return this.#get(["project", id, "statuses"]) as Promise<unknown> as Promise<Json[]>;
  }

  issue(idOrKey: string, fields: string[], expand?: string): Promise<Json> {
    return this.#get(["issue", idOrKey], { fields: fields.join(","), ...(expand && { expand }) });
  }

  comments(issueId: string, startAt: number, maxResults: number): Promise<Json> {
    return this.#get(["issue", issueId, "comment"], {
      startAt: String(startAt),
      maxResults: String(maxResults),
      orderBy: "-created",
    });
  }

  comment(issueId: string, commentId: string): Promise<Json> {
    return this.#get(["issue", issueId, "comment", commentId]);
  }

  transitions(issueId: string): Promise<Json> {
    return this.#get(["issue", issueId, "transitions"], { expand: "transitions.fields" });
  }

  search(jql: string, fields: string[], maxResults: number, nextPageToken?: string): Promise<Json> {
    return this.#get(["search", "jql"], {
      jql,
      fields: fields.join(","),
      maxResults: String(maxResults),
      ...(nextPageToken && { nextPageToken }),
    });
  }

  async #pages(path: string[], query: Record<string, string>): Promise<Json[]> {
    const all: Json[] = [];
    for (let page = 0; page < 10; page++) {
      const found = await this.#get(path, { ...query, startAt: String(all.length), maxResults: "50" }, "agile/1.0");
      const values = (found["values"] ?? []) as Json[];
      all.push(...values);
      if (found["isLast"] !== false || values.length === 0) break;
    }
    return all;
  }

  /** Every board that mentions the Space. Some may belong to other Spaces. */
  boards(spaceId: string): Promise<Json[]> {
    return this.#pages(["board"], { projectKeyOrId: spaceId });
  }

  openSprints(boardId: string): Promise<Json[]> {
    return this.#pages(["board", boardId, "sprint"], { state: "active,future" });
  }

  versions(spaceId: string): Promise<Json[]> {
    return this.#get(["project", spaceId, "versions"]) as Promise<unknown> as Promise<Json[]>;
  }

  fields(): Promise<Json[]> {
    return this.#get(["field"]) as Promise<unknown> as Promise<Json[]>;
  }

  /** Looks for one ticket in a board's backlog or a sprint, bypassing the search index's delay. */
  async holds(list: { backlogOf: string } | { sprint: string }, issueId: string): Promise<boolean> {
    const path = "sprint" in list ? ["sprint", list.sprint, "issue"] : ["board", list.backlogOf, "backlog"];
    const found = await this.#get(path, { jql: `id = ${issueId}`, reconcileIssues: issueId, fields: "project" }, "software/1.0");
    return ((found["issues"] ?? []) as Json[]).some((i) => String(i["id"]) === issueId);
  }

  async moveToBoard(boardId: string, issueId: string): Promise<void> {
    await this.#write("POST", ["board", boardId, "issue"], { issues: [issueId] }, "agile/1.0");
  }

  async moveToSprint(sprintId: string, issueId: string): Promise<void> {
    await this.#write("POST", ["sprint", sprintId, "issue"], { issues: [issueId] }, "agile/1.0");
  }

  /** Takes a ticket out of every open sprint, or off a board that has none. */
  async moveToBacklog(boardId: string, issueId: string): Promise<void> {
    await this.#write("POST", ["backlog", boardId, "issue"], { issues: [issueId] }, "agile/1.0");
  }

  /** Returns the new ticket's ID. */
  async createTicket(spaceId: string, typeId: string, summary: string, description: Json): Promise<string | undefined> {
    return this.#write("POST", ["issue"], { fields: { project: { id: spaceId }, issuetype: { id: typeId }, summary, description } });
  }

  async setDescription(issueId: string, description: Json): Promise<void> {
    await this.#write("PUT", ["issue", issueId], { fields: { description } });
  }

  /** Returns the new comment's ID. */
  async addComment(issueId: string, body: Json): Promise<string | undefined> {
    return this.#write("POST", ["issue", issueId, "comment"], { body });
  }

  /** Adds and removes single versions, so the ticket's others are never rewritten. */
  async setFixVersions(issueId: string, add: string[], remove: string[]): Promise<void> {
    const fixVersions = [...add.map((id) => ({ add: { id } })), ...remove.map((id) => ({ remove: { id } }))];
    await this.#write("PUT", ["issue", issueId], { update: { fixVersions } });
  }

  async setComment(issueId: string, commentId: string, body: Json): Promise<void> {
    await this.#write("PUT", ["issue", issueId, "comment", commentId], { body });
  }

  async moveTicket(issueId: string, transitionId: string, resolutionId?: string): Promise<void> {
    await this.#write("POST", ["issue", issueId, "transitions"], {
      transition: { id: transitionId },
      ...(resolutionId && { fields: { resolution: { id: resolutionId } } }),
    });
  }

  /** Returns the new attachment's ID. */
  async addAttachment(issueId: string, name: string, data: Buffer): Promise<string | undefined> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(data)]), name);
    const res = await this.#send("POST", ["issue", issueId, "attachments"], { form });
    return newId(await res.text());
  }

  async #write(method: "POST" | "PUT", path: string[], json: Json, api: Api = "api/3"): Promise<string | undefined> {
    const res = await this.#send(method, path, { json, api });
    return newId(await res.text());
  }

  /** Downloads a file, giving up as soon as it passes `limit` bytes. Returns null if it did. */
  async attachment(id: string, limit: number): Promise<Buffer | null> {
    const res = await this.#send("GET", ["attachment", "content", id], { query: { redirect: "false" } });
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > limit) return null; // leaving the loop cancels the download
        chunks.push(chunk);
      }
    } catch {
      throw new JiraError(0, "The download was interrupted");
    }
    return Buffer.concat(chunks);
  }
}

/** The write has already succeeded, so an unreadable reply only costs the ID. */
function newId(text: string): string | undefined {
  try {
    const body = JSON.parse(text) as Json;
    const id = String((Array.isArray(body) ? body[0] : body)?.id);
    return /^[0-9]+$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

function explain(text: string): string {
  try {
    const body = JSON.parse(text) as Json;
    const parts = [...(body["errorMessages"] ?? []), ...Object.values(body["errors"] ?? {})];
    const said = parts.filter((p) => typeof p === "string").join("; ");
    return said ? `: ${said.slice(0, 300)}` : "";
  } catch {
    return "";
  }
}
