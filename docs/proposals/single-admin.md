# One admin per platform across bots

Status: proposal, not started. Written 2026-11-28 for centaur-pk1 (part 3). It changes no code;
the recommendation is mostly "the admin already is what you asked for".

## Summary and recommendation

The maintainer asked to collapse admin to a single admin per platform across all bots, instead of per
bot. **The premise is wrong for the admin record itself**: the admin ID is already one SSM parameter
per platform, `/centaur/admin/<platform>`, read by every bot on that platform. Nothing is stored per
bot except the following, which is what a "single admin" change could still touch:

| Per bot today | Where | Effect |
|---|---|---|
| The pending claim names one bot and the claim is accepted only through that bot's webhook | `admin-claim-record.ts:12-16`, `admin-claims.ts:54` | Claiming through bot A makes you admin of every bot on the platform; a claim naming bot A is ignored by bot B |
| The wrong-code counter lives in the bot's state prefix | `admin-claims.ts:70-77`, `registry.ts:32` | Counter is not shared, harmless because only the named bot ever counts |
| The approver set | `connection-paths.ts:46-49`, `approvers.ts:28-47` | One admin, a different set of approvers per bot |
| Reaching the admin by DM | `admin-channel.ts:35-38` | The bot opens the DM with its own token; on Telegram the admin must have messaged that bot once |

Recommendation:

1. **Keep the key layout** (`admin/<platform>`, `admin-claim/<platform>`). No migration of admin
   records is needed, so there is no ordering hazard between Lambda, runner and CLI for the admin.
