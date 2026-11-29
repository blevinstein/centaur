# Turn lease: serializing a bot's turns in the Lambda layer

Status: proposal, nothing built (bead centaur-02f). No code, workflow or infra file changed. Live
Actions behavior and the live table were not inspected; every GitHub semantic below is taken from
this repository's docs, not tested.

## Summary and recommendation

**The premise has partly moved.** The bead asks for an alternative to GitHub concurrency groups that
avoids dropped pending runs. The repo no longer relies on the one-pending-run behavior: every turn
workflow already uses one per-bot group `centaur-<bot>` with `cancel-in-progress: false` and
`queue: max` (`.github/workflows/centaur-turn.yml:16-19`, `centaur-comment-turn.yml:57-60`,
`src/workflows/bot-group.ts`, `docs/workflows.md` "One turn per bot"). With `queue: max` up to 100
runs wait per group and none is cancelled below that, so a burst of messages does not drop runs. What
is left is narrower (see [What can be lost or answered twice](#what-can-be-lost-or-answered-twice)):
a run cancelled past the cap or by hand before it started, a turn that times out or is cancelled
mid-run, a failed marker write that answers twice, and wasted no-op runs.

**Recommendation: option (c), staged. Keep the GitHub group as the only serializer. Add a per-message
dispatch ledger in the Lambda layer, cleared by the existing `unreact` call, and later a bounded
sweeper that re-dispatches entries that vanished without a trace.** Do not build a lease now.

Why not the lease: it must serialize turns that run for up to 30 minutes in a runner the Lambda cannot
see. Releasing it needs the runner to call the poster on every exit path, and a runner that dies
leaves the bot blocked until a TTL passes (long, because a healthy turn runs 30 minutes; a short TTL
needs a heartbeat that itself can fail). It adds two deploy-order constraints and a second source of
truth beside GitHub's group, which must stay as a safety net anyway, so there would be two
serializers that can disagree. All of that buys only the residual cases above, and the ledger covers
the one real loss (a run that vanished) with a smaller blast radius.

The lease becomes worth it only if the maintainer wants a property the group cannot give: per-thread
parallelism within a bot, or running on GitHub Enterprise Server (no `queue: max`). See
[Open decisions](#open-decisions).

## How turns are serialized today

| Piece | Where | What it does |
|---|---|---|
| Receiver dispatch | `src/lambda/message-handler.ts:158` (`dispatchMessage`), `github.ts:33` | After access checks, stores attachments, adds the 👀 reaction, then POSTs a `repository_dispatch` `centaur-message` with `bot`, `thread_id`, `thread_key`, `message_id` (`src/dispatch-payload.ts`). 10 s request timeout. Throws on non-2xx. |
| Other dispatchers | `mcp-approvals.ts:145`, `access-decisions.ts` | Resume a thread after an MCP or access decision; same `dispatchMessage`. |
| Failed dispatch | `src/lambda/redelivery.ts` | A handler failure releases the SDK dedupe key and answers 500 so the platform redelivers; after `MAX_REDELIVERIES` (2) it removes 👀 and tells the sender to resend. The dispatch is the last step, so earlier side effects repeat on redelivery. |
| Group | `centaur-turn.yml:16-19`, `centaur-comment-turn.yml:57-60`, scheduled via `resolve-schedule` | One group per bot for chat, PR-comment and scheduled turns. `queue: max` (github.com only), no FIFO guarantee. |
| Processed marker | `src/workflows/aws.ts:167-211`, `transcript.ts:23-32`, `finish.ts:495` | S3 object `sessions/<bot>/<thread>/last-processed` holds the last message `prepare` read. `prepare` takes every human message after it (`prepare.ts:264`); none pending means `skip`. `finish` writes it after the reply, best effort (REL-006). |
| PR comments | `pr-comments.md` "Not losing comments to concurrency", `pull-request-comments.ts:231` | A comment turn lists every human comment newer than the agent's last marked comment; it never touches the chat marker. |
| Timeout and failure | `centaur-turn.yml:45-47`, `notify-failure`, `finish.ts:564` | `if: failure()` posts a notice; the `notify-timeout` job runs when `needs.turn.result == 'cancelled'`. Both post a notice and clear 👀 (`clearReactions`). The marker is not advanced. |

Only the group serializes; there is no state in DynamoDB about turns. The marker makes a second turn
for an already-answered message a no-op, and makes a message that arrived during a turn stay pending
for the next one (the marker is the last message read, not the bot's reply position).

## What can be lost or answered twice

Confirmed means read in code or the repo docs; the GitHub behavior is taken from the docs and not
tested.

| Interleaving | Outcome today | Class | Basis |
|---|---|---|---|
| Burst of N messages in one thread | N runs queue. Run 1 answers every message pending when it reads; later runs find nothing pending and skip. | No loss, no duplicate, up to N-1 wasted ~1 min runner starts | `transcript.ts:23`, `docs/workflows.md` "One turn per bot" |
| Messages in different threads of one bot | Serialized by the one group; each run answers its own thread. A 30 min turn blocks every other thread of that bot. | No loss; head-of-line latency | `bot-group.ts` |
| Scheduled turn plus a message | Same group, serialized. A scheduled run cancelled at the cap is not retried before its next schedule. | Scheduled run can be lost past the cap | `docs/workflows.md` |
| PR comment turn plus chat message on one thread | Same group, so they never overlap or save over each other; a comment turn never advances the chat marker. | None | `pr-comments.md` |
| More than 100 runs queued for one bot | GitHub cancels the surplus. The run is cancelled while pending, so no job ran and no `notify-timeout`. The message keeps its 👀 and stays pending until the thread's next message. | **Message unanswered, silently** (which run is cancelled, the oldest or the newest, was not verified) | `docs/workflows.md`, `pr-comments.md:168` |
| Pending run cancelled by hand or by a workflow deletion | Same as above. | **Silent loss until the next message** | inferred from the same mechanism |
| Turn exceeds `timeout-minutes` or is cancelled while running | `needs.turn.result == 'cancelled'`, so `notify-timeout` posts a notice and clears 👀. Marker not advanced; the message is retried only when the thread gets another message. If it is cancelled after the reply and before the marker write, the next turn answers again. | Visible failure; possible duplicate answer | `centaur-turn.yml:45`, `finish.ts:495` |
| Marker write fails (best effort) | Next turn answers the same messages again. | Duplicate, accepted by REL-006 | `finish.ts:495`, `HEALTH_REPORT.md` REL-006 |
| Redelivery after a timed-out dispatch that GitHub accepted | Two `centaur-message` dispatches for one message; the marker makes the second a no-op unless the first turn's marker write failed. | Rare duplicate (REL-018); the claim in REL-018 that a still-running first turn lets the second answer again does not hold while the group serializes: the second starts after the first finishes | `github.ts:33`, `redelivery.ts:14`, `HEALTH_REPORT.md` REL-018 |
| Failed dispatch (non-2xx, network) | Handler throws, platform redelivers twice, then the sender is told to resend. Admin DM from `withFailureNotice`. | Visible; recovered by redelivery or the sender | `redelivery.ts`, `dispatch-failure-notice.ts` |
| Ordering | `queue: max` is not FIFO, so thread A's later run can start before its earlier one. Harmless: each run reads all pending. | None | `docs/workflows.md` |
| Receiver not yet written the message to history when the run reads it | Not checked: whether the SDK appends to `msg-history` before the handler runs, so a fast runner could skip a message that is not yet readable. | Unverified | see "What I could not verify" |

So the only silent losses are a run that was cancelled while still pending, and a thread whose last
message had a run that timed out (loud, but not retried). Duplicates need a failed marker write or a
cancel between reply and marker.

## Options

### (a) Receiver-side queue with dispatch-on-finish

The receiver takes a per-bot lease before dispatch. If it is held, the message is only recorded; when
the running turn finishes, the runner tells the poster, which dispatches the next pending thread.

- Latency: removes the runner start for no-op runs (one dispatch per real turn). Adds a poster call at
  finish and a dispatch from the poster, which is the same path REL-008 already flagged as skipping a
  failure notice.
- Actions minutes: saves the skipped runs of a burst.
- Failure modes: the runner must call release on every exit: success, `notify-failure`, and
  `notify-timeout`. A hard kill (runner lost, `cancelled` at the platform) is covered only by the lease
  TTL, which must exceed the longest turn (30 min default, more for a longer `timeout_minutes`), so a
  crash blocks the whole bot for that long unless a heartbeat shortens it. Cancelling a workflow by
  hand while the lease is held strands the queue. Two serializers (lease and group) can disagree: the
  group still queues runs behind a run that is waiting for the lease.
- Complexity: highest. New poster operations, a dispatch from the poster, heartbeat, and a pending
  queue in the table (a list, which AGENTS.md forbids for anything counted and whose entry rows keep
  no TTL).

### (b) Runner-side lease acquired in `prepare`, wait or re-dispatch

The runner takes the lease at turn start. If held, it waits (burns minutes inside the 30 min budget) or
re-dispatches itself and exits.

- Latency: wait adds idle runner minutes; re-dispatch adds a round trip and can ping-pong.
- Actions minutes: worse than today for waiting; neutral for re-dispatch.
- Failure modes: the same release problem, plus the group already orders the runs, so a lease taken
  inside a group-serialized job is redundant: the second run would never see it held. It only matters
  if the group is removed, which loses GitHub's queue and the cap.
- Complexity: lower than (a) but adds nothing while the group stays.

### (c) Keep the group; recover what vanishes (recommended)

The group serializes. Add a Lambda-side record of "dispatched, not yet answered or failed" per
message, cleared by the existing `unreact` call (`poster.ts:357`, called by `finish` and
`notify-failure` for every processed message, `reactions.ts`). A record that survives past a grace
period was never reached by any run's `finish` or failure path: the run was cancelled while pending or
the runner vanished without the timeout job. A bounded sweeper re-dispatches it.

- Latency and minutes: unchanged on the happy path; one extra Lambda write per message and one delete
  per processed message. A re-dispatch costs one run, only after a loss.
- Failure modes: a record that is never cleared (a message `prepare` does not unreact, for example)
  causes one spurious re-dispatch per attempt cap, harmless because the marker makes it a no-op. Loops
  are bounded by an attempt cap and by clearing on failure: a timeout or failure clears the record
  (`unreact` runs in `notify-failure`), so a poison message is reported once, not retried forever.
- Complexity: lowest of the three for the first slice (a write and a delete); the sweeper needs a way
  to list records, which `StateAdapter` lacks (see [Data model](#data-model)).

| | (a) receiver queue | (b) runner lease | (c) ledger and sweeper |
|---|---|---|---|
| Fixes cap or cancelled-pending loss | yes | no | yes |
| Fixes timeout, then silent until next message | partly (dispatch-on-finish does not run) | no | no, by design (user is told) |
| Fewer no-op runs | yes | no | no |
| Per-thread parallelism | possible | possible | no |
| New crash and stuck-bot mode | yes | yes | no |
| Second serializer to keep in step | yes | yes | no |
| Deploy-order constraint | both directions | both directions | none required |
| Needs infra change | no | no | sweeper: EventBridge rule, **[HUMAN APPROVAL]** |

## Lease design, if the maintainer wants it anyway

Kept here so the choice is informed; the recommendation is not to build it.

### Data model

The SDK's `StateAdapter` already has a token-conditional lock: `acquireLock(key, ttlMs)` takes a
`setIfNotExists`-style conditional put that also accepts an expired row (it compares `expiresAt`, not
`ttl`), `releaseLock(lock)` deletes only if the token matches, `extendLock(lock, ttlMs)` extends only if
the token matches (`@blevinstein/chat-state-dynamodb` `index.mjs:146-211`). That is the compare-and-delete
the state model proposal says the plain primitives lack, so a lease should be a SDK lock, not a hand-built
`setIfNotExists` (AGENTS.md: a hand-built conditional takes a short lock and re-checks).

| Record | Key (under `bot:<bot>:`) | Value | TTL | Writer | Atomicity |
|---|---|---|---|---|---|
| Turn lease | lock key `turn` | holder token, `expiresAt` | lease TTL, extended by heartbeat | receiver or poster on acquire; poster on `extend` and `release` | native token-conditional |
| Holder info | `turn-lease:holder` | run URL, thread key, started at | lease TTL | poster at acquire | plain `set`, informational |
| Waiting list | `turn-queue` | thread IDs (list) | none on rows | receiver | none; forbidden pattern |

The lock key is per bot because the state prefix is `bot:<bot>:` (`registry.ts:32`) and a bot name
cannot contain `:` or `#` (`schema.ts:35`), so a repository that never releases blocks only its own
bot. The token has to travel to the runner (a new dispatch field or a poster response) and be sent back
at `extend` and `release`; the poster reconstructs a `Lock` from `{threadId, token}` (the adapter reads
only those two, unverified for the poster path).

### Sequences

```
Happy path (a)
  Platform -> Receiver: message M
  Receiver: acquireLock(turn) -> token T          (held: record M in turn-queue, stop)
  Receiver -> GitHub: dispatch {M, T}
  Runner prepare: poster extend(T)                (heartbeat every few minutes during the agent)
  Runner finish: reply, marker, unreact, poster release(T) -> poster pops turn-queue, dispatches next
  GitHub group: still serializes as a safety net

Runner crash (hard kill, no notify)
  Heartbeat stops; lease expires after TTL (minutes); the next message's acquire succeeds.
  turn-queue entries wait until then. notify-timeout cannot release if it has no token.

Cancelled run
  needs.turn.result == 'cancelled' -> notify-timeout posts notice, calls release(T) with the
  payload's token; if the run was cancelled while pending it never held T, so nothing to release
  but M is never started (the cap loss again, unless the receiver-held queue dispatches it).

Duplicate delivery of M
  Receiver: acquire fails (held by M's own earlier dispatch): M recorded again in turn-queue.
  Marker makes the later run a no-op; the queue must dedupe by message ID.

Two messages racing
  acquireLock is atomic: one wins, the other is queued. Both orders are valid.

Lease expires during a 30 min turn
  Heartbeat missed (poster 5xx, network): another receiver acquires T2 and dispatches a second turn.
  The group still serializes the runs, so the second waits; if the group is removed, two turns run
  on one repo. extend after expiry must fail loudly and the runner should stop, which it cannot do
  cleanly mid-agent.
```

### Deploy order and migration

Consumer workflows run actions at `@main` against whatever Lambda is deployed, so a new runner must work
against an old Lambda and an old runner against a new Lambda.

- New runner, old Lambda: `extend` and `release` are unknown poster operations (strict schema). The
  runner must treat an unknown-operation error as "no lease" and continue.
- Old runner, new Lambda: the receiver acquires a lease no one releases. It would block the bot until
  TTL. The Lambda must therefore enforce the lease only for dispatches whose runner declared support
  (a payload field set by the new receiver and echoed back), or fall back to the group alone.
- Migration: none for data; turn on per bot behind a stack parameter, deploy Lambda first, then runner.

This two-way compatibility is most of why the lease costs more than option (c), whose ledger is
write-only for an old runner (the `unreact` call already exists) and ignored by an old Lambda.

## Recommended design: dispatch ledger, then sweeper

### Ledger

- **Key** `dispatched:<messageId>` under `bot:<bot>:` (per bot, so no cross-bot reach). The message ID
  is already unique per thread; a Telegram message ID is only unique per chat, so key by
  `<threadKey>:<messageId>` (`src/thread-key.ts`, no raw thread ID in a key).
- **Value** `{ threadId, messageId, at, attempts }`. **TTL** a few hours, longer than the sweep grace,
  shorter than the history window.
- **Writer** the receiver, immediately after a successful `dispatchMessage`. Written after, so a failed
  dispatch leaves no record and redelivery handles it; the record is only for dispatches GitHub
  accepted. The resume dispatches (MCP, access) write it too.
- **Clear** the poster's `unreact` handler deletes `dispatched:<threadKey>:<id>` for each message ID it
  receives, in the same call, whether it removed the reaction or not. Every turn path already calls
  `unreact` for its processed messages, including `notify-failure` and the `notify-timeout` job.
- **Atomicity** none needed: one key per message, one writer, deletes by exact key. No counter, no
  list, no compare. The `attempts` field is read-modify-write by one sweeper at a time (see below).

### Sweeper (later slice)

A scheduled Lambda (or the receiver on the next message) lists a bot's records older than a grace
period (longer than `timeout-minutes` plus queue wait), re-dispatches the oldest, and bumps `attempts`;
past a small cap it stops and sends the admin the existing failure notice instead. Listing by key prefix
is not a `StateAdapter` operation, so the sweeper depends on the `CounterStore`/`SlotStore` port
proposed in [state-model](state-model.md) (a `Query` on the `bot:<bot>:#kv#dispatched:` partition
prefix is not available either: every record has its own `pk`, so the port would need a per-bot index
item, or the table needs a sort-key layout change). This is the main unresolved cost; if it is not
acceptable, stop after slice 2 and treat the ledger as an observability aid for `centaur chat tail`.

### Effect on minutes and latency

Happy path: none beyond two table calls per message. Reduces nothing in no-op runs (not a goal;
coalescing would need the lease). A recovered loss costs one run and the grace period of latency.

## Tests

Existing interleaving helpers fit: `suspendDuringDecision` (`test/helpers/mcp-approvals-fixtures.ts`)
and `holdStaleVerdicts` (`test/helpers/access-fixtures.ts`) pause both sides with deferred gates;
tests must not use `acquireLock` as a synchronization probe or sleep past a TTL (fake `Date`,
AGENTS.md).

- Ledger write after a successful dispatch and not after a failed one (fake dispatcher that throws).
- `unreact` clears the record for each ID, including when removing the reaction fails.
- A burst: N messages, one `unreact` of N IDs leaves no records.
- Sweeper: a record past grace is re-dispatched once, `attempts` is capped, a cleared record is not
  re-dispatched; two sweepers racing (hold both reads, as `holdStaleVerdicts`) re-dispatch at most
  one extra no-op turn, which the marker absorbs.
- Interleaving tests for the marker semantics today (message arriving during a turn stays pending; a
  failed marker write answers twice) belong in slice 1; they pin the table above. Real DynamoDB
  behavior of the record goes in a `*.dynamo.test.ts`. No test reads a workflow file's literals
  (AGENTS.md).

## Security

- Records are per bot (`bot:<bot>:` prefix), so one bot cannot read, clear or starve another's. The
  poster derives the bot from the verified OIDC claim and the thread (`requireCaller`), and `unreact`
  already requires the caller; a repository can clear only records of messages in its own bot's
  threads.
- A repository that never calls `unreact` leaves records that the sweeper re-dispatches up to the
  attempt cap, so it can spend only its own repository's Actions minutes and its own admin's notices.
  Dispatch goes to the bot's bound repository only.
- The ledger holds thread key and message ID, no message text, and keeps raw thread IDs out of
  key names. It is within the inspection role's existing table read (SEC-007 lists the table's
  contents); the `threadId` value is the same data `thread-state` already holds.
- With the lease option: a never-releasing repository blocks only its own bot until TTL.

## Slices

| # | Slice | Size | Independent | Needs approval |
|---|---|---|---|---|
| 1 | Tests that pin today's behavior (burst, marker failure, cancel before marker, duplicate dispatch) and correct the REL-018 note about serialization | S | yes | no |
| 2 | Ledger: receiver writes after dispatch, poster `unreact` clears; no sweeper | S | yes; old runner and old Lambda both work | no |
| 3 | `chat tail` or a CLI command shows records older than the grace period | S | after 2 | no |
| 4 | Per-bot index port (from state-model slice 1 or 2) so records can be listed | M | after 2 | no |
| 5 | Sweeper: bounded re-dispatch, admin notice at the cap | M | after 4 | **[HUMAN APPROVAL]** (EventBridge rule, CFN, DeployPolicy check) |
| 6 | Lease (a), only if per-thread parallelism or GHES is wanted | L | after 2 | yes |

## Open decisions

1. Is silent loss of a cap-cancelled or hand-cancelled pending run worth a sweeper (slice 5), or is
   a visible `chat tail`/CLI listing (slice 3) enough? It needs a per-bot listing the table lacks.
2. Is per-thread parallelism within a bot wanted? It is the one thing only a lease or a per-thread
   group buys, but turns share the repository and thread branches today (`docs/workflows.md`), so it
   needs an isolation design first. Without it, option (c) stands.
3. Should a timed-out or cancelled turn retry once instead of notifying only? It risks repeating
   side effects (pull requests, posts); the ledger clears on failure so today's behavior is kept.
4. Is GitHub Enterprise Server a target? It has no `queue: max`, and the whole current design assumes
   it.
5. The attempt cap and grace period values (decided with the code, not here).

## What I could not verify

- **Which run GitHub cancels past the 100 cap** (oldest or newest) and whether a cancelled pending run
  produces any event or notice; the docs say only that runs beyond the cap are cancelled.
- **Whether `needs.turn.result == 'cancelled'` fires for a job that hit `timeout-minutes`** (the
  HEALTH_REPORT open question under REL-005) and whether a cap-cancelled run starts any job at all.
- **That the SDK appends the incoming message to `msg-history` before the handler dispatches**, so the
  runner's `read` always sees it; a race there would skip a message that the marker then covers.
- **Whether the poster can rebuild an SDK `Lock` from `{threadId, token}`** and extend or release it
  across Lambda invocations; `extendLock` and `releaseLock` read only those fields in the adapter source.
- **Which turn paths skip `unreact`** (for example a turn whose `relevant` messages were all filtered):
  a record that is never cleared costs one harmless re-dispatch, but the count was not measured.
- **Live table size and write cost** of one extra item per message; not measured, small by
  construction (pay per request).
- **Whether the CD deploy role can add an EventBridge rule**; AGENTS.md says to check `DeployPolicy`.
- **Lambda concurrency on the receiver**: whether two containers can both read a record at once is
  assumed possible and handled by the marker.
