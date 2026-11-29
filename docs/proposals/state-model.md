# State model: the Chat SDK table and centaur's own records

Status: investigation (bead centaur-kfxi), no code changed. Recommendation: stage 1 below (a small
`CounterStore` and `SlotStore` port with native conditional writes, same table and same keys); the
maintainer decides whether to go further. Live table contents were not inspected.

## Summary and recommendation

**Finding.** We do not abuse the table's physical layout: one `pk`/`sk` table with a `ttl`
attribute is a good fit for everything we keep, no item is near 400 KB, there is no hot partition,
no table scan in application code, and a bot's keys cannot collide with another bot's. What is
strained is the **logical interface**. Around twenty key patterns of centaur-owned record (category B) go
through `StateAdapter`, whose primitives are `get`, `set`, `setIfNotExists`, `delete`, lists and
SDK locks. Three needs do not fit and each cost us a workaround or a wontfix:

1. a counter (REL-011, wontfix): `admin-claims.ts:70-77`, `redelivery.ts:52-58`;
2. compare-and-delete or compare-and-set (REL-017's `lockReclaim`, REL-009's ordering):
   `access-request-store.ts:128-140`, AGENTS.md "A read-check-write across two actors...";
3. a manually maintained secondary index (subject to request, message to request) with
   hand-aligned TTLs: `access-request-store.ts:94-99, 160-164`.

The table is not the problem; the **missing seam** is. Centaur code calls `state.set(key, ...)` with
string keys built in about ten modules, so a primitive the adapter lacks can only be added by bypassing it.

**Recommendation: Option 2, staged, and only the first slice now.** Put centaur's records behind
small ports in `src/` (starting with `CounterStore` and the single-use "slot" operations), implement
them with the DynamoDB document client directly (`UpdateItem ADD`, `ConditionExpression`) **in the
same table, with the same key layout for existing records**, and give tests a memory fake. This
needs no CloudFormation change (the Lambda policy already grants `UpdateItem`,
`infra/centaur.yml:163-169`), no data migration, and is safe to deploy in any order. Do not split
tables yet (Option 3): its one real benefit, narrowing the inspection role (SEC-007), can be had
more cheaply by deleting or relocating the search-token record, and it costs a migration and a CFN
change. Contributing the primitives to the adapter fork (Option 4) is a credible cheaper
alternative for counters alone but leaves the memory adapter and `StateAdapter` type without them;
see Options.

## Inventory

Prefixes: the per-bot prefix is `bot:<bot>:` (`botStatePrefix`,
`src/lambda/registry.ts:32`), the cross-bot prefix is empty (`createState("")`, `receiver.ts:38`,
`poster.ts:172`; only `registry:*` and `pull-request:*` use it). The physical key is `<prefix>#kv#<key>` / `sk "#"` for key-value rows
(`node_modules/@blevinstein/chat-state-dynamodb/dist/index.mjs:310-312, 369-371`). Kinds: **A** the
Chat SDK needs it; **B** centaur record that merely lives in the table; **C** config that belongs in
SSM (none found in the table; see below). "Receiver" is the receiver Lambda, "poster" is the poster
Lambda that the runner calls; the runner and CLI never touch the table except `chat tail`.

