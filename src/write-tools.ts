import { Refusal } from "./errors.ts";
import type { Json } from "./jira.ts";
import { mark, specialContent } from "./marker.ts";
import { toAdf } from "./markdown-to-adf.ts";
import type { Params } from "./params.ts";
import type { Board, Space, Ticket } from "./space.ts";
import { openSprints, pickSprint, placement, showSprint, type Placement } from "./sprints.ts";
import { toMarkdown } from "./adf-to-markdown.ts";
import { allReleases, findRelease } from "./releases.ts";
import { fixVersions } from "./shape.ts";
import { TICKET, ticketUrl, type Tool } from "./tools.ts";

const MARKDOWN: Params = {
  markdown: {
    kind: "string",
    max: 30_000,
    required: true,
    description: "The text, in Markdown. The proxy starts it with 🤖 so people know Claude wrote it; don't add that yourself.",
  },
};

function document(markdown: unknown): Json {
  const doc = toAdf(markdown as string);
  if ((doc["content"] as Json[]).length === 0) throw new Refusal("markdown is empty");
  return mark(doc);
}

const same = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const listOf = (names: unknown[]) => [...new Set(names)].join(", ") || "none";

const BOARD: Params = {
  board: { kind: "string", max: 255, description: "Board name from get_space. Only needed if the Space has several." },
};

function pickBoard(boards: Board[], name: unknown): Board {
  const matching = name === undefined ? boards : boards.filter((b) => same(b.name, name));
  if (matching.length === 1) return matching[0]!;
  throw new Refusal(
    boards.length === 0 ? "This Space has no board" : `Say which board. This Space has: ${listOf(boards.map((b) => b.name))}`,
    "no single matching board",
  );
}

/** Where a ticket is now. Refuses if moving it would change a sprint that belongs to another Space. */
async function whereIs(space: Space, ref: string): Promise<{ ticket: Ticket; boards: Board[]; now: Placement }> {
  const ticket = await space.ticket(ref, ["status", ...space.sprintFields]);
  const boards = await space.boards();
  const now = placement(space, ticket.fields, boards);
  if (now.sprint && !now.board) {
    throw new Refusal("This ticket is in a sprint that belongs to another Space. A person has to move it.", "ticket is in another Space's sprint");
  }
  return { ticket, boards, now };
}

const NOT_MOVED = "Jira accepted the move, but the ticket has not moved. Tell the user.";

