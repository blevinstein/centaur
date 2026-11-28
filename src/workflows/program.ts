import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import {
  createAttachmentDownloader,
  createPosterClient,
  createThreadStore,
  execCommand,
} from "./aws.js";
import { botConcurrencyGroup } from "./bot-group.js";
import { cleanTitle } from "./clean-text.js";
import { committedExecutionMode, parseConfigOrThrow, readConfigText } from "./config-file.js";
import { createBranchClientFor, deleteMergedBranch } from "./delete-merged-branch.js";
import { requireEnv as env } from "./env.js";
import { finish, notifyFailure } from "./finish.js";
import { maskValue, writeOutputs } from "./github-output.js";
import { oidcTokenFetcher } from "./oidc-token.js";
import { createPullRequestTargetClient, planForTurn, planOutputs } from "./pr-target.js";
import { prepare } from "./prepare.js";
import { describePullRequest } from "./pull-request.js";
import { createPullRequestReader, createPullRequestWriter } from "./pull-request-comments.js";
import { hasChanges, pushChanges, pushNewBranch } from "./push.js";
import { pushDirect } from "./push-direct.js";
import { pushExisting } from "./push-existing.js";
import { registerRepo } from "./register.js";
import {
  createGitHubClient,
  createGitHubRequester,
  fetchDefaultBranch,
  resolve,
} from "./resolve.js";
import { safeDetail } from "./safe-error.js";
import { auditToolCalls } from "./tool-audit.js";
import { gateToolCall } from "./tool-gate.js";
import { turnStateDir } from "./turn-state.js";

const poster = () => createPosterClient(env("CENTAUR_FUNCTION_NAME"), execCommand, maskedToken);
const storeFor = (bot: string, threadId: string) =>
  createThreadStore(env("CENTAUR_SESSION_BUCKET"), bot, threadId);
const attachments = () => createAttachmentDownloader(env("CENTAUR_SESSION_BUCKET"));
const workspace = () => process.env.GITHUB_WORKSPACE ?? process.cwd();

const centaurRoot = () => process.env.CENTAUR_ROOT || undefined;

const configText = () =>
  readConfigText(process.env.CENTAUR_CONFIG_ROOT || workspace(), centaurRoot());

const readEvent = async () => JSON.parse(await readFile(env("GITHUB_EVENT_PATH"), "utf8"));

async function clientPayload() {
  return ((await readEvent()) as { client_payload?: unknown }).client_payload;
}

export const program = new Command("centaur-workflow");

const mcpPolicyDeps = () => {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (!repository || !token) return undefined;
  return {
    repository,
    root: centaurRoot(),
    github: createGitHubRequester(token, process.env.GITHUB_API_URL),
    poster: poster(),
  };
};

program.command("register").action(async () => {
  const result = await registerRepo({
    workspace: workspace(),
    root: centaurRoot(),
    mcpPolicy: mcpPolicyDeps(),
    poster: poster(),
    fetchToken: oidcTokenFetcher(process.env, env("CENTAUR_OIDC_AUDIENCE")),
    mask: maskValue,
  });
  console.log(`Registered bot "${result.bot}" for ${result.repo}`);
});

program.command("resolve").action(async () => {
  const outcome = await resolve({
    eventName: env("GITHUB_EVENT_NAME"),
    event: await readEvent(),
    repository: env("GITHUB_REPOSITORY"),
    github: createGitHubClient(env("GITHUB_TOKEN"), process.env.GITHUB_API_URL),
    commentAuthors: async () =>
      parseConfigOrThrow(await configText()).pull_requests.comment_authors,
    poster: poster(),
    fetchToken: oidcTokenFetcher(process.env, env("CENTAUR_OIDC_AUDIENCE")),
    mask: maskValue,
  });
  if (outcome.skip) {
    console.log(`Skipping: ${outcome.reason}`);
    await writeOutputs(env("GITHUB_OUTPUT"), { skip: "true" });
    return;
  }
  await writeOutputs(env("GITHUB_OUTPUT"), {
    skip: "false",
    bot: outcome.bot,
    thread_key: outcome.threadKey,
    head_ref: outcome.headRef,
    pull_request: String(outcome.pullRequest),
  });
});

