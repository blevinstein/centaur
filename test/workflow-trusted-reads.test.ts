import { describe, expect, it } from "vitest";
import { prepare } from "../src/workflows/prepare.js";
import { installedMemory } from "./helpers/repository-instructions-fixtures.js";
import { scheduledConfig } from "./helpers/scheduled-instructions-fixtures.js";
import { linkInside, linkToOutside, SECRET, writeAt } from "./helpers/trusted-read-fixtures.js";
import { prepareScheduled, readPrompt, scheduledSetup, setup } from "./helpers/turn-fixtures.js";
import { configText, message } from "./helpers/workflow-fixtures.js";

const PROMPT = ".centaur/prompts/weekly.md";

describe("prepare reads of the trusted checkout", () => {
  it("refuses a scheduled prompt file that links outside the checkout", async () => {
    const run = await scheduledSetup([], scheduledConfig());
    await linkToOutside(run.root, PROMPT);

    const failure = await prepareScheduled(run).catch((error: Error) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("is not a plain file");
    expect((failure as Error).message).not.toContain(SECRET);
    expect(await readPrompt(run.root).catch(() => "")).not.toContain(SECRET);
  });

  it("reads a scheduled prompt file that links to another file in the checkout", async () => {
    const run = await scheduledSetup([], scheduledConfig());
    await writeAt(run.root, "shared/weekly.md", "Shared task.");
    await linkInside(run.root, PROMPT, "shared/weekly.md");

    await prepareScheduled(run);

    expect(await readPrompt(run.root)).toContain("Shared task.");
  });

  it("refuses an instruction override that links outside the checkout", async () => {
    const run = await setup(
      [message("1", "hi")],
      configText("instructions:\n  chat: .centaur/chat.md"),
      {
        ".centaur/chat.md": "Be brief.",
      },
    );
    await linkToOutside(run.root, ".centaur/chat.md");

    await expect(prepare(run.deps())).rejects.toThrow("is not a plain file");
  });

  it("reads an instruction override through a link inside the checkout", async () => {
    const run = await scheduledSetup([], scheduledConfig(".centaur/scheduled.md"));
    await writeAt(run.root, "shared/scheduled.md", "Open with the date.");
    await linkInside(run.root, ".centaur/scheduled.md", "shared/scheduled.md");

    await prepareScheduled(run);

    expect(await readPrompt(run.root)).toContain("Open with the date.");
  });

  it.each(["AGENTS.md", "CLAUDE.md"])(
    "refuses a %s guide that links outside the checkout",
    async (guide) => {
      const run = await setup([message("1", "hi")], configText(), { [guide]: "Use tabs." });
      await linkToOutside(run.root, guide);

      await expect(prepare(run.deps())).rejects.toThrow("is not a plain file");
      expect(await installedMemory(run.home)).toBeUndefined();
    },
  );

  it("refuses a guide that links into .git", async () => {
    const run = await setup([message("1", "hi")], configText(), { "AGENTS.md": "x" });
    await writeAt(run.root, ".git/config", "token");
    await linkInside(run.root, "AGENTS.md", ".git/config");

    await expect(prepare(run.deps())).rejects.toThrow("is not a plain file");
  });

  it("refuses a persona that links outside the checkout", async () => {
    const run = await setup([message("1", "hi")]);
    await linkToOutside(run.root, ".centaur/persona.md");

    await expect(prepare(run.deps())).rejects.toThrow("persona");
  });

  it("refuses a consumer skills folder that links outside the checkout", async () => {
    const run = await setup([message("1", "hi")]);
    await linkToOutside(run.root, ".claude/skills");

    await expect(prepare(run.deps())).rejects.toThrow("outside the checkout");
  });
});
