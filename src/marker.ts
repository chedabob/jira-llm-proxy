import type { Json } from "./jira.ts";

export const MARKER = "🤖";

function openingText(node: Json | undefined): string | null {
  if (!node) return null;
  if (node["type"] === "text") return String(node["text"]);
  return openingText((node["content"] as Json[] | undefined)?.[0]);
}

/** Starts a document with 🤖, once, so people can tell who wrote it. */
export function mark(doc: Json): Json {
  const content = doc["content"] as Json[];
  const first = content[0];
  if (openingText(first)?.trimStart().startsWith(MARKER)) return doc;
  if (first?.["type"] === "paragraph") {
    const lead = { type: "text", text: `${MARKER} ` };
    return { ...doc, content: [{ ...first, content: [lead, ...(first["content"] as Json[])] }, ...content.slice(1)] };
  }
  return { ...doc, content: [{ type: "paragraph", content: [{ type: "text", text: MARKER }] }, ...content] };
}

const KEPT_NODES = new Set([
  "doc", "paragraph", "text", "hardBreak", "heading", "bulletList", "orderedList", "listItem", "codeBlock", "blockquote",
  "rule", "table", "tableRow", "tableHeader", "tableCell", "inlineCard", "emoji",
]);
const KEPT_MARKS = new Set(["strong", "em", "strike", "code", "link"]);
const NAMES: Record<string, string> = {
  mediaSingle: "embedded images", mediaGroup: "embedded files", media: "embedded images", mention: "mentions", panel: "panels",
  expand: "expandable sections", taskList: "task lists", decisionList: "decisions", status: "status labels", date: "dates",
  textColor: "coloured text", underline: "underlining", subsup: "superscript or subscript", backgroundColor: "highlighting",
};

/** What a description holds that would be lost if it were rewritten from Markdown. */
export function specialContent(doc: Json | null | undefined): string[] {
  const found = new Set<string>();
  const note = (type: unknown) => found.add(NAMES[String(type)] ?? `"${String(type).replace(/[^\w ]/g, "").slice(0, 40)}" content`);
  const visit = (node: Json) => {
    if (!KEPT_NODES.has(node["type"])) { note(node["type"]); return; }
    for (const m of (node["marks"] ?? []) as Json[]) if (!KEPT_MARKS.has(m["type"])) note(m["type"]);
    const { colspan = 1, rowspan = 1 } = (node["attrs"] ?? {}) as Json;
    if (colspan > 1 || rowspan > 1) found.add("merged table cells");
    ((node["content"] ?? []) as Json[]).forEach(visit);
  };
  if (doc) visit(doc);
  return [...found];
}
