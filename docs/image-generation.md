# Image generation

Opt-in tools that let the agent create and edit images with an OpenRouter image model and save
them in the workspace. Image models (for example `openai/gpt-image-2`, Gemini and Imagen, Flux,
Seedream, Recraft) cannot drive the agent loop as the bot's `model`, and OpenRouter's hosted MCP
needs an interactive OAuth login, so the runner starts a small built-in stdio server,
`centaur-images`, that calls OpenRouter's Images API with an API key.

## Config

```yaml
image_generation:
  enabled: true
  model: openai/gpt-image-2        # default model; required when enabled
  allowed_models: [openai/gpt-image-2, bytedance-seed/seedream-4.5]   # default: just `model`
  max_calls: 5                     # API calls per turn (1 to 20)
  max_images: 8                    # images per turn (1 to 32)
  api_key_secret: OPENROUTER_API_KEY   # name of the env variable holding the key
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Opt-in. Starts the `centaur-images` server and allows `mcp__centaur-images__*`. |
| `model` | none | Model used when a call names none. Required with `enabled`. |
| `allowed_models` | `[model]` | A call naming another model is refused before any request. Must include `model`. |
| `max_calls` | `5` | Calls that reach the API in one turn; the counter lives in the server process. |
| `max_images` | `8` | Images saved in one turn; `n` is reduced to what is left. |
| `api_key_secret` | `OPENROUTER_API_KEY` | Environment variable read at `prepare`. |

The key reaches the server the way [MCP secrets](mcp.md#secrets) do: the caller sets it in the
`env:` of the `turn` step (`OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}`), `prepare`
fails before any poster call when it is unset, and `mcp.json` holds only a `${NAME}` reference.
The same residual exposure applies: an allowed `Bash` tool can read the turn's environment. Cap
spend on the OpenRouter key itself; `max_calls` and `max_images` only bound one turn.

`centaur-images` is built in like `centaur-chat`: it is not an `mcp_servers` entry, so it does not
go through the approval flow, a configured `mcp_servers.centaur-images` is rejected, and the repo's
Cedar policy can name it (`Server::"centaur-images"`, `mcp__centaur-images__*`) but `CallTool`
policies only run on turns that also have `mcp_servers` ([tool-call policy](mcp.md#tool-call-policy)).
It exists for every turn kind, with or without a thread. It is runner-only: its code is not in
`dist/lambda/index.mjs`.

## Tools

| Tool | Input | Result |
|---|---|---|
| `generate_image` | `prompt`, optional `model`, `n` (1 to 4), `size`, `aspect_ratio`, `quality`, `output_format` | the saved paths and the reported cost |
| `edit_image` | the same plus `inputs`: 1 to 4 workspace paths of png, jpeg or webp files | the saved paths |

Files are written to `centaur-images/image-<time>-<id>.<ext>` in the workspace; names are always
generated. `edit_image` reads inputs only through the outbound-file path rules (a regular file
inside the workspace, no hidden segment, no symlink escape, at most `OUTBOUND_FILE_BYTES`).
`centaur-images/` is never committed by `finish` (`NEVER_COMMITTED`, `src/workflows/push.ts`); to
commit an image, copy it to a tracked path.

To send an image in a chat reply, enable `attachments.outbound` and name the path in the reply's
`files` ([Reply files](workflows.md#reply-files)). Attachments are limited by `OUTBOUND_*`
constants (`src/poster-contract.ts`); a generated image over the per-file limit is saved with a
note to request `jpeg` or `webp` or a smaller `size`. Saved images are capped at 16 MB, and each
request times out after 120 seconds.

Errors come back as tool errors the agent can act on: a refused model, an exhausted budget
("do not retry"), an unreadable input, a timeout, or the HTTP status mapped to a hint (401, 402
and 429 say not to retry; 524 and 5xx allow one retry). The key never appears in a result.

## OpenRouter Images API

Verified on 2026-11-28 against <https://openrouter.ai/docs/api/reference/images> (raw page, not a
summary). No live call was made.

- `POST https://openrouter.ai/api/v1/images`, `Authorization: Bearer <key>`, JSON body.
- Required: `model`, `prompt`. Optional: `n` (1 to 10; providers may return fewer or reject more
  than 1), `size` (a tier such as `2K` or pixels such as `2048x2048`; pixel support varies),
  `resolution`, `aspect_ratio`, `quality` (`auto`, `low`, `medium`, `high`, `xhigh`, `max`),
  `output_format` (`png`, `jpeg`, `webp`, `svg`, `gif`), `output_compression`, `background`,
  `seed`, `provider`, `user`, `stream`.
- Editing is the same endpoint with `input_references`: up to 16 `{type: "image_url", image_url:
  {url}}` entries, each a base64 data URL or an HTTP(S) URL, plus an optional `markup` overlay on
  models that support it.
- `response_format` is `b64_json` (default; bytes inline) or `url` (a signed bearer link valid up to
  24 hours, with `expires_at`). The server always requests `b64_json`, so it fetches no URL; a
  response without `b64_json` is an error.
- Response: `{created, data: [{b64_json, media_type}], usage: {cost, ...}}`.
- Errors are `{"error": {"code", "message"}}` with HTTP 400, 401, 402 (insufficient credits), 403,
  404, 413, 429, 500, 502, 524 and 529.
- Pricing and rate limits are per model and per key; the response reports `usage.cost`.

Not used: `stream`, `url` results, `markup`, layered output, `gif` and `svg`.
