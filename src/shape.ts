import { toMarkdown } from "./adf-to-markdown.ts";
import type { Json } from "./jira.ts";

/** Check 5: responses are built field by field. Anything not named here never reaches the agent. */

export function person(user: Json | null | undefined): Json | null {
  return user ? { name: user["displayName"], account_id: user["accountId"] } : null;
}

export function fixVersions(fields: Json): string[] {
  return ((fields["fixVersions"] ?? []) as Json[]).map((v) => String(v["name"]));
}

export const TICKET_FIELDS = [
  "summary", "description", "status", "issuetype", "priority", "resolution", "labels", "components", "fixVersions",
  "assignee", "reporter", "created", "updated", "duedate", "parent", "subtasks", "issuelinks", "attachment",
];

interface Related {
  id: string;
  key: string;
  relation: string;
  summary: unknown;
  status: unknown;
}

export function related(fields: Json): Related[] {
  const one = (relation: string, issue: Json | undefined): Related[] =>
    issue
      ? [{
          id: String(issue["id"]),
          key: String(issue["key"]),
          relation,
          summary: issue["fields"]?.summary,
          status: issue["fields"]?.status?.name,
        }]
      : [];
  return [
    ...one("parent", fields["parent"]),
    ...((fields["subtasks"] ?? []) as Json[]).flatMap((s) => one("subtask", s)),
    ...((fields["issuelinks"] ?? []) as Json[]).flatMap((link) => [
      ...one(String(link["type"]?.outward ?? "linked to"), link["outwardIssue"]),
      ...one(String(link["type"]?.inward ?? "linked to"), link["inwardIssue"]),
    ]),
  ];
}

export function attachments(fields: Json): Json[] {
  return ((fields["attachment"] ?? []) as Json[]).map((a) => ({
    id: String(a["id"]),
    file: a["filename"],
    type: a["mimeType"],
    bytes: a["size"],
    added_by: person(a["author"]),
    created: a["created"],
  }));
}

/** A custom field named with --allow-field. Unfamiliar shapes are cut down, not passed on. */
export function customValue(value: unknown): unknown {
  if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
  if (Array.isArray(value)) return value.map(customValue);
  if (typeof value !== "object") return null;
  const v = value as Json;
  if (v["type"] === "doc") return toMarkdown(v);
  if (v["accountId"]) return person(v);
  const shown = v["value"] ?? v["name"];
  if (typeof shown !== "string") return null;
  return v["child"] ? [shown, customValue(v["child"])] : shown;
}

export function ticket(
  key: string,
  f: Json,
  names: Json,
  allowed: string[],
  inSpace: Set<string>,
): Json {
  return {
    key,
    summary: f["summary"],
    type: f["issuetype"]?.name,
    status: f["status"]?.name,
    priority: f["priority"]?.name,
    resolution: f["resolution"]?.name ?? null,
    labels: f["labels"] ?? [],
    components: ((f["components"] ?? []) as Json[]).map((c) => c["name"]),
    fix_versions: fixVersions(f),
    assignee: person(f["assignee"]),
    reporter: person(f["reporter"]),
    created: f["created"],
    updated: f["updated"],
    due: f["duedate"] ?? null,
    description: f["description"] ? toMarkdown(f["description"]) : "",
    ...(allowed.length > 0 && {
      custom_fields: Object.fromEntries(allowed.map((id) => [String(names[id] ?? id), customValue(f[id])])),
    }),
    related: related(f)
      .filter((r) => inSpace.has(r.id))
      .map(({ key, relation, summary, status }) => ({ relation, key, summary, status })),
    attachments: attachments(f),
  };
}

export function comment(c: Json): Json {
  return {
    id: String(c["id"]),
    author: person(c["author"]),
    created: c["created"],
    ...(c["updated"] !== c["created"] && { edited: c["updated"] }),
    ...(c["visibility"] && { restricted: true }),
    text: c["body"] ? toMarkdown(c["body"]) : "",
  };
}