program.command("delete-merged-branch").action(async () => {
  const config = parseConfigOrThrow(await configText());
  const outcome = await deleteMergedBranch({
    event: await readEvent(),
    repository: env("GITHUB_REPOSITORY"),
    bot: config.bot,
    github: createBranchClientFor(env("GITHUB_TOKEN"), process.env.GITHUB_API_URL),
  });
  console.log(
    outcome.deleted ? `Deleted merged branch ${outcome.branch}` : `Kept: ${outcome.reason}`,
  );
});

program.command("resolve-schedule").action(async () => {
  const config = parseConfigOrThrow(await configText());
  await writeOutputs(env("GITHUB_OUTPUT"), {
    group: botConcurrencyGroup(config.bot),
  });
});

const commentPullRequest = () => {
  if (!process.env.COMMENT_PULL_REQUEST) return undefined;
  const pullRequest = Number(process.env.COMMENT_PULL_REQUEST);
  if (!Number.isInteger(pullRequest) || pullRequest <= 0) {
    throw new Error("COMMENT_PULL_REQUEST is not a pull request number");
  }
  return pullRequest;
};

const oidcFetcher = () => oidcTokenFetcher(process.env, env("CENTAUR_OIDC_AUDIENCE"));

const maskedToken = async () => {
  const token = await oidcFetcher()();
  maskValue(token);
  return token;
};

const commentDeps = () => {
  const pullRequest = commentPullRequest();
  if (!pullRequest) return undefined;
  return {
    pullRequest,
    repository: env("GITHUB_REPOSITORY"),
    github: createPullRequestReader(env("GITHUB_TOKEN"), process.env.GITHUB_API_URL),
    fetchToken: oidcFetcher(),
    mask: maskValue,
  };
};

const targetDeps = () => {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (!repository || !token) return undefined;
  return {
    repository,
    github: createPullRequestTargetClient(token, process.env.GITHUB_API_URL),
    fetchToken: () => oidcFetcher()(),
    mask: maskValue,
  };
};

const commentFinishDeps = () => {
  const pullRequest = commentPullRequest();
  if (!pullRequest) return undefined;
  const repository = env("GITHUB_REPOSITORY");
  return {
    repository,
    pullRequestUrl: `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${repository}/pull/${pullRequest}`,
    github: createPullRequestWriter(env("GITHUB_TOKEN"), process.env.GITHUB_API_URL),
    push: (message: string) => pushChanges(workspace(), message),
  };
};

const newPullRequestDeps = async () => {
  const config = parseConfigOrThrow(await configText());
  if (!config.pull_requests.comment_new) return undefined;
  const runId = env("GITHUB_RUN_ID");
  return {
    runId,
    attempt: env("GITHUB_RUN_ATTEMPT"),
    runUrl: `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${env("GITHUB_REPOSITORY")}/actions/runs/${runId}`,
    push: (options: Parameters<typeof pushNewBranch>[1]) => pushNewBranch(workspace(), options),
  };
};

program.command("prepare").action(async () => {
  const outputs = await prepare({
    comment: commentDeps(),
    mcpPolicy: mcpPolicyDeps(),
    targets: targetDeps(),
    workspace: workspace(),
    stateDir: turnStateDir(),
    configRoot: process.env.CENTAUR_CONFIG_ROOT || undefined,
    root: centaurRoot(),
    home: homedir(),
    skillsDir: process.env.CENTAUR_SKILLS_DIR || undefined,
    runId: env("GITHUB_RUN_ID"),
    env: process.env,
    promptName: process.env.PROMPT_NAME || undefined,
    clientPayload: await clientPayload(),
    poster: poster(),
    fetchToken: maskedToken,
    attachments: attachments(),
    storeFor,
  });
  await writeOutputs(env("GITHUB_OUTPUT"), {
    skip: String(outputs.skip),
    thread_id: outputs.thread_id,
    branch: outputs.branch,
    claude_args: outputs.claude_args,
    base_url: outputs.base_url,
    fast_model: outputs.fast_model,
    api_key_secret: outputs.api_key_secret,
    thread_pull_request: outputs.thread_pull_request,
    config_root: outputs.config_root,
  });
});

