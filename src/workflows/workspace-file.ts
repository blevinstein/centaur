import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

/** A hidden segment covers `.git`, the turn directory, the trusted checkout and dotfiles such as `.env`. */
const hasHiddenSegment = (path: string) =>
  path.split(sep).some((segment) => segment.startsWith("."));

export interface WorkspacePathOptions {
  /** Allow hidden segments, for files such as `.centaur.yml` that the caller names itself. */
  hidden?: boolean;
}

/**
 * The real path of the file `name` (relative to `workspace`), or undefined. The real path (after
 * symlinks) must be a regular file inside the real workspace, and without a hidden segment unless
 * `hidden`, so neither `..`, an absolute path nor a symlink reaches anything the agent could not
 * already commit.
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
