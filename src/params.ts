import { Refusal } from "./errors.ts";

/** The few input kinds the tools need. One definition drives both the published schema and the check. */
export type Param = { description: string; required?: true } & (
  | { kind: "string"; max: number; pattern?: RegExp }
  | { kind: "choice"; options: readonly string[] }
  | { kind: "strings"; max: number }
  | { kind: "integer"; min: number; max: number }
  | { kind: "boolean" }
);
export type Params = Record<string, Param>;
export type Args = Record<string, unknown>;

const MAX_VALUES = 20;

function schemaFor(p: Param): object {
  switch (p.kind) {
    case "string":
      return { type: "string", minLength: 1, maxLength: p.max, ...(p.pattern && { pattern: p.pattern.source }) };
    case "choice":
      return { type: "string", enum: p.options };
    case "strings": {
      const one = { type: "string", minLength: 1, maxLength: p.max };
      return { anyOf: [one, { type: "array", items: one, minItems: 1, maxItems: MAX_VALUES }] };
    }
    case "integer":
      return { type: "integer", minimum: p.min, maximum: p.max };
    case "boolean":
      return { type: "boolean" };
  }
}

export function inputSchema(params: Params): object {
  const required = Object.keys(params).filter((name) => params[name]!.required);
  return {
    type: "object",
    properties: Object.fromEntries(
      Object.entries(params).map(([name, p]) => [name, { description: p.description, ...schemaFor(p) }]),
    ),
    ...(required.length > 0 && { required }),
    additionalProperties: false,
  };
}

function problem(p: Param, v: unknown): string | null {
  const text = (x: unknown, max: number) => typeof x === "string" && x.length > 0 && x.length <= max;
  switch (p.kind) {
    case "string":
      if (!text(v, p.max)) return `must be text of 1 to ${p.max} characters`;
      return p.pattern && !p.pattern.test(v as string) ? "is not in the expected format" : null;
    case "choice":
      return typeof v === "string" && p.options.includes(v) ? null : `must be one of: ${p.options.join(", ")}`;
    case "strings":
      if (Array.isArray(v)) {
        return v.length > 0 && v.length <= MAX_VALUES && v.every((x) => text(x, p.max))
          ? null
          : `must be 1 to ${MAX_VALUES} pieces of text, each up to ${p.max} characters`;
      }
      return text(v, p.max) ? null : `must be text of 1 to ${p.max} characters, or a list of them`;
    case "integer":
      return Number.isInteger(v) && (v as number) >= p.min && (v as number) <= p.max
        ? null
        : `must be a whole number from ${p.min} to ${p.max}`;
    case "boolean":
      return typeof v === "boolean" ? null : "must be true or false";
  }
}

/** Check 3: only known inputs, each of the right shape. Returns a fresh object holding nothing else. */
export function checkInputs(params: Params, raw: unknown, noun = "input"): Args {
  if (raw === undefined) raw = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Refusal("Inputs must be an object");
  for (const name of Object.keys(raw)) {
    if (!Object.hasOwn(params, name)) throw new Refusal(`unknown ${noun}: ${name.slice(0, 60)}`);
  }
  const args: Args = Object.create(null) as Args;
  for (const [name, p] of Object.entries(params)) {
    if (!Object.hasOwn(raw, name)) {
      if (p.required) throw new Refusal(`missing input: ${name}`);
      continue;
    }
    const value = (raw as Args)[name];
    const wrong = problem(p, value);
    if (wrong) throw new Refusal(`${name} ${wrong}`);
    args[name] = p.kind === "strings" && !Array.isArray(value) ? [value] : value;
  }
  return args;
}
