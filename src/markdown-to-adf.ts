import type { Json } from "./jira.ts";

/**
 * Turns the Markdown agents write into Jira's document format: headings, paragraphs, lists, quotes,
 * code, tables, rules, links and emphasis. Anything else stays as plain text, so nothing is lost
 * and nothing unexpected (mentions, panels, embedded cards) can be created.
 */
export function toAdf(markdown: string): Json {
  const clean = markdown.replace(/\r\n?/g, "\n").replace(/[\p{Cs}\0]/gu, "\ufffd").replace(/\t/g, "    ");
  return { type: "doc", version: 1, content: blocks(clean.split("\n"), 0) };
}

const MAX_DEPTH = 6;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/;
const RULE = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-*+]|(\d{1,9})[.)])(?: (.*)|)$/;
const DIVIDER = /^ {0,3}\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const SEPARATOR = /^\s*<!-- -->\s*$/;

const paragraph = (content: Json[]): Json => ({ type: "paragraph", content });
const blank = (line: string | undefined) => line === undefined || line.trim() === "";

function startsBlock(line: string, next: string | undefined): boolean {
  return HEADING.test(line) || FENCE.test(line) || RULE.test(line) || QUOTE.test(line) || SEPARATOR.test(line) ||
    // As in Markdown generally, a numbered list interrupts a paragraph only if it starts at 1.
    /^ {0,3}(?:[-*+]|1[.)]) +\S/.test(line) || isTable(line, next);
}

function isTable(line: string, next: string | undefined): boolean {
  return line.includes("|") && next !== undefined && next.includes("-") && DIVIDER.test(next) && cells(line).length === cells(next).length;
}

