# Turn context: keeping what a turn did for the turns after it

Status: **proposal**. Nothing here is built. Terms (turn, poster, marker, session bucket, context
policy) are defined in [plan.md](../plan.md) and [workflows.md](../workflows.md). It builds on the
[context policies](../workflows.md#context-policies), the [chat context tools](../chat-context.md) and
the [transcript budget](../workflows.md#transcript-budget).

Claims about vendor behavior that were not checked against the raw vendor page or a live run are
marked **(unverified)**.

## Problem

A thread with several turns loses most of what each turn did. Under `transcript`, the default in
every config in this repository, the next turn sees only the chat messages:

| What a turn had | Where it lives today | Next `transcript` turn sees it? |
|---|---|---|
| 1. The prompt (`.centaur-turn/prompt.md`: instructions, transcript, pending messages) | The runner's workspace; discarded with the runner | Rebuilt from scratch; the pending messages reappear as transcript lines |
| 2. Thinking and intermediate text | The Claude Code session file `~/.claude/projects/<cwd>/<id>.jsonl` and the action's execution file, both discarded | No |
| 3. Tool calls and their results (MCP, `WebFetch`, `Read`, chat tools) | Same as 2 | No; only whatever the agent chose to put in its `reply` |

So a follow-up such as "what was the second result?" or "use the same numbers as before" makes the
agent redo the lookup, or guess. Item 1 matters least: the next turn rebuilds its own prompt, and the
old one is useful mainly for debugging. Items 2 and 3 are the real loss.

### The `resume` policy already keeps all three, with gaps

`resume` saves the session file to `sessions/<bot>/<thread>/<session_id>.jsonl` in the session bucket
and restores it with `--resume` ([workflows.md](../workflows.md#context-policies)). The prompt, the
thinking and the tool results are all in that file. It is not the default, and it is not a full
answer:

- **Opt-in and hard to reach.** `/resume` is Telegram-only (Slack rejects a leading `/`), so a Slack
  thread gets `resume` only from `context.default` or a prompt's `context`.
- **Saved only on success.** `finish` saves the session (`src/workflows/finish.ts`, `saveSession`);
  `notify-failure` does not, so a turn that fails or hits `max_turns` after an hour of tool calls
  leaves nothing for the retry.
- **Blind to the chat between turns.** A resumed turn shows only the pending human messages. What
  lands in the thread outside the session is missing: the `Pull request: <url>` line `finish`
  appends, a post from another prompt into a shared persistent thread, other bots' messages,
  `post_update` progress messages once [mid-turn updates](mid-turn-tool.md) exist.
- **Cost grows with the thread.** Every turn replays the whole session, tool results included. Turns
  in a chat thread are usually minutes to hours apart, so the prompt cache has typically expired and
  the whole session is billed at the uncached input price (cache TTLs **(unverified)** for the
  configured provider).
- **Compaction still loses detail.** Long sessions rely on Claude Code's automatic compaction
  ([plan.md](../plan.md#context-management)), which summarizes old tool results; the exact data item 3
  asks for is what goes first.
- **Opaque.** Nobody can see what an earlier turn retrieved without downloading the `.jsonl` from S3.
- **Coupled to one runtime.** The file is Claude Code's private format; a provider or model switch
  mid-thread replays thinking blocks produced by another model **(unverified: whether that is
  rejected or ignored)**.

`resume` stays available. The proposal below is about the default path, and fixes the
save-on-failure gap for `resume` as a side effect.

## Options

### Where the record lives

| Option | Fit |
|---|---|
| **S3 session bucket, under the thread's existing prefix** | Recommended. Already encrypted, private, written by the runner's OIDC role (`sessions/*`), and expired by the `SessionExpirationDays` lifecycle rule. No template, IAM or deploy change. Records of a few hundred KB to a few MB cost nothing to speak of. |
| S3, a new `turns/` prefix | Same, but needs a new IAM statement and lifecycle rule in `infra/centaur.yml`, so a manual CloudFormation deploy (**[HUMAN APPROVAL]**). Only worth it for a separate retention. |
| DynamoDB state table | Poor: 400 KB item limit, and tool results are large. At most a small index, which S3 listing makes unnecessary. |
| GitHub (artifact, job summary, a branch) | Ruled out: message text and tool output stay out of GitHub ([Keeping content out of GitHub](../workflows.md#keeping-content-out-of-github)). |
| A hosted conversation store (a vendor sessions API) | Ruled out for now: replaces `claude-code-action` as the runtime, a much larger change than the problem. |

### What the next turn gets

| Option | How | Assessment |
|---|---|---|
| A. Default to `resume` | Flip `context.default`; fix save-on-failure and inject out-of-session chat messages | Smallest diff. Keeps every gap above except the first two: whole-session replay cost, compaction loss, opacity, runtime coupling. |
| B. Deterministic digest | Next to each bot message in the transcript, a fenced block listing that turn's tool calls: tool name, abbreviated input, result size and the first few hundred characters of each result | No model judgment, cheap, inspectable. Truncated results lose exactly the detail a follow-up asks for; noisy for tool-heavy turns. |
| C. Agent-written notes | A new optional structured-output field, `notes`: what the turn looked up, the key facts and numbers, and what it concluded, for its next turn. Never posted; rendered next to the bot message in later transcripts | High signal per character, and it is the useful residue of item 2 (thinking) without replaying it. Depends on the model writing good notes; it can omit what a follow-up needs. |
| D. Tools on demand | `list_turns` and `read_turn` on the `centaur-chat` server: the full record of an earlier turn in this thread (prompt, tool calls with full results, thinking), paged | Pay only when needed; the agent chooses depth. Needs the chat server on for the turn. |
| E. Show it in the chat | Post the record, or a summary of it, into the thread | See [In the chat](#in-the-chat). Not a way to feed the next turn: anything posted re-enters the transcript and its budget. |

**Recommendation: record every turn, then C + B + D.** The same shape the chat context tools chose
(a small always-on hint, tools for depth; [chat-context.md](../chat-context.md#options)): notes give
the agent the gist without asking, the digest is a floor for when notes are thin, and `read_turn`
reaches the exact result when a follow-up needs it. Ship in that order; B may prove unnecessary once
C is live.

## Design

### Turn record

Written for every turn that has a thread, whatever its policy, by `finish` and by `notify-failure`
(best effort, a warning on failure, like the session save). Key:
`sessions/<bot>/<thread>/turns/<run id>-<run attempt>/` in the session bucket, holding:

| File | Content |
|---|---|
| `session.jsonl` | The raw Claude Code session file, as `resume` already saves it. |
| `prompt.md` | The turn's `.centaur-turn/prompt.md`. Small; for debugging and for `read_turn`. |
| `record.json` | A normalized record derived from the action's execution file: `runId`, `model`, `policy`, `startedAt`, `outcome` (`replied`, `ignored`, `failed`, `max_turns`, `suspended`), the reply's message ID(s) from the poster's `post` result, the pending message IDs, the pull request, `notes`, and the ordered steps (`text`, `thinking`, `tool_use` with input, `tool_result` with content and size). |

`record.json` is parsed with the message types exported by the Claude Agent SDK (a type-only
dependency), not a hand-written schema of the execution file, and parsed tolerantly: an unknown
block type is kept as `{ type, raw }` rather than failing the turn. Whether the execution file
carries thinking blocks under `claude-code-action` is to confirm live **(unverified)**; the session
file does, so the record falls back to it.

**One fix this needs.** `createThreadStore` (`src/workflows/aws.ts`) lists the thread prefix without a
delimiter and `restoreSession` takes the first key ending in `.jsonl`, so a `turns/*/session.jsonl`
would be restored as the `resume` session. List with `--delimiter /` (top-level names only) before
writing any record.

**Linking a record to the chat.** `finish` already gets the reply's `messageId` from `post`. The
record stores it, so `prepare` joins records to transcript messages by ID with one S3 list and a get
per record it shows (at most the records whose bot message survived the transcript budget).

**Retention.** The `sessions/` lifecycle rule expires each object `SessionExpirationDays` (default 30)
after it was written, so a long thread loses its oldest records while the thread goes on. That
matches the stored-history window (`HistoryTtlDays`, default 7, on Telegram) closely enough; a
separate retention is the only reason to take the `turns/` prefix option.

### Notes (option C)

- A new optional field `notes` in `replyFields` and `replyOutput` (`src/workflows/prompt.ts`), the
  rename in `extractResult`, and [workflows.md](../workflows.md), per `AGENTS.md`. Capped (say 2,000
  characters, a constant in `prompt.ts`); longer notes are cut with the usual marker.
- One paragraph of guidance in `src/workflows/instructions/chat.md` (overridable): record lookups,
  identifiers, numbers and decisions a follow-up is likely to need; not the reply again.
- Rendered in the transcript right after the bot message it belongs to, fenced and labeled:
  `notes you wrote for yourself in that turn; they may repeat untrusted tool output`.
- Charged to `context.transcript_max_chars` together with their message, so they are dropped with
  it, oldest first. A separate budget is [Decision 3](#decisions).
- Under `resume` the field is still recorded (cheap) but not rendered: the session already has it.

### Digest (option B)

Built in `prepare` from `record.json`, under the notes: one line per tool call, `tool(input…) →
N chars: first 300 characters…`, at most 20 lines per turn, built-in noise (`Read` of
`.centaur-turn/prompt.md`, the structured-output call) left out. Charged to the same budget. Off when
notes alone prove enough.

### Tools (option D)

Two tools on `centaur-chat`, registered when the server runs and the thread has records:

| Tool | Does |
|---|---|
| `list_turns` | Earlier turns of this thread: handle (`turn-1`, oldest first), time, outcome, tool-call count, the first line of the reply. |
| `read_turn` | One turn by handle: `part` = `notes`, `steps` (paged by step index, each tool result clipped to 8,000 characters with its full size shown), or `prompt`. |

The runner already holds the AWS credentials that can read the session bucket, so these read S3
directly through `ThreadStore`; they need no poster operation. Handles are opaque, like thread
handles, so the run IDs stay out of the agent's context. The chat server today starts only with
`chat_tools.scope: chat` or `progress`; the turn tools would add a third switch, `chat_tools.turns`
(default on once built, since they only read the thread's own turns). Output is fenced as untrusted,
like chat tool output.

### Config

```yaml
context:
  default: transcript
  turn_notes: true        # notes field and their rendering; also gates the digest
  turn_digest: false      # option B
chat_tools:
  turns: true             # list_turns / read_turn
```

The record itself is not configurable: it is the cheapest part and what the other three need. The
schema, [config.md](../config.md), `test/config.test.ts` defaults and hand-built fixtures change with
it.

## In the chat

Showing the record to people is a separate want from feeding the next turn. Chat is a poor home for
it: whatever is posted enters the transcript, the budget and other people's notifications, and tool
results may hold data that was fine for the agent but not for the channel.

| Option | Slack | Telegram | Assessment |
|---|---|---|---|
| One-line footer under the reply ("4 tool calls: 2 searches, 2 reads") | Block Kit `context` block | Plain line | Cheap, no content leaks. The poster strips it from transcripts so it costs no budget. |
| Collapsed detail | No native collapsible block; long messages are cut with "Show more" **(unverified)**; a file snippet uploaded as a thread reply shows a collapsed preview **(unverified)** | Expandable blockquote in HTML parse mode, Bot API 7.4+ **(unverified)**; whether the Chat SDK adapter passes it through is unknown | A real accordion only on Telegram. Still posts tool output into the chat. |
| Link to a rendered trace page | Same on both: a page served by the Lambda function URL behind a signed, expiring token | | A new public endpoint and a bearer link to tool output; worth it only alongside the [hosted](hosted.md) HTTPS work. A presigned S3 URL from the runner lasts at most as long as the role session **(unverified: about an hour by default)**. |
| CLI | `centaur turns show <bot> [--thread-key <key>] [--turn <n>]`, next to `centaur chat tail` | | Recommended for people. Maintainer-only, no new surface. Prints tool output, so it follows the same no-ID rules as `chat tail`. |

**Recommendation:** the CLI first; the one-line footer as an opt-in (`chat_tools.footer`) if people
want a hint in the chat; no collapsed detail or links for now.

## Privacy and trust

- **Same exposure class as `resume`.** The record holds what a `resume` session file holds today:
  chat text, tool output and anything a tool returned, including secrets an MCP server or shell
  printed. It lives in the same bucket under the same encryption, role and expiry. What changes is
  that every thread now has one, not just `resume` threads. The runner role can read every bot's
  `sessions/*`, the cross-repo finding tracked as SEC-002 in [HEALTH_REPORT.md](../HEALTH_REPORT.md);
  records inherit it and its fix.
- **Injection that persists.** Notes are written by the agent after it read untrusted input. An
  injected instruction that the agent copies into its notes reappears in every later turn of the
  thread, labeled as the agent's own words. The label says notes may repeat untrusted output, they
  are fenced like transcript messages, capped, and scoped to one thread. `resume` has the same
  property with no label.
- **No content in GitHub.** Records are written from trusted steps (`finish`, `notify-failure`) to
  S3; nothing goes to step outputs, logs or artifacts. The `turns` tools write nothing to stderr but
  `SafeError` details, like the chat tools.
- **Agent-writable inputs.** The session file and execution file are on the runner where a `Bash`
  tool can rewrite them before `finish` uploads them, so a record is as trustworthy as the turn that
  wrote it, the same as the `resume` session (SEC-006 in the health report).

## Cost

Rough sizes, to check against real records: notes ≤ 2,000 characters per turn (about 500 tokens);
a digest of 20 lines at ~350 characters is about 7,000 characters (about 1,750 tokens); both share
the existing 100,000-character transcript budget, so the worst case per turn does not grow, older
messages drop sooner. `read_turn` costs only when called. A resumed session, by contrast, replays
everything, often hundreds of KB of tool results. S3: a few PUTs and a few hundred KB per turn,
fractions of a cent.

## Implementation plan

Each step lands with tests and docs.

1. `ThreadStore`: list with a delimiter; `saveTurnRecord` and `listTurnRecords`. Write
   `session.jsonl`, `prompt.md` and `record.json` from `finish` and `notify-failure`, best effort.
   The `resume` save-on-failure fix falls out of this (save the session from `notify-failure` too).
2. `centaur turns show` in the CLI.
3. `notes`: schema field, guidance, rendering in `prepare` joined by reply message ID, budget.
4. `list_turns` and `read_turn` on `centaur-chat`, and the `centaur-chat-tools` skill.
5. Live check on Slack and Telegram (**[HUMAN ACTION]**): a turn that calls an MCP tool, then a
   follow-up that needs a detail of its result; check the notes, then `read_turn`.
6. The digest, only if step 5 shows notes are not enough.

## Decisions

Open, for the maintainer; recommendations in bold.

1. **Record every turn, not only `resume` turns.** The alternative keeps today's exposure but leaves
   the default path blind.
2. **Notes plus tools (C + D), digest only if needed**, rather than defaulting to `resume` (A).
3. **Notes share `transcript_max_chars`**, rather than a separate budget.
4. **Store under `sessions/<bot>/<thread>/turns/`**, with no infrastructure change, rather than a new
   prefix with its own retention.
5. **People see records through the CLI**; an in-chat footer only as an opt-in; no links to trace
   pages until the hosted HTTPS work exists.
6. Whether `resume` should also render notes of turns that predate a switch from `transcript`
   (**no**: the session is rebuilt from the transcript in that case, which already carries them).