| Key pattern (under prefix) | Kind | Owner | Value | TTL | Writes / reads | Atomicity or ordering need |
|---|---|---|---|---|---|---|
| `dedupe:<adapter>:<msgId>` | A | SDK (`chat` `index.js:2297`) | `true` | 10 min | receiver / receiver; centaur deletes it on failure (`redelivery.ts:59`) | `setIfNotExists`; we delete a key whose name we guess (see strain 5) |
| `slack:event-delivered:<id>`, `telegram:webhook-update:<sha>:<n>` | A | SDK adapters | marker | adapter's | receiver / receiver; centaur deletes (`redelivery.ts:96-110`) | same; names copied from private adapter code |
| `msg-history:<threadId>` (list) | A | SDK (`index.js:517-549`) | one row per message | header 7 d (`HistoryTtlDays`) | receiver and poster / poster `read`, `chat tail`, search | append then trim; entry rows have no TTL |
| `thread-state:<threadId>` | A | SDK | JSON | 30 d | receiver (`thread.setState`, `ownership.ts:42`, `thread-starter.ts:149`) / receiver | none |
| `active-turn:`, `abort-turn:`, `modal-context:`, `transcripts:user:` | A | SDK | mixed | 1 h to 24 h | SDK internal; unused by us in practice (inferred: `concurrency: "concurrent"`, `chat.ts:73`) | none |
| subscriptions `#sub#<threadId>`, locks `#lock#`, queues `#queue#` | A | SDK | marker / token | locks by TTL | SDK; centaur takes one lock `destination:<platform>:<name>` (`thread-starter.ts:213`) | lock is token-conditional, native |
| `registry:<bot>` | B | `registry.ts:147,178` | `{platforms:{respond_to,bot_messages}}` | none | `register` (poster) / receiver at cold start and per message | single writer per bot; no TTL |
| `pull-request:<repo>#<n>` | B | `pull-requests.ts:21,32,49` | `{bot, threadId}` | 90 d, refreshed on read | poster `link` / poster `resolve` | read-then-`set` refresh (lost-update window) |
| `thread-meta:<threadId>` | B | `thread-meta.ts:18,35,42` | `{context?, destination?, setBy, at}` | 90 d, refreshed on read; none for a destination thread | poster `start-thread` / receiver `ownsMessage` (`ownership.ts:33`) | read-then-`set` refresh |
| `search-token:<threadKey>` | B | `search-token.ts:35,39` | Slack `action_token`, user, message id | 10 min | receiver / poster `search-chat` | none; **a live credential** (SEC-007) |
| `access-request:<id>` | B | `access-request-store.ts:57,150` | `AccessRequest` | 7 d | receiver, poster (`mcp-approvals`) / receiver, poster | `setIfNotExists` for id; `updatePending` is read-modify-write (`:117-124`) |
| `access-subject:<kind>:<subjectId>` | B | `:59,95,99` | `true` placeholder (5 min) then request id (7 d) | 5 min / 7 d | same | `setIfNotExists` claim then `set` link: a two-step state machine |
| `access-subject-reclaim:<kind>:<subjectId>` | B | `:60,133` | `true` | 30 s | same | hand-built lock (REL-017) |
| `access-notice:<kind>:<subjectId>` | B | `:62,145` | `true` | request TTL | same | `setIfNotExists` once-only |
| `access-request-message:<channel>:<msgId>` | B | `:61,162` | request id | 7 d | same / reaction handler | secondary index (message to request) |
| `access-request-claim:<id>` | B | `:58,176` | verdict and claim time | 7 d | deciders / deciders | `setIfNotExists` single-use; `delete` to release (no compare) |
| `denied:<kind>:<subjectId>` | B | `:65,168` | `{at, approver}` | 7 d | deciders / receiver | none |
| `access-request-rate` (list) | B | `:68,86` | epoch ms, `maxLength` 10 | header 1 h | receiver / receiver | list-as-counter (`overLimit` then `recordRequest`, not atomic) |
| `admin-claim-failures:<hash>` | B | `admin-claims.ts:18,70-77` | number | until claim expiry | receiver / receiver | **counter** via get+set (REL-011) |
| `redelivery-attempts:<adapter>:<id>` | B | `redelivery.ts:51-58` | number | 1 h | receiver / receiver | **counter** via get+set |
| `dispatch-failure-notice` | B | `dispatch-failure-notice.ts:70,86` | `true` | interval (15 min) | receiver, poster / same | `setIfNotExists` slot, `delete` to release |