const trustedExecutionMode = () =>
  committedExecutionMode(process.env.CENTAUR_CONFIG_ROOT || workspace(), centaurRoot());

const threadPullRequest = () => {
  const number = Number(process.env.THREAD_PULL_REQUEST);
  return Number.isInteger(number) && number > 0
    ? { number, headRef: env("THREAD_BRANCH") }
    : undefined;
};

program.command("plan-pr").action(async () => {
  const config = parseConfigOrThrow(await configText());
  const targets = targetDeps();
  const plan = await planForTurn(
    targets && { ...targets, bot: config.bot, poster: poster() },
    config.pull_requests.existing,
    await readFile(env("EXECUTION_FILE"), "utf8"),
    await trustedExecutionMode(),
    threadPullRequest(),
  );
  if (plan.target === "thread" && plan.fallbackReason) {
    console.log(`::notice::Using the thread's pull request (${plan.fallbackReason})`);
  }
  await writeOutputs(env("GITHUB_OUTPUT"), planOutputs(plan));
});

program.command("has-changes").action(async () => {
  await writeOutputs(env("GITHUB_OUTPUT"), { changed: String(await hasChanges(workspace())) });
});

program.command("push-existing").action(async () => {
  const number = Number(env("TARGET_PR_NUMBER"));
  const repository = env("GITHUB_REPOSITORY");
  const result = await pushExisting({
    workspace: workspace(),
    headRef: env("TARGET_HEAD_REF"),
    number,
    pullRequestUrl: `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${repository}/pull/${number}`,
    message: cleanTitle(process.env.PR_TITLE) || "Centaur agent changes",
    tempDir: process.env.RUNNER_TEMP || undefined,
  });
  if (!result.ok) console.log(`::notice::Could not update the pull request (${result.reason})`);
  await writeOutputs(env("GITHUB_OUTPUT"), {
    fallback: String(!result.ok),
    reason: result.ok ? "" : result.reason,
    ...(result.ok && result.commits === 1
      ? {
          "pull-request-url": result.url,
          "pull-request-number": String(result.number),
        }
      : {}),
  });
  if (!result.ok && threadPullRequest()) {
    throw new Error(
      `could not update the pull request (${result.reason}); the workspace is the thread's branch, so no new pull request is opened in its place`,
    );
  }
});

program.command("push-direct").action(async () => {
  if ((await trustedExecutionMode()) !== "direct") {
    console.log("::notice::Not pushing directly: the committed config does not say direct");
    await writeOutputs(env("GITHUB_OUTPUT"), { fallback: "true", reason: "not_direct" });
    return;
  }
  const repository = env("GITHUB_REPOSITORY");
  const defaultBranch = await fetchDefaultBranch(
    createGitHubRequester(env("GITHUB_TOKEN"), process.env.GITHUB_API_URL),
    repository,
  );
  const result = await pushDirect({
    workspace: workspace(),
    defaultBranch,
    message: cleanTitle(process.env.PR_TITLE) || "Centaur agent changes",
    runUrl: env("RUN_URL"),
    tempDir: process.env.RUNNER_TEMP || undefined,
  });
  if (!result.ok) console.log(`::notice::Could not push to ${defaultBranch} (${result.reason})`);
  await writeOutputs(env("GITHUB_OUTPUT"), {
    fallback: String(!result.ok),
    reason: result.ok ? "" : result.reason,
    branch: defaultBranch,
    ...(result.ok && result.commits === 1 ? { "commit-sha": result.sha } : {}),
  });
});

