# Plugin packaging investigation

Status: investigation, nothing built. Question: should Centaur's built-in skills (and possibly its MCP servers) ship
as a Claude Code plugin rather than the current installer?

## What exists

- Six built-in skills in `skills/`: `centaur-chat-tools`, `centaur-image-tools`, `centaur-mcp-approval`, `centaur-pull-requests`,
  `centaur-reactions`, `centaur-thread-commands`.
- `prepare` installs them into the runner's `$HOME/.claude/skills/` (`src/workflows/skills.ts`), replaces the `centaur-*`
  folders each run, and installs consumer skills from the trusted checkout as `centaur-consumer-<name>`. The `centaur-` prefix is reserved.
  Personal skills beat project skills, so a pull request branch cannot shadow them ([skills-rules.md](../skills-rules.md)).
- Two stdio MCP servers (`src/mcp/chat-server-main.ts`, `image-server-main.ts`) passed through `--mcp-config`.
- The turn action calls `claude-code-action@v1` with no `plugins`, `plugin_marketplaces`, `--plugin-dir` or `--settings`
  ([skills-rules.md](../skills-rules.md), "What the code does today").
- Separately, `apps/centaur-test-2/.claude/skills/livecheck-passphrase` is a test fixture, not a candidate.

## Who would use a plugin

The skills describe the Centaur harness (reactions, thread commands, MCP approval). They are useless outside a Centaur turn,
so a plugin for a developer's own machine has no value. The only consumer is the runner, so the question is whether a plugin
beats the current installer on the runner.

## Plugin versus the current installer

| | Current installer | Plugin (`--plugin-dir` or action `plugins` input) |
|---|---|---|
| Names | `centaur-*` plain skill names | namespaced `<plugin>:<skill>`; the reserved-prefix and collision logic would change |
| Trust | personal skills outrank project skills (verified in the doc above) | precedence of plugin skills versus project skills is not covered by that doc; must be verified before relying on it |
| Bundling | skills, with MCP passed separately via `--mcp-config` | skills and the two MCP servers in one unit via `.mcp.json`, `${CLAUDE_PLUGIN_ROOT}` |
| Consumer skills | installed as `centaur-consumer-<name>` | would still need the installer (plugins come from a repo, not the trusted checkout), so two mechanisms |
| Tests | `test/skills-install.test.ts`, `skills-files.test.ts`, `workflow-skills.test.ts` | all rewritten |
| Third-party reuse | none | a consumer could install the plugin elsewhere (little value) |

## Recommendation

Do not convert now. The installer already provides the property that matters (a pull request branch cannot shadow built-in
guidance), consumer skills still need it, and a plugin only adds namespacing churn and an unverified precedence question.

Revisit if either of these happens:

1. The MCP servers become useful standalone (a developer wanting `list_threads`/`read_thread` locally). Then ship `centaur-chat`
   and `centaur-images` as plugins (MCP plus the matching skill) and keep the installer for the harness-only skills.
2. The action's plugin inputs are verified to give plugin skills the same precedence as `$HOME/.claude/skills`. Then replace the
   built-in half of the installer and keep only consumer skills.

## Cheap experiments if revisited

1. In a scratch turn, load a plugin with `claude_args: --plugin-dir ...` and a project skill of the same name; record which wins.
2. Check that `${CLAUDE_PLUGIN_ROOT}` expands in an `--mcp-config` supplied by a plugin on the runner.
3. Confirm whether `--setting-sources` filtering (already unrestricted today) affects plugin loading.

## Cross-harness note

The same `skills/` folders could also be listed in a Devin/Cursor/Codex marketplace with no changes to `SKILL.md`, but only 
as a documentation curiosity; nothing in the repo needs it.