Category C: nothing found. Everything the CLI must list or edit is already in SSM (approved and
blocked subjects, approvers, destinations, MCP approvals, admin, admin claim, bot binding, tokens;
`docs/plan.md:423-432, 515-530`). The inverse is the open question: the **admin claim**
(`admin-claim/<platform>` in SSM, `admin-claims.ts:56-59`) is short-lived, single-use and
guess-limited, yet lives in SSM while its failure counter lives in the table, so one concept spans
two stores. Not a defect, but the reason a claim cannot be consumed atomically with its counter.

Other storage in scope: SSM is read through `ParameterStore` (`src/lambda/parameters.ts`, CLI
`src/cli/parameter-store.ts`; wrapped by `cached-parameters.ts`, 30 s). The stack: `StateTable` has
`pk`/`sk`, pay-per-request, TTL on `ttl`, `DeletionPolicy: Retain` (`infra/centaur.yml:134-152`);
the Lambda role gets `GetItem`, `PutItem`, `UpdateItem`, `DeleteItem`, `Query`, `DescribeTable`, no
`Scan` (`:154-169`); the inspection role gets `GetItem`, `Query`, `Scan` on the whole table
(`:600-605`).

## Where the abstraction strains

1. **Counters have no atomic primitive.** `StateAdapter` offers none, so `admin-claims.ts:70-77`
   and `redelivery.ts:52-58` read then write; REL-011 accepted it (`HEALTH_REPORT.md:488-498`).
   AGENTS.md forbids building one on `appendToList` because list rows survive `delete()` and carry
   no TTL. The adapter already does `UpdateItem` for locks (`index.mjs:191-203`), so DynamoDB can do
   it; the interface cannot express it. Impact is small today (one extra guess in 5 against a
   high-entropy code), but the pattern recurs: the rate limit (`access-request-store.ts:78-87`) is a
   check-then-append that two concurrent requests can both pass.

2. **No compare-and-delete or compare-and-set.** `claimDecision` is `setIfNotExists`, but undoing
   it is a blind `delete` (`:178`); REL-017 had to add a second `setIfNotExists` lock around the
   slot (`:126-140`) and still does not stop an owner's own release from deleting a replacer's slot
   (`HEALTH_REPORT.md:554`). REL-009 was solved by reasoning about the order of writes
   (AGENTS.md). Each fix is correct but is local lore that every new author must rediscover; a
   `deleteIfEquals` / conditional update would remove the class.

3. **Hand-built secondary indexes and state machines.** Finding a request by subject
   (`access-subject:`), or by DM message (`access-request-message:`), is a separate key that must be
   written, TTL-aligned, linked (placeholder then id, `:95-99`) and cleaned up (`:139-140`) by
   hand. A crash between steps leaves a stale slot, which `isSubjectSlotStale` (`:105-109`) exists
   to repair. Nothing scans DynamoDB by attribute (checked: no `Scan` in `src/`; `Scan` appears
   only in IAM and `test/helpers/dynamodb-local.ts`), so the cost is code, not performance.
   Scan-style lookups do exist, but on SSM: `getByPath` in `registry.ts:103`, `access.ts:20`,
   `approvers.ts:33`, `access-requests.ts:183`. They read every parameter under a path, with
   decryption, per call; the access resolver caches 30 s (`plan.md:436-441`). Throttling limits of
   `GetParametersByPath` were not verified.

4. **TTL: we never read an expired item through the adapter, but only because the adapter is
   careful.** DynamoDB TTL deletion is lazy (the adapter's own header says up to 48 h,
   `index.mjs:21-24`), and every read compares `expiresAt` itself (`get` `:224`, `getList` `:276`,
   `setIfNotExists` condition `:238`, locks `:160`). All our TTL semantics ride on that. Two
   hazards: (a) `set` with an undefined TTL writes no `expiresAt`, so `registry:*` and destination
   `thread-meta:*` live forever by design (`thread-meta.ts:15-16`), which is correct but relies on
   callers passing `undefined`; (b) a future centaur-side implementation using native
   `ConditionExpression` must reproduce the `expiresAt` comparison, not trust `ttl`, or it will
   read a dead item for up to 48 h. This is the main risk of Option 2 and is why it should keep the
   adapter's row shape.

