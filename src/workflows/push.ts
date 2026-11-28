import { IMAGE_OUTPUT_DIR } from "../mcp/server-config.js";
import { type Exec, execCommand } from "./aws.js";

export const BOT_IDENTITY = [
  "-c",
  "user.name=github-actions[bot]",
  "-c",
  "user.email=41898282+github-actions[bot]@users.noreply.github.com",
];
export const NO_DIFF_DRIVERS = ["--no-ext-diff", "--no-textconv"];
export const NEVER_COMMITTED = [".centaur-turn", ".centaur-trusted", IMAGE_OUTPUT_DIR];

const NEUTRALIZED_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.sshCommand=ssh",
  "credential.helper=",
  "commit.gpgsign=false",
  "gpg.program=false",
  "core.editor=true",
  "core.pager=cat",
  "protocol.ext.allow=never",
];

/** The environment minus every `GIT_*` variable, which could redirect git's directories, config, ssh command or external diff. */
const gitEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));

/**
 * Runs `git` in `directory` with the config an agent can plant in the workspace's `.git/config`
 * (hooks, fsmonitor, ssh command, credential helpers, signing, pager, editor) overridden on the command line,
 * which outranks every config file, included ones too. Includes stay enabled because the checkout
 * stores the push credential through one. `GIT_*` environment variables are dropped. Every git call
 * in the trusted steps that follow the agent goes through this; diffs also pass `--no-ext-diff` and
 * `--no-textconv`.
 */
export const gitIn =
  (directory: string, exec: Exec) =>
  (...args: string[]) =>
    exec(
      "git",
      [...NEUTRALIZED_CONFIG.flatMap((entry) => ["-c", entry]), "-C", directory, ...args],
      { env: gitEnvironment() },
    );

type Git = ReturnType<typeof gitIn>;

/** Stages the working tree minus the turn and trusted directories; true when something is staged. */
async function stageChanges(git: Git) {
  await git("add", "--all");
  await git("reset", "--quiet", "--", ...NEVER_COMMITTED);
  return (await git("diff", "--cached", "--name-only", ...NO_DIFF_DRIVERS)).trim() !== "";
}

const commitStaged = (git: Git, message: string) =>
  git(...BOT_IDENTITY, "commit", "--message", message);

const commitsAhead = async (git: Git) =>
  Number((await git("rev-list", "--count", "@{upstream}..HEAD")).trim());

/** Whether anything would be committed: staged working tree changes, or commits ahead of the upstream. */
export async function hasChanges(workspace: string, exec: Exec = execCommand): Promise<boolean> {
  const git = gitIn(workspace, exec);
  return (await stageChanges(git)) || (await commitsAhead(git)) > 0;
}

/**
 * Commits the working tree changes (if any) onto the checked-out pull request branch and pushes it
 * with plain `git push`. Returns how many commits the branch gained over its upstream.
 */
export async function pushChanges(
  workspace: string,
  message: string,
  exec: Exec = execCommand,
): Promise<number> {
  const git = gitIn(workspace, exec);
  if (await stageChanges(git)) await commitStaged(git, message);
  const ahead = await commitsAhead(git);
  if (ahead > 0) await git("push");
  return ahead;
}

/**
 * Moves the working tree changes and any commits the agent made onto a new branch, commits and
 * pushes it with plain `git push`. The checked-out branch and its remote are left alone. Returns
 * undefined when there is nothing to push, otherwise whether `originalHeadSha` is an ancestor of
 * the new branch, i.e. whether a pull request from it can be stacked on the original branch.
 */
export async function pushNewBranch(
  workspace: string,
  options: { branch: string; message: string; originalHeadSha: string },
  exec: Exec = execCommand,
): Promise<{ stacked: boolean } | undefined> {
  const git = gitIn(workspace, exec);
  const staged = await stageChanges(git);
  if (!staged && (await commitsAhead(git)) === 0) return undefined;
  await git("switch", "--create", options.branch);
  if (staged) await commitStaged(git, options.message);
  const stacked = await git("merge-base", "--is-ancestor", options.originalHeadSha, "HEAD").then(
    () => true,
    () => false,
  );
  await git("push", "--set-upstream", "origin", options.branch);
  return { stacked };
}