function blocks(lines: string[], depth: number): Json[] {
  const out: Json[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (blank(line) || SEPARATOR.test(line)) { i++; continue; }

    const fence = FENCE.exec(line);
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence[1]![0]}{${fence[1]!.length},}\\s*$`);
      const body: string[] = [];
      for (i++; i < lines.length && !close.test(lines[i]!); i++) body.push(lines[i]!);
      i++;
      out.push(codeBlock(body.join("\n"), fence[2]!));
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      out.push({ type: "heading", attrs: { level: heading[1]!.length }, content: inline(heading[2] ?? "") });
      i++;
      continue;
    }

    if (RULE.test(line)) { out.push({ type: "rule" }); i++; continue; }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && (QUOTE.test(lines[i]!) || (!blank(lines[i]) && !startsBlock(lines[i]!, lines[i + 1])))) {
        body.push(lines[i++]!.replace(QUOTE, ""));
      }
      const inner = depth < MAX_DEPTH ? blocks(body, depth + 1) : [paragraph(inline(body.join("\n")))];
      out.push({ type: "blockquote", content: fit(inner, ["paragraph", "bulletList", "orderedList", "codeBlock"]) });
      continue;
    }

    const item = ITEM.exec(line);
    if (item && depth < MAX_DEPTH) { i = list(lines, i, depth, out); continue; }

    if (isTable(line, lines[i + 1])) {
      const width = cells(line).length;
      const rows = [row(cells(line), width, "tableHeader")];
      for (i += 2; i < lines.length && !blank(lines[i]) && lines[i]!.includes("|"); i++) {
        rows.push(row(cells(lines[i]!), width, "tableCell"));
      }
      out.push({ type: "table", content: rows });
      continue;
    }

    const body = [line];
    for (i++; i < lines.length && !blank(lines[i]) && !startsBlock(lines[i]!, lines[i + 1]); i++) body.push(lines[i]!);
    out.push(paragraph(inline(body.map((l) => l.replace(/^ +/, "")).join("\n").trimEnd())));
  }
  return out;
}

function codeBlock(text: string, language = ""): Json {
  return { type: "codeBlock", ...(language && { attrs: { language } }), content: text ? [{ type: "text", text }] : [] };
}

function list(lines: string[], start: number, depth: number, out: Json[]): number {
  const first = ITEM.exec(lines[start]!)!;
  const kind = (m: RegExpExecArray) => (m[3] === undefined ? m[2]! : m[2]!.slice(-1));
  const items: Json[] = [];
  let i = start;
  while (i < lines.length) {
    const m = ITEM.exec(lines[i]!);
    if (!m || kind(m) !== kind(first) || RULE.test(lines[i]!)) break;
    const width = m[1]!.length + m[2]!.length + 1;
    const body = [m[4] ?? ""];
    for (i++; i < lines.length; i++) {
      const line = lines[i]!;
      const indent = /^ */.exec(line)![0].length;
      if (blank(line)) {
        let next = i;
        while (next < lines.length && blank(lines[next])) next++;
        if (next === lines.length || /^ */.exec(lines[next]!)![0].length < width) break;
        body.push("");
      } else if (indent >= width) body.push(line.slice(width));
      // Two-space nesting under a numbered item is common, so allow it.
      else if (indent >= 2 && indent > m[1]!.length && ITEM.test(line.trimStart())) body.push(line.slice(indent));
      else if (ITEM.test(line) || startsBlock(line, lines[i + 1]) || blank(lines[i - 1])) break;
      else body.push(line);
    }
    const inner = fit(blocks(body, depth + 1), ["paragraph", "bulletList", "orderedList", "codeBlock"]);
    if (!["paragraph", "codeBlock"].includes(inner[0]!["type"])) inner.unshift(paragraph([]));
    items.push({ type: "listItem", content: inner });
    let next = i;
    while (next < lines.length && blank(lines[next])) next++;
    const after = next < lines.length ? ITEM.exec(lines[next]!) : null;
    if (after && kind(after) === kind(first)) i = next;
  }
  out.push(
    first[3] === undefined
      ? { type: "bulletList", content: items }
      : { type: "orderedList", ...(Number(first[3]) !== 1 && { attrs: { order: Number(first[3]) } }), content: items },
  );
  return i;
}

/** Jira rejects some blocks inside others, such as headings in lists. Those become paragraphs. */
function fit(nodes: Json[], allowed: string[]): Json[] {
  const out = nodes.flatMap((n): Json[] => {
    if (allowed.includes(n["type"])) return [n];
    if (n["type"] === "heading") return [paragraph(n["content"] as Json[])];
    if (n["type"] === "blockquote") return fit(n["content"] as Json[], allowed);
    if (n["type"] === "rule") return [paragraph([{ type: "text", text: "———" }])];
    if (n["type"] === "table") return (n["content"] as Json[]).map((r) => paragraph(joinCells(r)));
    return [];
  });
  return out.length > 0 ? out : [paragraph([])];
}

function joinCells(r: Json): Json[] {
  return (r["content"] as Json[]).flatMap((c, i) => [
    ...(i > 0 ? [{ type: "text", text: " | " }] : []),
    ...((c["content"] as [Json])[0]["content"] as Json[]),
  ]);
}

function cells(line: string): string[] {
  const out: string[] = [];
  let cell = "";
  const text = line.trim().replace(/^\|/, "");
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && text[i + 1] === "|") { cell += "|"; i++; }
    else if (text[i] === "\\" && i + 1 < text.length) { cell += text[i]! + text[++i]!; }
    else if (text[i] === "|") { out.push(cell); cell = ""; }
    else cell += text[i];
  }
  if (out.length === 0 || cell.trim() !== "") out.push(cell);
  return out.map((c) => c.trim());
}

function row(values: string[], width: number, type: string): Json {
  return {
    type: "tableRow",
    content: Array.from({ length: width }, (_, i) => ({ type, attrs: {}, content: [paragraph(inline(values[i] ?? ""))] })),
  };
}

// ---- Inside a line ----

type Mark = Json;
/** (<url>), or (url) with at most one level of brackets inside; either may have a "title", which is dropped. */
const LINK_TARGET = /^\(\s*(?:<([^<>\n]{1,2000})>|([^\s()<>]{1,2000}(?:\([^\s()<>]{0,500}\)[^\s()<>]{0,500}){0,5}))(?:\s+"[^"\n]{0,500}")?\s*\)/;
const text = (value: string, marks: Mark[]): Json[] =>
  value === "" ? [] : [{ type: "text", text: value, ...(marks.length > 0 && { marks }) }];

export function safeLink(href: string): string | null {
  try {
    const url = new URL(href);
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? href : null;
  } catch {
    return null;
  }
}

/** Each marker is looked for only from where it opens, and failed searches are remembered, so cost stays small. */
function inline(source: string, marks: Mark[] = [], depth = 0): Json[] {
  const out: Json[] = [];
  const dead = new Set<string>();
  let plain = "";
  const flush = () => { out.push(...text(plain, marks)); plain = ""; };
  const has = (type: string) => marks.some((m) => m["type"] === type);

  for (let i = 0; i < source.length; ) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === "\\" && next === "\n") { flush(); out.push({ type: "hardBreak" }); i += 2; continue; }
    if (c === "\\" && next !== undefined && /[!-/:-@[-`{-~]/.test(next)) { plain += next; i += 2; continue; }
    if (c === "\n") {
      const hard = / {2,}$/.test(plain);
      plain = plain.trimEnd();
      if (hard) { flush(); out.push({ type: "hardBreak" }); } else plain += " ";
      i++;
      continue;
    }
    if (c === "`") {
      const ticks = /^`+/.exec(source.slice(i))![0];
      const end = dead.has(ticks) ? -1 : closeTicks(source, i + ticks.length, ticks);
      if (end >= 0) {
        let code = source.slice(i + ticks.length, end).replace(/\n/g, " ");
        if (/^ .* $/.test(code) && code.trim() !== "") code = code.slice(1, -1);
        flush();
        // Jira allows code to carry a link, but no other mark.
        out.push(...text(code, [...marks.filter((m) => m["type"] === "link"), { type: "code" }]));
        i = end + ticks.length;
      } else { dead.add(ticks); plain += ticks; i += ticks.length; }
      continue;
    }
    if (c === "<") {
      const auto = /^<((?:https?:\/\/|mailto:)[^<>\s]{1,2000})>/i.exec(source.slice(i, i + 2010));
      if (auto && !has("link") && safeLink(auto[1]!)) {
        flush();
        out.push(...text(auto[1]!, [...marks, { type: "link", attrs: { href: auto[1] } }]));
        i += auto[0].length;
        continue;
      }
    }
    if (c === "h" && !has("link") && !/[\p{L}\p{N}]$/u.test(plain)) {
      const bare = /^https?:\/\/[^\s<>\\`|*]{1,2000}/i.exec(source.slice(i, i + 2010))?.[0].replace(/[.,;:!?'")\]_~]+$/, "");
      if (bare && safeLink(bare)) {
        flush();
        out.push(...text(bare, [...marks, { type: "link", attrs: { href: bare } }]));
        i += bare.length;
        continue;
      }
    }
    if (c === "[" && !has("link") && depth < MAX_DEPTH && !dead.has("[")) {
      const end = closeBracket(source, i);
      if (end < 0) dead.add("[");
      const target = end < 0 ? null : LINK_TARGET.exec(source.slice(end + 1, end + 5000));
      const href = target && safeLink((target[1] ?? target[2])!);
      if (target && href && end > i + 1) {
        flush();
        out.push(...inline(source.slice(i + 1, end), [...marks, { type: "link", attrs: { href } }], depth + 1));
        i = end + 1 + target[0].length;
        continue;
      }
    }
    const run = /^(?:\*\*\*|\*\*|\*|___|__|_|~~)/.exec(source.slice(i, i + 3))?.[0];
    if (run && depth < MAX_DEPTH) {
      const types = run === "~~" ? ["strike"] : run.length === 3 ? ["strong", "em"] : run.length === 2 ? ["strong"] : ["em"];
      const opens = source[i + run.length] !== undefined && !/\s/.test(source[i + run.length]!) &&
        !(run[0] === "_" && /[\p{L}\p{N}]$/u.test(plain || (i > 0 ? source[i - 1]! : ""))) && !types.some(has);
      const end = opens && !dead.has(run) ? closeRun(source, i + run.length, run) : -1;
      if (end >= 0) {
        flush();
        out.push(...inline(source.slice(i + run.length, end), [...marks, ...types.map((type) => ({ type }))], depth + 1));
        i = end + run.length;
        continue;
      }
      if (opens) dead.add(run);
      plain += run;
      i += run.length;
      continue;
    }
    plain += c;
    i++;
  }
  flush();
  return out;
}

