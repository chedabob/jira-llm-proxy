export type Outcome = "ALLOW" | "DENY" | "ERROR";

export interface Entry {
  outcome: Outcome;
  action: string;
  ticket?: string | undefined;
  reason?: string | undefined;
  /** What was asked for or done. */
  detail?: string | undefined;
  ms?: number | undefined;
}

/** Makes text safe for one console line: no control, bidirectional or line-separator characters. */
export function oneLine(text: string, max = 160): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, "?");
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export class Logger {
  readonly #write: (line: string) => void;
  readonly #secrets: string[];
  readonly #now: () => Date;

  constructor(write: (line: string) => void, secrets: string[] = [], now: () => Date = () => new Date()) {
    this.#write = write;
    this.#secrets = secrets.filter((s) => s.length > 0);
    this.#now = now;
  }

  redact(text: string): string {
    return this.#secrets.reduce((out, secret) => out.replaceAll(secret, "[secret]"), text);
  }

  log({ outcome, action, ticket = "", reason = "", detail = "", ms }: Entry): void {
    const now = this.#now();
    const two = (n: number) => String(n).padStart(2, "0");
    const date = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
    const said = [reason, detail].filter(Boolean).join("; ") + (ms === undefined ? "" : ` [${Math.round(ms)} ms]`);
    const cells = [
      `${date} ${now.toTimeString().slice(0, 8)}`,
      outcome.padEnd(5),
      oneLine(this.redact(action), 40).padEnd(20),
      oneLine(this.redact(ticket), 40).padEnd(10),
      oneLine(this.redact(said), 400).trim(),
    ];
    this.#write(cells.join(" ").trimEnd());
  }
}
