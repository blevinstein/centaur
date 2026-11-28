import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ATTACHMENT_DIR, PROMPT_FILE, prepare, TURN_DIR } from "../src/workflows/prepare.js";
import { commitSymlinks, createOutside, SENTINEL } from "./helpers/turn-dir-fixtures.js";
import { setup } from "./helpers/turn-fixtures.js";
import { message } from "./helpers/workflow-fixtures.js";

const KEY = "attachments/sprout/telegram_-100_7/1~0.jpg";

async function prepareWithPhoto() {
  const run = await setup([message("1", "look", { attachments: [KEY] })]);
  run.aws.objects.set(KEY, "photo");
  return run;
}

describe("the turn directory", () => {
  it.each([
    ["is a committed symlink", TURN_DIR, TURN_DIR],
    ["has a committed symlink as its attachments directory", ATTACHMENT_DIR, ATTACHMENT_DIR],
  ])("is rebuilt as a real directory when it %s", async (_name, linkPath) => {
    const run = await prepareWithPhoto();
    const outside = await createOutside();
    await commitSymlinks(run.root, { [linkPath]: outside });

    await prepare(run.deps());

    expect((await lstat(join(run.root, TURN_DIR))).isDirectory()).toBe(true);
    expect((await lstat(join(run.root, ATTACHMENT_DIR))).isDirectory()).toBe(true);
    expect(await readdir(outside)).toEqual(["sentinel.txt"]);
    expect(await readFile(join(outside, "sentinel.txt"), "utf8")).toBe(SENTINEL);
    expect(await readFile(join(run.root, ATTACHMENT_DIR, "1~0.jpg"), "utf8")).toBe("photo");
    expect(await readFile(join(run.root, PROMPT_FILE), "utf8")).toContain("look");
  });

  it("is created when the checkout has none", async () => {
    const run = await prepareWithPhoto();

    await prepare(run.deps());

    expect((await readdir(join(run.root, TURN_DIR))).sort()).toEqual(["attachments", "prompt.md"]);
  });
});