5. **Coupling to SDK internals.** `redelivery.ts:86-110` deletes `dedupe:<adapter>:<id>`,
   `slack:event-delivered:<id>` and `telegram:webhook-update:<sha>:<n>`, key names it copied from
   code the SDK keeps private ("the adapters keep it private"). An SDK upgrade can rename them
   silently (DEP-003: the fork declares `chat: ">=4.0.0"`). The key names are repeated in one
   place only, but nothing tests them against the SDK; `test/chat-dynamodb-state.dynamo.test.ts:79`
   checks `dedupe:` only. Also `thread-meta` partly duplicates the SDK's `thread-state` (30 d)
   to outlive it (`plan.md:247-248`).

6. **Unbounded growth: list rows.** `delete()` does not clear list rows and entry rows have no TTL
   (`index.mjs:25-29, 248-252`). `msg-history:<threadId>` holds up to `HISTORY_MAX_MESSAGES` rows
   (default 100, limit 5000, `history-window.ts:6-9`) per thread or chat; a thread that goes quiet
   leaves those rows forever (only the header expires). Storage is cheap
   ($0.25 per GB-month list price, not verified for the region), so this is a slow leak, not an
   incident: 100 rows of a few hundred bytes per abandoned thread. The same adapter note says
   `appendToList` rereads the whole list on every append (`history-window.ts:9`, `trim` `:428-435`),
   so read cost per message grows with the window. `access-request-rate` is bounded (10 rows per
   bot) and self-cleans on the next append (`:262`).

7. **Key namespaces collide only by convention.** SDK keys (`dedupe:`, `msg-history:`,
   `thread-state:`, `active-turn:`...) and ours (`access-*`, `thread-meta:`, `registry:`) share the
   `#kv#` namespace of one prefix. They do not overlap today (checked by reading both lists), but
   nothing enforces it; a future SDK key such as `registry:` would collide silently. Across bots
   there is no collision: the prefix is `bot:<bot>:` and a bot name matches
   `^[a-z0-9][a-z0-9_-]*$` (`src/config/schema.ts:35`), so it cannot contain `:` or `#`, and the
   cross-bot prefix is empty (so physical keys begin with `#`, never `bot:`).

8. **Shared across bots (`createState("")`).** Only `registry:<bot>` and `pull-request:<repo>#<n>`
   (`poster.ts:172-183`, `receiver.ts:38`). Both are keyed by something the writer is authorized
   for (the bot binding or the OIDC repository, `pull-requests.ts:28, 44-46`), so isolation rests on
   code, not on the data model. The Lambda role is stack-wide on the table; there is no per-bot
   IAM boundary, and `dynamodb:LeadingKeys` conditions could not express one for a single shared
   Lambda role anyway. Inference: this is acceptable because one Lambda serves every bot.

9. **What a table scan or the inspection role exposes (SEC-007).** The role reads the whole table
   (`infra/centaur.yml:600-605`), which holds: live Slack `action_token`s for 10 minutes
   (`search-token:`), full message history of Telegram chats (`msg-history:`), thread IDs, access
   request subjects and display names, and failure counters. SSM secrets are separately denied to
   it. Splitting search tokens (or history) into another table is the only way to deny by table; an
   IAM deny on `dynamodb:LeadingKeys` could instead exclude `#kv#search-token:` partitions but pk
   contains the bot prefix first (`bot:<bot>:#kv#search-token:...`), so a `StringNotLike` pattern
   `*#kv#search-token:*` is possible (inferred; not tried) and would not change code.

