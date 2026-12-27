import type { Json } from "./jira.ts";

/** Turns Jira's document format into Markdown. Anything Markdown can't hold becomes a [bracketed note]. */
export function toMarkdown(doc: Json): string {
  return blocks(doc["content"]);
}

const kids = (n: Json): Json[] => (Array.isArray(n["content"]) ? (n["content"] as Json[]) : []);

function blocks(nodes: unknown, gap = "\n\n"): string {
  if (!Array.isArray(nodes)) return "";
  const out: string[] = [];
  let previous = "";
  for (const node of nodes as Json[]) {
    const text = block(node);
    if (text === "") continue;
    // Two lists in a row would otherwise merge into one.
    if (previous && previous === node["type"] && /List$/.test(previous)) out.push("<!-- -->");
    previous = String(node["type"]);
    out.push(text);
  }
  return out.join(gap);
}

const indent = (text: string, by: string) => text.replace(/\n(?=[^\n])/g, `\n${by}`);
const quoted = (text: string) => text.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");

function fence(text: string, language: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${/^[\w+#.-]*$/.test(language) ? language : ""}\n${text}\n${ticks}`;
}

function list(node: Json, bullet: (i: number) => string): string {
  return kids(node)
    .map((item, i) => {
      const mark = bullet(i);
      return mark + indent(blocks(kids(item), "\n\n"), " ".repeat(mark.length));
    })
    .join("\n");
}

function block(node: Json): string {
  const attrs: Json = node["attrs"] ?? {};
  switch (node["type"]) {
    case "paragraph":
      return startSafe(inline(kids(node)));
    case "heading":
      return `${"#".repeat(Math.min(6, Math.max(1, Number(attrs["level"]) || 1)))} ${inline(kids(node)).replace(/(?:\\| +)?\n/g, " ")}`;
    case "bulletList":
      return list(node, () => "- ");
    case "orderedList": {
      const first = Number(attrs["order"] ?? 1);
      return list(node, (i) => `${first + i}. `);
    }
    case "codeBlock":
      return fence(kids(node).map((t) => String(t["text"] ?? "")).join(""), String(attrs["language"] ?? ""));
    case "blockquote":
      return quoted(blocks(kids(node)));
    case "rule":
      return "---";
    case "table":
      return table(node);
    case "panel":
      return quoted(`[${attrs["panelType"] ?? "info"} panel]\n\n${blocks(kids(node))}`);
    case "expand":
    case "nestedExpand":
      return `[expandable section: ${escape(String(attrs["title"] ?? ""))}]\n\n${blocks(kids(node))}`;
    case "taskList":
    case "decisionList":
      return kids(node)
        .map((t) =>
          t["type"] === "taskList" ? `  ${indent(block(t), "  ")}` : `- [${t["attrs"]?.state === "DONE" ? "x" : " "}] ${inline(kids(t))}`,
        )
        .join("\n");
    case "mediaSingle":
    case "mediaGroup":
      return blocks(kids(node));
    case "media":
      return `[attached file or image${attrs["alt"] ? `: ${escape(String(attrs["alt"]))}` : ""}]`;
    case "blockCard":
    case "embedCard":
      return inline([node]);
    default:
      return kids(node).length > 0 ? blocks(kids(node)) || inline(kids(node)) : inline([node]);
  }
}

function table(node: Json): string {
  const rows = kids(node).map((row) =>
    kids(row).map((cell) => blocks(kids(cell), " ").replace(/(?:\\| +)?\n/g, " ").replace(/\|/g, "\\|").trim()),
  );
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
  return [line(rows[0]!), line(Array.from({ length: width }, () => "---")), ...rows.slice(1).map(line)].join("\n");
}

/** Escapes only what would otherwise be read back as formatting, so ordinary text stays readable. */
function escape(text: string, inLink = false): string {
  return text.replace(/[\\`*_~[\]<]/g, (c, i: number) => {
    const before = text[i - 1];
    const after = text[i + 1];
    const edge = before === undefined || after === undefined;
    const between = (kind: RegExp) => !edge && kind.test(before) && kind.test(after);
    const plain =
      c === "\\" ? after !== undefined && /[\p{L}\p{N} ]/u.test(after)
      : c === "_" ? between(/[\p{L}\p{N}]/u) || between(/ /)
      : c === "*" ? between(/ /)
      : c === "~" ? !edge && before !== "~" && after !== "~"
      : c === "<" ? !edge && !/^<(?:https?:|mailto:|!--)/i.test(text.slice(i, i + 8))
      : c === "[" ? !inLink
      : c === "]" ? !inLink && after !== undefined && after !== "("
      : false;
    return plain ? c : `\\${c}`;
  });
}

/** Stops plain text at the start of a line from reading as a heading, list, quote, rule or table. */
function startSafe(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      /^\s*(?:>|\||#{1,6}(?:\s|$)|[-+*](?:\s|$)|(?:-\s*){3,}$|:?-[-:|\s]*$)/.test(line)
        ? line.replace(/\S/, "\\$&")
        : line.replace(/^(\s*\d+)([.)](?:\s|$))/, "$1\\$2"),
    )
    .join("\n");
}

function inline(nodes: Json[]): string {
  const isBreak = (n: Json | undefined) => n?.["type"] === "hardBreak";
  const isGap = (n: Json | undefined) => isBreak(n) || (n?.["type"] === "text" && !/\S/.test(String(n["text"])));
  let out = "";
  for (let i = 0; i < nodes.length; ) {
    let end = i;
    while (end < nodes.length && isGap(nodes[end])) end++;
    const breaks = nodes.slice(i, end).filter(isBreak).length;
    if (breaks === 0) { out += inlineNode(nodes[i++]!); continue; }
    // One break is a new line. More look like a new paragraph, so they become one. At either end they show nothing.
    if (out.trim() !== "" && end < nodes.length) out = out.trimEnd() + (breaks === 1 ? "  \n" : "\n\n");
    i = end;
  }
  return out;
}

function inlineNode(node: Json): string {
  const attrs: Json = node["attrs"] ?? {};
  switch (node["type"]) {
    case "text":
      return marked(node);
    case "mention":
      return `[mention: ${escape(String(attrs["text"] ?? "someone").replace(/^@/, ""))}]`;
    case "emoji":
      return String(attrs["text"] ?? attrs["shortName"] ?? "");
    case "date": {
      const date = new Date(Number(attrs["timestamp"]));
      return Number.isNaN(date.getTime()) ? "[date]" : date.toISOString().slice(0, 10);
    }
    case "status":
      return `[status: ${escape(String(attrs["text"] ?? ""))}]`;
    case "inlineCard":
    case "blockCard":
    case "embedCard":
      return typeof attrs["url"] === "string" ? `<${attrs["url"].replace(/[<>\s]/g, encodeURIComponent)}>` : "[link]";
    default:
      return kids(node).length > 0 ? inline(kids(node)) : `[${String(node["type"]).replace(/[^\w ]/g, "")}]`;
  }
}

function marked(node: Json): string {
  const raw = String(node["text"] ?? "");
  const marks = (node["marks"] ?? []) as Json[];
  const has = (type: string) => marks.find((m) => m["type"] === type);
  let text: string;
  if (has("code")) {
    const ticks = "`".repeat(Math.max(0, ...[...raw.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
    const pad = /^`|`$|^ .* $/.test(raw) ? " " : "";
    text = `${ticks}${pad}${raw.replace(/\n/g, " ")}${pad}${ticks}`;
  } else {
    // Emphasis can't touch spaces in Markdown, so they move outside the marks.
    const [, before, core, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw)!;
    text = escape(core!, has("link") !== undefined);
    if (text) {
      if (has("strike")) text = `~~${text}~~`;
      if (has("em")) text = `*${text}*`;
      if (has("strong")) text = `**${text}**`;
    }
    text = before + text + after;
  }
  const href = has("link")?.["attrs"]?.href;
  if (typeof href !== "string") return text;
  const target = href.replace(/[<>\s\\]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
  return /[()]/.test(target) ? `[${text}](<${target}>)` : `[${text}](${target})`;
}
