import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OUTBOUND_FILE_BYTES } from "../src/poster-contract.js";
import { readWorkspaceFile } from "../src/workflows/workspace-file.js";
import { SENTINEL } from "./helpers/turn-dir-fixtures.js";
import { UNSAFE_PATHS, workspaceWithUnsafePaths } from "./helpers/workspace-file-fixtures.js";

describe("readWorkspaceFile", () => {
  it("reads a plain file and one reached through an inside symlink", async () => {
    const { root } = await workspaceWithUnsafePaths();
    await symlink(join(root, "ok.png"), join(root, "alias.png"));

    const direct = await readWorkspaceFile(root, "ok.png", 100);
    const aliased = await readWorkspaceFile(root, "alias.png", 100);

    expect(direct.bytes.toString()).toBe("pixels");
    expect(aliased).toEqual({ path: direct.path, bytes: direct.bytes });
  });

  it.each(UNSAFE_PATHS)("refuses %s", async (path) => {
    const { root } = await workspaceWithUnsafePaths();

    await expect(readWorkspaceFile(root, path, OUTBOUND_FILE_BYTES)).rejects.toThrow(
      expect.not.stringContaining(SENTINEL),
    );
  });

  it("refuses a file over the cap and a hidden file unless allowed", async () => {
    const { root } = await workspaceWithUnsafePaths();
    await symlink(join(root, "ok.png"), join(root, ".hidden"));

    await expect(readWorkspaceFile(root, "ok.png", 5)).rejects.toThrow("is not a plain file");
    await expect(readWorkspaceFile(root, ".hidden", 100)).rejects.toThrow("is not a plain file");
    await expect(readWorkspaceFile(root, ".hidden", 100, { hidden: true })).resolves.toMatchObject({
      bytes: Buffer.from("pixels"),
    });
  });

  it("refuses anything under .git even when hidden paths are allowed", async () => {
    const { root } = await workspaceWithUnsafePaths();
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git", "config"), "token");
    await symlink(join(root, ".git", "config"), join(root, "alias.md"));

    await expect(readWorkspaceFile(root, ".git/config", 100, { hidden: true })).rejects.toThrow(
      "is not a plain file",
    );
    await expect(readWorkspaceFile(root, "alias.md", 100, { hidden: true })).rejects.toThrow(
      "is not a plain file",
    );
  });
});
