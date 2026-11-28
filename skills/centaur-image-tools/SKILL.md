---
name: centaur-image-tools
description: How to use the generate_image and edit_image tools of the centaur-images server - where files are saved, how to attach them to a chat reply or commit them, the per-turn budget and what the errors mean. Use before creating or editing an image.
---

# Image tools

The `centaur-images` server exists only when the config sets `image_generation.enabled`. Each call
costs money and a turn has a call and an image budget.

| Tool | Does |
|---|---|
| `generate_image` | creates images from `prompt` (optional `model`, `n`, `size`, `aspect_ratio`, `quality`, `output_format`) |
| `edit_image` | the same, starting from `inputs`, workspace paths of png, jpeg or webp files |

- Results are paths such as `centaur-images/image-<time>-<id>.png`. Names are generated; you cannot
  choose them.
- `model` must be one of the configured models; the error names them.
- To send an image in a chat reply, list its path in the reply's `files` (only when that field is
  offered). Files over the attachment limit are flagged in the result: request `jpeg` or `webp` or a
  smaller `size`.
- `centaur-images/` is never committed. To put an image in a pull request, copy it to a tracked
  path first.
- When the result says the budget or the cost cap is used up, the key was rejected, credits ran out or the request
  was rate limited, stop and tell the user. A timeout or provider error may be retried once.
- Not every model supports every option or `edit_image`; a rejected request says so.