10. **Test fidelity.** Unit tests use `createMemoryState` (`@chat-adapter/state-memory`) behind a
    strict-connect proxy (`test/helpers/strict-state.ts`); DynamoDB behavior is covered by a few
    `*.dynamo.test.ts` files against DynamoDB Local (`test/helpers/dynamodb-local.ts`). Known
    divergences: the memory adapter drops expired entries by its own clock and deletes lists
    whole (`state-memory` `delete` removes the cache entry), so the list-orphan row leak and the
    `appendToList` read cost are invisible to unit tests; locks and `setIfNotExists` races are
    exercised only by deferred-gate tests, not true concurrency. Every module unit-tested over
    memory therefore trusts the adapter contract; an in-house port with a contract test run against
    both implementations would close that gap.

11. **Item size and hot partitions.** Largest values are `AccessRequest` (a few hundred bytes),
    `StoredSearchToken` and history entries (one row per message, so no 400 KB risk, by the
    adapter's design `index.mjs:30-33`). A Telegram message near 4096 characters is far below
    400 KB. Every key has its own `pk`, so there is no hot partition except the single
    `access-request-rate` list per bot (low volume). Inference: no capacity issue at current scale;
    live item counts were not read.

## Options

Common to all: tests of declarative infra follow the rules in AGENTS.md; no option changes bot-level
behavior.

### 1. Status quo plus documented rules

*Changes:* add a "state rules" section to `docs/plan.md` (which keys exist, who owns them, TTL
conventions, never read `ttl`, counters are best-effort); a test that every `state.*` key in `src/`
comes from one registry module; a dynamo test for SDK dedupe key names (strain 5).
*Migration:* none. *IAM/CFN:* none. *Tests:* a few. *Cost:* 0. *Risk:* low; the three structural
gaps remain. *Effort:* 1 slice (S).
*Verdict:* worthwhile regardless as the inventory above is the documentation, but it does not fix
counters or conditional deletes.

### 2. Thin centaur repository layer in the same table (recommended)

*What changes.* New interfaces in `src/lambda/stores/` (names illustrative): `CounterStore`
(`increment(key, ttlMs): Promise<number>`, `reset`), and `SlotStore` / a conditional variant
(`claim`, `releaseIf(owner)`, `replaceIf(expected)`). `DynamoRecordStore` implements them with the
document client and the **same row shape the adapter writes** (`pk = <prefix>#kv#<key>`, `sk = "#"`,
`value` JSON string, `expiresAt`, `ttl`), so `set`/`get` through the SDK adapter and the new store see
each other's rows. Counters use a numeric attribute under a **new** `#ctr#` partition kind (no
existing data, 1 h TTLs). `MemoryRecordStore` is the test fake, run against the same contract test as
the DynamoDB one (strain 10). Existing modules migrate one at a time; `StateAdapter` stays for A and
for plain get/set records.

*Migration of live data.* None for rows (same keys, same shape). Counters start at 0 on deploy:
the live counters expire within 1 h (`ATTEMPTS_TTL_MS`) or at claim expiry, so an old counter is
simply forgotten, at worst resetting an in-flight claim's failure count once. Later slices that
move a record to a new key (for example access subjects to a proper index) use dual-read (new key,
then old) for one TTL period (7 d) and no copy; the max-7-day TTL bounds the old key's life.

*Out-of-order deploy.* Lambda is the only runtime that touches these keys; the runner reaches them
via the poster, whose payloads do not change in slice 1. So there is no Lambda/runner ordering
problem. Within the Lambda, receiver and poster are one function; old and new containers can
overlap briefly: because rows are compatible, an old container's `set` and a new container's
conditional write interleave exactly as two old containers do today. Only a counter during that
overlap is split across `value` (old) and `#ctr#` (new): bounded by 1 h, harmless.

*IAM/CFN.* None for slice 1 (`UpdateItem`, `PutItem`, `DeleteItem` with `Condition` are already
granted, `infra/centaur.yml:163-169`). A later `Scan`-free index needs none either. Needs
**[HUMAN APPROVAL]** only if a later slice adds a GSI or a table.

