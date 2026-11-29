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
  max_cost_usd: 1.5                # optional; reported cost per turn in USD (above 0, up to 100)
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Opt-in. Starts the `centaur-images` server and allows `mcp__centaur-images__*`. |
| `model` | none | Model used when a call names none. Required with `enabled`. |
| `allowed_models` | `[model]` | A call naming another model is refused before any request. Must include `model`. |
| `max_calls` | `5` | Calls that reach the API in one turn; the counter lives in the server process. |
| `max_images` | `8` | Images saved in one turn; `n` is reduced to what is left. |
| `max_cost_usd` | none | Optional cap on the summed `usage.cost` OpenRouter reports in one turn; unset means only `max_calls` and `max_images` bound a turn. |

`max_cost_usd` is a soft cap. The server keeps a per-turn running total in memory, refuses a call
once the total has reached the cap ("stop generating images", a tool error) and adds each call's
reported cost afterwards. The cost is known only after a call, so the call that crosses the cap
completes and can overshoot it by up to one call's cost; `n`, `max_images` and `max_calls` remain
the brakes before a call. Failed calls report no cost and add nothing. When a call under a cap
reports no `usage.cost` (or a negative or non-numeric one), the total can no longer be trusted, so
the server refuses every later call that turn rather than guess a price. Without a cap, a missing
cost changes nothing. The result of each capped call shows the total so far.

The key reaches the server through the `turn` action's `openrouter_api_key` input, which every
consumer workflow already passes (`openrouter_api_key: ${{ secrets.OPENROUTER_API_KEY }}`), so no
workflow change is needed. Two steps receive it as `OPENROUTER_API_KEY`: `prepare`, which fails
before any poster call when it is unset, and the agent step, only when `prepare` reports image
generation enabled (`image_generation` output). `mcp.json` holds only a `${NAME}` reference,
which Claude Code expands from its own environment when it starts the server. The other steps
(`pr-details`, the push steps, `finish`, `notify-failure`) never get it.

The key is always `OPENROUTER_API_KEY`; a config cannot name another variable, so it cannot route a
different secret to openrouter.ai.

The key is in the agent's process environment, so an allowed `Bash` tool can read it. Keep `Bash`
out of `allowed_tools` for a bot with image generation, and cap spend on the OpenRouter key itself;
`max_calls`, `max_images` and `max_cost_usd` only bound one turn.

`centaur-images` is built in like `centaur-chat`: it is not an `mcp_servers` entry, so it does not
go through the approval flow, a configured `mcp_servers.centaur-images` is rejected, and the repo's
Cedar policy can name it (`Server::"centaur-images"`, `mcp__centaur-images__*`) in `CallTool`
policies, which run on every turn that has the image server ([tool-call policy](mcp.md#tool-call-policy)).
It exists for every turn kind, with or without a thread. It is runner-only: its code is not in
`dist/lambda/index.mjs`.

## Tools

| Tool | Input | Result |
|---|---|---|
| `generate_image` | `prompt`, optional `model`, `n` (1 to 4), `size`, `aspect_ratio`, `quality`, `output_format` | the saved paths and the reported cost |
| `edit_image` | the same plus `inputs`: 1 to 4 workspace paths of png, jpeg or webp files | the saved paths |

Files are written to `centaur-images/image-<time>-<id>.<ext>` in the workspace; names are always
generated. If `centaur-images/` exists as anything but a real directory (for example a symlink the
agent made), the tools refuse with an error before calling the API. `edit_image` reads inputs only through the outbound-file path rules (a regular file
with one link, inside the workspace, no hidden segment, no symlink escape, at most `OUTBOUND_FILE_BYTES`).
`centaur-images/` is never committed by `finish` (`NEVER_COMMITTED`, `src/workflows/push.ts`); to
commit an image, copy it to a tracked path.

To send an image in a chat reply, enable `attachments.outbound` and name the path in the reply's
`files` ([Reply files](workflows.md#reply-files)). On Slack the app also needs the `files:write` scope (see [onboarding](onboarding.md#slack-personal-projects)). Attachments are limited by `OUTBOUND_*`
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

## Live check

Run after pushing `main` with the `centaur-test-2` config, which enables the tools with the model
above and `attachments.outbound`.

1. Mention `centaur-test-2` in the test Slack channel: `generate one small image of a blue
   centaur reading a book, jpeg, 1024x1024, and attach it`.
2. In the workflow run, check that `Prepare turn` succeeded (the key reached it), that the agent
   step called `mcp__centaur-images__generate_image`, and that the result names a
   `centaur-images/image-<time>-<id>.jpeg` file and a cost. `Post reply` should show the file
   attached.
3. In Slack, check that the reply carries the image.
4. Report back: the run URL, the reported cost, whether the image arrived, and any error text from
   the tool result (401, 402 and 429 mean key, credits and rate limit respectively).
5. To turn it off, remove the `image_generation` block (and `attachments` if unwanted) from
   `apps/centaur-test-2/.centaur/config.yml` and push; to cut access at once, delete or rotate the
   `OPENROUTER_API_KEY` repository secret.
