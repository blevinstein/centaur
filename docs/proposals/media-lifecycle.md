# Media lifecycle

Status: proposal. Resolves the TODO.md "Media lifecycle" item.

## Recommendation

Change nothing in the stack for media. Treat the cross-repo read of attachments as the same finding
as SEC-002, fix it there (not per object type), and leave the global expiry, the single bucket and
the absence of quotas as they are. Replace the TODO item with a pointer to SEC-002 and the
decisions below.

## What is actually at risk

| Concern | Real today? | Why |
|---|---|---|
| A repo reads another bot's attachments | Yes, but not separately from SEC-002 | `GitHubRole` allows `s3:GetObject` on `attachments/*` (`infra/centaur.yml:565`, policy `session-objects`) and its trust accepts every repo under the owner (`token.actions.githubusercontent.com:sub` `repo:${GitHubOwner}/*`, `infra/centaur.yml:552-554`). |
| Same role also reads and overwrites transcripts | Yes, worse | The same policy grants `GetObject` and `PutObject` on `sessions/*` (`infra/centaur.yml:562`). A transcript holds the same chat text and tool output, and a planted one is resumed by the other bot. |
| Cost or size abuse | Not yet | Only the receiver writes attachments (`attachments` policy on the Lambda role, `infra/centaur.yml:411-417`; `createS3ObjectStore`, `src/lambda/attachments.ts`), and only images and PDFs (the content-type table in that file). The runner role has no `PutObject` on `attachments/*`. Expiry bounds the total (`expire-attachments`, `infra/centaur.yml:109-112`). |
| Media outlives its bot | Mild | `centaur bot remove` deletes SSM parameters only (`docs/cli.md`, `bot remove`); objects age out after `AttachmentExpirationDays` (default 30, `infra/centaur.yml:21-25`). |

Scoping only `attachments/*` would leave the transcripts open and so protect little. Isolation has
to cover both prefixes.

## How the runner gets credentials

Every turn assumes one role, `CENTAUR_ROLE_ARN`, with `aws-actions/configure-aws-credentials`
(`.github/actions/setup-runtime/action.yml:30-33`) and downloads attachments with
`aws s3 cp s3://<bucket>/<key>` (`createAttachmentDownloader`, `src/workflows/aws.ts:155`). The key
layout is `attachments/<bot>/<thread>/` (`attachmentPrefix`, `src/lambda/attachments.ts:24`) and
`sessions/<bot>/<thread>/` (`createThreadStore`, `src/workflows/aws.ts:185`). No presigner exists
in `src/`, and the role is not tagged per repo or per bot.

## Smallest fix, when SEC-002 is taken

`docs/poster.md` ("Session and attachment storage") already compares the options. For media they
mean:

- **Scope the one role by an IAM condition:** the bot-to-repo binding lives in SSM, not in the
  token, and the key has the bot but not the repo, so there is nothing for a `sub` condition or
  `aws:PrincipalTag` to match without first adding the repository to the key. Whether GitHub's
  token can produce principal tags is unverified (see below). Not recommended.
- **One role per repo:** a stack deploy per new repo. Not recommended (matches `docs/poster.md`).
- **Poster brokers access** (presigned URLs per `sessions/<bot>/<thread>/` and
  `attachments/<bot>/<thread>/`, after the OIDC and binding check, hosted slice 2): the only option
  that is per bot, and it removes both S3 grants from `GitHubRole`. This is the fix. Attachments
  need only its read half; the runner would swap `aws s3 cp` for a download of the presigned URL
  in `createAttachmentDownloader`.

## Decisions

| Decision | Recommendation | Can wait? |
|---|---|---|
| Restrict the workflow role to its own bot's prefix | Only through the poster-brokered option, with SEC-002 | Yes, until SEC-002 is scheduled |
| Per-bot or per-repo retention | No; keep the global `AttachmentExpirationDays` | Yes |
| Size quota | No; the receiver already caps types, and only it writes | Yes, revisit with audio or video |
| Delete a thread's or bot's media on request | Not now. A small later change: `bot remove` also deletes `attachments/<bot>/` and `sessions/<bot>/`, using the operator's own credentials | Yes |
| Delete on unregister | Same as above; `register` has no operator credentials, so it stays a CLI step | Yes |
| Separate bucket for media | No; a prefix and a lifecycle rule give the same lifecycle control, and access control is the poster's job | Yes |
| Newest-10 image limit (`MAX_PROMPT_ATTACHMENTS`, `src/workflows/prepare.ts:87`) and personal-photo privacy story | Out of scope here; a product question | Yes |

## Audio and video

`docs/proposals/media-attachments.md` is not in this tree, so this note rests on the TODO item
alone. Voice notes are the strongest reason to revisit: they are personal, large, and rarely needed
after transcription. If that proposal lands, give audio and video their own prefix
(`media/<bot>/<thread>/`) with its own shorter `expire-media` rule next to `expire-attachments`,
and cap the size in the receiver. This is the one place a second retention value pays for itself;
it does not need a bucket.

## Not verified

- Live IAM behavior: nothing here was run against a deployed stack. The reading of `GitHubRole`
  and its trust is from the template only.
- Whether GitHub's OIDC claims can be mapped to principal tags or used as policy variables in an
  identity policy for this role (`docs/poster.md` marks the same point unverified).
- Whether `centaur bot remove` leaves any S3 state elsewhere in the CLI beyond what `docs/cli.md`
  describes; the code path was not traced.