2. **Keep approvers per bot** (see [Effect on approvers](#effect-on-approvers)); they are the one
   place where "per bot" is deliberate.
3. Make the single-admin model explicit and safe: a small CLI guard so a second `admin claim` for
   another bot on the same platform does not silently replace the admin or the pending claim, plus
   doc fixes. Optionally replace the non-atomic claim counter (REL-011) with `setIfNotExists` slots.
4. Defer per-tenant admins to [hosted.md](hosted.md), which already says `admin/<platform>` must
   become per tenant.

Biggest open decision: whether "single admin" meant per platform (already true) or one human across
platforms (Slack and Telegram IDs bound to one identity); see [Open decisions](#open-decisions-for-the-maintainer).

## Current behavior

| Fact | Evidence |
|---|---|
| The admin ID is `admin/<platform>`, a plain String, no bot in the key | `access-entries.ts:7` |
| Every bot reads it through the platform: `lookupAdminId(params, bot.platform)` | `admin-channel.ts:65-66` |
| Used to raise requests (no admin: no request, returns false) | `access-requests.ts:165-166, 241, 280` |
| Used to authorize a decision (reaction or `/approve`, `/deny`) | `access-decisions.ts:100-104, 112-119` |
| Used by the access resolver: the admin is added to every bot's allowed users and cannot be blocked | `access.ts:36-50` |
| Used by approver commands (`approver add` etc. are admin-only) | `approver-commands.ts:201, 213-217` |
| Used by the dispatch failure notice, one DM per bot per interval | `dispatch-failure-notice.ts:66-71` |
| The admin key is cached 30 s by `get`; the claim key is read live | `cached-parameters.ts:6` |
| `centaur admin set/remove/show` act per platform, with no bot argument | `src/cli/commands/admin.ts:35-72` |
| `centaur admin claim <bot>` resolves the bot's platform, writes `admin-claim/<platform>` (one slot per platform, replacing any pending claim naming another bot) | `src/cli/commands/admin.ts:88-118` |
| The claimer accepts only a DM, only the bot the claim names, expiry, hash compare; success writes `admin/<platform>` (overwriting) and deletes the claim | `admin-claims.ts:51-68` |
| Wrong code: counter `admin-claim-failures:<hash>` in the bot's state, read then set (not atomic), claim deleted at 5 | `admin-claims.ts:10, 14, 70-78` |
| `mayDecide`: the admin decides every kind; approvers decide only `mcp` | `approvers.ts:9-10, 49-54` |
| Approver set: `bots/<bot>/platforms/<platform>/approvers/<userId>`, read uncached | `connection-paths.ts:45-49`, `approvers.ts:28-39` |
| Recipients of a request: the admin first, then, for `mcp`, up to 10 approvers of that bot | `approvers.ts:60-71` |
| The Lambda role may Put `admin/*` and Delete `admin-claim/*` | `infra/centaur.yml:443-459` |
| Docs already say the admin is global per platform | `docs/plan.md:387`, `docs/approvers.md:15, 41, 146`, `docs/cli.md:145-146`, `docs/platforms-and-destinations.md:58, 85` |
| Two Slack workspaces for one bot are a non-goal; two bots in different workspaces are not excluded | `docs/platforms-and-destinations.md:37` |

## Design

### Admin record key layout

Unchanged:

| Key | Value | Scope |
|---|---|---|
| `/centaur/admin/<platform>` | the admin's user ID on that platform | all bots on the platform |
| `/centaur/admin-claim/<platform>` | `{bot, hash, expiresAt}` | one pending claim per platform |
| state `bot:<bot>:admin-claim-failures:<hash>` | wrong-code count | the claim's bot |

The `bot` field in the claim stays: it says which bot's webhook may accept the code, and the CLI
needs a bot to look up the Telegram username for the deep link. It is not an owner of the admin.

### Claim flow, with several bots on one platform

Today a claim for any one bot of the platform makes the claimant admin of all of them. For a human
running bots A and B on Telegram that means: run `centaur admin claim A` once, tap Start. Bot B
already treats that user as admin (resolver and decisions read `admin/telegram`). What is missing
is the DM route: Telegram bots cannot open a chat with a user who never messaged them, so the admin
must send bot B one message. A bare `/start` is not a claim and becomes an ordinary message, so a
turn may run; any harmless message works.

Proposed changes:

- `centaur admin claim <bot>` checks `admin/<platform>` first. If an admin exists it refuses unless
  `--replace`, naming the current admin ID and saying that other bots need no claim. Without this,
  a second claim for bot B overwrites the claim naming bot A and, once used, silently replaces the admin.
- It also prints, when the platform is Telegram and another bot exists, the "message each bot once"
  hint. (Text only; no probing of whether the DM works.)
- **One-time code, failure counter, lockout.** Keep the SHA-256 hash, the 5-failure cap and the
  expiry. The counter is bot-scoped state, which is correct because only the named bot counts.
  REL-011 (wontfix, `docs/HEALTH_REPORT.md:488-501`) says the StateAdapter has no atomic
  increment. If the maintainer wants it closed without upstream work: a wrong attempt does
  `setIfNotExists("admin-claim-attempt:<hash>:<n>")` for n = 1..5 in order and counts as the n-th
  failure when it wins the slot; concurrent attempts cannot win the same slot, so none is lost.
  Cost: up to 5 writes on a wrong code. It stays optional because the accepted risk is about one
  extra guess against a 192-bit code.
- Expired claims are deleted on the next attempt (`admin-claims.ts:56-59`); unchanged.

### Who decides each kind

No change to `mayDecide` (`approvers.ts:53-54`): with one admin per platform it is already "the
platform admin decides all kinds; members of this bot's approver set decide `APPROVER_KINDS`
(`mcp`)". `approver`, `chat` and `user` stay admin-only. A new request kind chooses its own gate
there, as AGENTS.md says.

### Where the admin's DM and user ID come from

- User ID: `admin/<platform>`, read per request through `lookupAdminId` (cached 30 s).
- DM channel: not stored. `AdminChannel.notify` calls `messenger.openDM(userId)` with the
  requesting bot's adapter on each notice (`admin-channel.ts:35-38`). The channel ID is recorded
  only in the request's message link (`access-request-message:<channel>:<message>`) so a reaction
  maps back. A request raised by bot A is decided through bot A's webhook, so the decision stays in
  bot A's state even though the admin is shared.
- Dispatch failure notices and approval requests use the same path. Failure notices are limited
  per bot (`dispatch-failure-notice.ts:70`), so a stack with N failing bots sends the admin up to N
  notices per interval; unchanged.

### A bot with no admin yet

Unchanged: no access request is raised (`access-requests.ts:165-166`), approver commands answer
that there is no admin, dispatch failure notices are skipped, and the access resolver allows only
already-approved users. The only way out is a claim or `admin set`. With one admin per platform,
the first claim on any bot of the platform ends this state for all bots of the platform at once
(within the 30 s cache).

## Effect on approvers

| Option | Layout | For | Against |
|---|---|---|---|
| **Per bot (current, recommended)** | `bots/<bot>/platforms/<platform>/approvers/<id>` | An approval is a per-bot trust decision; the approver must also be an approved user of that bot (`approver-commands.ts:218`); `bot remove` deletes it with the connection; no IAM change | The admin repeats `approver add` per bot |
| Per platform | `approvers/<platform>/<id>` | One list to manage, parallel to the admin | An approver of one bot could decide `mcp` requests of a bot they have no access to; a new IAM path and `getByPath` read; cap and `recipientsFor` change |

Recommendation: keep per bot. The admin changes nothing about it: approvers are still never the
admin (`approver-commands.ts:208`), and `recipientsFor` still lists the admin first.
If the maintainer prefers per platform, gate it behind "approver is an approved user of every bot
that reads the set", which makes the per-platform list mostly redundant.

## Migration

For the admin record there is nothing to migrate: the layout does not change, so no existing
deployed admin is touched, bots cannot disagree about it, and there is no lazy read-through, no
one-shot command and no rollback. The only cases where "bots disagree" today are the pending claim
(one slot per platform, last `admin claim` wins) and approver sets, which this design leaves
per bot.

If the maintainer still wants a one-shot step (for example to normalize a stale
`admin-claim/<platform>`), it is `centaur admin show` followed by `centaur admin claim <bot> --cancel`;
no new command is needed.

Deploy order for the proposed slices:

| Change | Lambda first, CLI later | CLI first, Lambda later |
|---|---|---|
| CLI `--replace` guard | no effect; nothing in the Lambda depends on it | works; the Lambda writes the same record |
| Claim counter slots | the CLI cannot see the counter; fine | the old Lambda ignores the slots and keeps its own counter; fine |
| Per-tenant keys (hosted) | not part of this proposal; would need a lazy fallback from the old key, then a one-shot copy, then removing the fallback | same |

The runner never reads the admin (it goes through the poster), so runner order does not matter.

## Security considerations

- **Blast radius.** One admin ID already serves all bots on the platform. A compromised admin
  account can approve chats, users, approvers and MCP definitions for every bot on the platform,
  and (through `/claim`-style replacement) cannot be blocked by any bot. Collapsing further adds
  nothing to this. Recovery is `centaur admin set` or `remove` from the CLI (deployer credentials).
- **Claim.** Anyone who sees an unexpired claim link can take the admin role for all bots of the
  platform. A claim naming a low-traffic bot is as dangerous as one naming a busy bot; the TTL
  (default 15 minutes, max 1440) is the bound.
- **SEC-011.** The MCP approval DM carries a repository-written summary, now labeled unverified
  (`docs/HEALTH_REPORT.md:227-234`). One admin deciding for many bots means the same person reads
  summaries from many repositories; the label matters more, and the DM names the bot and the
  server and fingerprint first. No change proposed.
- **Cross-bot isolation.** Docs promise per-bot access lists, per-bot MCP approvals and a
  per-bot state prefix, not a per-bot admin (`docs/plan.md:387`, `docs/approvers.md:146`). The shared
  state is the claim slot and the admin key. A bot cannot decide for another: a decision is read
  from the DM linked to a request in the same bot's state (`access-decisions.ts:106-109`).
- **Slack user IDs.** A Slack ID identifies a person within a workspace (and across an Enterprise
  Grid org). Two bots in different workspaces share `admin/slack`, so the ID would be the admin in
  one workspace and meaningless (or, if reused, a stranger) in the other. Needs the maintainer's
  decision; see below. Telegram user IDs are global.

## Tests and docs to change

Tests (extend existing helpers, no mirror tests of config):

- `test/cli-admin-claim.test.ts`: refuses when an admin exists without `--replace`; `--replace`
  proceeds; a claim for another bot while one is pending still replaces it.
- `test/admin-claims.test.ts` (only if the counter slots are built): concurrent wrong attempts
  count once each; the fifth failure deletes the claim.
- A test that two bots on one platform both recognize the admin set through either bot's claim,
  if one does not exist already (not verified; look in `test/access.test.ts`).

Docs:

- `docs/cli.md:145-166` (claim section): state that one claim covers all bots of the platform, the
  `--replace` guard, and the Telegram "message each bot once" step.
- `docs/plan.md:387-405`, `docs/approvers.md:15, 146`: no change in meaning; link here from the
  approvers decision on layout.
- `docs/proposals/hosted.md:240-243`: link here as the statement that the admin is already per
  platform and only the tenant dimension is missing.

## Rough slices

1. **CLI guard and docs** (small, mergeable alone): `admin claim` refuses over an existing admin
   without `--replace`, prints the Telegram hint, doc updates above. No Lambda or infra change.
2. **Optional: atomic claim counter** with `setIfNotExists` slots; reopens REL-011 narrowly.
3. **Optional: per-platform approvers**, only if the maintainer chooses that option.
4. **Per-tenant admin**: belongs to the hosted work, not here.

## Open decisions for the maintainer

1. **What "single admin" meant.** Per platform across bots (already true), or one human across
   platforms (a person record holding a Slack and a Telegram ID)? The second is new work: the
   resolver, decisions and CLI all key on the platform. Recommendation: stay per platform; `admin set
   --telegram <id> --slack <id>` already records both IDs.
2. **`--replace` guard.** Accept refusing a second claim over an existing admin (changes the
   documented "a claim replaces an existing admin, so a lost account is recovered by claiming again"
   to need `--replace`)?
3. **Approvers per bot or per platform** (above). Recommendation: per bot.
4. **Close REL-011 with the slot scheme**, or keep it wontfix.
5. **Bots in different Slack workspaces.** Support them (then `admin/slack` needs a workspace
   dimension) or document that all Slack bots share one workspace.

## What I could not verify

- Behavior against live Slack and Telegram (whether a Slack bot can open a DM with an admin it has
  never seen, how a bare `/start` from the admin behaves end to end); read from code and docs only.
- Whether any deployed stack has two bots on one platform with different intended admins; this
  sandbox has no AWS access.
- Whether a test already covers two bots on one platform sharing the admin.
- Whether Slack IDs can collide across unrelated workspaces; stated from general knowledge, not
  from Slack docs fetched in this task.
- The 30 s staleness of `admin/<platform>` across Lambda instances after `admin set`; from
  `cached-parameters.ts`, not measured.
