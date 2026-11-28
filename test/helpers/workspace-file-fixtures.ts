import { execFile } from "node:child_process";
import { link, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { OUTBOUND_FILE_BYTES } from "../../src/poster-contract.js";
import { createOutside, SENTINEL } from "./turn-dir-fixtures.js";
import { createWorkspace } from "./workflow-fixtures.js";

const CAN_MAKE_FIFO = process.platform !== "win32";

/** Every way a workspace path can reach (or block on) something other than a plain file of its own; a FIFO needs `mkfifo`. */
export const UNSAFE_PATHS = [
  "symlink.png",
  "linked-dir/sentinel.png",
  "hardlink.png",
  "loop-a.png",
  "big.png",
  ...(CAN_MAKE_FIFO ? ["fifo.png"] : []),
];

/**
 * A workspace holding one `UNSAFE_PATHS` entry each, every one aimed at (or standing in for) a
 * sentinel file outside it; returns the workspace and the sentinel's directory.
 */
export async function workspaceWithUnsafePaths() {
  const { root } = await createWorkspace({ "ok.png": "pixels" });
  const outside = await createOutside();
  const secret = join(outside, "sentinel.png");
  await writeFile(secret, SENTINEL);
  await symlink(secret, join(root, "symlink.png"));
  await symlink(outside, join(root, "linked-dir"));
  await link(secret, join(root, "hardlink.png"));
  await symlink(join(root, "loop-b.png"), join(root, "loop-a.png"));
  await symlink(join(root, "loop-a.png"), join(root, "loop-b.png"));
  if (CAN_MAKE_FIFO) await promisify(execFile)("mkfifo", [join(root, "fifo.png")]);
  await writeFile(join(root, "big.png"), "");
  await truncate(join(root, "big.png"), OUTBOUND_FILE_BYTES + 1);
  return { root, outside };
}
