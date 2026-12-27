# Jira agent proxy

A small MCP server that lets an agent work tickets in **one** Jira Space, read-only or read+write, without giving it your Jira token. It runs on your machine, and only your machine can reach it.

Works with Jira Cloud. Windows support is written but **untested**.

## Installing

Needs Node.js 24.13 or later. Run these commands from this folder. There is no build step.

```bash
npm install
```

## Setting up

```bash
npm start -- setup
```

This asks for your Jira site, email and tokens, and stores them in Keychain (Windows: Credential Locker). It tells you which scopes each token needs. You can skip the read+write token until you want it.

Those scopes cover tickets but not boards, so sprints won't show and tickets can't be moved between sprints. An ordinary token without scopes does everything, but it can do anything your account can, so only the proxy, not Atlassian, is holding it to one mode.

## Launching

```bash
npm start -- --space APP --mode read-only
npm start -- --space APP --mode read-write --files ~/jira-files
```

| Option | |
|---|---|
| `--space` | Space ID or key. Required. |
| `--mode` | `read-only` or `read-write`. Required. Service desk Spaces are read-only. |
| `--files` | The one folder used for attachments. Without it, attachments are off. |
| `--port` | 8787 by default. |
| `--allow-field` | Also show a custom field, such as `customfield_10016`. Repeatable. |

macOS asks before releasing the Jira token. Choose **Allow**, never **Always Allow**, which would let any script read it. If you see that prompt when you haven't launched the proxy, something else is asking: deny it.

## Connecting Claude Code

In the project where Claude will work, add to `.mcp.json`:

```json
{
  "mcpServers": {
    "jira": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "Authorization": "Bearer ${JIRA_PROXY_TOKEN}" }
    }
  }
}
```

The session token changes at every launch. In the terminal where you'll start Claude, run this, paste the token, and press Enter:

```bash
read -rs JIRA_PROXY_TOKEN && export JIRA_PROXY_TOKEN
```

After changing the proxy or its options, start a new conversation. A resumed one keeps the tool descriptions it already had, even after reconnecting.

To tell Claude how you want tickets worked, copy `skills/jira-tickets` into `~/.claude/skills/` or the project's `.claude/skills/`, and edit it to suit.

## What the agent can do

| Tool | | Mode |
|---|---|---|
| `get_space` | Ticket types, statuses, sprints with their dates, and releases | Both |
| `find_tickets` | Search by status, type, assignee, label, text, sprint, release or date. There is no JQL. | Both |
| `read_ticket` | Details, comments, attachments, next states | Both |
| `download_attachment` | Save to the files folder | Both |
| `create_ticket` | Create a ticket from a type, title and description | Read+write |
| `set_description` | Replace the description | Read+write |
| `set_fix_versions` | Add or remove existing releases | Read+write |
| `add_comment` | Add a comment | Read+write |
| `edit_comment` | Edit a comment it posted since the proxy was launched | Read+write |
| `add_attachment` | Upload from the files folder | Read+write |
| `change_state` | Move to a named state | Read+write |
| `move_to_board` | Bring a ticket into the active sprint, or a named one | Read+write |
| `move_to_backlog` | Take a ticket out of its sprint | Read+write |

Every comment and description starts with 🤖, including those on new tickets. Titles don't.

Nothing can be deleted. Related tickets in other Spaces are left out of replies without saying so.

## The log

The console shows one line for each call, and for anything refused:

```text
2026-12-27 18:20:01 ALLOW change_state         APP-12     To Do -> In Progress [412 ms]
2026-12-27 18:20:09 ALLOW find_tickets                    sprint=active, status=In Review: 3 found [388 ms]
2026-12-27 18:20:15 DENY  read_ticket          HR-7       ticket is outside the Space [201 ms]
```

It names states, sprints, releases and files. It never includes tokens, titles, descriptions, comments or search words, only how long they were.

## What it won't protect against

The proxy assumes an agent acting in good faith. It stops mistakes and stray instructions, not an agent with a shell that sets out to get around it by editing this code or attaching a debugger to read the Jira token.

- **Your name on changes.** Everything appears in Jira as you.
- **Instructions hidden in tickets.** The proxy limits the damage to one Space but doesn't inspect the text.
- **Text about other Spaces.** If someone pastes it into a ticket here, the agent can read it.
- **A ticket moved at the wrong moment.** One could change Space between the check and a write.
- **The session token.** Claude's shell can read it from the environment. It only works on this proxy, until you stop it.

## Developing

```bash
npm test                 # the real proxy against a fake Jira
npm run test:mutations   # switches off each security check in turn; a test must fail
npm run typecheck
npm run demo             # the real proxy on the fake Jira, no account needed
```

Commits are checked for secrets by [Gitleaks](https://gitleaks.io), which you need to install yourself (`brew install gitleaks`). `npm install` turns the check on.

There are no runtime packages. The ones in `devDependencies` are used only for type-checking and testing.

## License

[MIT](LICENSE)
