import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createOutside, SENTINEL } from "./turn-dir-fixtures.js";

/** Replaces `path` under `root` with a symlink to a sentinel file outside it; returns the sentinel's path. */
export async function linkToOutside(root: string, path: string) {
  const target = join(await createOutside(), "sentinel.txt");
  await rm(join(root, path), { recursive: true, force: true });
  await mkdir(dirname(join(root, path)), { recursive: true });
  await symlink(target, join(root, path));
  return target;
}

/** Replaces `path` under `root` with a symlink to `target`, another file of the same root. */
export async function linkInside(root: string, path: string, target: string) {
  await rm(join(root, path), { force: true });
  await symlink(join(root, target), join(root, path));
}

export const writeAt = async (root: string, path: string, text: string) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
};

export const SECRET = SENTINEL;
