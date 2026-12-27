import { JiraError, Refusal } from "./errors.ts";
import type { JiraClient, Json } from "./jira.ts";
import type { Board, Space } from "./space.ts";

export interface Sprint {
  id: string;
  name: string;
  state: string;
  start: unknown;
  end: unknown;
}

const read = (s: Json): Sprint => ({
  id: String(s["id"]), name: String(s["name"]), state: String(s["state"]), start: s["startDate"] ?? null, end: s["endDate"] ?? null,
});

/** What the agent sees. An active sprint past its end date is flagged, so nothing is moved into an old one by accident. */
export function showSprint({ name, state, start, end }: Sprint): Json {
  const overdue = state === "active" && typeof end === "string" && Date.parse(end) < Date.now();
  return { name, state, start, end, ...(overdue && { overdue: true }) };
}

/** The board's own active and future sprints, or null for a board without sprints. */
export async function openSprints(jira: JiraClient, board: Board): Promise<Sprint[] | null> {
  if (board.type === "kanban") return null;
  try {
    const found = await jira.openSprints(board.id);
    // A board can also list sprints that belong to other boards, even in other Spaces.
    return found.filter((s) => String(s["originBoardId"]) === board.id && ["active", "future"].includes(s["state"])).map(read);
  } catch (e) {
    // How Jira answers for a board with sprints turned off.
    if (e instanceof JiraError && e.status === 400) return null;
    throw e;
  }
}

export interface Placement {
  /** The open sprint the ticket is in, if any. */
  sprint: Sprint | null;
  /** The board that sprint belongs to, or null if that board is in another Space. */
  board: Board | null;
}

/** Reads the ticket's own sprint field, which is current even when the search index is behind. */
export function placement(space: Space, fields: Json, boards: Board[]): Placement {
  const all = (space.sprintField && fields[space.sprintField]) || [];
  const open = (Array.isArray(all) ? (all as Json[]) : []).find((s) => s?.["state"] !== "closed");
  if (!open) return { sprint: null, board: null };
  return { sprint: read(open), board: boards.find((b) => b.id === String(open["boardId"])) ?? null };
}

/** Names nothing about a sprint that belongs to another Space. */
export function showPlacement({ sprint, board }: Placement): Json | null {
  if (!sprint) return null;
  return board ? showSprint(sprint) : { name: null, note: "In a sprint that belongs to another Space" };
}

export function pickSprint(sprints: Sprint[], name: unknown): Sprint {
  const names = sprints.map((s) => `${s.name} (${s.state})`).join(", ") || "none";
  const wanted = typeof name === "string" ? name.toLowerCase() : null;
  const matching = sprints.filter((s) => (wanted === null ? s.state === "active" : s.name.toLowerCase() === wanted));
  if (matching.length === 1) return matching[0]!;
  const problem = wanted !== null ? "No single open sprint has that name." : matching.length === 0 ? "There is no active sprint." : "There are several active sprints.";
  throw new Refusal(`${problem} Open sprints: ${names}. Ask the user which one.`, "no single matching sprint");
}
