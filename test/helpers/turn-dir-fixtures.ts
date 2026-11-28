import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "./git-fixtures.js";

export const SENTINEL = "outside-secret";

/** A directory outside any workspace holding one file, that a redirected write would hit. */
export async function createOutside() {
  const dir = await mkdtemp(join(tmpdir(), "centaur-outside-"));
  await writeFile(join(dir, "sentinel.txt"), SENTINEL);
  return dir;
}

/** Commits symlinks (path in the workspace to target) into a fresh git repository at `root`. */
export async function commitSymlinks(root: string, links: Record<string, string>) {
  await git(root, "init", "--initial-branch=main");
  for (const [path, target] of Object.entries(links)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await symlink(target, join(root, path));
  }
  await git(root, "add", "--all");
  await git(root, "commit", "-m", "links");
}
