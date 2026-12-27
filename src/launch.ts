import inspector from "node:inspector";
import { parseArgs } from "node:util";
import type { Mode } from "./jira.ts";

export const USAGE = `Usage:
  npm start -- setup
  npm start -- --space <ID or key> --mode <read-only|read-write> [options]

Options:
  --files <folder>       The one folder used for attachments. Without it, attachments are off.
  --port <number>        Default 8787.
  --allow-field <id>     Also show this custom field, such as customfield_10016. Repeatable.`;

export interface Launch {
  space: string;
  mode: Mode;
  files?: string | undefined;
  port: number;
  allowFields: string[];
}

/** Anything missing, misspelled or unexpected stops the launch. There is no default mode. */
export function parseLaunch(argv: string[]): Launch {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      space: { type: "string" },
      mode: { type: "string" },
      files: { type: "string" },
      port: { type: "string", default: "8787" },
      "allow-field": { type: "string", multiple: true, default: [] },
    },
  });
  for (const name of ["--space", "--mode", "--files", "--port"]) {
    if (argv.filter((a) => a === name || a.startsWith(`${name}=`)).length > 1) throw new Error(`${name} was given twice`);
  }
  const { space, mode, files, port, "allow-field": allowFields } = values;
  if (!space || !/^(?:[0-9]{1,18}|[A-Za-z][A-Za-z0-9_]{1,30})$/.test(space)) throw new Error("--space must be a Space ID or key");
  if (mode !== "read-only" && mode !== "read-write") throw new Error("--mode must be read-only or read-write");
  if (files === "") throw new Error("--files must name a folder");
  if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) throw new Error("--port must be from 1024 to 65535");
  const bad = allowFields.find((f) => !/^customfield_[0-9]{1,10}$/.test(f));
  if (bad !== undefined) throw new Error("--allow-field must look like customfield_10016");
  return { space: space.toUpperCase(), mode, files, port: Number(port), allowFields };
}

/** Reasons not to load the Jira token into this process at all. */
export function unsafeRuntime(execArgv = process.execArgv, env = process.env, debugging = inspector.url() !== undefined): string | null {
  if (!execArgv.includes("--disable-sigusr1")) {
    return "Node must be started with --disable-sigusr1, or other programs could read the Jira token from memory. Launch with npm start.";
  }
  if (debugging) return "A debugger is attached";
  if (env["NODE_TLS_REJECT_UNAUTHORIZED"] === "0") return "NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks. Unset it first.";
  return null;
}
