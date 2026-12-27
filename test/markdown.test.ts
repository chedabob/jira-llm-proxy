import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { toMarkdown } from "../src/adf-to-markdown.ts";
import type { Json } from "../src/jira.ts";
import { mark, specialContent } from "../src/marker.ts";
import { toAdf } from "../src/markdown-to-adf.ts";

const BLOCKS_IN: Record<string, string[]> = {
  doc: ["paragraph", "heading", "bulletList", "orderedList", "codeBlock", "blockquote", "rule", "table"],
  blockquote: ["paragraph", "bulletList", "orderedList", "codeBlock"],
  listItem: ["paragraph", "bulletList", "orderedList", "codeBlock"],
  bulletList: ["listItem"], orderedList: ["listItem"], table: ["tableRow"], tableRow: ["tableHeader", "tableCell"],
  tableHeader: ["paragraph"], tableCell: ["paragraph"], paragraph: ["text", "hardBreak"], heading: ["text", "hardBreak"], codeBlock: ["text"],
  text: [], hardBreak: [], rule: [],
};

/** Checks a document against what Jira accepts. */
export function assertValid(node: Json): void {
  const kids = (node["content"] ?? []) as Json[];
  const allowed = BLOCKS_IN[node["type"]];
  assert.ok(allowed, `unexpected ${node["type"]}`);
  if (node["type"] === "listItem") assert.ok(["paragraph", "codeBlock"].includes(kids[0]?.["type"]));
  if (["listItem", "blockquote", "bulletList", "orderedList", "table"].includes(node["type"])) assert.ok(kids.length > 0);
  if (node["type"] === "text") {
    assert.ok(typeof node["text"] === "string" && node["text"].length > 0);
    const marks = ((node["marks"] ?? []) as Json[]).map((m) => m["type"]);
    assert.equal(new Set(marks).size, marks.length);
    if (marks.includes("code")) assert.ok(marks.every((m) => m === "code" || m === "link"));
    for (const m of (node["marks"] ?? []) as Json[]) if (m["type"] === "link") assert.match(m["attrs"].href, /^(https?|mailto):/i);
  }
  for (const k of kids) { assert.ok(allowed.includes(k["type"]), `${k["type"]} in ${node["type"]}`); assertValid(k); }
}

const piece = fc.constantFrom(
  "# ", "- ", "1. ", "> ", "```", "~~~", "---", "| a | b |", "|---|---|", "**", "*", "_", "~~", "`", "[", "](", ")", "https://x.test/a_b",
  "<https://x.test>", "javascript:x", "\\", "\n", "\n\n", "  ", "    ", "word", "🤖", "<!-- -->", "3) ", "!", "\t", "é", "\u0000", "+ ", "***",
);
const messy = fc.array(fc.oneof(piece, fc.string({ unit: "binary", maxLength: 8 })), { maxLength: 40 }).map((p) => p.join(""));

/** Joins neighbouring text with the same marks, and ignores mark order, so equal documents compare equal. */
function tidy(node: Json): Json {
  const out: Json[] = [];
  for (const k of ((node["content"] ?? []) as Json[]).map(tidy)) {
    const last = out.at(-1);
    if (last?.["type"] === "text" && k["type"] === "text" && JSON.stringify(last["marks"]) === JSON.stringify(k["marks"])) last["text"] += k["text"];
    else out.push(k);
  }
  const marks = [...((node["marks"] ?? []) as Json[])].sort((a, b) => String(a["type"]).localeCompare(b["type"]));
  return { ...node, ...(node["content"] && { content: out }), ...(marks.length && { marks }) };
}

const textOf = (n: Json): string => (n["type"] === "text" ? n["text"] : ((n["content"] ?? []) as Json[]).map(textOf).join(""));