export const WRITE_TOOLS: Record<string, Tool> = {
  create_ticket: {
    writes: true,
    description:
      "Creates a ticket in this Space and returns its key and link. Search first, in case one already exists. " +
      "Use the other tools for its comments, attachments, sprint and status. If this fails without a clear reason, " +
      "check with find_tickets before trying again, so you don't create it twice.",
    params: {
      type: { kind: "string", max: 100, required: true, description: "Ticket type name from get_space. Subtasks can't be created." },
      title: { kind: "string", max: 255, required: true, description: "One line of plain text." },
      ...MARKDOWN,
    },
    async run({ jira, space, site }, args) {
      const title = (args["title"] as string).trim();
      if (!title || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(title)) throw new Refusal("title must be one line of text");
      const type = space.newTicketTypes.find((t) => same(t.name, args["type"]));
      if (!type) throw new Refusal(`Can't create that type. Choose from: ${listOf(space.newTicketTypes.map((t) => t.name))}`, "unknown ticket type");
      const id = await jira.createTicket(space.id, type.ids[0]!, title, document(args["markdown"]));
      if (!id) return { created: null, note: "Jira created the ticket but didn't say which. Look for it with find_tickets; don't create it again." };
      const { key } = await space.ticket(id);
      return { created: key, url: ticketUrl(site, key) };
    },
  },

  set_description: {
    writes: true,
    description: "Replaces a ticket's whole description. Read the ticket first and keep anything that should stay. " +
      "Returns the previous description, in case it needs putting back.",
    params: {
      ...TICKET,
      ...MARKDOWN,
      replace_special_content: {
        kind: "boolean",
        description:
          "Descriptions with content Markdown can't hold, such as panels or embedded images, are refused unless this is " +
          "true. It permanently drops that content, so ask the user first.",
      },
    },
    async run({ jira, space, site }, args) {
      const description = document(args["markdown"]);
      const ticket = await space.ticket(args["ticket"] as string, ["description"]);
      const special = specialContent(ticket.fields["description"]);
      if (special.length > 0 && args["replace_special_content"] !== true) {
        throw new Refusal(
          `Not replaced: the current description has ${special.join(", ")}, which would be lost. ` +
            "Add a comment instead, or ask the user before setting replace_special_content.",
          "description has content that would be lost",
        );
      }
      await jira.setDescription(ticket.id, description);
      const before = ticket.fields["description"] as Json | null;
      return { updated: ticket.key, url: ticketUrl(site, ticket.key), previous_description: before ? toMarkdown(before) : "" };
    },
  },

  add_comment: {
    writes: true,
    description: "Adds a comment to a ticket. To fix one you just posted, use edit_comment instead of posting again.",
    params: { ...TICKET, ...MARKDOWN },
    async run({ jira, space, site, posted }, args) {
      const body = document(args["markdown"]);
      const ticket = await space.ticket(args["ticket"] as string);
      const id = await jira.addComment(ticket.id, body);
      if (id) posted.add(`${ticket.id}/${id}`);
      const url = ticketUrl(site, ticket.key) + (id ? `?focusedCommentId=${id}` : "");
      return { commented_on: ticket.key, comment_id: id, url };
    },
  },

  edit_comment: {
    writes: true,
    description:
      "Replaces the text of a comment you posted with add_comment since the proxy was launched. No other comment can be " +
      "edited. Returns the previous text.",
    params: {
      ...TICKET,
      comment_id: { kind: "string", max: 18, pattern: /^[0-9]+$/, required: true, description: "The comment_id add_comment returned." },
      ...MARKDOWN,
    },
    async run({ jira, space, site, posted }, args) {
      const body = document(args["markdown"]);
      const ticket = await space.ticket(args["ticket"] as string);
      const id = args["comment_id"] as string;
      if (!posted.has(`${ticket.id}/${id}`)) {
        throw new Refusal("Only comments you posted on this ticket since the proxy was launched can be edited", "comment was not posted by this proxy since launch");
      }
      // A person may have changed it in Jira since. Don't undo a restriction or drop what Markdown can't hold.
      const now = await jira.comment(ticket.id, id);
      if (now["visibility"]) throw new Refusal("Someone has restricted who can see that comment. A person has to edit it.", "comment is restricted");
      const special = specialContent(now["body"]);
      if (special.length > 0) throw new Refusal(`Someone has added ${special.join(", ")} to that comment, which would be lost.`, "comment has content that would be lost");
      await jira.setComment(ticket.id, id, body);
      return {
        edited: id,
        on: ticket.key,
        previous_text: now["body"] ? toMarkdown(now["body"]) : "",
        url: `${ticketUrl(site, ticket.key)}?focusedCommentId=${id}`,
      };
    },
  },

  add_attachment: {
    writes: true,
    needsFiles: true,
    description: "Attaches a file from the files folder to a ticket. Up to 20 MB.",
    params: {
      ...TICKET,
      file: { kind: "string", max: 180, required: true, description: "Name of a file in the files folder. Not a path." },
    },
    async run({ jira, space, site, files }, args) {
      const name = args["file"] as string;
      const data = await files!.load(name);
      const ticket = await space.ticket(args["ticket"] as string);
      const id = await jira.addAttachment(ticket.id, name, data);
      return { attached: name, attachment_id: id, to: ticket.key, bytes: data.length, url: ticketUrl(site, ticket.key) };
    },
  },

  change_state: {
    writes: true,
    description: "Moves a ticket to another state, by name. read_ticket lists the states it can move to next. This changes " +
      "status only: use move_to_board to bring a ticket into the sprint.",
    params: {
      ...TICKET,
      state: { kind: "string", max: 100, required: true, description: 'The state to move to, such as "In Review".' },
      resolution: { kind: "string", max: 100, description: 'Only if the move needs one, such as "Fixed".' },
    },
    async run({ jira, space }, args) {
      const { state, resolution } = args;
      const ticket = await space.ticket(args["ticket"] as string, ["status"]);
      if (same(ticket.fields["status"]?.name, state)) return { ticket: ticket.key, was: ticket.fields["status"].name, state: ticket.fields["status"].name, changed: false };

      const moves = ((await jira.transitions(ticket.id))["transitions"] ?? []) as Json[];
      const matching = moves.filter((m) => same(m["to"]?.name, state));
      if (matching.length === 0) {
        throw new Refusal(`Can't move there from here. Reachable states: ${listOf(moves.map((m) => m["to"]?.name))}`, "state is not reachable");
      }
      const needs = (m: Json) =>
        Object.entries((m["fields"] ?? {}) as Json).filter(([, f]) => f.required && !f.hasDefaultValue).map(([id, f]) => ({ id, name: String(f.name) }));
      const others = (m: Json) => needs(m).filter((f) => f.id !== "resolution");
      // Several moves can lead to one state. Prefer one that needs nothing the agent can't give.
      const move = matching.find((m) => others(m).length === 0 && (resolution === undefined || m["fields"]?.resolution)) ?? matching[0]!;
      if (others(move).length > 0) {
        throw new Refusal(`This move also needs: ${listOf(others(move).map((f) => f.name))}. A person has to make it in Jira.`, "move needs other fields");
      }

      const field = move["fields"]?.resolution as Json | undefined;
      const choices = (field?.["allowedValues"] ?? []) as Json[];
      const chosen = choices.find((c) => same(c["name"], resolution));
      if (resolution !== undefined && !field) throw new Refusal("This move doesn't take a resolution");
      if ((resolution !== undefined && !chosen) || (resolution === undefined && needs(move).length > 0)) {
        throw new Refusal(`This move needs a resolution. Choose from: ${listOf(choices.map((c) => c["name"]))}`, "resolution missing or unknown");
      }
      await jira.moveTicket(ticket.id, String(move["id"]), chosen && String(chosen["id"]));
      return { ticket: ticket.key, was: ticket.fields["status"]?.name, state: move["to"].name, changed: true };
    },
  },

  set_fix_versions: {
    writes: true,
    description:
      "Adds releases to a ticket's fix versions, removes them, or both. The ticket's other versions stay as they are. " +
      "Only existing releases can be used; get_space lists them. Returns the versions before and after.",
    params: {
      ...TICKET,
      add: { kind: "strings", max: 255, description: "Release names to add." },
      remove: { kind: "strings", max: 255, description: "Release names to remove." },
    },
    async run({ jira, space, site }, args) {
      const names = { add: (args["add"] ?? []) as string[], remove: (args["remove"] ?? []) as string[] };
      if (names.add.length + names.remove.length === 0) throw new Refusal("Give at least one release to add or remove");
      const ticket = await space.ticket(args["ticket"] as string, ["fixVersions"]);
      const all = await allReleases(jira, space);
      const usable = all.filter((r) => !r.archived);
      const on = new Set(((ticket.fields["fixVersions"] ?? []) as Json[]).map((v) => String(v["id"])));
      const add = [...new Set(names.add.map((n) => findRelease(usable, n).id))];
      // An archived release can still be taken off a ticket that has it.
      const remove = [...new Set(names.remove.map((n) => findRelease(all.filter((r) => !r.archived || on.has(r.id)), n).id))];
      if (add.some((id) => remove.includes(id))) throw new Refusal("The same release can't be both added and removed");

      const toAdd = add.filter((id) => !on.has(id));
      const toRemove = remove.filter((id) => on.has(id));
      const about = { ticket: ticket.key, url: ticketUrl(site, ticket.key), before: fixVersions(ticket.fields) };
      if (toAdd.length + toRemove.length === 0) return { ...about, after: about.before, changed: false };
      await jira.setFixVersions(ticket.id, toAdd, toRemove);
      return { ...about, after: fixVersions((await space.ticket(ticket.id, ["fixVersions"])).fields), changed: true };
    },
  },

  move_to_board: {
    writes: true,
    description:
      "Brings a ticket into a sprint: the active one, unless you name another. In the active sprint it shows on the Board tab " +
      "and not just the Backlog tab. On a board without sprints, takes it out of the backlog. This changes what the team has " +
      "committed to. It is separate from status, which Jira may reset to the first column, so do this before change_state. " +
      "Returns where the ticket was; move_to_backlog reverses it.",
    params: {
      ...TICKET,
      sprint: { kind: "string", max: 255, description: "Name of an active or future sprint, from get_space. The active sprint by default." },
      ...BOARD,
    },
    async run({ jira, space, site }, args) {
      const { ticket, boards, now } = await whereIs(space, args["ticket"] as string);
      const board = pickBoard(boards, args["board"]);
      const open = await openSprints(jira, board);
      if (!open && args["sprint"] !== undefined) throw new Refusal("This board doesn't use sprints");
      const sprint = open && pickSprint(open, args["sprint"]);
      // Jira's backlog list leaves out tickets planned for a future sprint, so with sprints, ask the sprint itself.
      const arrived = async () =>
        sprint ? jira.holds({ sprint: sprint.id }, ticket.id) : !(await jira.holds({ backlogOf: board.id }, ticket.id));
      const about = { ticket: ticket.key, board: board.name, ...(sprint && { sprint: showSprint(sprint) }), url: ticketUrl(site, ticket.key) };
      if (await arrived()) return { ...about, changed: false, note: "It was already there" };

      if (sprint) await jira.moveToSprint(sprint.id, ticket.id);
      else await jira.moveToBoard(board.id, ticket.id);

      const [moved, after] = await Promise.all([arrived(), space.ticket(ticket.id, ["status"])]);
      return {
        ...about,
        changed: moved,
        ...(!moved && { note: NOT_MOVED }),
        was_in: now.sprint?.name ?? "backlog",
        state: after.fields["status"]?.name,
      };
    },
  },

  move_to_backlog: {
    writes: true,
    description:
      "Takes a ticket out of its active or future sprint, back to the backlog. This changes what the team has committed to. " +
      "Returns the sprint it was in; move_to_board can put it back.",
    params: { ...TICKET, ...BOARD },
    async run({ jira, space, site }, args) {
      const { ticket, boards, now } = await whereIs(space, args["ticket"] as string);
      const board = now.board && args["board"] === undefined ? now.board : pickBoard(boards, args["board"]);
      const usesSprints = now.sprint !== null || (await openSprints(jira, board)) !== null;
      const about = { ticket: ticket.key, board: board.name, url: ticketUrl(site, ticket.key) };
      const there = usesSprints ? now.sprint === null : await jira.holds({ backlogOf: board.id }, ticket.id);
      if (there) return { ...about, changed: false, note: "It was already in the backlog" };

      await jira.moveToBacklog(board.id, ticket.id);

      const after = await space.ticket(ticket.id, ["status", ...space.sprintFields]);
      const moved = usesSprints
        ? placement(space, after.fields, boards).sprint === null
        : await jira.holds({ backlogOf: board.id }, ticket.id);
      return {
        ...about,
        changed: moved,
        ...(!moved && { note: NOT_MOVED }),
        was_in: now.sprint?.name ?? "the board",
        state: after.fields["status"]?.name,
      };
    },
  },
};
