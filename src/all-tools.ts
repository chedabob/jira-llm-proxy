import { READ_TOOLS } from "./tools.ts";
import { WRITE_TOOLS } from "./write-tools.ts";

/** Everything the proxy can do. Nothing else reaches Jira. */
export const TOOLS = { ...READ_TOOLS, ...WRITE_TOOLS };
