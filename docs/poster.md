# Poster operations

The poster is the same Lambda function as the receiver, entered by direct invocation
(`aws lambda invoke`, authorized by IAM through the GitHub OIDC role). The function URL stays
public for webhooks; the handler treats any event with an `operation` key as a poster request and
everything else as a webhook. See [plan.md](plan.md#poster-lambda) for where it fits.

Requests are JSON objects validated strictly (unknown keys are errors). A failure surfaces as a
Lambda `FunctionError` whose payload carries the message. The runner validates each
result against the operation's schema (`posterResultSchemas`, `src/poster-contract.ts`) and fails on a
malformed one. Bots must be fully configured and bound
to a repo (a connection's secrets under `bots/<bot>/platforms/<platform>/` plus `bots/<bot>/repo`) for every operation that takes a `bot`. `register` and `resolve-pull-request` take no `bot`.

| `operation` | Fields | Result |
|---|---|---|
| `post` | optional `token` (GitHub OIDC JWT), `bot`, `threadId`, `text`, optional `files` (at most 4 of `{ filename, data }`, `data` base64, 3 MiB per file and 4 MiB in total; `filename` is a bare name without separators or a leading dot) | `{ messageId }`; the files are uploaded through the platform adapter with the text (see [Reply files](#reply-files)) |
| `start-thread` | optional `token` (GitHub OIDC JWT), `bot`, `text`, optional `title`, optional `context` (`fresh`, `transcript` or `resume`: the policy stored on the new thread), exactly one of `destination` (a destination name, with `platform`: required when the bot has several connections, and optional `thread`: `new` (default) or `persistent`) or `fromThreadId` (implies the platform; `platform` and `thread` are rejected with it) | `{ threadId }` |
| `resolve-destination` | `token` (GitHub OIDC JWT), `bot`, `name`, optional `platform` (as for `start-thread`), optional `thread` | `{ chatId }`, plus `threadId` when `thread` is `persistent` and the destination has a bound thread, or `{ found: false }` when the name holds nothing; creates nothing |
| `read` | `token` (GitHub OIDC JWT), `bot`, `threadId`, optional `visibleOnly` | `{ messages: [{ id, userId, userName, fromBot, text, attachments, sentAt }], policy? }`, oldest first; `policy` is the context policy stored on the thread by `start-thread`, absent when none is stored (reading refreshes its expiry); `attachments` are the S3 keys of the message's stored images (see [Attachments](#attachments)); with `visibleOnly: true` the poster drops messages from senders who are not enrolled and from other bots, the same filter as `list-threads` and `read-channel`, and the thread's chat must be approved and not blocked. Without it every stored message is returned, as `prepare` needs for the dispatched thread. A thread of more than 500 messages returns only its newest 500 (counted after the `visibleOnly` filter), still oldest first, with `truncated: true`; the runner ignores the field, and the older messages fall outside its transcript budget anyway |
| `post-update` | `token` (GitHub OIDC JWT), `bot`, `threadId` (the dispatched thread), `text` (1 to 600 characters after trimming) | `{ messageId }`; see [`post-update`](#post-update) |
| `unreact` | optional `token` (GitHub OIDC JWT), `bot`, `threadId`, `messageIds` (1 to 50) | `{ results: [{ messageId, removed }] }` |
| `list-threads` | `token` (GitHub OIDC JWT), `bot`, `chatId`, `threadId` (the dispatched thread), optional `limit` (default 20, max 50), optional `includeBots` | `{ threads: [{ threadId, title, lastActivity, messageCount, participants, snippet }], scanned }`, most recent first |
| `read-channel` | `token` (GitHub OIDC JWT), `bot`, `chatId`, `threadId` (the dispatched thread), optional `limit` (default 50, max 200), optional `before` (ISO 8601 instant), optional `includeBots` | `{ messages: [{ id, threadId, userId, userName, fromBot, text, attachments, sentAt }], scanned }`, newest first; `attachments` is always empty |
| `search-chat` | `token` (GitHub OIDC JWT), `bot`, `chatId`, `threadId` (the dispatched thread), `query` (1 to 200 characters), optional `after` and `before` (ISO 8601 instants), optional `limit` (default 10, max 20), optional `includeBots` | `{ status: "ok", results: [{ channelId, ts, userId, userName?, fromBot, text, permalink?, context?: { before, after } }] }` or `{ status: "unavailable", reason, retryAfterSeconds?, tokenAgeSeconds? }`; see [`search-chat`](#search-chat) |
| `get-mcp-policy` | `bot`, optional `token` (GitHub OIDC JWT) | `{ policy }`: the text of the global MCP policy bundled with the Lambda (`mcp-policy.cedar` next to the handler), or `null` when none is deployed |
| `register` | `token` (GitHub OIDC JWT), `config` (the config file's text) | `{ bot, repo }` |
| `link-pull-request` | `token` (GitHub OIDC JWT), `bot`, `threadId`, `pullRequest` (number) | `{ linked: true }` |
| `resolve-pull-request` | `token` (GitHub OIDC JWT), `pullRequest` (number), optional `withThreadId` (boolean) | `{ found: false }` or `{ found: true, bot, threadKey }`, plus `threadId` only when `withThreadId` is true |
| `mcp-approvals` | `token` (GitHub OIDC JWT), `bot`, optional `threadId` and `messageId` (together), `servers`: `[{ name, fingerprint, summary }]` (1 to 20; `summary` at most 2000 characters), optional `suspend` (boolean; requires `threadId` and `messageId`) | `{ servers: { <name>: "approved" \| "pending" \| "denied" } }` |

All thread operations go through the bot's own Chat instance and state prefix (`bot:<bot>:`), so
the bot's posts land in the stored transcript the receiver and `read` use.

## Choosing the connection

A bot has one connection per platform it declares. Operations that take a `threadId` (`post`,
`read`, `post-update`, `unreact`, `list-threads`, `read-channel`) use the connection of the thread ID's platform
prefix, so one bot serves its Telegram and Slack threads each with that connection's token and
adapter. A bot with no connection on that platform fails with `bot "<bot>" has no connection on
platform "<platform>"`, and an ID with no known platform prefix is rejected.

`start-thread` with `fromThreadId` uses the connection of that thread's platform. With
`destination` it takes `platform` (`telegram` or `slack`); the field is optional when the bot has
exactly one connection and required otherwise (`bot "<bot>" has several connections (...);
platform is required`). `platform` together with `fromThreadId` is rejected. `link-pull-request` and
`resolve-pull-request` store and read records only and open no connection.

## `start-thread`

The destination chat comes from the request, so the poster never needs prompt names. Scheduled
runs pass `destination`, the prompt's destination name from the config, which the poster looks up
once at `/centaur/chats/<platform>/<destination>` on the connection's platform (see
[Destinations](#destinations)). The chat it holds must be approved for that connection and not
blocked. Names are scoped to a platform, so one name can mean a Telegram group and a Slack channel;
the flat `/centaur/chats/<name>` is not read, and a name that exists only on another platform is
unknown. An unapproved or blocked chat fails the request with an error that names the bot, the
platform and the name and, for an unapproved chat, the `centaur access approve <bot> chat <id>`
command that fixes it. `/new` passes `fromThreadId`, the thread the command came from, and the new
thread starts in that thread's chat, which must be an approved chat or a DM.

- **Telegram:** `createForumTopic` in the destination supergroup (the bot needs the Manage Topics
  admin right), named `title` or the first line of `text` (at most 128 characters), then `text` is
  posted into the topic. Thread ID is `telegram:<chatId>:<topicId>`.
- **Slack:** `text` is posted as a new top-level message in the destination channel; `title` is
  ignored. Thread ID is the new message's thread.

The thread is marked `createdByBot` (`BOT_CREATED_STATE` in `src/lambda/ownership.ts`) so the
receiver's ownership rule accepts human replies in it. It also gets a `thread-meta:<threadId>`
record in the bot's state (`src/lambda/thread-meta.ts`) holding the optional `context`, who set it
(`start-thread`) and when. The record expires after 90 days, refreshed whenever it is read (by
`read` and by the ownership rule), and the ownership rule accepts a reply in any thread that still
has one, which outlives the 30-day thread state. A request without `context` still writes the
record, with no policy.

## Destinations

A destination is the one store `chats/<platform>/<name>`, per platform. Its value is either a bare
chat ID (a destination with no thread, which approvals and the CLI wrote before records) or a JSON
record:

| Field | Meaning |
|---|---|
| `chatId` | The chat or channel ID, in the platform's own form. |
| `threadId` | Optional. The persistent thread (`telegram:<chat>:<topic>` or `slack:<channel>:<ts>`), bound by a `persistent` run. |
| `bot` | Set with `threadId`: the bot that owns the thread. Another bot resolving the name fails with `destination "<name>" on <platform> is bound to a thread owned by bot "<owner>", not "<bot>"`. |
| `context` | The context policy of the prompt that last posted into `threadId`, mirrored from `thread-meta`. |
| `name`, `at` | Display name and time of the last change. |

New writes (approvals, create on first use, binding) always store the record; both shapes are read.

**Resolution.** One lookup of the name. A record or bare ID is used as it is, after the approved and
not-blocked check. A name with no value is created on first use: if the connection has exactly one
approved chat, the poster writes a thread-less destination for it with a conditional create, so two
concurrent runs create one. With no approved chat, or several, it fails and names `centaur destination
set <bot> <name> --platform <platform> --chat <id>`. `resolve-destination` never creates.

**`thread`.** `new` (the default, and what a request without `thread` means) always opens a fresh
thread in the destination's chat and never reuses or changes a bound thread. `persistent`:

- posts into the record's `threadId`; with none, it opens a thread in the record's chat, binds the
  thread, the owning bot and the request's `context` to the record, and posts into it. A run holds
  a state lock on the name while it does this, so concurrent runs share one thread.
- writes `thread-meta` for the thread with `destination` set, so the record never expires, and
  rewrites the stored policy and the record's `context` on every run.
- **Telegram.** On a bound topic, a "thread not found" error from Telegram (a deleted
  topic) opens a new topic and overwrites the record; a "topic closed" error first calls
  `reopenForumTopic` and falls back to a new topic when that fails. The new topic starts with no
  transcript. A chat that is not a forum fails with `destination "<name>" is a chat without forum
  topics, so it cannot hold a thread`, and binds nothing. Any other posting error is returned and
  leaves the record alone. A live check on 2026-11-24 confirmed `Bad Request: message thread not
  found` for a post into a deleted topic and `Bad Request: the chat is not a forum` for
  `createForumTopic` in a non-forum chat. A bot with the Manage Topics right can still post into a
  closed topic, so nothing reopens one in that setup; the `TOPIC_CLOSED` text is unconfirmed for a
  bot without topic rights. `reopenForumTopic` on a deleted topic fails with `TOPIC_ID_INVALID`.
- **Slack.** With no bound thread, the poster posts the message as a top-level post in the
  record's channel; that post's `ts` is the thread (`slack:<channel>:<ts>`, built by the adapter),
  which is bound to the record. Later runs reply into it. A `message_not_found` or
  `thread_not_found` error from Slack (the thread is gone) opens a new top-level post and overwrites
  the record; the new thread starts with no transcript. Slack has no closed threads. An
  `is_archived`, `channel_not_found` or `not_in_channel` error fails with `destination "<name>" is in
  a channel that is archived or not accessible to the bot`, binds nothing and keeps the record. Any
  other posting error is returned and leaves the record alone. A DM channel works like any other
  channel. `new` opens a fresh top-level post per run, as before. The same live check confirmed
  `channel_not_found` for a nonexistent channel and `not_in_channel` for a public channel the bot
  has not joined, archived or not. Slack accepts a reply whose parent message was deleted (or never
  existed) without an error, so the replies continue under Slack's "message deleted" stub and the
  recreate path above does not trigger; only a Telegram deleted topic recreates. `is_archived` is
  unconfirmed, since it needs a bot that is a member of an archived channel.

The runner sends `thread` on `start-thread` only for a `thread: persistent` prompt, and calls
`resolve-destination` (with `thread: persistent`) before the agent runs to find the bound thread, so
this Lambda must be deployed before a config uses `thread: persistent`.

## `post-update`

A short progress message the agent posts to its own thread mid-turn (see
[mid-turn-tool.md](proposals/mid-turn-tool.md)). The caller check is the one `post` takes (the
token is verified and the bot must be bound to its repository), except that the token is always
required, whatever `REQUIRE_POSTER_TOKEN` says. Like `post`, it checks nothing about the chat or
the thread: the repository decides where its bot is active, so updates work wherever the bot is
triggered, direct messages included. The request is also bounded:

- The text, trimmed, is 1 to 600 characters; a blank text is refused.
- At most 20 updates per thread per hour (`UPDATES_PER_THREAD_WINDOW`), counted in the bot's state
  under `progress-count:<threadKey>`. The window starts at the first update and the record expires
  with it. The count is a read-modify-write, since the state adapter has no atomic increment, so
  simultaneous calls can overshoot slightly. The per-turn cap and the spacing between updates are
  the runner's, because the poster cannot see the turn.

The text is posted as written (mentions are not rewritten, as in the final reply) through
`postInThread`, so it lands in the stored transcript and, on Telegram, the chat-level history.

A post the adapter rejects (a closed or deleted Telegram topic, for instance) returns the adapter's
error; the poster never reopens or recreates a topic for an update. The operation returns no
content and logs the bot and chat ID, never the text. A Lambda that predates the operation rejects
it as an unknown operation, so deploy this Lambda before a config sets `chat_tools.progress`.

## `unreact`

Removes the bot's 👀 reaction (the one the receiver adds when it accepts a message) from each listed
message, through the adapter's `removeReaction`. A failure on one message is logged with the bot,
thread and message ID (never message content) and reported as `removed: false`; the remaining
messages are still processed, so the call only throws for an invalid request or an unknown bot.

- **Slack:** removes only the `eyes` reaction. A message that has no such reaction reports
  `removed: false`.
- **Telegram:** `setMessageReaction` replaces the bot's own reaction list, and the Chat SDK adapter
  clears it with an empty list, ignoring the emoji. That drops any other reaction the bot set on
  the message, but never other users' reactions; the bot's other reactions are the MCP approval states ([mcp-approval.md](mcp-approval.md#suspend-and-resume)). Removal is idempotent.
- Reactions on Telegram business-account threads are unsupported and report `removed: false`.

## `list-threads` and `read-channel`

Read-only views of the chat the turn was dispatched in, for the agent's chat tools (see
[chat-context.md](chat-context.md)). They take the repository from the verified OIDC claim and
require `bots/<bot>/repo` to equal it, like the pull request operations. The poster, never the
caller, enforces:

- `chatId` is approved for the bot and not blocked (the check `start-thread` uses). DMs have no
  approval, so they are refused.
- `chatId` is the chat of `threadId`, the thread the turn was dispatched for. The poster derives the
  chat from that thread ID, so a caller can read only the chat it was dispatched in. Any other
  approved chat is refused.
- Messages from senders who are not enrolled for the bot are dropped. The bot's own messages stay.
  Other bots' messages are dropped unless the request sets `includeBots`.
- Caps: `limit` above the maximum is rejected; message text is clipped to 4000 characters, titles to
  100, snippets to 200, and a thread lists at most 10 participants.

Failures log the operation, bot, chat ID, requested limit and error type, never message content.

**`scanned`** is `{ oldest: string | null, exhausted: boolean }`: `oldest` is the send time of the
oldest message examined (`null` when none was; messages from senders who are not enrolled count as
examined), and `exhausted` is `true` when nothing older was left to examine, because the stored list
or the one Slack page was the whole source. It is `false` when the read stopped at `limit` or Slack
reported an older page. When `exhausted` is `false`, a short result means only that nothing in the
examined range qualified; older messages can be read with `before`.

- **Telegram:** the Bot API has no history call, so both operations read the messages the receiver
  stored for the chat (including messages from senders who are not enrolled, which are filtered
  out here). The SDK keeps one list per thread and one per chat (`msg-history:<id>`), each capped at
  the newest `HistoryMaxMessages` messages with a `HistoryTtlDays` TTL refreshed on every append, so
  a list expires after that many days without a message. The stack parameters default to 100 and 7
  (the SDK's own defaults), are bounded to 5000 and 365, and reach the Lambda as
  `HISTORY_MAX_MESSAGES` and `HISTORY_TTL_DAYS` (`src/lambda/history-window.ts`; invalid values fail
  the cold start). The window is stack-wide, not per bot. The state adapter reads a whole list on
  every append to trim it, so the cost per stored message grows with the window; see
  [chat-context.md](chat-context.md#what-the-platforms-can-provide). The reader scans the whole
  chat list, which the window bounds. `list-threads` groups the chat list's messages by topic, so it sees only topics
  with a message among the chat's newest `HistoryMaxMessages`, and `read-channel` cannot page beyond them. `title`
  is the first line of the oldest message seen, `snippet` the newest, `messageCount` and
  `participants` count visible messages only. `before` skips messages sent at or after it. The
  poster records each message it posts (`post`, `start-thread`) in the chat's list as well
  (`src/lambda/channel-history.ts`), so the bot's own posts and threads only it has written in are
  listed. Posts made before that was added exist only in their thread's list, so older bot posts
  are missing here until the window passes. The reader calls `chat.history.thread.collect` with the
  chat's channel ID, which falls back to the stored list; `chat.channel(id).messages` does not.
- **Slack:** `list-threads` maps the adapter's `listThreads` (thread parents with replies; the title
  and snippet are the parent's text, `messageCount` is replies plus one, `participants` only the
  parent's author). `read-channel` maps `fetchChannelMessages` (top-level messages only); `before`
  becomes the `conversations.history` `latest` cursor. Filtering happens after the fetch, so a page
  can hold fewer than `limit` messages.

## `search-chat`

Slack-native search of the dispatched chat's public-channel history through
`assistant.search.context` (design: [chat-search.md](chat-search.md#slice-4-decisions-proposed)).
Slack only; it runs the same caller and chat checks as `read-channel` (bound bot, approved chat,
`chatId` is the chat of `threadId`).

**The `action_token`.** Slack requires one on every call made with a bot token. The receiver stores
the token of the latest dispatched message that carried one (`raw.action_token` of a mention, or any
direct message) in the bot's state under `search-token:<threadKey>`, with `{ token, userId,
messageId, capturedAt }` and a 10 minute TTL (`src/lambda/search-token.ts`). A message without one
never overwrites it. The token is not in the dispatch payload, the thread record or any log (the
receiver logs only that one was captured), and the poster reads it by the verified bot and the
dispatched thread, never returns it, and does not delete it. Nothing retrieved from Slack is stored.

**The call.** A plain `fetch` POST (`src/lambda/slack-search.ts`) with the bot token, the stored
`action_token`, `channel_types: ["public_channel"]`, `context_channel_id` set to the chat, the query
prefixed with `in:<#CHANNEL_ID>` after every `in:` clause of the agent's own query is removed
(Slack searches the whole workspace, and a bare `in:C...` matches nothing),
`include_context_messages`, `limit`, and `after` and `before` in Unix seconds. One Slack call per
request: no pagination and no retry.

**Filters before anything leaves the Lambda:** results whose `channel_id` is not the chat are
dropped, then those from senders who are not enrolled (the bot's own messages stay, other bots only
with `includeBots`, by `is_author_bot`); context messages from senders who are not enrolled are
dropped and each side keeps the two nearest; text is clipped to 4000 characters.

**`unavailable` reasons:** `unsupported` (Telegram, or a chat ID that is not a `C...` channel),
`no_token` (none stored), `expired` (older than the TTL, or Slack's `invalid_action_token`;
`tokenAgeSeconds` is the stored token's age), `not_enabled` (`feature_not_enabled`,
`missing_scope`), `rate_limited` (`rate_limited`, `ratelimited` or HTTP 429, with
`retryAfterSeconds` when Slack sent one). Any other Slack error fails the call with only its code.
Logs carry the bot, chat ID, error code and result counts, never the query, text or token.

## `register`

The workflow sends the JWT from the GitHub Actions OIDC endpoint, requested with the audience
configured below. The Lambda verifies the signature against GitHub's JWKS, the issuer, the
audience and expiry, and requires `repository_owner` (and the owner half of `repository`) to equal
the configured owner. The repo name comes only from the verified `repository` claim.

Then it parses `config` with `parseRegisterConfig`, which reads only `bot` and `platforms` and ignores every other key (the runner validates the full config), and, in order:

1. requires, for each platform in the config's `platforms`, that connection's `token` and
   webhook/signing secret in SSM, and fails naming the bot and platform otherwise, before any write.
   A connection in SSM that the config does not declare is left untouched and is not served;
2. refuses if `bots/<bot>/repo` holds a different repo (`centaur bot unbind` first);
3. writes `bots/<bot>/repo`, then the registry entry `registry:<bot>` =
   `{ platforms: { <platform>: { respond_to, bot_messages } } }`, one item per declared platform. The
   receiver serves a connection only while this entry lists its platform; an entry in the old shape
   (`{ respond_to }`), or none, serves nothing until `register` rewrites it, with one log line naming
   the bot;
4. for each Telegram connection, calls `setWebhook` with `<function URL>/telegram/<bot>` and the
   stored webhook secret. Slack needs no call.

Re-registering from the owning repo is idempotent. Binding is check-then-write, so two repos
registering a fresh bot at the same instant could race; the maintainer's secret creation is the
gate, which makes this a low risk.

## `link-pull-request` and `resolve-pull-request`

These map a pull request to the chat thread it belongs to, for the pull request comment turns in
[pr-comments.md](pr-comments.md). The repository is never part of the request: both operations take
it from the verified OIDC `repository` claim, as `register` does, and a request that names a
repository is rejected as an unknown key.

`link-pull-request` requires `bots/<bot>/repo` to equal the caller's repository, then writes
`pull-request:<repository>#<number>` = `{ bot, threadId }` in the state table (under the empty
registry prefix) with a 90-day TTL (`PULL_REQUEST_TTL_MS`). Linking again overwrites the record and
restarts the TTL. An unknown, unbound or differently bound bot fails the request.

`resolve-pull-request` reads the record for the caller's repository and number. It returns
`{ found: false }` when there is no record, the record has expired, or the bot is no longer bound
to the caller's repository; none of these is an error, so callers skip silently. A hit restarts the
TTL, so a pull request with activity never expires, and returns the bot and the 12-hex thread key
(`threadKey` in `src/thread-key.ts`). The raw `threadId` is returned only when the request sets
`withThreadId: true`. It is the sensitive part (a chat ID): a caller that asks for it must mask it
(`::add-mask::`) before anything else and never write it to a job output, step output, log, or any
GitHub-visible place. The thread key is what outputs and concurrency groups use.

After a comment turn, `finish` calls `link-pull-request` again for the same pull request and
thread, which restarts the TTL.

## `mcp-approvals`

Reads the admin's decision for each MCP server definition, identified by `<name>:<fingerprint>` (`summary` is shown to the admin and only length-limited). The repository comes from the verified OIDC claim and must be the bot's bound repository. For each server, in order:

1. The SSM record `bots/<bot>/mcp-approvals/<name>/<fingerprint>` exists: `approved`.
2. The `denied:mcp:<name>:<fingerprint>` state record exists (7 days): `denied`.
3. Otherwise the shared request raiser opens one request to the platform admin (one pending request per definition, 10 new requests per bot per hour, 7-day expiry) and the result is `pending`. A request over the hourly limit or one that could not be delivered is also `pending`.
4. A bot with no admin on its platform gets `denied`, no record is created, and the Lambda logs a warning with the bot and platform.

Reads are idempotent: a repeated read neither creates a second request nor sends a second DM. Without `threadId` and `messageId` (both or neither; `suspend` requires them) the operation is read-only and needs no platform, so it works for a bot on several connections: it answers `approved` or `denied` from the stored records and `pending` otherwise, and never creates a request, sends a DM or touches a pending request. A scheduled prompt without a thread uses an approved server but cannot request one. `suspend: true` marks the pending request `suspended` and records `threadId` and `messageId` on it, so the decision re-dispatches that thread; a read without `suspend` never sets or clears the flag. A suspending call also leaves the waiting reaction on the triggering message (the decided reaction when the request was decided meanwhile), best-effort. A `suspend` call that finds a server already decided, or whose request is decided while it is marked, resumes the thread with the same dispatch as the decision handler, once per call. An error reading SSM or state fails the invocation; the client treats a failed call as `pending`, never `approved`.

## Security model

Every operation that acts for a bot checks the caller. `read`, `resolve-destination`,
`list-threads`, `read-channel`, `search-chat`, `link-pull-request`, `resolve-pull-request`, `mcp-approvals` and
`register` always take a `token` (see [`register`](#register) for how it is verified) and take the
repository from the verified claim. `read`, `resolve-destination`, `list-threads`, `read-channel`, `search-chat`,
`link-pull-request` and `mcp-approvals` also require the bot to be bound to that repository, so a
repo cannot act on another repo's bot.

`post`, `post-update`, `unreact` and `start-thread` take the same check through a `token` (optional, except for `post-update`)
(`src/lambda/caller-check.ts`): the token is verified and `bots/<bot>/repo` must equal its
repository, so the bot is rejected when unbound or bound elsewhere. `get-mcp-policy` takes the
same check on the `bot` the config names, so an unbound bot is rejected too. The `register` step
therefore binds the bot first and reads the policy afterwards, as the turn does.
The workflow client
(`createPosterClient`) mints the job's token and attaches it to these four operations; when the job
has no OIDC grant it sends none.

`REQUIRE_POSTER_TOKEN` (stack parameter `RequirePosterToken`, default `false`) controls a request
that has no token:

- `false`: the request is accepted, as it was before the check existed, so a repo still on an older
  workflow version keeps working. Each such request logs a warning (`poster call without a token`
  with the `operation` and, where the request names one, the `bot`); once the logs show none, it is
  safe to flip the parameter. A token that is present is always verified, so a wrong one is
  rejected even here.
- `true`: the request is rejected. Any other value fails the Lambda's cold start rather than
  relaxing the check.

Roll out in order: deploy the Lambda (default `false`), update every bound repo to a workflow
version that sends the token, then set `RequirePosterToken` to `true`. It is on in the maintainer's
deployment; the default stays `false` so existing installs keep working. Until it is `true`, any
repo under the owner can still act as any bot by sending no token, so the isolation holds only after
the switch. The OIDC role's trust policy is limited to `repo:<owner>/*`, so callers outside the
owner never reach the Lambda.

`GITHUB_OWNER` may be the owner's login or its numeric id; an id is compared with the token's
`repository_owner_id`, which a rename does not change.

### Session and attachment storage

The session bucket holds `sessions/<bot>/<thread>/<session>.jsonl` (the agent's resumable transcript,
which contains the chat messages and tool output of that thread) and
`attachments/<bot>/<thread>/<message>~<n>.<ext>` (images and PDFs users sent). The GitHub OIDC role grants
`GetObject` and `PutObject` on `sessions/*`, `GetObject` on `attachments/*` and a prefix-limited
`ListBucket`, to every repository under the owner. A workflow in one repo can therefore read, list
and overwrite another bot's transcripts and read its attachments, including by planting a
transcript the other bot later resumes.

Per-repository isolation in IAM is not available with the current design. The role is shared by the
owner, the bot-to-repo binding lives in SSM rather than in IAM, and the role policy cannot read the
OIDC token's `repository` claim: GitHub's token reaches AWS only as the trust policy's
`token.actions.githubusercontent.com:sub` and `:aud` condition keys, and the claims are not turned
into session tags usable in the identity policy *(AWS's tag mapping is unverified here)*. Options:

| Option | Isolation | Cost |
|---|---|---|
| Accept and document (this section) | None between repos under one owner | None; consistent with the model above, where any repo under the owner can act as any bot until `RequirePosterToken` is `true` (the default is `false`) |
| One role per bound repo: trust `sub` of that repo, S3 grant on that repo's bot prefixes | Per repo | A role resource per repo and a stack deploy for each new bot or repo, plus a workflow change to pick the right role ARN |
| Poster issues presigned URLs scoped to `sessions/<bot>/<thread>` after the OIDC and binding check; the GitHub role loses its S3 grant ([hosted.md](proposals/hosted.md), slice 2) | Per bot | The poster gains S3 permissions, an HTTPS transport and a client in `src/workflows` |

Recommendation: accept the risk for a self-hosted, single-owner deployment, where the owner already
trusts every repo with its bots' tokens through the shared role, and do not add the per-repo roles,
which scale poorly. Take the presigned-URL option when the poster becomes the only holder of S3
access (hosted slice 2); it also removes the role grant. Until then keep bots with different trust
levels under different owners, or in a separate stack. Decision for the maintainer: confirm that
accepting the risk is right for the current deployment.

A hosted multi-tenant deployment additionally needs a reserved-concurrency cap on the function so
one tenant cannot exhaust it ([hosted.md](proposals/hosted.md)).

## Lambda configuration

Environment variables (set by `infra/centaur.yml`; see [deploy.md](deploy.md)):

| Variable | Used by | Meaning |
|---|---|---|
| `STATE_TABLE_NAME` | both | DynamoDB state table. |
| `GITHUB_OWNER` | poster | Allowed repository owner (login or numeric id); same value as the template's `GitHubOwner`. |
| `OIDC_AUDIENCE` | poster | Audience the workflow requests for its OIDC token (`audience=` on the token request); a fixed string agreed with the workflows. |
| `REQUIRE_POSTER_TOKEN` | poster | `true` rejects `post`, `unreact`, `start-thread` and `get-mcp-policy` requests that carry no token; `false` or unset accepts them (see [Security model](#security-model)). Any other value fails startup. |

The public function URL, used to build webhook URLs, is read from the SSM parameter
`/centaur/function-url` that the template writes (an environment variable can't reference the
function's own URL).

## Reply files

`post` posts the text, then uploads `files` through the Chat SDK adapter (a second
`thread.post({ files })`), never hand-built multipart. The text goes first and alone, so Telegram's
1024-character caption limit never cuts a reply. The bytes travel in the request, so the caps keep it under the Lambda's 6 MB payload
limit once base64-encoded; the schema enforces them again, whatever the caller checked. Slack
uploads the files to the thread with `files.uploadV2`; Telegram sends one document, or a document
media group for several files (images arrive as documents, not compressed photos). The returned
`messageId` and the chat history record are the text message's. The runner's `finish` decides which workspace files qualify
([Reply files](workflows.md#reply-files)); `start-thread` takes no files.

The text is already posted when the files go up, so a failed upload (for example Slack `missing_scope`
when the app lacks `files:write`) is logged as a warning and followed by a one-line note in the thread
naming the files; `post` still succeeds.

## Attachments

When an enrolled sender's message carries images (JPEG, PNG, GIF or WebP; a Telegram photo or an
image sent as a file) or PDFs, the receiver downloads them from the platform once and stores them in the
session bucket at `attachments/<bot>/<thread>/<message>~<n>.<ext>` before it reacts and
dispatches (`src/lambda/attachments.ts`). A file over 20 MB is skipped and the message is still
dispatched: the receiver leaves an empty marker object `<message>~<n>.oversize.<name>` in its place,
and `read` appends `[attachment too large, not stored: <name>]` to that message's text (no file key),
so the agent can tell the sender. Any other storing failure makes the receiver tell the sender and
dispatch nothing. Other attachment types are ignored, and so is a PDF whose file name does not end in `.pdf` or whose bytes do not start with `%PDF-`. The 20 MB limit (`MAX_ATTACHMENT_BYTES`) is also Telegram's bot download cap. `read` lists
the keys that exist for each message by listing the thread's prefix. A stored type in a message that has
no stored copy yet (sent before attachment storage existed, or whose upload failed) is stored by
`read` itself, rebuilding its downloader from the file ID kept in the thread history; the key is
deterministic, so a message that is already stored keeps its existing object and is never fetched
again. A failure there is logged and the message is returned without attachments. The workflow
copies the keys with its own AWS credentials, so no URLs are signed and the agent needs no network
tool. The Lambda role
has `s3:PutObject` and `s3:ListBucket` on `attachments/*` only, and objects expire after
`AttachmentExpirationDays`.

IAM for the function role: everything the receiver has. `register` writes only
`/centaur/bots/*/repo`; the receiver's access-request decisions write the approved and blocked paths
and create destinations under `/centaur/chats/<platform>/*` (without overwriting; binding a thread rewrites the record)
(see [deploy.md](deploy.md#iam)). `start-thread` resolves access with the same resolver as the
receiver (admin, approved and blocked chats). It needs
`ssm:GetParametersByPath` on `/centaur/bots` and `/centaur/chats`, `ssm:GetParameter` on
`/centaur/chats/*`, KMS decrypt, and read/write on the state table.

For callers, the GitHub OIDC role needs `lambda:InvokeFunction` on the function (not the function
URL). The workflow assumes that role for AWS access and separately requests the audience-scoped
JWT to pass as `token`.

## Design notes

- **One function, two entry points.** A single cold-start path for SSM and state; the function URL
  can't be IAM-authenticated without also locking out Telegram and Slack, so the poster is
  reachable only through `lambda:InvokeFunction`.
- **The Lambda and the CLI have separate SSM store interfaces.** The CLI needs SecureString
  writes, listing and deletion, while the Lambda only needs plain-`String` writes and deletion of
  admin claims; merging the interfaces would force each side to implement operations it never uses.