function closeTicks(s: string, from: number, ticks: string): number {
  for (const m of s.slice(from).matchAll(/`+/g)) if (m[0].length === ticks.length) return from + m.index;
  return -1;
}

/** Skips one escaped character or code span. Returns the index of its last character. */
function skip(s: string, i: number): number {
  if (s[i] === "\\") return i + 1;
  if (s[i] === "`") {
    const ticks = /^`+/.exec(s.slice(i, i + 50))![0];
    const end = closeTicks(s, i + ticks.length, ticks);
    return end < 0 ? i + ticks.length - 1 : end + ticks.length - 1;
  }
  return i;
}

function closeBracket(s: string, open: number): number {
  let level = 0;
  for (let i = open; i < s.length; i++) {
    const to = skip(s, i);
    if (to !== i || s[i] === "`") { i = to; continue; }
    if (s[i] === "[") level++;
    if (s[i] === "]" && --level === 0) return i;
  }
  return -1;
}

function closeRun(s: string, from: number, run: string): number {
  const c = run[0]!;
  for (let i = from; i < s.length; i++) {
    const to = skip(s, i);
    if (to !== i || s[i] === "`") { i = to; continue; }
    if (s[i] !== c) continue;
    let end = i;
    while (s[end] === c) end++;
    const length = end - i;
    const closes = !/\s/.test(s[i - 1]!) && !(c === "_" && /[\p{L}\p{N}]/u.test(s[end] ?? ""));
    // A longer run closes this one with its last characters, so ***a** b* nests properly.
    if (closes && i > from && (length === run.length || length === 3)) return length === run.length ? i : end - run.length;
    i = end - 1;
  }
  return -1;
}
