import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

/** Cap for the prompt, instruction and guide files read from the trusted checkout. */
export const TRUSTED_TEXT_MAX_BYTES = 1024 * 1024;

const GIT_DIR = ".git";

/** A hidden segment covers `.git`, the turn directory, the trusted checkout and dotfiles such as `.env`. */
const hasHiddenSegment = (path: string) =>
  path.split(sep).some((segment) => segment.startsWith("."));

const hasGitSegment = (path: string) => path.split(sep).includes(GIT_DIR);

export interface WorkspacePathOptions {
  /** Allow hidden segments, for files such as `.centaur.yml` that the caller names itself. */
  hidden?: boolean;
}

/**
 * The real path of the file `name` (relative to `workspace`), or undefined. The real path (after
 * symlinks) must be a regular file inside the real workspace, without a hidden segment unless
 * `hidden`, and never under `.git` (its config can hold the checkout's credentials), so neither
 * `..`, an absolute path nor a symlink reaches anything the agent could not already commit.
 */
export async function resolveInside(
  workspace: string,
  name: string,
  { hidden = false }: WorkspacePathOptions = {},
) {
  if (isAbsolute(name) || name.includes("\0")) return undefined;
  const root = await realpath(workspace);
  const real = await realpath(join(root, name));
  const inside = relative(root, real);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return undefined;
  if (hasGitSegment(inside) || hasGitSegment(relative(root, join(root, name)))) return undefined;
  if (!hidden && (hasHiddenSegment(inside) || hasHiddenSegment(relative(root, join(root, name))))) {
    return undefined;
  }
  return (await stat(real)).isFile() ? real : undefined;
}

/**
 * The bytes of the workspace file `name`, read through a descriptor that is checked after opening:
 * a regular file with one link (a hard link may name a file outside the workspace), at most
 * `maxBytes`, still the file `resolveInside` found. Returns its real path and bytes; throws for
 * anything else.
 */
export async function readWorkspaceFile(
  workspace: string,
  name: string,
  maxBytes: number,
  options: WorkspacePathOptions = {},
) {
  const refuse = () =>
    new Error(`${name} is not a plain file of at most ${maxBytes} bytes in the workspace`);
  const real = await resolveInside(workspace, name, options);
  if (!real) throw refuse();
  const handle = await open(
    real,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = await handle.stat();
    const named = await lstat(real);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.size > maxBytes ||
      named.ino !== opened.ino ||
      named.dev !== opened.dev ||
      (await resolveInside(workspace, name, options)) !== real
    ) {
      throw refuse();
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      length += bytesRead;
      if (bytesRead === 0 || length === buffer.length) break;
    }
    if (length > maxBytes) throw refuse();
    return { path: real, bytes: buffer.subarray(0, length) };
  } finally {
    await handle.close();
  }
}

/**
 * The UTF-8 text of `file`, a path under the trusted checkout `root` that a config value or the
 * repository names (hidden folders such as `.centaur` allowed), read with `readWorkspaceFile`'s
 * checks: a symlink is followed only to a plain file that stays inside `root`.
 */
export async function readTrustedText(
  root: string,
  file: string,
  maxBytes = TRUSTED_TEXT_MAX_BYTES,
) {
  const { bytes } = await readWorkspaceFile(root, relative(root, file), maxBytes, { hidden: true });
  return bytes.toString("utf8");
}
