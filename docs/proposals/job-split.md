# Job split: an unprivileged agent job and a trusted finish job

Status: **alternative considered, not adopted** (maintainer decision, 2026-11-29: a large architecture
change, with a new transport, new jobs and a consumer migration, for a marginal reduction in exposed
surface). Nothing is built, and `centaur-9af.7` is closed. It is the "full fix" that SEC-006, SEC-016
and SEC-019 in [HEALTH_REPORT.md](../HEALTH_REPORT.md) and the *Residual exposure* section of
[self-development.md](self-development.md) (lines 124-141: "moving the push and `finish` into a trusted
job and leaving the agent a read-only job with only the model key") pointed at; those residuals are now
accepted and documented instead. This document is kept as the record of what the split would take and
what it would buy, in case the threat model changes (for example a hosted, multi-tenant deployment).
The open decisions in [section 8](#8-open-decisions-risks-and-what-could-not-be-verified) are not pursued.
Terms (turn, poster, `config_root`) are in [workflows.md](../workflows.md); the tool gate is in
[mcp.md](../mcp.md#tool-call-policy). Line references are to `main` at `19f31a7`.

## Summary and recommendation

Today one job runs the agent and every trusted step with the same user, token, OIDC grant and AWS
role. The proposal makes three jobs, in order:

| Job | Trust | Does |
|---|---|---|
| `prepare` | trusted | the config, the poster calls, the prompt, the MCP config and tool-gate policy, the thread-branch lookup |
| `agent` | **unprivileged** | checkout, the Claude run, exports a patch, the final result entry, outbound files and the session file |
| `finish` | trusted | validates and applies the export in a **fresh checkout of the default branch**, pushes, opens the pull request, posts the reply, saves the session, clears reactions |

A fourth job, `notify`, replaces both the in-job `failure()` step and `notify-timeout`.

Recommendation (details in [section 7](#7-alternatives-considered)): do the split in Actions jobs
(option 7.0), not a sandbox inside one job (7b), a self-hosted runner (7c) or the API outside Actions
(7d). Build it in six slices that each merge alone ([section 6](#6-slices)); slice 1 changes no workflow
and no permission. Keep the legacy single-job `turn` action working until consumers have migrated.
Move the content that crosses between jobs through the private session bucket with presigned URLs,
not workflow artifacts, because artifacts would break the documented rule that nothing is uploaded to
GitHub ([workflows.md](../workflows.md#keeping-content-out-of-github), D2 below).

What it closes (precise statement in [2.5](#25-what-it-closes-and-what-stays)): SEC-006 fully, SEC-016
fully, SEC-019 **partly** (the trusted effects stop depending on the hook files; a `Bash` agent can
still rewrite the hook in the agent job and use whatever that job holds).

## 1. Current state

### 1.1 The steps of the single `turn` job, in order

`centaur-turn.yml` (`turn` job, lines 22-43) and `centaur-comment-turn.yml` (`turn` job, lines 48-92)
run `checkout`, `setup-runtime`, the `turn` composite action, and an `if: failure()` notice. Neither
sets a `permissions:` block on the job in `centaur-turn.yml`, so the job gets whatever the caller
grants; every self-consumer caller grants `contents: write`, `pull-requests: write`,
`id-token: write` (`centaur-test-message.yml:7-10`, `centaur-dev-pr-comment.yml:9-12`). The comment
workflow sets the same three on its `turn` job (lines 53-56).

| # | Step (file:line) | `GITHUB_TOKEN` | OIDC / AWS role | Model key | Image key | GitHub MCP token |
|---|---|---|---|---|---|---|
| 1 | `actions/checkout@v7`, `fetch-depth: 0` (`centaur-turn.yml:33-35`); credentials persist (default) | written to a git config include under `RUNNER_TEMP` | - | - | - | - |
| 2 | `setup-runtime` (`centaur-turn.yml:36`): `yarn install --immutable && yarn build`, **with** dependency install scripts (`setup-runtime/action.yml:26`); then `configure-aws-credentials` (`:30-34`) | - | the OIDC request URL and token exist in the job environment from the start of the job; the role's `AWS_*` variables are exported to every later step | - | - | - |
| 3 | `prepare` (`turn/action.yml:39-50`): config, poster `read`/`post`/`resolve-destination`/`get-mcp-policy`, S3 attachments and session restore, skills and repository instructions into `$HOME/.claude`, thread-branch checkout (`prepare.ts:626-830`) | passed as `GITHUB_TOKEN` (`:48`): reads the policy, lists pull requests, fetches and switches the thread branch | mints OIDC tokens (`prepare.ts:131-132`); AWS CLI | - | `OPENROUTER_API_KEY` as an input value (`:49`), only to check it is set | - |
| 4 | `Route model API ...` (`:52-64`) append to `$GITHUB_ENV` | - | - | - | - | - |
| 5 | **`claude-code-action@v1`** (`:66-76`) | `github_token: ${{ github.token }}` (`:74`); also in the workspace git config | OIDC variables are stripped from Claude's environment by the action (`chat-context.md`, "OIDC credentials"), but `AWS_*` and `oidc-credentials.json` are not hidden (below) | `anthropic_api_key` input (`:73`) | step `env`, only when image generation is on (`:71`) | `GITHUB_MCP_TOKEN` is a **job-level** `env` (`centaur-turn.yml:31`), so it is the write token, in the agent's environment |
| 6 | `pr-details`, `plan-pr`, `has-changes` (`:78-104`) | `plan-pr` gets the token (`:97`) | `plan-pr` mints OIDC | - | - | - |
| 7 | `push-existing`, `push-direct` (`:106-130`), `peter-evans/create-pull-request@v8` (`:132-142`) | write; `contents: write`, `pull-requests: write` | - | - | - | - |
| 8 | `finish` (`:144-163`): reply, outbound files, marker, session save, reactions | token for `comment` turns and the pull request footer | OIDC + AWS (poster, S3) | - | - | - |
| 9 | `notify-failure` (`centaur-turn.yml:42-43`, `if: failure()`), plus the `notify-timeout` job (`:45-57`, fresh runner, `if: always() && needs.turn.result == 'cancelled'`) | the comment variant needs `pull-requests: write` | OIDC + AWS | - | - | - |

### 1.2 What the agent can reach in that job

Claude Code's `Read`/`Write`/`Edit` are confined to the workspace; a `Bash` tool in `allowed_tools`
(only `centaur-dev` allows it, `apps/centaur-dev/.centaur/config.yml:12`) runs as the same user as
every step above and reaches all of the following. Everything below is also true for a shell the
agent obtains any other way (a postinstall script, a test it writes and runs, `yarn verify`).

| Asset | Where | Why a trusted step trusts it | Finding |
|---|---|---|---|
| The workspace `.git` (config, hooks, `.gitattributes`, includes) | `$GITHUB_WORKSPACE/.git` | every post-agent git call runs in it: `hasChanges`, `pushChanges`, `pushNewBranch` (`push.ts:62-105`), the patch export in `transplantAndPush` (`transplant.ts:64-66`). `gitIn` overrides hooks, fsmonitor, ssh, credential helper, signing and `GIT_*` (`push.ts:13-44`), but it cannot disable includes (the checkout stores the credential through one), so a planted `filter.<x>.clean` selected by a committed `.gitattributes` still runs in `git add` | SEC-006 (remaining gap), partly done |
| `$GITHUB_ENV`, `$GITHUB_PATH`, `CENTAUR_CLI` | runner files; the first step of each action writes `CENTAUR_CLI` (`turn/action.yml:37`) | every step after the agent runs `node "$CENTAUR_CLI" <cmd>` (`:85, 98, 104, 117, 130, 163`) | SEC-016, accepted while `Bash` is off |
| The built CLI | `dist/` of the action's checkout; for a self-consumer the **workspace**, for a comment turn `.centaur-trusted/` inside the workspace (`centaur-comment-turn.yml:77-86`) | is both the post-agent code and the tool-gate hook entry (`tool-gate.ts:10`) | SEC-016, SEC-019 |
| The turn state directory | `$RUNNER_TEMP/centaur-turn/` (`turn-state.ts:64-65`), mode 0700/0600 (`:67-70`), same user as the agent | `state.json` (`readTurnState`, zod-checked on read but agent-writable) steers where `finish` posts, which messages lose reactions, which thread's marker advances and the session directory it saves (`turn-state.ts:25-49`) | SEC-006 |
| `tool-policy.json`, `hook-settings.json`, `oidc-credentials.json` | the same directory (`turn-state.ts:11-13, 129-139`) | the gate reads the policy back (`tool-gate.ts:48`); `--settings` points at the settings file; the chat server reads the OIDC request token from the file | SEC-019, SEC-016; probed 2026-11-28: an interpreter write to the hook script took effect on the next call (`mcp.md:469-495`) |
| AWS role credentials and the OIDC request token | `AWS_*` in the job environment; `ACTIONS_ID_TOKEN_REQUEST_*` in the runner process and `oidc-credentials.json` for chat-tools turns | the poster accepts any call carrying a token for a repository the bot is bound to: post and read as the bot, `start-thread`, `unreact`, `link-pull-request`, `mcp-approvals`; the role also reaches the session bucket ([poster.md](../poster.md#security-model)) | SEC-016, not tracked separately |
| The job `GITHUB_TOKEN` with write | persisted checkout credential, `github_token` input, and `GITHUB_MCP_TOKEN` | push to any unprotected branch, edit or comment on pull requests ([self-development.md](self-development.md#accepted-risk)) | SEC-006, SEC-016 |
| The model key, the image key, `mcp_servers` secrets | the agent step's environment; MCP secrets are caller `env:` on the step ([workflows.md](../workflows.md#mcp-server-secrets)) | spend and third-party access | accepted |
| Network | unrestricted egress | exfiltration of everything above | accepted ([Hardening 2](self-development.md#hardening-2-sandbox-bash) narrows it) |
| `$HOME/.claude` | user settings, skills, instructions, the restored session | `--setting-sources user` still loads `settings.json` (`mcp.md:469-475`) | SEC-019 |

The existing `gitIn` hardening and `readWorkspaceFile` (`workspace-file.ts:42-80`) make a trusted
step *robust against* these assets; they do not remove them from the agent's reach. That is the
whole case for a job boundary: a different machine has none of them.

## 2. Target design

### 2.1 Job and permission matrix

| Job | Checkout | `GITHUB_TOKEN` | OIDC + AWS role | Model key | Image key | MCP secrets | Install |
|---|---|---|---|---|---|---|---|
| `prepare` | default branch (trusted ref); on a comment turn also the config from it | `contents: read`, `pull-requests: read` | `id-token: write`; role assumed | no | no (presence passed as a flag) | no (names passed as a list) | `yarn install --mode=skip-build` then `yarn build` (no third-party scripts, as `deploy.yml` does since SEC-018) |
| `agent` | the turn's ref (the thread branch, the pull request head, or the default branch), `persist-credentials: false` | `contents: read` (+ `pull-requests: read` if the action needs it, D6) | **none**: no `id-token`, no `configure-aws-credentials` | yes, step-level `env` of the agent step only | only when `image_generation.enabled` | yes: the secrets `mcp_servers` names | same skip-build install, plus the built CLI for the hook and MCP servers |
| `finish` | the default branch (never the agent's workspace); `persist-credentials: true`, full history | `contents: write`, `pull-requests: write` | `id-token: write`; role assumed | no | no | no | skip-build install |
| `notify` | default branch | `pull-requests: write` on a comment turn, else `contents: read` | `id-token: write`; role assumed | no | no | no | skip-build install |

`GITHUB_MCP_TOKEN` (`centaur-turn.yml:31`) becomes the agent job's read-only token. This is a side
gain: today a bypassed tool gate on the GitHub MCP server holds a write token.

### 2.2 Where `prepare` runs

`prepare` mixes three jobs of work (`prepare.ts:626-830`): trusted I/O that needs OIDC and AWS
(poster `read`, `post`, `resolve-destination`, `start-thread`, `get-mcp-policy`, S3 attachments and
session restore, `askApprovals`), pure file generation (prompt, MCP config, skills, instructions),
and a workspace mutation (`startFromThreadBranch`, which fetches and switches the thread branch,
`:776`). The first group must stay trusted and the agent must not get OIDC, so `prepare` is its own
job and Job A consumes its output:

- **Outputs to Job A**: an *inbound bundle* (below), `claude_args`, `base_url`, `fast_model`,
  `api_key_secret`, `image_generation`, `checkout_ref` (the thread branch when
  `startFromThreadBranch` found one, else the turn's ref) and `base_sha` (the commit the agent
  starts from). `checkout_ref` is computed by `prepare`; Job A runs `actions/checkout` with it.
- **Inbound bundle**: `.centaur-turn/{prompt.md, mcp.json, attachments/}`, the skills and repository
  instructions that `installSkills` and `installRepositoryInstructions` write under `$HOME/.claude`,
  the restored session file, the persona and instructions files (today read from
  `trustedRoot`, `prepare.ts:786-792`), `tool-policy.json` and `hook-settings.json`. No secret value:
  `mcp.json` holds `${NAME}` references already (`mcp-config.ts:19-33`).
- **Outputs to `finish`/`notify`** (never to Job A): `state.json` (the turn state), the thread's
  PR target inputs (`THREAD_PULL_REQUEST`, `THREAD_BRANCH`), `base_sha`, and the chat-tools flag.
  They travel through a prefix Job A has no credentials for ([section 3](#3-the-boundary-contract)).
- `claude_args` contains absolute paths (`--settings`, `--append-system-prompt-file`,
  `--mcp-config`). `prepare` emits them against a fixed layout (`{state_dir}` placeholders) that the
  agent job expands, rather than assuming the same `RUNNER_TEMP` on both runners.
- The check that `mcp_servers` secrets are set (`prepare.ts:638-643`, "fails before any poster call")
  needs the values and so cannot stay in `prepare` without giving it the secrets. Decision D5.

The trusted `prepare` job also checks out only the default branch: the config it reads is exactly
what a comment turn already reads through `config_root` (AGENTS.md, "Comment turns").

### 2.3 What the agent job runs, and the tool gate

The agent job: checkout of `checkout_ref`, extract the inbound bundle, run `claude-code-action`
with the model key, then `export-turn` (a new CLI command, [section 3](#3-the-boundary-contract)),
which writes the outbound bundle and uploads it. It restores `tool-policy.json`/`hook-settings.json`
to the same `$RUNNER_TEMP/centaur-turn` layout, so `toolGateSettings` and the hook command
(`tool-gate.ts:60-87`) work unchanged. The hook runs `node <dist>/workflows/cli.js tool-gate` from a
build in the agent job itself, as the agent's user.

State precisely what that does and does not give:

- **Closed**: nothing trusted reads the hook script, the policy file, the settings file, `state.json`
  or `dist/` any more. The post-run steps live in another job whose checkout and CLI come from the
  default branch.
- **Not closed**: inside the agent job a `Bash` agent can still rewrite the hook script, the policy
  and the `--settings` file (the 2026-11-28 probe in `mcp.md:469-495` applies unchanged) and so call
  any MCP tool the job's environment can authenticate: every `mcp_servers` secret named in the config.
  The gate remains advisory against a `Bash` agent. The blast radius shrinks to what the agent job
  holds: the model key, those MCP secrets, a **read-only** repository token, and the network.
- **Optional hardening (D7, not verified)**: install the gate (a single bundled CLI, the policy, the
  settings) as root-owned files and remove the runner user's passwordless `sudo` before the agent
  starts, so the agent's user cannot overwrite them. This is the cheap half of alternative 7b and
  needs a live check on a hosted runner.

### 2.4 What the trusted job runs

`finish` starts from `actions/checkout` of the default branch and a fresh `setup-runtime`
(no agent-written byte on disk). It downloads the outbound bundle into a scratch directory,
validates it ([section 3.3](#33-how-the-finish-job-validates-and-applies-the-export)), then runs, in
this order, the steps that are today's steps 6-8: `pr-details`, `plan-pr`, `has-changes`,
`push-existing` / `push-direct` / `peter-evans/create-pull-request`, `finish`. `plan-pr` reads
the trusted execution mode from the checked-out default branch instead of `.centaur-trusted`.
`notify-failure` runs in `notify` (section 4).

Because the git directory is Job B's own, the SEC-006 gap closes by construction: no
`.git/config`, include, hook or attribute-driven filter is the agent's, and a `.gitattributes` the
patch adds cannot name a driver that Job B's config does not define. `gitIn` stays as defense in depth.

### 2.5 What it closes and what stays

| Finding | After the split | Why |
|---|---|---|
| **SEC-006** (post-agent git steps trust agent-writable state) | **closed fully** | git runs in a checkout the agent never touched; the patch is validated by its result (modes, paths, caps) before any commit |
| **SEC-016** (`GITHUB_ENV` / `GITHUB_PATH` redirect of later trusted steps) | **closed fully** for every step with a privilege (finish, notify, prepare); the agent job's own later steps (upload) run with only that job's credentials, which the agent already has | the agent job holds no write token, OIDC or role to redirect anything toward; the status "accepted risk" can become "fixed" |
| **SEC-019** (gate files agent-writable) | **partly closed**: the audit/finish/push no longer read the hook files; the gate's integrity against a `Bash` agent is **not** closed | see 2.3. Fully closing it needs 7b (sandbox or a root-owned gate) or no `Bash` for bots that hold MCP secrets |
| Credentials in the agent step ([self-development.md](self-development.md#residual-exposure)) | write token, OIDC, AWS role: **closed**. Model key, image key, MCP secrets, read-only token, network: **remain** | the model key must be in the job that runs the model (no sidecar between jobs) |
| Remaining agent powers | it can still produce any patch (reviewed as a pull request; in `direct` mode `isProtectedPath` still applies, `push-direct.ts:18-35`), any reply text for its own thread, any outbound file within the caps, any session file for its own thread, and spend up to `max_budget_usd` | a bad `result.json`, patch or session can only do what a malicious reply, pull request or conversation can do today |
| New residual | **cache poisoning**: the agent job's runtime token can write the Actions cache for the repository. No workflow in this repo restores a cache today (`setup-uv` has `enable-cache: false`, `ci.yml:26`, `setup-runtime/action.yml:29`), so keep it that way; add a test that no workflow uses `actions/cache` or a cache option | agent job is an untrusted writer to shared Actions state |

## 3. The boundary contract

### 3.1 Transport (D2)

Nothing may be assumed about Job A beyond "it wrote these objects". Two options:

| | Workflow artifacts (`upload-artifact@v7` / `download-artifact@v8`, the versions `deploy.yml:37, 61` use) | Private session bucket with presigned URLs (recommended) |
|---|---|---|
| Content visibility | anyone who can read the repository can download an artifact; breaks "nothing is uploaded as an artifact" ([workflows.md](../workflows.md#keeping-content-out-of-github)) for the prompt (chat text), the reply and the session | stays in the private bucket, `sessions/` prefix with the existing expiry (`infra/centaur.yml:103-112`) |
| Can the agent job overwrite what it must not? | v4 artifacts are immutable per name, but whether the job's runtime token can delete one is **not verified** | `prepare` signs only the three keys the agent job may touch: GET of the inbound bundle, PUT of the outbound bundle and PUT of the session file; the agent job has no AWS identity |
| New code | none | presigned PUT needs the AWS SDK (`@aws-sdk/s3-request-presigner`); `aws s3 presign` is GET-only. A dependency, not a hand-rolled signer |
| Cost | `retention-days: 1` is needed to limit exposure | extra S3 requests, within the existing bucket |

Recommendation: the bucket for everything that is chat content (inbound bundle, `result.json`,
outbound files, session); the patch may also go through it so there is one mechanism. If the maintainer
accepts artifacts for the first target only (`centaur-dev`: admin-only, a private repository whose
readers already see every pull request it opens), use `retention-days: 1` and record the exception in
[workflows.md](../workflows.md#keeping-content-out-of-github).

### 3.2 The outbound bundle

Keys are `sessions/<bot>/<thread>/turn-<run_id>-<run_attempt>-<nonce>/...` (slice-1 decision: the
`<nonce>` is 128 random bits from `prepare`; a re-run attempt gets a new prefix). Layout and caps are
constants in one module; the numbers below are starting values.

| Object | Producer | Content | Cap |
|---|---|---|---|
| `manifest.json` | agent job (`export-turn`) | `{ version, runId, attempt, files: [{ name, bytes, sha256 }] }`; the hashes catch truncation and cross-run mix-ups, they do not authenticate the agent | 64 KiB |
| `result.json` | agent job | only the **last `type: result` entry** of the execution file (what `extractResult` reads, `finish.ts:53-59`), not the transcript | 1 MiB |
| `changes.patch` | agent job | `git add --all` minus `NEVER_COMMITTED` (`push.ts:11`), then `git diff --cached --binary --full-index <base_sha>` against the trusted `base_sha`, so agent commits and working-tree edits become one patch | 10 MiB, 1000 files |
| `outbound/<n>-<name>` | agent job | the files `result.files` names, read with `readOutboundFiles`/`readWorkspaceFile` (`outbound-files.ts:18-42`) | `OUTBOUND_*` (`poster-contract.ts:13-16`): 4 files, 3 MiB each, 4 MiB total |
| `session/<id>.jsonl` | agent job | the Claude Code session file (`finish.ts:500`) | 25 MiB |

`prepare` writes to a separate key family that only `finish` and `notify` can read:
`state.json` (the zod `turnStateSchema`, `turn-state.ts:25-49`), `base_sha`, the thread PR inputs.
The agent job holds no URL for these, which is what makes them authentic.

### 3.3 How the finish job validates and applies the export

`finish` treats every object as hostile input and fails closed. The agent job's `manifest.json` is
checked first (sizes and hashes), then:

1. **`result.json`**: parsed with the existing zod schema (`agentReply`, `resultMessage`,
   `finish.ts:28-52`), whose fields derive from `replyFields`; `ignoreMisplacedTargets` and
   `checkCandidate` (`pr-target.ts`) still decide which targets are valid. No new trust.
2. **Outbound files**: re-validated with `outboundFileSchema` (`poster-contract.ts:37-48`) and read
   from the downloaded directory with `readWorkspaceFile(downloadDir, name, cap)`, so a symlink or
   hard link in the download is refused as it is for the workspace today.
3. **Patch**: applied by a new `applyPatchAndPush` that reuses `transplantAndPush` and `gitIn`
   (`transplant.ts:45-113`), with the patch read from the download instead of generated from a workspace:
   - Check out `base_sha` (from `prepare`, verified to be an ancestor of the target ref or of the
     default branch) in a scratch worktree of Job B's own clone. `fetch-depth: 0` supplies the blobs
     for `--3way`.
   - `git apply --3way --index` with `core.protectNTFS=true` and `core.protectHFS=true`, so git
     itself rejects `.git` and its aliases and paths that escape the worktree or pass through a
     symlink.
   - **Validate the result, not the patch text**: `git diff --cached --raw -z --no-renames <base>`
     (git's machine format). Every entry must be a deletion or have mode `100644`/`100755`. A symlink
     (`120000`) or submodule (`160000`) entry fails the turn's push with a reason code, so symlinks
     and submodules in the patch are neutralized. Any path with a segment equal to `.git`
     (case-insensitive) fails. `isProtectedPath` still applies in `direct` mode (`push-direct.ts`),
     and `.github/` cannot be pushed with `GITHUB_TOKEN` anyway.
   - Binary files: allowed as today (`--binary`), inside the size cap. LFS pointers are plain text.
   - Hooks, fsmonitor, filters: `gitIn` forces hooks off; the clone's config is Job B's, so no
     filter driver exists to be selected by a patch-added `.gitattributes`.
   - **One commit, always.** The patch squashes the agent's own commits (comment turns pushed them
     as they were via `pushChanges`; `push.ts:71-81`). A behavior change to record in the docs.
4. **Pushes**: `push-existing` and `push-direct` call `applyPatchAndPush` with their ref; the
   thread-branch case uses `isValidHeadRef` as today. The new-pull-request case and the `comment_new`
   case (`pushNewBranch`, `push.ts:89-105`) apply the patch to a branch created from `base_sha` and
   push it; `peter-evans/create-pull-request@v8` then runs in Job B's clean tree after the patch is
   applied, as it does in the agent's workspace now.
5. **Session**: stored only through `store.saveSession` after the size check, under the thread the
   turn state names. A poisoned session file affects only that thread's next resume, by the same
   agent identity. It is checked to be a single `<id>.jsonl` whose id equals `result.session_id`.

Job B never executes anything it downloaded and never reads the agent job's `RUNNER_TEMP` (it is a
different machine).

## 4. Workflow topology and GitHub specifics

### 4.1 Topology

```
resolve (comment turns only, unchanged, id-token: write, contents/pull-requests: read)
  -> prepare  -> agent  -> finish
                     \------\-> notify   (if: always() && any of the above failed or was cancelled)
```

- `needs`: `agent: needs prepare` (and `if: needs.prepare.outputs.skip != 'true'`), `finish: needs
  [prepare, agent]`, `notify: needs [prepare, agent, finish]`. `prepare` outputs `skip`, the same as
  `steps.prepare.outputs.skip` today (`turn/action.yml:26-28`), so a no-op turn (ack, `/new` with no
  seed, nothing pending) never starts an agent runner.
- **`notify` replaces `notify-timeout` and the `if: failure()` step.** A job that reaches
  `timeout-minutes` is cancelled, so `failure()` is false in it (`workflows.md`, "Failure notices");
  the `notify` job runs on its own runner whatever happened. It reads `state.json` from the trusted
  prefix when `prepare` got that far, else the dispatch payload exactly as `targetWithoutState`
  does (`finish.ts:535-546`). `finish` exposes `replied` as a job output so the "I replied, but could
  not finish recording" text keeps working (`finish.ts:553-554`). The budget notice (`hitBudget`)
  reads the agent's `result.json` subtype, which is untrusted but only selects a notice text.
- **Concurrency** must cover all jobs of a turn, or a second turn of the bot can run its agent between
  this turn's agent and finish. `centaur-turn.yml` already sets the group at workflow level
  (`:16-19`), which spans every job, so nothing changes there. `centaur-comment-turn.yml` sets it on
  the `turn` job only (`:57-60`); with three jobs a job-level group would release between `agent`
  and `finish`. Fix: put the trio in the same reusable workflow as the message path and let the
  comment caller's `turn` job call it with `concurrency` set on the calling job (GitHub allows
  `concurrency` on a job that calls a reusable workflow; **to verify**, as is `queue: max` there).
  The alternative, workflow-level concurrency in `centaur-comment-turn.yml`, also serializes the
  `resolve` job of every other bot's comment caller behind a long turn.
- **Timeouts**: `agent`: `inputs.timeout_minutes` (30, or 90 for `centaur-dev`); `prepare` 10;
  `finish` 20 (a push, a poster call and an S3 copy, but also a `yarn install`); `notify` 10.
  The run's wall-clock ceiling grows by the sum of the others; a hung `finish` no longer needs the
  agent's budget.
- **Permissions per job** are the matrix in 2.1. The reusable workflow may only narrow what the
  caller grants, so callers need not change (section 5).
- **Environments (optional, D8)**: giving `agent` an environment (for example `centaur-agent`) and
  `finish` another (`centaur-publish`, deployment branches limited to the default branch) puts the
  environment name in each job's OIDC `sub` claim. The Centaur role's trust policy could then require
  `environment:centaur-publish`, so the agent job could not assume the role even if a future change
  gave it `id-token`. That is an `infra/centaur.yml` change to the role's trust condition (needs the
  manual deploy AGENTS.md describes for IAM role changes) and a setup step for each consumer.
- **Pinning**: this repo pins actions by major tag (`checkout@v7`, `claude-code-action@v1`,
  `create-pull-request@v8`, `upload-artifact@v7`, `download-artifact@v8`), not by SHA. New steps follow
  that; a SHA pin policy is a separate decision, and the third-party actions in the two privileged jobs
  (`create-pull-request`, `configure-aws-credentials`) are the ones where it matters most.
- **Install scripts**: `setup-runtime` runs install scripts with the OIDC variables already in the
  environment (SEC-015, SEC-018). The new privileged jobs install with `--mode=skip-build`
  (`install/action.yml`) and `yarn build`, which is what `deploy.yml` does.

### 4.2 Cost and latency, from the Actions history

`gh run view --json jobs` on three recent message turns (`centaur-test-message`, 2026-11-28 and
2026-11-29) and one scheduled turn (`centaur-dev-next-task`, 2026-11-27):

| Measure | Observed |
|---|---|
| Job set-up, checkout, post and complete steps | 1 s, 1-2 s, about 1 s |
| `setup-runtime` (setup-node, Corepack, `yarn install --immutable && yarn build`, setup-uv, AWS) | **11 s, 12 s, 13 s, 14 s** across the four runs and a `resolve` job |
| Gap from one job finishing to the next job in the run starting | 4 s (`resolve` to `next-task`: 22:34:23 to 22:34:27) |
| The `turn` composite step (prepare, a very short agent run, finish) | 28 s to 38 s |
| Whole `turn` job | 46 s, 47 s, 45 s, 51 s |

An extra job therefore costs about **4 s (scheduling) + 2 s (set-up and teardown) + 12 s (install and
build) = 18-20 s** plus the transfer of the bundle (not measured; small objects, estimated 1-3 s). The
split adds two jobs (`prepare` and `finish`) to the one that exists, so roughly **+40 s per turn**,
which is about +80 % on these short chat turns and about 1-2 % on a 30 to 90 minute `centaur-dev`
turn. No long turn is in the recent history, so the long-turn figure is an estimate. The agent job
also needs the built CLI (the hook and the MCP servers), so its `yarn install` is not saved. Two
optimizations, both for a later slice: a single bundled CLI (the repo already bundles the Lambda) that
the jobs download instead of installing, and skipping `prepare`'s runner for turns that skip.
Billable minutes rise in proportion (three runner start-ups instead of one).

## 5. Migration for consumers

### 5.1 Who calls what

| Consumer | Calls | Affected by |
|---|---|---|
| This repo's message callers (`centaur-{test,test-2,dev}-message.yml`) | the reusable `centaur-turn.yml` | the workflow body only; callers keep `permissions` (the ceiling) and `secrets: inherit` |
| This repo's comment callers (`centaur-{pr-comment,test-2-pr-comment,dev-pr-comment}.yml`) | the reusable `centaur-comment-turn.yml` | same |
| This repo's scheduled callers (`centaur-dev-next-task.yml`, `centaur-hello.yml`) | `resolve-schedule` and the `turn` action directly (one job) | must be rewritten (below) |
| External consumers (repositories that track `@main`) | the composite actions `setup-runtime`, `turn`, `notify-failure`, `register` from their own workflow files, per the templates in [workflows.md](../workflows.md#consumer-workflows) | any change to `turn`'s inputs, outputs or env at `@main` reaches them on their next turn |

### 5.2 Can the reusable workflow hide the split?

Inside this repo, yes: jobs inside a reusable workflow are invisible to the caller, and the caller's
`permissions` block (`contents: write`, `pull-requests: write`, `id-token: write`) is a ceiling that
the called workflow's per-job `permissions` narrow. So the self-consumer message and comment callers
change by **at most one input** (`isolated`, below).

Two limits, both existing, that this design makes visible:

- **The reusable workflows only work in this repo.** They use `./.github/actions/...`, which a
  reusable workflow resolves against the **caller's** checkout, not centaur's. An external repository
  calling `centaur-turn.yml@main` would fail to find the actions. Making them cross-repo means
  `uses: <owner>/centaur/.github/actions/x@main` inside the workflow (pinned to `main`, not to the
  workflow's own ref, which `uses:` cannot express). That is why the external templates in
  `workflows.md` spell the jobs out.
- **`mcp_servers` secrets** reach the agent step as caller `env:` (`workflows.md`, "MCP server
  secrets"). A reusable workflow cannot take secrets by an arbitrary name from the config; only the
  fixed ones it declares. The self-consumer bots only need `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`
  and the job token, so the hidden split works for them; a bot with other MCP secrets stays on
  explicit job templates.

### 5.3 Composite-action consumers

A composite action cannot declare jobs, so external consumers must edit their workflow files to get
the split; nothing forces them until the legacy path is removed. What changes in the templates:

| Today | After |
|---|---|
| one `turn` job, one `permissions` block with `contents: write`, `pull-requests: write`, `id-token: write` at workflow level | three jobs with **per-job** `permissions`: `prepare` (`contents: read`, `pull-requests: read`, `id-token: write`), `agent` (`contents: read`; **no `id-token`**), `finish` (`contents: write`, `pull-requests: write`, `id-token: write`); a workflow-level block that grants the maximum to every job silently removes the benefit |
| `setup-runtime` once | `setup-runtime` in `prepare`, `agent` (with `assume_role: false`, which already exists, `setup-runtime/action.yml:4-6`) and `finish` |
| secrets on the `turn` step | `anthropic_api_key`, `openrouter_api_key` and `mcp_servers` secret `env:` on the **agent** step only |
| `if: failure()` step and `notify-timeout` | one `notify` job |
| `turn` action | `turn-prepare`, `turn-agent`, `turn-finish` actions; `turn` stays as the legacy single-job composition |

The agent action fails closed when its job still has `id-token: write` (the
`ACTIONS_ID_TOKEN_REQUEST_URL` variable is set), so a consumer that forgets the per-job block gets an
error, not a silent loss of the boundary. It cannot detect a write-capable `GITHUB_TOKEN` the same
way (not verified, D6); the template and a docs test cover that.

### 5.4 Rollout and a backward-compatible path

1. Slices 1-2 change no consumer interface: new commands, new files, the legacy `turn` action
   unchanged (inputs, outputs, env names; `test/workflow-cli.test.ts` env wiring keeps passing).
2. New actions and the reusable workflow's `isolated` input arrive **default off** (slice 3). The
   input, not a config key, because the topology is fixed before the config can be read; a config key
   would also be a setting the agent's own pull request can propose.
3. `centaur-dev-message.yml`, `centaur-dev-pr-comment.yml` and `centaur-dev-next-task.yml` set
   `isolated: true` first (the `Bash` bot is the one the split protects). The other self-consumers
   follow once a run of each is clean.
4. Flip the default to on in the reusable workflows; document the three-job templates in
   `workflows.md` and migrate the external consumers' workflow files in the same step as the
   default flip (the maintainer's rule: consumers follow breaking changes). The external repositories
   are not named here.
5. After they have migrated, deprecate and then remove the single-job `turn` action (slice 6).

Bots with `chat_tools` or `image_generation` need a decision first (D3): the chat server in the agent
job calls the poster, which needs OIDC and the AWS role (`chat-server-main.ts:11-24`,
`mcp-config.ts:66-81`). Until a read-only poster scope exists, those bots (`centaur-test`,
`centaur-test-2`) keep `isolated: false`.

### 5.5 Exact changes to the self-consumer files

| File | Change |
|---|---|
| `.github/workflows/centaur-turn.yml` | `turn` becomes `prepare`, `agent`, `finish`, `notify`; per-job `permissions`; the `env:` block of AWS and bucket variables moves to the jobs that call AWS (not `agent`); `GITHUB_MCP_TOKEN` only on `agent`; workflow-level `concurrency` kept; new `isolated` input and a legacy `turn` job `if: !inputs.isolated` until slice 6; `notify-timeout` removed |
| `.github/workflows/centaur-comment-turn.yml` | `resolve` unchanged; its `turn` job (checkout of the PR head plus `.centaur-trusted`, `:66-86`) becomes the trio; the agent job still checks out the PR head and uses actions from the default-branch checkout (`./.centaur-trusted/...`), and `finish` and `prepare` check out only the default branch; concurrency moves as in 4.1; `notify-timeout` removed |
| `.github/workflows/centaur-dev-next-task.yml`, `centaur-hello.yml` | the `next-task` and `hello` jobs become the trio (or call `centaur-turn.yml` with a new `prompt_name` input and the bot name for the group); the `resolve` job stays and its group still serializes |
| `.github/workflows/centaur-{test,test-2,dev}-message.yml`, `centaur-{pr-comment,test-2-pr-comment,dev-pr-comment}.yml` | add `isolated: true` where the bot qualifies; no permission change |
| `.github/actions/turn-{prepare,agent,finish}/action.yml` (new), `turn/action.yml`, `notify-failure/action.yml` | the actions; `turn` unchanged until slice 6; `notify-failure` reads state from the trusted prefix |
| `apps/*` | no change: the configs, personas and prompts do not move. `apps/centaur-dev/AGENTS.md` loses nothing, but its "never run `git commit` or `git push`" rule becomes a fact of the design (the agent job cannot push) |

## 6. Slices

Each slice is one pull request, merges alone, and leaves the legacy path working.

| # | Slice | Tests and docs | What it buys | Risk |
|---|---|---|---|---|
| 1 | **Pure-file contract, same job, same trust.** `export-turn` writes the outbound bundle (manifest, `result.json`, `changes.patch`, outbound files, session file) into a directory under `RUNNER_TEMP`; `finish` and the push steps read the bundle; `applyPatchAndPush` applies the patch in a scratch worktree with the result validation of 3.3. No workflow shape or permission changes. | unit tests next to `push-hardening.test.ts` (planted symlink, submodule, `.git/` path, hook, filter driver, oversize patch, bad mode); `test/workflow-cli.test.ts` env wiring; `workflows.md` ("Turn state", commands list); AGENTS.md notes | the validation and caps exist and are tested before anything depends on them; trusted code stops reading agent files and git state directly; the squash-to-one-commit behavior is decided | low: same runner, same credentials; the one visible change is one commit per turn instead of the agent's own commits on comment turns |
| 2 | **`finish` as a separate job at today's trust level**, plus the transport (D2) and `notify`. The agent job still has the write token and the role; `finish` gets the bundle through the transport, from the default branch. | `test/turn-workflows.test.ts` (topology: `notify` runs for cancelled and failed, one notice per run; `needs`; concurrency spans the jobs); a test that no workflow uses a cache; `workflows.md` "Failure notices", "One turn per bot"; measure the timings | the SEC-006 remaining gap and SEC-016 for the post-agent steps close here (they run on another machine), before any permission is removed; the topology, concurrency and latency are proven on the self-consumers | medium: new failure modes (transport, partial runs, re-run attempts); behind `isolated`, default off |
| 3 | **`prepare` as a trusted job**: the inbound bundle, `checkout_ref`, `base_sha`, placeholders in `claude_args`, `skip` as a job output; the agent job runs without `prepare`. Presence check of MCP secrets moves (D5). | prepare tests keep their fakes; new tests for bundle contents; `docs/workflows.md` "Agent turn" | the agent job no longer needs poster access to start; unblocks 4 | medium: `prepare` writes to `$HOME/.claude` and the workspace today (`prepare.ts:678-765`); the layout must match |
| 4 | **Drop the agent job's privileges**: per-job permissions, no `id-token`, no `configure-aws-credentials`, read-only token, the model key only on the agent step, the fail-closed `id-token` check. `centaur-dev` first. | a docs test that the agent job's permissions contain neither `id-token` nor a write scope (a property over the parsed workflow, not literals); live check (below); `self-development.md` accepted-risk table, `HEALTH_REPORT.md` SEC statuses | the actual boundary: SEC-006/016 fixed, SEC-019 reduced | medium: `claude-code-action` with a read-only token (D6) |
| 5 | **Read-only poster scope for chat tools** (optional): a second role and an OIDC `environment` claim so the agent job can call only `read`, `list-threads`, `read-channel`, `search-chat`; `post`, `start-thread`, `unreact`, `link-pull-request`, `mcp-approvals` and `register` refuse that identity (D3). | poster tests, `infra/centaur.yml` (needs the manual deploy for role changes), `poster.md`, `chat-context.md` | lets `centaur-test` and `centaur-test-2` use the split | high: infra and poster changes; separate approval |
| 6 | **Make it the default and remove the legacy**: flip `isolated`, migrate external consumers' workflows, remove the single-job `turn`, `notify-timeout` and old templates; optionally a bundled CLI and an environment-bound role trust (D8). | `workflows.md` templates, `onboarding.md`, `deploy.md` if the role changes | one supported path; consumer YAML shows the permissions | the breaking step: coordinate with every consumer first |

Live check for slice 4 (needs a throwaway turn on a real runner; none was run for this proposal):
the agent job has no `ACTIONS_ID_TOKEN_REQUEST_URL`, no `AWS_*`, and `GITHUB_TOKEN` cannot push or
comment (a `Bash` probe says so); `claude-code-action` still starts with a `contents: read` token;
the hook still blocks a forbidden MCP call from the agent job; the bundle round-trips; `finish` posts
the reply and opens the pull request.

## 7. Alternatives considered

| Option | Pros | Cons |
|---|---|---|
| **(a) One job, documentation only** (the current choice for SEC-019 and SEC-016) | no work; nothing new to fail | every control is advisory against a `Bash` agent; `centaur-dev` is exactly that bot, and it runs the write token, OIDC and the role in the same shell. Not recommended for it; fine for bots without `Bash` |
| **(b) Sandbox, or another OS user, inside one job** | no extra runner start-ups (about +40 s saved); [Hardening 2](self-development.md#hardening-2-sandbox-bash) is already evaluated. A separate user needs `sudo` (present on hosted runners) to create the user and `sudo -u` to run the agent; `claude-code-action` takes `path_to_claude_code_executable`, so a wrapper script is plausible (**not verified**: whether the action, its bun runtime and the `HOME` and `GITHUB_*` plumbing work under another user) | the trusted steps then run beside the agent on one machine: the token, OIDC and AWS credentials are still in the same job, so the boundary is only the file permissions of a user the agent shares a kernel with. Sandbox gaps are listed in Hardening 2 (file tools, `WebFetch`, local MCP servers and `docker`/`yarn test` which `centaur-dev` needs). It reduces what an agent can reach; it does not remove the credentials from the job. Worth doing in the agent job **after** the split (D7) |
| **(c) Self-hosted or ephemeral runner for the agent** | real isolation and egress control possible; one runner can be torn down | an operations burden for a hobby-scale stack; another trust boundary to secure; GitHub-hosted runners are the point of this repo ("all execution in the consumer's Actions", [plan.md](../plan.md)). Revisit if egress filtering becomes a requirement |
| **(d) Run the agent through the Anthropic API outside Actions** | no runner holds the model key next to the repository; full control of tools | the agent loses its workspace, `Bash`, `yarn verify`, Docker and Claude Code's tools unless re-implemented; a separate hosted execution environment to build and secure; contradicts the design of [execution-modes.md](execution-modes.md) and the Claude Code action. A different product |
| **(0) Split into Actions jobs (this proposal)** | the only option that removes the write token, OIDC and the AWS role from the machine the agent controls, using GitHub's own job boundary; reuses `gitIn`, `readWorkspaceFile`, transplant and zod; no new infrastructure beyond presigned URLs | +40 s and two more runner start-ups per turn; a new contract to maintain; the model key and MCP secrets stay with the agent; chat tools need a decision (D3) |

Recommendation: (0), then (b)'s root-owned gate and Hardening 2's sandbox inside the agent job as
independent follow-ups for bots that hold MCP secrets and `Bash`.

## 8. Open decisions, risks and what could not be verified

### Decisions for the maintainer

| # | Decision | Recommendation |
|---|---|---|
| D1 | Approve the three-job shape and the slices | yes; start with slice 1 |
| D2 | Transport: private bucket with presigned URLs, or artifacts (1-day retention) | bucket; artifacts only as a recorded exception for admin-only bots in private repositories |
| D3 | Bots with `chat_tools`/`image_generation`: keep them on the single job until a read-only poster scope (slice 5), or give the agent job OIDC and the role for them | keep single-job; image generation needs only the image key, so it can split now |
| D4 | One commit per turn (the agent's own commits are squashed) | accept |
| D5 | The MCP secret presence check (`prepare.ts:638-643`) cannot see values in a secret-free `prepare`; either run it at the start of the agent job (fails after the ack was posted) or give `prepare` the values | agent job; the failure is visible in the run and `notify` reports it |
| D6 | The agent token scope: `contents: read` only, or also `pull-requests: read`/`issues: read` | `contents: read`; confirm `claude-code-action` with a live check, and add the scopes it demands |
| D7 | Root-owned gate and no `sudo` in the agent job | try after slice 4; needs a live check |
| D8 | Environment-bound role trust (`environment:centaur-publish`) | later (slice 6); needs infra deploy and each consumer's setup |
| D9 | Make the reusable workflows cross-repo (`uses: <owner>/centaur/.github/actions/...@main`) | separate change; not needed for the self-consumers |

### Risks

- **Latency and cost** of two more runners per turn ([4.2](#42-cost-and-latency-from-the-actions-history)).
- **Partial states**: the reply is posted and `finish` then fails (existing `replied` logic holds),
  or `agent` succeeds and `finish` is cancelled (the export sits in the bucket until it expires, the
  thread gets the generic notice, the next turn re-reads the thread). A re-run of failed jobs reuses
  `prepare` outputs and the same `run_id` with a new `run_attempt`; the key prefix includes both.
- **Patch semantic drift**: a patch is not a push of the agent's branch. Merge conflicts surface as
  `conflict` (`transplant.ts:100`) where a `git push` would have said `push_rejected`. The fallback to
  a new pull request already exists for both.
- **Consumer misconfiguration**: a workflow-level `permissions` block that grants write to every job
  keeps the agent job privileged. Mitigated by the `id-token` check and the template, not by a hard
  guarantee for the token.
- **The agent job is a writer to repository-scoped Actions services** (cache, artifacts if D2 is
  artifacts). No cache is used today; keep a test for it.
- **Prompt content in more places**: the inbound bundle holds the chat text. It lives in the private
  bucket with the existing expiry.

### Could not verify (nothing here was run on a runner)

- That `claude-code-action@v1` starts and runs the agent with a `contents: read` token and without
  `id-token` or `AWS_*` in the environment (D6, slice 4's live check).
- Whether `AWS_*` and the OIDC request variables are removed from the agent's own environment by the
  action; this document assumes they are reachable by `Bash` ([self-development.md](self-development.md#accepted-risk)
  already does) and strips them by not granting them.
- `concurrency` with `queue: max` on a job that calls a reusable workflow, and nesting a reusable
  workflow inside `centaur-comment-turn.yml`.
- Whether the job's runtime token can delete or overwrite an artifact (only matters for D2 artifacts).
- That removing the runner user's `sudo` and root-owning the gate works on `ubuntu-latest`, and
  whether `claude-code-action` can run under a different user (7b).
- That the shared `./.github/actions` references really resolve against the caller in a cross-repo
  call (GitHub's documented behavior; not tried here).
- Transfer cost of the bundle (estimated at a few seconds), and the latency of a long turn (no recent
  long run in the history; the figures in 4.2 come from four short runs).
- `docs/proposals/self-development.md` has no section named "Hardening 3"; this document uses its
  *Residual exposure* section (lines 124-141) and *Hardening 2* as the references for the split.
