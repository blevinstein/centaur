import { THREAD_KEY_LENGTH } from "../thread-key.js";

export const BRANCH_PREFIX = "centaur/";

const SAFE_LABEL = "[A-Za-z0-9._-]+";
const THREAD_SUFFIX = new RegExp(`^[0-9a-f]{${THREAD_KEY_LENGTH}}(-\\d+-\\d+)?$`);
const RUN_SUFFIX = new RegExp(`^${SAFE_LABEL}-\\d+$`);

const botPrefix = (bot: string) => `${BRANCH_PREFIX}${bot}-`;

export const isCentaurBranch = (ref: string) => ref.startsWith(BRANCH_PREFIX);

/** `centaur/<bot>-<thread key>`, with `-<run id>-<attempt>` for a branch that opens a new pull request. */
export const threadBranch = (bot: string, key: string, run?: { runId: string; attempt: string }) =>
  `${botPrefix(bot)}${key}${run ? `-${run.runId}-${run.attempt}` : ""}`;

/** `centaur/<bot>-<label>-<run id>`, for a turn with no thread: a scheduled prompt or a new thread. */
export const runBranch = (bot: string, label: string, runId: string) =>
  `${botPrefix(bot)}${label.replaceAll(/[^A-Za-z0-9._-]/g, "-")}-${runId}`;

/** Whether `ref` is a branch one of the builders above produced for `bot`. */
export const isThreadBranch = (bot: string, ref: string) => {
  const prefix = botPrefix(bot);
  if (!ref.startsWith(prefix)) return false;
  const suffix = ref.slice(prefix.length);
  return THREAD_SUFFIX.test(suffix) || RUN_SUFFIX.test(suffix);
};