*Tests.* Move modules' fixtures from `createMemoryState` to the fake store; add a store contract
test run against both fake and DynamoDB Local; the existing deferred-gate tests stay. Cost: none
(same table, same request count; `UpdateItem` replaces get+put, so it is cheaper). *Risk:*
medium-low: re-implementing the `expiresAt` comparison correctly (strain 4) is the main one, so the
contract test must cover expired rows read by both paths. Reimplements a small part of what the
adapter does, which the code-style rule ("no repeated code") dislikes; mitigate by delegating
get/set/delete to the adapter and writing only the new operations.
*Effort:* slice 1 S-M (counter port + two call sites + contract test); slice 2 M (conditional
slot/claim operations, replace `lockReclaim`); slice 3 M (move access request modules onto the
store, retire the memory-state dependence for B); slice 4 S (move `search-token` out of the
inspection role's reach, see below).

### 3. A separate table for centaur records

*What changes.* New `CentaurTable` (same `pk`/`sk`/`ttl`), `CENTAUR_TABLE_NAME` env, a second
managed policy, inspection role scoped per table; `createState` is used only for A.
*Migration.* Records are short-lived (TTL at most 7 d except `registry:*`, `thread-meta:` destination
rows, and 90 d `thread-meta`/`pull-request`). Either (a) dual-read old table for one TTL window and
write only to the new one, with `registry:*` copied once by `register` re-running (it rewrites the
entry on every register, `register.ts:66`, so a push to each consumer repo repopulates it) and
`thread-meta` and `pull-request` falling back to the old table for 90 d; or (b) a one-shot copy
script run before deploy. Out-of-order: a Lambda deployed before the table exists fails every call,
so the CFN stack must be deployed first, then the Lambda (the CD `deploy.yml` deploys stack and code
together, but a failed template update blocks both). Runner is unaffected.
*IAM/CFN.* New table, new policy, role edit: **[HUMAN APPROVAL]**, and the AGENTS.md note that IAM
role property changes may exceed the CD deploy role's permissions applies.
*Tests.* `test/infra.test.ts` and `createFreshTable` gain a second table. *Cost:* negligible
(pay-per-request); a second table adds nothing fixed. *Risk:* highest of the three (live
migration of auth-relevant records: decisions, claims, denials) for a benefit (SEC-007 narrowing)
available more cheaply. *Effort:* L (3-4 slices). Also does not by itself add counters or
conditional deletes; it only moves where they cannot be done.

### 4. Alternatives

- **(a) Contribute primitives to the adapter fork** (`@blevinstein/chat-state-dynamodb` is ours): an
  `increment(key, by, ttlMs)` and `deleteIfEquals`. Smallest code, but the primitives are not on the
  `chat` `StateAdapter` interface or the memory adapter, so centaur code would need a typed
  extension and its own memory fake anyway, i.e. Option 2 with the DynamoDB half living in another
  package and its release cadence. Reasonable if the maintainer wants upstream/fork consumers to
  benefit; sequence it after the port exists so the port's contract test validates it.
- **(b) Move records to SSM.** Rejected: no TTL (advanced-tier policies expire, not verified),
  low request limits, per-parameter writes cost money at the advanced tier, and a counter or
  once-only claim cannot be made atomic.
- **(c) Remove `thread-meta` in favor of the SDK `thread-state`**, and **(d) derive `pull-request`
  links from the PR branch name** (`thread_key`, `AGENTS.md`) instead of a stored row. Both delete a
  record rather than manage it; not investigated deeply and worth a separate look, since each row
  removed is a row not to migrate.
- **(e) Deny search tokens to the inspection role** by an IAM `StringNotLike` on
  `dynamodb:LeadingKeys` (strain 9, untested), or hold the token only in the poster's request path
  instead of the table. Independent of the other options; closes the live-credential part of
  SEC-007 for one CFN edit (needs approval).

## Recommended plan

Stage in this order, each independently mergeable and behavior-preserving:

1. **Slice 1 (small, safe).** Add a `CounterStore` port (`increment` returning the new value,
   with TTL) in `src/lambda/`, a DynamoDB implementation using `UpdateItem ... ADD` with an
   `expiresAt`-aware condition, and the memory fake; one shared contract test run against both
   (the DynamoDB half in a `*.dynamo.test.ts`). Switch **only** `admin-claims.ts` and
   `redelivery.ts` to it (closes REL-011 for the claim-failure counter and covers the redelivery counter; the approver cap stays as is). No CFN
   change, no data migration, deploy-order independent. If the contract test shows the
   `expiresAt` logic hard to keep right, stop here and take Option 4a instead.
2. **Slice 2.** Add `releaseIf` / `replaceIf` to a `SlotStore` and rewrite `lockReclaim`,
   `claimDecision`/`releaseDecision` and `dispatch-failure-notice` on it; delete the hand-built
   reclaim lock. Contract test grows. Same row shape, no migration.
3. **Slice 3.** Move the rest of `access-request-store.ts` behind an `AccessRequestStore` port
   (it is already one in shape, `:182`) so the access modules take the port, not `StateAdapter`;
   the rate limit becomes a counter. Document key ownership in `docs/plan.md` (Option 1).
4. **Slice 4 (needs approval).** Close the SEC-007 search-token exposure: pick between the IAM
   `LeadingKeys` deny and a separate small table for `search-token:` only (10-minute TTL, no
   migration, nothing to dual-read). Re-decide Option 3 after this: with the token gone from the
   shared table the remaining case for a second table is weak.
5. **Defer.** Option 3 for the full record set; the list-row leak (strain 6) only matters if
   history windows grow, and is best fixed in the adapter fork (TTL on entry rows), not here.

## Open decisions

1. Approve Option 2, starting with slice 1 only? Or prefer Option 4a (put `increment` in the fork)
   first, accepting a typed adapter extension?
2. Is a one-extra-guess counter worth any change at all (REL-011 was accepted)? If not, slice 1 is
   motivated only by the rate limit and as the pattern for slice 2.
3. SEC-007: split a table for search tokens, deny by `LeadingKeys`, or leave documented
   (**[HUMAN APPROVAL]**: CFN, and the DeployPolicy check in AGENTS.md).
4. Should `thread-meta` and `pull-request` links stay (strain 5, option 4c/4d), given they carry
   a 90 d refresh-on-read TTL and a lost-update window?
5. Fix the list-row leak in the fork (entry-row TTL), and when: it needs a published fork release
   and a version bump here.
6. Keep `StateAdapter` as the API for category A only, enforced by a lint or test that forbids
   importing `StateAdapter` outside `src/lambda/stores/` and the SDK wiring?

## What I could not verify

- **Live table contents**: item counts, size, orphaned list rows, and whether any record uses a key
  not in the inventory. No AWS access was used; the size and cost claims are by construction.
- **Dynamo-local versus real DynamoDB behavior** of `UpdateItem ADD` combined with the
  `expiresAt` condition on a TTL-expired but not yet deleted item: believed correct, but test it in
  the contract test and, once, on the real table.
- **SDK key names** beyond those in `chat` `index.js` and the two chat adapters I grepped
  (`active-turn:`, `modal-context:`, `transcripts:user:` were found but are unused by centaur); a
  newer `chat` may add keys.
- **SSM limits** (`GetParametersByPath` TPS, advanced-tier costs) were not looked up.
- **The IAM `LeadingKeys` deny** for `search-token:` was reasoned, not tried; `cfn-lint` and a
  deployment would confirm it works with the adapter's key layout.
- **Whether the CD deploy role can apply** a table or role change (AGENTS.md says to check
  `DeployPolicy` first); not checked.
- **Memory adapter semantics** were read in part (expiry, list trimming); behavior of every method
  under concurrency was not.
