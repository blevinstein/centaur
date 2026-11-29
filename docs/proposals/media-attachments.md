# Audio and video attachments

Status: **proposal, nothing built**. It is the plan behind the audio and video part of the "Media
lifecycle" item in [TODO.md](../../TODO.md) (images and PDFs are already stored and shown). Scope: the
media connection only. The receiver stores audio and video, the prompt lists them with their path, and
the model decides what to do with the files using whatever tools it has. Transcription and transcoding
are not part of this plan (see [Not now](#not-now)).

Vendor facts were read from the raw pages on 2026-11-28 (`vet curl`, no summarizing fetch) unless marked
**(unverified)**. No live call was made.

## Current state

### Receiver: what is stored

| Fact | Evidence |
|---|---|
| Stored types: JPEG, PNG, GIF, WebP, PDF, chosen from the attachment's **declared** `mimeType` (images without one default to `image/jpeg`). Everything else is skipped without a log or a reply. | `STORED_TYPES`, `storedMimeType`, `save`: `src/lambda/attachments.ts:14`, `:61`, `:83` |
| Only PDFs have a magic-byte check (`%PDF-`) and a name-extension check; an image's bytes are never sniffed. | `hasPdfHeader` `:6`, `nameHasExtension` `:64`, `:95` |
| 20 MB cap, checked on the declared `size` and again on the bytes. An oversize stored-type file **throws**, and the message handler then replies "couldn't store that attachment" and does not process the message. | `MAX_ATTACHMENT_BYTES` `:4`, `assertWithinLimit` `:67`; `src/lambda/message-handler.ts:37`, `:138-144` |
| Key `attachments/<bot>/<thread>/<message>~<index>.<ext>` in the one session bucket (SSE AES256), expiring under `attachments/` after `AttachmentExpirationDays` (default 30). | `attachmentPrefix` `:24`; `infra/centaur.yml:21`, `:109-112` |
| Stored before the reaction and dispatch (Lambda: 30 s timeout, 512 MB); a message's attachments are fetched in parallel into memory. The poster re-saves older, unstored messages' attachments lazily when a turn reads the thread. | `src/lambda/message-handler.ts:139`; `infra/centaur.yml:484`; `src/lambda/poster.ts:319-331` |
| The workflow role may `GetObject` every `attachments/*` object (no per-bot prefix). | `infra/centaur.yml:565` |

### Runner: what the agent sees

- `prepare` downloads the newest 10 attachment keys among the shown messages (`MAX_PROMPT_ATTACHMENTS`,
  `src/workflows/prepare.ts:87`, `:179`) to `.centaur-turn/attachments/<basename>` with `aws s3 cp`
  (`src/workflows/aws.ts:155`). `.centaur-turn/` is recreated empty each turn (SEC-012).
- The prompt lists each file as `[attached image: <path>]`, `[attached PDF: <path>]` or `[attached
  image, not loaded]` (`renderAttachment`, `src/workflows/transcript.ts:77`). The label comes from the
  `.pdf` suffix alone: **every other key is called an image**. An audio or video key read by today's
  runner would be mislabeled as an image.
- `CHAT_CONTRACT` (`src/workflows/prompt.ts:21`) names images and PDFs as untrusted input.

### Platforms

| | Slack | Telegram |
|---|---|---|
| Media | Clips and uploads arrive as `files` with `mimetype`. The `audio/mp4` and `video/mp4` mimetypes of clips are **(unverified)**: the file object page documents `aac`/`mp4` renditions and `duration_ms` but not the mimetype values. | `voice` (`audio/ogg`, Opus, mime "as defined by the sender"), `audio`, `video`, `animation` (`video/mp4`), `video_note` (**no `mime_type` field**). |
| Adapter | Type audio/video from the mimetype; download with the bot token (`files:read`, already in the manifest). | Same types. A `video_note` has no mime, so `storedMimeType` returns undefined and it would still be skipped without a default. |
| Download limit | None stated on the pages read **(unverified)**; the shared adapter code caps downloads at 25 MiB. | Bot API `getFile`: "maximum file size to download is 20 MB". The adapter allows 25 MiB, so Telegram's own limit binds: a larger file fails `getFile`, `fetchData` throws and the message is refused. |

## Plan: one slice

1. **Runner** (merge first): `renderAttachment` labels by the key's extension, `[attached audio: <path>]`
   and `[attached video: <path>]` beside the existing image and PDF forms (an unknown extension keeps a
   neutral `[attached file: <path>]`, not "image"). `CHAT_CONTRACT` names audio and video as untrusted
   input. The prompt says nothing about whether the files can be opened; the model uses whatever tools
   it has. `docs/workflows.md` and `docs/config.md` change (inbound media is stored only when the
   deployment enables it).
2. **Receiver**: widen `STORED_TYPES` to audio and video, off by default behind the store switch
   (below).
   - Types and sniffing: the type is decided by magic bytes, not the declared mime. Ogg (`OggS`), FLAC
     (`fLaC`), MP3 (`ID3` or an MPEG frame sync), WAV (`RIFF....WAVE`), MP4/M4A/MOV (`ftyp` at offset 4),
     WebM (EBML `1A 45 DF A3`). The stored extension comes from the sniff, and a declared type that
     contradicts the bytes is skipped. Declared types with parameters (`audio/ogg; codecs=opus`) are
     normalized before lookup.
   - Telegram `video_note` with no mime is treated as `video/mp4` and then sniffed like the rest.
   - Size: the existing 20 MB cap stays (it already sits at Telegram's 20 MB limit).
3. **Deploy order**: runner first (consumer workflows run actions at `@main`, so merging is enough),
   then the Lambda deploy, then switch storage on. With the switch off, neither an old runner nor an
   old Lambda ever sees a new key. An old Lambda with a new runner simply stores nothing new, so the
   runner tolerates it.

### Tests

Harnesses in `test/helpers/*-fixtures.ts`; no tests of config literals.

- Receiver (`test/attachments.test.ts`): tiny generated fixtures (a valid header per format, built by a
  fixture helper) for each sniffed type; a declared/actual mismatch is skipped; the switch off stores
  nothing new; a `video_note` without a mime is stored; the oversize behavior in Decisions.
- Runner: `renderAttachment` labels for audio, video, image, PDF and an unknown extension; the prompt
  contract text.
- `yarn bundle:lambda` stays free of the MCP SDK and chat server strings (no change expected).

## Privacy, retention and limits

- Voice notes are personal data. Stored media inherits the global 30-day `AttachmentExpirationDays`
  expiry and the workflow role's read access to every bot's `attachments/*`. These are the open TODO
  "Media lifecycle" questions (per-bot retention and quotas, deletion on request, per-bot prefix role,
  separate bucket); this plan builds none of them and instead makes the new types **opt-in**, so
  widening storage is a conscious choice per deployment (or bot).
- Whatever the model writes about a recording lands in the saved Claude session under `sessions/`
  (same 30-day expiry), as for any message.
- Contents are untrusted input like any attachment; the model may decide to run tools on them, so the
  usual rule stands: keep `Bash` out of `allowed_tools` for a bot whose tool policy matters.
- The receiver buffers a whole file in memory, up to 4 parallel 20 MB files on a 512 MB Lambda;
  acceptable, noted as the limit to watch.

## Decisions

Decided by the maintainer on 2026-11-29.

1. **Store-switch scope: one global stack parameter**, off by default, feeding a Lambda environment
   variable (for example `AttachmentMediaTypes`, empty by default; `audio`, `video` or both). The
   receiver cannot read the consumer's config (`register` parses only `bot` and `platforms`), and a
   per-bot key would mean deploying the Lambda before any consumer pushes it. Per-bot control belongs
   with the Media lifecycle retention and prefix-isolation work.
2. **Oversize files: skip the file and keep the message, for every stored type.** Images and PDFs
   change too: an oversize file no longer refuses the whole message with "couldn't store that
   attachment"; the agent is told the file was too large so it can say so. This can ship on its own,
   ahead of storing audio and video.

## Not now

- **Speech-to-text** (for example OpenRouter's `/api/v1/audio/transcriptions`): connection first; a
  transcript is also untrusted text and needs spend caps.
- **ffmpeg transcoding**: not on the Lambda, and not in the Ubuntu 24.04 runner image readme read
  (image 20261122.23.1), so it adds an install step and a media-parsing attack surface.
- **Native audio and video input to the model** (Gemini and others): not reachable from the Claude Code
  agent loop.

## What could not be verified

- Slack clip mimetypes and any Slack download size cap.
- Live behavior on Slack and Telegram: that a voice note's `mimeType` arrives as `audio/ogg` through
  the Chat SDK adapters was read from the adapter source and not exercised. A live check on the
  self-test bots belongs with the slice.
