import type { Json } from "./jira.ts";
import type { Args } from "./params.ts";

/**
 * What the log says about each call, beyond its name and ticket. Names of states, sprints, releases and files are
 * shown. Titles, descriptions, comments and search words are not: only how long they were.
 */
const length = (text: unknown) => `${typeof text === "string" ? text.length : 0} characters`;
const list = (value: unknown) => (Array.isArray(value) ? value.join(" | ") : String(value));

function filters(args: Args): string {
  const shown = Object.entries(args).map(([name, value]) => {
    if (name === "page") return "next page";
    if (name === "text") return `text=(${(value as string[]).map((t) => t.length).join(" + ")} characters)`;
    return `${name}=${list(value)}`;
  });
  return shown.join(", ") || "no filters";
}

type Describe = (args: Args, result: Json | null) => string;

const DESCRIBE: Record<string, Describe> = {
  find_tickets: (a, r) => filters(a) + (r ? `: ${r["tickets"].length} found${r["next_page"] ? ", more available" : ""}` : ""),
  read_ticket: (a, r) => (r ? `${r["comments"].length} of ${r["comment_count"]} comments` : "") + (a["comment_page"] ? ` (page ${a["comment_page"]})` : ""),
  download_attachment: (a, r) => `attachment ${a["attachment_id"]}` + (r ? `, saved as ${r["saved_as"]}, ${r["bytes"]} bytes` : ""),
  create_ticket: (a) => `type ${a["type"]}, title ${length(a["title"])}, description ${length(a["markdown"])}`,
  set_description: (a, r) =>
    `${r ? `${length(r["previous_description"])} -> ` : ""}${length(a["markdown"])}${a["replace_special_content"] ? ", dropping special content" : ""}`,
  add_comment: (a, r) => length(a["markdown"]) + (r ? `, comment ${r["comment_id"] ?? "unknown"}` : ""),
  edit_comment: (a, r) => `comment ${a["comment_id"]}, ${r ? `${length(r["previous_text"])} -> ` : ""}${length(a["markdown"])}`,
  add_attachment: (a, r) => String(a["file"]) + (r ? `, ${r["bytes"]} bytes, attachment ${r["attachment_id"] ?? "unknown"}` : ""),
  change_state: (a, r) => (r ? `${r["was"]} -> ${r["state"]}` : `to ${a["state"]}`) + (a["resolution"] ? `, resolution ${a["resolution"]}` : ""),
  set_fix_versions: (a, r) =>
    r
      ? `${r["before"].join(", ") || "none"} -> ${r["after"].join(", ") || "none"}`
      : [a["add"] && `add ${list(a["add"])}`, a["remove"] && `remove ${list(a["remove"])}`].filter(Boolean).join(", "),
  move_to_board: (a, r) => (r ? `${r["was_in"] ? `${r["was_in"]} -> ` : ""}${r["sprint"]?.name ?? r["board"]}` : `to ${a["sprint"] ?? "the active sprint"}`),
  move_to_backlog: (_, r) => (r?.["was_in"] ? `${r["was_in"]} -> backlog` : ""),
};

export function audit(tool: string, args: Args | null, result: Json | null): string {
  if (!args) return "";
  const text = DESCRIBE[tool]?.(args, result) ?? "";
  return result?.["changed"] === false ? `${text} (no change)`.trim() : text;
}