program.command("pr-details").action(async () => {
  const details = await describePullRequest({
    stateDir: turnStateDir(),
    executionFile: env("EXECUTION_FILE"),
    runUrl: env("RUN_URL"),
  });
  await writeOutputs(env("GITHUB_OUTPUT"), { ...details });
});

const directPushDeps = () => {
  if (process.env.DIRECT_PUSH !== "true") return undefined;
  const sha = process.env.DIRECT_COMMIT_SHA;
  return {
    branch: process.env.DIRECT_BRANCH || "the default branch",
    fallbackReason: process.env.DIRECT_FALLBACK_REASON || undefined,
    commitUrl: sha
      ? `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${env("GITHUB_REPOSITORY")}/commit/${sha}`
      : undefined,
  };
};

const updatedPullRequestDeps = () => {
  const number = Number(process.env.PULL_REQUEST_NUMBER);
  if (process.env.PULL_REQUEST_UPDATED !== "true" || !Number.isInteger(number) || number <= 0) {
    return undefined;
  }
  const repository = env("GITHUB_REPOSITORY");
  return {
    repository,
    runUrl: env("RUN_URL"),
    number,
    github: createPullRequestWriter(env("GITHUB_TOKEN"), process.env.GITHUB_API_URL),
  };
};

program.command("finish").action(async () => {
  const pullRequestNumber = Number(process.env.PULL_REQUEST_NUMBER);
  const comment = commentFinishDeps();
  return finish({
    stateDir: turnStateDir(),
    workspace: workspace(),
    executionFile: env("EXECUTION_FILE"),
    comment: comment && { ...comment, newPullRequest: await newPullRequestDeps() },
    updatedPullRequest: updatedPullRequestDeps(),
    directPush: directPushDeps(),
    fallbackReason: process.env.FALLBACK_REASON || undefined,
    pullRequestUrl: process.env.PULL_REQUEST_URL || undefined,
    pullRequestFailed: process.env.PULL_REQUEST_FAILED === "true",
    runUrl: env("RUN_URL"),
    pullRequestLink: {
      number:
        Number.isInteger(pullRequestNumber) && pullRequestNumber > 0
          ? pullRequestNumber
          : undefined,
      fetchToken: () => oidcFetcher()(),
      mask: maskValue,
    },
    fetchToken: maskedToken,
    poster: poster(),
    storeFor,
  });
});

const GATE_REFUSED_EXIT_CODE = 2;

const readStdin = async () => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

/**
 * The `PreToolUse` hook. Exit code 2 refuses the call and puts the reason on stderr; exit 0 with
 * nothing on stdout leaves the decision to `allowed_tools`. Claude Code lets a call through on any
 * other failure, so everything that goes wrong here is a refusal too.
 */
program
  .command("tool-gate")
  .requiredOption("--state-dir <dir>")
  .action(async ({ stateDir }: { stateDir: string }) => {
    const reason = await gateToolCall(stateDir, await readStdin().catch(() => ""));
    if (reason === undefined) return;
    process.stderr.write(`Refused by the operator policy: ${reason}\n`);
    process.exitCode = GATE_REFUSED_EXIT_CODE;
  });

program
  .command("audit-tool-calls")
  .action(() => auditToolCalls(turnStateDir(), env("EXECUTION_FILE")));

program.command("notify-failure").action(async () =>
  notifyFailure({
    clientPayload: await clientPayload(),
    pullRequest: commentPullRequest(),
    stateDir: turnStateDir(),
    ...(process.env.RUNNER_TEMP && {
      executionFile: join(process.env.RUNNER_TEMP, "claude-execution-output.json"),
    }),
    poster: poster(),
    runUrl: env("RUN_URL"),
    comment: commentFinishDeps(),
  }),
);

export const runCli = (argv: string[] = process.argv.slice(2)) =>
  program.parseAsync(argv, { from: "user" }).catch((error: unknown) => {
    console.error(`::error::${safeDetail(error).replaceAll("\n", "%0A")}`);
    process.exitCode = 1;
  });