describe("Markdown", () => {
  it("converts what agents usually write", () => {
    const md = "## Result\n\nFixed **two** *bugs* in `a.ts`, see [docs](https://x.test/a_(b)).\n\n- one\n  - nested\n- two\n\n1. first\n2. second\n\n> quote\n\n```ts\nconst a = 1;\n```\n\n| A | B |\n| --- | --- |\n| 1 | x\\|y |\n\n---\n\nsnake_case_name and 2 * 3 * 4";
    const adf = toAdf(md);
    assertValid(adf);
    assert.deepEqual((adf["content"] as Json[]).map((n) => n["type"]), ["heading", "paragraph", "bulletList", "orderedList", "blockquote", "codeBlock", "table", "rule", "paragraph"]);
    assert.equal(specialContent(adf).length, 0);
    assert.deepEqual(tidy(toAdf(toMarkdown(adf))), tidy(adf));
    assert.deepEqual((adf["content"] as Json[]).at(-1), { type: "paragraph", content: [{ type: "text", text: "snake_case_name and 2 * 3 * 4" }] });
  });

  it("never makes a link to anything but the web or email", () => {
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "/browse/HR-7"]) {
      assert.ok(!JSON.stringify(toAdf(`[x](${bad}) <${bad}>`)).includes('"link"'), bad);
    }
  });

  it("always produces a document Jira accepts, with one marker at the start", async () => {
    await fc.assert(fc.property(messy, (md) => {
      const adf = toAdf(md);
      assertValid(adf);
      const marked = mark(adf);
      assertValid(marked);
      assert.ok(textOf(marked).trimStart().startsWith("🤖"));
      assert.deepEqual(mark(marked), marked);
    }), { numRuns: 5000 });
  });

  it("keeps ordinary text unchanged through a read and a write", async () => {
    const line = fc.array(fc.constantFrom("word", "*", "_", "`", "#", "-", "+", "1.", ">", "|", "[x](y)", "<a>", "\\", "~", "https://x.test", "=", "C:\\dir", "a_b", "~~", "](", "**", "<https://", "---", "2*3", "#x", "https://x.test/a_b"), { minLength: 1, maxLength: 8 }).chain((w) => fc.constantFrom(" ", "").map((gap) => w.join(gap)));
    await fc.assert(fc.property(line, (text) => {
      const adf = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
      const back = toAdf(toMarkdown(adf))["content"] as Json[];
      assert.equal(back.length, 1);
      assert.equal(back[0]!["type"], "paragraph");
      assert.equal((back[0]!["content"] as Json[]).map((t) => t["text"]).join(""), text);
    }), { numRuns: 3000 });
  });

  it("shows line breaks cleanly, and keeps them through a write", async () => {
    const br = { type: "hardBreak" };
    const t = (text: string) => ({ type: "text", text });
    const p = (...content: Json[]) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content }] });
    assert.equal(toMarkdown(p(t("a"), br, t("b"), br)), "a  \nb");
    assert.equal(toMarkdown(p(br, t("a"), br, br, t(" "), br, t("b"))), "a\n\nb");
    const part = fc.constantFrom<Json>(br, br, t("word"), t("# x"), t("- y"), t(" "));
    const words = (n: Json): string => (n["type"] === "text" ? n["text"] : n["type"] === "hardBreak" ? " " : ((n["content"] ?? []) as Json[]).map(words).join(" "));
    const flat = (n: Json) => words(n).replace(/\s+/g, "");
    await fc.assert(fc.property(fc.array(part, { minLength: 1, maxLength: 8 }), (parts) => {
      const md = toMarkdown(p(t("start"), ...parts, t("end")));
      assert.ok(!/\\\n/.test(md), md);
      const back = toAdf(md);
      assert.equal(flat(back), flat(p(t("start"), ...parts, t("end"))));
      assert.ok((back["content"] as Json[]).every((n) => n["type"] === "paragraph"));
    }), { numRuns: 1000 });
  });

  it("doesn't clutter ordinary text with backslashes", () => {
    const text = "Use snake_case_name in C:\\dir, [draft] 2 * 3 < 7, ~10 items - see a|b #4 1.5.2";
    assert.equal(toMarkdown({ content: [{ type: "paragraph", content: [{ type: "text", text }] }] }), text);
  });

  it("stays quick on hostile input", () => {
    for (const bit of ["*a ", "**a", "[", "[a](", "`", "` `` ", "> ", "- ", "|", "_a_", "\\", "<https://", "a|b\n-|-\n", "  - a\n", "***a** "]) {
      const start = performance.now();
      toMarkdown(toAdf(bit.repeat(Math.floor(30_000 / bit.length))));
      const took = performance.now() - start;
      assert.ok(took < 1500, `${JSON.stringify(bit)} took ${Math.round(took)} ms`);
    }
  });

  it("notes what it can't show instead of hiding it", () => {
    const adf = { type: "doc", content: [
      { type: "panel", attrs: { panelType: "warning" }, content: [{ type: "paragraph", content: [{ type: "text", text: "careful" }] }] },
      { type: "mediaSingle", content: [{ type: "media", attrs: { alt: "shot.png" } }] },
      { type: "paragraph", content: [{ type: "mention", attrs: { text: "@Sam" } }, { type: "brandNew" }] },
    ] };
    const md = toMarkdown(adf);
    for (const part of ["[warning panel]", "careful", "shot.png", "[mention: Sam]", "[brandNew]"]) assert.ok(md.includes(part), part);
  });
});
