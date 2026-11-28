# CLI

The `centaur` CLI manages the SSM parameters the deployed Lambda reads: bot secrets, destinations,
the admin, approved and blocked chats and users, and the GitHub token. The parameter names and types are listed in [SSM parameter
layout](plan.md#ssm-parameter-layout); this page covers usage.

## Install and run

Requires Node 24 (see `.nvmrc`).

```sh
yarn install --immutable
yarn build
npm link            # puts `centaur` on PATH; or run `node dist/cli/index.js <args>`
```

The CLI talks to SSM through the AWS SDK's default credential chain and region (for example
`AWS_PROFILE` and `AWS_REGION`). The credentials need `ssm:GetParameter`, `ssm:PutParameter`,
`ssm:GetParametersByPath`, and `ssm:DeleteParameters` on `/centaur/*`, plus KMS access for the
`SecureString` parameters. Use the same account and region as the deployed stack.

`centaur --help` and `centaur <command> --help` list the commands and flags.

## Names

Bot names and destination names given to the CLI must match `[a-z0-9][a-z0-9_-]*` (lowercase letters,
digits, `-` and `_`), the same pattern the config uses. Anything else is rejected before SSM is
touched.

## Commands

### Connections

A bot has one connection per platform, stored under
`/centaur/bots/<bot>/platforms/<platform>/` (see [SSM parameter layout](plan.md#ssm-parameter-layout)),
and one repo binding. Commands that act on a connection take `--platform <telegram|slack>`. It may
be omitted when the bot has exactly one connection; with several, the command fails with
`Bot "<x>" has several connections (...); pass --platform.` and changes nothing.

The list commands (`destination list`, `access list`, `approvers list`) default to every platform
the bot (for `destination list`, any bot) connects on, and never ask for `--platform`; it narrows
them to one platform, and `--platform all` is the explicit default. When more than one platform is
listed, each line starts with the platform name.

### `centaur bot add <bot> --platform <telegram|slack>`

Stores a bot's secrets for one platform. The bot is created if it does not exist; otherwise the
platform is added as a further connection and the existing ones are not touched. Secrets are never
flags; see [Supplying secrets](#supplying-secrets).

| Platform | Prompted / read | Generated |
|---|---|---|
| `telegram` | `token` | `webhook-secret` (32 random bytes, base64url) |
| `slack` | `token`, `signing-secret` | none |

Each secret is written as a `SecureString` under `/centaur/bots/<bot>/platforms/<platform>/`. The
command prints only `Added <platform> connection to bot "<bot>".`, never a secret.

```sh
centaur bot add garden --platform telegram
centaur bot add garden --platform slack      # a second connection on the same bot
```

Refuses if the bot already has a connection on that platform; there is no overwrite or rotate, so
run `bot remove --platform` first. If the command fails partway (for example a missing secret),
nothing is written before the secrets are read, and the command can simply be run again.

### `centaur bot list`

Prints one line per bot, sorted by name:
`name  repo=<owner/repo|->  <platform>:token=<set|unset> ...`, with one `<platform>:token` column
per connection (or `-` when the bot has none), followed by `github-token=<set|unset>` for the
global [GitHub token](#centaur-github-token-set). `repo` shows `-` when unbound. Only presence is
reported, never values. Prints `No bots registered.` when no `bots/` parameters exist.

### `centaur bot remove <bot> [--platform <platform>]`

Deletes one connection: every parameter under `/centaur/bots/<bot>/platforms/<platform>/`, including
its approved and blocked entries. The other connections and the repo binding are untouched, so a
bound bot can lose a connection. When it is the bot's last connection (or the bot has none), the
whole bot goes instead: every parameter under `/centaur/bots/<bot>/`, including leftovers. Other
bots whose names share a prefix (e.g. `garden-2`) are untouched. Removing the whole bot refuses if
no parameters exist for the bot or it is still bound to a repo.

### `centaur bot unbind <bot>`

Deletes `bots/<bot>/repo`, the binding written when a repo registers the bot. The secrets stay, so
the bot can be bound to a different repo, or removed. The binding is per bot, so the command takes
no `--platform`. Refuses if the bot is unknown or not bound.

```sh
centaur bot unbind garden && centaur bot remove garden
```

### `centaur bot export <file> [--force]`

Backs up every parameter under `/centaur/bots/`, `/centaur/chats/`, `/centaur/admin/` and
`/centaur/admin-claim/` to a JSON file (`{version, exportedAt, parameters: [{name, value, secure}]}`,
format version 1). **The file holds every secret in plain text**: it is created with mode 0600, so
keep it outside any repo and delete it when it is no longer needed. Refuses to overwrite an existing
file unless `--force`. The command prints the parameter count and the path, never a value.

### `centaur bot restore <file> [--force]`

Writes a backup's parameters back with their original types and reads each one back to verify it.
It works against an empty store or one that already holds some of the parameters: parameters that
already have the same value are left alone, so re-running is safe. If any parameter exists with
another value, the command lists their names (never the values), changes nothing and exits 1;
`--force` overwrites them. A file with another format version, invalid JSON, or a parameter outside
the four trees above is rejected.

```sh
centaur bot export ~/centaur-backup.json
centaur bot restore ~/centaur-backup.json
```

### `centaur destination set <bot> <name> --chat <id> [--topic <id>] [--platform <platform>]`

Binds a destination name (`/centaur/chats/<platform>/<name>`, see
[poster.md](poster.md#destinations)) to a chat, or with `--topic` to an existing Telegram topic
(its ID) or Slack thread (its timestamp). With `--topic` the record carries the platform thread ID
(`telegram:<chat>:<topic>`, `slack:<channel>:<ts>`) and `<bot>` as the owner; without it the name is
a destination with no thread. It only writes the record. A name that holds a record is replaced when
the record has no owner or belongs to the same bot, and the output says what it replaced; a thread
owned by another bot is refused. `set` never approves the chat: when the chat is not approved for
the bot's connection (or is blocked) it prints a warning that the poster refuses it until
`centaur access approve` is run, and still writes the record.

### `centaur destination list [--platform <platform>]`

Prints one line per destination, `name  chatId[  threadId]`, sorted by name within each platform, or
`No destinations on <platform>.`. Destinations are shared by every bot on a platform, so no bot is
named. Values are read as a bare chat ID or a JSON record.

### `centaur destination remove <bot> <name> [--platform <platform>]`

Deletes the destination and refuses if there is none.

`centaur chat list` and `centaur access approve --alias` no longer exist: use `destination list`
and `destination set`. Approving a chat still creates its thread-less
destination, named from `--name`.

### `centaur admin set [--telegram <id>] [--slack <id>]`

Records the admin's user ID per platform as `/centaur/admin/<platform>`; the admin approves
[access requests](plan.md#access-requests). The admin is global, not per bot, and a bot only
notifies the admin on its own platform. At least one flag is required.

### `centaur admin claim <bot> [--platform <platform>] [--ttl-minutes <n>] [--cancel]`

Lets you become the admin without looking up your own user ID. It requires the bot to exist and
acts through one of its connections (see [Connections](#connections)); the claim is for that
connection's platform. It generates a random one-time code, and stores only its SHA-256 hash, an expiry (`--ttl-minutes`,
default 15, at most 1440) and the bot's name as `/centaur/admin-claim/<platform>`, replacing any
pending claim for that platform. Then:

- **Telegram:** prints `https://t.me/<bot_username>?start=<code>`. The username comes from
  Telegram's `getMe` with the bot's token, which is never printed. Open the link and tap **Start**.
- **Slack:** prints the code and the instruction to DM the bot `claim <code>`.

The first person to send the code to that bot in a direct message becomes the admin for the
platform (`/centaur/admin/<platform>`, overwriting any admin); the bot replies "You're now the admin
for this bot's platform." and the claim is deleted. The admin is allowed in every bot of the
platform and cannot be blocked. Five wrong codes invalidate the claim, and an expired or absent
claim is ignored like any other message. `--cancel` deletes the bot's pending claim instead and
refuses if there is none. See [plan.md](plan.md#bootstrapping-the-first-admin).

```sh
centaur admin claim garden
centaur admin claim garden --platform slack    # a bot with several connections
```

### `centaur admin show`

Prints the admin ID for each platform, or `not set`.

### `centaur admin remove [--telegram] [--slack]`

Deletes the admin ID for the given platforms. Bots on a platform with no admin go back to ignoring
unknown chats and refusing unknown users. Refuses if one of the platforms has no admin.

Every `access` command takes `--platform <platform>` to pick the bot's connection (see
[Connections](#connections)); approvals and blocks belong to one connection, so approving a chat on
Telegram says nothing about Slack.

### `centaur access approve <bot> <chat|user> <id> [--platform <platform>] [--name <name>]`

Approves a chat or user for one connection of a bot without waiting for a request, writing
`/centaur/bots/<bot>/platforms/<platform>/approved-chats/<id>` or `approved-users/<id>`. `--name`
records a display name for `access list`. Telegram group IDs are negative; they are accepted as-is.

Approving a chat also records a destination scoped to the connection's platform,
`/centaur/chats/<platform>/<name>` (a JSON record holding the chat ID and display name), and stores
the name on the approved entry. Name collisions are
checked within that platform only. The name is a slug of `--name` (lowercase
`[a-z0-9-]`), or `chat-<last 4 digits of the ID>` without a name. A taken name gets a numeric
suffix (`household-2`), a destination with no thread that already holds the chat is reused. Existing destinations are never overwritten, including one
bound to a thread; `destination set` replaces them. Revoking leaves the destinations in place.

### `centaur access revoke <bot> <chat|user> <id> [--platform <platform>]`

Deletes the approval. Refuses if there is none.

### `centaur access block <bot> <chat|user> <id> [--platform <platform>]` / `centaur access unblock <bot> <chat|user> <id> [--platform <platform>]`

`block` writes `/centaur/bots/<bot>/platforms/<platform>/blocked/<kind>/<id>` and deletes the subject's approval, and
refuses to block the platform's admin user ID; a blocked subject is ignored, and gets no reply or request. `unblock`
deletes the block and refuses if there is none; the subject is then unapproved and can request
access again.

### `centaur access list <bot> [--platform <platform>]`

Prints, for each connection, each approved and blocked entry as `state  kind  id  name  time`, followed by
`alias=<name>` (the stored key of the destination name) for an approved chat that has one, or `Nothing approved or blocked for "<bot>".`.

Changes take effect within about 30 seconds (the receiver's cache).

```sh
centaur admin set --telegram 111222333
centaur access approve garden user 444555666 --name "Pat"
centaur access approve garden chat <chat id> --name "Garden Club"   # destination: garden-club
centaur access list garden
```

### `centaur mcp approvals <bot>`

Lists each approved MCP server definition as `name  fingerprint  approved-at (UTC)  approver user ID`, ordered by
name then fingerprint, or `No MCP servers approved for "<bot>".`. The records
(`/centaur/bots/<bot>/mcp-approvals/<name>/<fingerprint>`) hold no secrets.

```text
$ centaur mcp approvals garden
files  3f9a1c0d2b7e  2026-01-02T03:04:05.000Z  <user id>
search  8c41d2e0a9b3  2026-02-03T04:05:06.000Z  <user id>
```

### `centaur mcp approve <bot> <server> --yes`

Options: `--root <dir>`, `--global-policy <path>`. Pre-approves one server definition before the first turn that uses it, so that turn raises no request. It reads the
config of the bot's bound repository from the default branch through the GitHub API (as the signed-in `gh` user,
so `gh` must be authenticated; `--root` is the [Centaur root](config.md), default `.`), takes the `mcp_servers` entry
`<server>`, and prints the definition: transport, URL or command, arguments, the names of env entries and headers
(never values; secrets are marked), `allowed_tools` entries naming it and, for a local server, whether it is pinned.
The approval key is computed by the same code the turns use, so editing the definition on the default branch
later asks again. Without `--yes` nothing is written and the command exits with an error. It deploys nothing and
writes the record `mcp approvals` lists, with the approver `cli`.

It refuses, writing nothing, when the bot is unknown or not bound to a repository, the config is missing, ambiguous,
invalid or names another bot, `<server>` is not in `mcp_servers`, a local server is not pinned, or the operator policy
([mcp.md](mcp.md#operator-policy)) does not permit the server, checked as `register` does (the default-branch
`.centaur/mcp-policy.cedar`, failing closed). The global layer is not reachable from the CLI: pass the deployer's
`infra/mcp-policy.cedar` with `--global-policy`, as for `config check`; without it only the repo layer is checked,
and the turn still enforces both. When the policy allows the server without an approval it says so and writes
nothing. Running it again for an approved definition changes nothing.

```text
$ centaur mcp approve garden docs-search --yes --global-policy infra/mcp-policy.cedar
Server "docs-search" (8c41d2e0a9b3f1d2) of <owner>/<repo>:
  transport: stdio
  command: npx
  args: -y @example/docs-mcp@1.4.2
  env: INDEX_URL, API_KEY (secret)
  pinned: yes
  allowed_tools: mcp__docs-search__*
Approved server "docs-search" for bot "garden".
```

### `centaur mcp revoke <bot> <server> [--fingerprint <hex>]`

Prints the approvals it removes, then deletes every approval of the `mcp_servers` entry `<server>`, or only the one with
`--fingerprint`. Errors, deleting nothing, if there is none. The server is asked about again the next time a turn
uses it.

```text
$ centaur mcp revoke garden search
Revoking:
search  8c41d2e0a9b3  2026-02-03T04:05:06.000Z  <user id>
Revoked 1 approval(s) for "search" on bot "garden".
```

### `centaur approvers list|add|remove <bot> ... [--platform <platform>]`

The operator's fallback to managing [approvers](approvers.md) from chat: users besides the admin who may
decide MCP approvals. Each entry is `/centaur/bots/<bot>/platforms/<platform>/approvers/<user id>`, so an
approver on one connection grants nothing on another. All three take `--platform` like `access`; changes
apply to the next decision.

- `list <bot>` prints `user id  added-at  added by <approver id>`, or `No approvers for "<bot>" on <platform>.`, then the admin
  (`none` if unclaimed), who is always an approver. The approver ID is the user who authorized the entry in
  chat (the admin's decision); an entry written by `add` has no approver ID and shows `added by the CLI`.
- `add <bot> <user id>` writes an entry holding the time and no approver ID. It refuses when the platform has no admin (the
  set has no effect without one), for the admin's own ID, and when the connection already has 10
  approvers. Adding an existing approver changes nothing.
- `remove <bot> <user id>` deletes the entry and errors, deleting nothing, if there is none.
- `add` and `remove` refuse a user id that is not a valid user id for the connection's platform, before any write.

```text
$ centaur approvers add garden <user id>
Added approver <user id> for bot "garden".
$ centaur approvers list garden
<user id>  2026-01-02T03:04:05.000Z  added by the CLI
The admin (<admin id>) is always an approver.
$ centaur approvers remove garden <user id>
Removed approver <user id> for bot "garden".
```

### `centaur chat tail <bot> [--platform <platform>] [--minutes <n>] [--limit <n>] [--text] [--replies] [--reactions] [--table <name>]`

Read-only. Lists a connection's recent messages, oldest first, through the poster's `read-channel`
reader and sender filter ([poster.md](poster.md#list-threads-and-read-channel)): only enrolled users
and the bot's own posts are shown, other bots and unenrolled senders never are, and there is no flag
to change that. It reads only the connection's approved chats.

- Telegram has no history API, so the messages come from the receiver's stored lists in the state
  table (the newest `HistoryMaxMessages` per chat, expiring `HistoryTtlDays` after the latest one).
  The bot's own posts are stored in the chat's list too since the poster started recording them, so
  posts made before that are not shown.
- Slack stores nothing; the command calls `conversations.history` with the connection's token from
  SSM, which is never printed. A Slack API error prints its code only.
- On Slack, `conversations.history` lists channel-level messages only. `--replies` also reads the
  replies of the newest 20 listed messages that have any (one `conversations.replies` call each; a
  note says how many threads were skipped when there are more). Replies pass the same sender filter
  and `--minutes` window, are merged in time order and count toward `--limit` (newest kept), so a
  busy thread can push older channel-level lines out. A thread that fails to read prints a one-line
  note with the Slack error code and the listing continues. Telegram's stored list already holds
  every thread's messages, so `--replies` there only prints a note.
- `--reactions` appends each message's reaction names with counts, taken from the messages already
  fetched (no extra calls). The users who reacted are never read or printed. Telegram does not store
  reactions, so a note is printed instead.
- `--minutes` (default 60) bounds the age and `--limit` (default 30, at most 200) the count, newest
  kept.
- The state table is `--table`, else `CENTAUR_STATE_TABLE`, else the SSM parameter
  `/centaur/state-table` the stack publishes (present after the next `yarn deploy-prod`; until then
  pass `--table` or set the variable).

Each line is the UTC time, platform, author (`bot` or `user`), a 12-hex thread key (the hash that names
PR branches, so no chat, thread, channel or user ID is printed), the attachment count and the length
in characters. `--text` appends the text with newlines collapsed, clipped to 120 characters. A summary
line follows: messages shown, messages the sender filter dropped, the oldest message time examined,
and whether the window was exhausted (nothing older left to see).

```
time (UTC)            platform  author  thread        files  chars
2026-01-02T03:30:00Z  telegram  user    1a2b3c4d5e6f  0      11
2026-01-02T03:40:00Z  telegram  bot     1a2b3c4d5e6f  0      2
2 shown, 1 dropped by the sender filter; oldest examined 2026-01-02T03:30:00.000Z; window exhausted.
```

With `--replies` a `kind` column (`post` or `reply`) follows the thread key, and with `--reactions` a
`reactions` column follows `chars`:

```
time (UTC)            platform  author  thread        kind   files  chars  reactions
2026-01-02T03:30:00Z  slack     user    1a2b3c4d5e6f  post   0      11     hourglass_flowing_sand x1, white_check_mark x1
2026-01-02T03:31:00Z  slack     bot     1a2b3c4d5e6f  reply  0      42
Replies read for the newest 20 of 23 threads; older threads' replies are not shown.
2 shown, 0 dropped by the sender filter; oldest examined 2026-01-02T03:30:00.000Z; window exhausted.
```

The AWS credentials need `ssm:GetParametersByPath` and `ssm:GetParameter` on `/centaur/*` (with KMS
decrypt) and read access to the state table.

### `centaur github-token set`

Stores the GitHub token the receiver uses to dispatch workflows as the `SecureString`
`/centaur/github/token`, overwriting any existing value. The secret is read as described in
[Supplying secrets](#supplying-secrets), from `CENTAUR_BOT_GITHUB_TOKEN`. The command prints only
`Stored the GitHub token.`.

```sh
CENTAUR_BOT_GITHUB_TOKEN=ghp_xxx centaur github-token set
```

### `centaur github-token remove`

Deletes `/centaur/github/token`. Refuses if no token is stored.

### `centaur config check [path] [--global-policy <path>] [--root <dir>]`

Validates a config file (default: `.centaur.yml` or `.centaur/config.yml` in the current directory, or in `--root`, the Centaur root relative to the current directory) with the same parser
the receiver and workflows use, and prints `<path> is valid.` or every issue with its dotted path.
With any MCP tool (`mcp_servers`, `chat_tools.scope: chat`, or `image_generation.enabled`, the turns that install the tool gate) it also checks the local `.centaur/mcp-policy.cedar` (a missing file is an error only with `mcp_servers`) and the servers against it (including its
`CallTool` policies: schema errors and warnings, and server and tool names that match no configured
server or `allowed_tools` entry fail; a tool covered only by a wildcard is a warning), and
`--global-policy` adds the deployer's `infra/mcp-policy.cedar` ([mcp.md](mcp.md#operator-policy)).
It runs offline: no SSM access or AWS credentials are needed. It does not check that destination names resolve to anything in SSM. Exits 1 if the file is missing, is not valid YAML, or fails
the schema; see [Parsing](config.md#parsing).

```sh
centaur config check
centaur config check path/to/.centaur.yml
centaur config check path/to/.centaur/config.yml
```

### `centaur policy check-call [path] --server <name> --tool <name> [--args <json>] [--global-policy <path>] [--root <dir>]`

Dry-runs one MCP tool call against the local `.centaur/mcp-policy.cedar` next to the config (the
bot name comes from the config) and prints `allowed`, or `refused:` with the reason and the policy id
(`forbidden by policy repo.1`). `--tool` is the tool name without the `mcp__<server>__` prefix and
`--args` a JSON object (default `{}`). Offline, like `config check`; see
[Tool-call policy](mcp.md#tool-call-policy).

```sh
centaur policy check-call --server linear --tool delete_issue --args '{"id":"ENG-9"}'
```

### `centaur repo vars [--stack <name>] [--repo <owner/repo>] [--org <org>] [--dry-run]`

Sets the five `CENTAUR_*` Actions variables the shared workflows read ([workflows.md](workflows.md#variables-and-secrets))
from the deployed CloudFormation stack (default name `centaur`). Without `--repo` or `--org` it
sets them on the GitHub repository of the current directory; `--org` sets them organization-wide for
all repositories. `--dry-run` prints `NAME=value` lines without setting anything. It needs the
`aws` and `gh` CLIs, logged in, and does not touch SSM. Exits 1 if the stack cannot be described or
is not a Centaur stack, or if no repository can be detected.

```sh
cd ~/dev/garden && centaur repo vars
centaur repo vars --org acme --dry-run
```

## Supplying secrets

For each secret the CLI needs, in order:

1. The environment variable `CENTAUR_BOT_<NAME>`, where `<NAME>` is the secret name uppercased
   with `-` replaced by `_`: `CENTAUR_BOT_TOKEN`, `CENTAUR_BOT_SIGNING_SECRET`, and `CENTAUR_BOT_GITHUB_TOKEN`. An empty
   variable counts as unset.
2. If stdin is not a terminal, one line per remaining secret, in the order of the table above
   (Slack: token, then signing secret).
3. If stdin is a terminal, a hidden prompt (`token: `, input not echoed) per remaining secret.

Values are trimmed. A missing or empty value aborts with `Missing value for <name>.` before
anything is written. Variables are shared across bots, so set them per invocation:

```sh
CENTAUR_BOT_TOKEN=123:abc centaur bot add garden --platform telegram
printf '%s\n%s\n' "$SLACK_BOT_TOKEN" "$SLACK_SIGNING_SECRET" | centaur bot add notes --platform slack
```

## Errors

Errors are printed to stderr and the exit code is 1.

| Message | Cause |
|---|---|
| `Invalid <kind> name "<x>"` | Bot name or destination name outside the pattern above. |
| `Unknown platform "<x>"` | `--platform` is not `telegram` or `slack`. |
| `Bot "<x>" already has a <platform> connection; remove it first.` | `bot add` on a platform the bot is already on. |
| `Unknown bot "<x>".` | A bot command or `access`/`admin claim` on a bot with no parameters. |
| `Bot "<x>" has several connections (<platforms>); pass --platform.` | `bot remove`, `access` or `admin claim` without `--platform` on a bot with more than one connection. |
| `Bot "<x>" has no <platform> connection.` | `--platform` names a platform the bot is not on. |
| `Bot "<x>" has no connections.` | `access` or `admin claim` on a bot with only a repo binding or leftovers. |
| `Cannot read <path>: no such file` | `config check` on a path that does not exist. |
| `<path> is invalid:` followed by issues | `config check` on a file that fails validation. |
| `<file> already exists; pass --force to overwrite it.` | `bot export` to an existing path. |
| `<n> parameters already exist with another value; pass --force ...` | `bot restore` into a store holding different values. |
| `Verification failed: <name> does not read back as written.` | `bot restore` found a copy that differs from its source. |
| `No GitHub token is stored.` | `github-token remove` with nothing stored. |
| `Bot "<x>" is bound to <repo>; run "centaur bot unbind" first.` | `bot remove` of a bot's last connection while bound. |
| `Bot "<x>" is not bound to a repo.` | `bot unbind` on an unbound bot. |
| `Destination "<x>" on <platform> is bound to a thread owned by bot "<y>".` | `destination set` over a thread another bot owns. |
| `Destination "<x>" not found on <platform>.` | `destination remove` with no such name. |
| `Unknown kind "<x>": expected chat or user.` | `access` with a kind other than `chat` or `user`. |
| `Approved <kind> <id> not found.` / `Blocked <kind> <id> not found.` | `access revoke` / `unblock` with no such entry. |
| `No admin is set for <platform>.` | `admin remove` for a platform with no admin. |
| `No admin is set for <platform>: approvers have no effect without one. ...` | `approvers add` on a platform with no admin. |
| `<id> is the admin for <platform>, who is always an approver.` | `approvers add` of the admin's ID. |
| `Bot "<x>" already has 10 approvers on <platform>; remove one first.` | `approvers add` over the cap. |
| `Approver <id> not found.` | `approvers remove` with no such entry. |
| `"<id>" is not a valid <platform> user ID.` | `approvers add` or `remove` with an ID outside the platform's alphabet. |
| `Cannot block <id>: they are the admin for <platform>.` | `access block <bot> user <id>` for the admin. |
| `No pending claim for bot "<x>".` | `admin claim --cancel` with no pending claim for that bot. |
| `Could not look up the bot's username from Telegram: ...` | `admin claim` for a Telegram bot when `getMe` fails (bad token or network). |
| `--ttl-minutes must be a whole number from 1 to 1440.` | `admin claim` with a bad TTL. |
| `Missing value for <name>.` | A secret was not supplied by env, stdin, or prompt. |

AWS errors (expired credentials, missing permissions, wrong region) surface unmodified.

## Example: onboarding a Telegram bot

After creating the bot with BotFather (see [onboarding.md](onboarding.md#maintainer-once-per-bot-and-group)):

```sh
export AWS_PROFILE=centaur AWS_REGION=us-east-1
centaur bot add garden --platform telegram      # paste the BotFather token at the hidden prompt
```

Then push the repo's config; its `register` job binds the bot (`bots/garden/repo`) and sets
the webhook. Run `centaur admin claim garden` and open the link to become the admin; chats and users then arrive as access requests. If you already know an ID, `centaur access approve garden
chat <id> --name "Garden Club"` or `centaur access approve garden user <id>` approves it directly.
To add Slack later, run `centaur bot add garden --platform slack` (token, then signing secret).
To retire the bot, run `centaur bot unbind garden` and `centaur bot remove garden` (once per
connection when it has several, with `--platform`).
