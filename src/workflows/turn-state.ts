import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CONTEXT_POLICIES, PLATFORMS } from "../config/schema.js";
import { suspendableServersSchema } from "./mcp-approval.js";
import { reactionSourceSchema } from "./reactions.js";
import { SafeError } from "./safe-error.js";

const STATE_FILE_NAME = "state.json";
const TOOL_POLICY_FILE_NAME = "tool-policy.json";
const HOOK_SETTINGS_FILE_NAME = "hook-settings.json";
export const OIDC_CREDENTIALS_FILE_NAME = "oidc-credentials.json";
const OIDC_VARIABLES = ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"] as const;

const startTargetSchema = z.union([
  z.object({
    destination: z.string(),
    platform: z.enum(PLATFORMS),
    thread: z.literal("persistent").optional(),
  }),
  z.object({ fromThreadId: z.string() }),
]);

export const turnStateSchema = z.object({
  mode: z.enum(["reply", "start-thread", "comment"]),
  bot: z.string(),
  threadId: z.string().optional(),
  pullRequest: z.number().optional(),
  /** The inline comment thread (root comment ID) the reply belongs in, when there is just one. */
  replyTo: z.number().optional(),
  promptName: z.string().optional(),
  /** Where `finish` starts threads for the one reply, in order; the first is the primary thread. */
  start: z.array(startTargetSchema).optional(),
  policy: z.enum(CONTEXT_POLICIES),
  marker: z.string().optional(),
  /** The thread `marker` was read from; `finish` stores it only when that thread is the primary one. */
  markerThreadId: z.string().optional(),
  /** Written as the marker when the turn suspends and no marker exists, so the resume turn sees the same pending messages. */
  suspendMarker: z.string().optional(),
  source: reactionSourceSchema.optional(),
  /** Pending servers the agent may suspend the turn for; absent when the turn never suspends. */
  suspend: suspendableServersSchema.optional(),
  /** The agent may name workspace files to attach to its reply; `finish` honors `files` only when set. */
  outboundFiles: z.boolean().optional(),
  sessionDirectory: z.string(),
  /** Set once `finish` has delivered the reply, so a later failure does not read as an unanswered turn. */
  replied: z.boolean().optional(),
});
export type TurnState = z.output<typeof turnStateSchema>;
export type StartTarget = z.output<typeof startTargetSchema>;

/** The merged policy layers `tool-gate` and the audit evaluate, saved by `prepare`. */
export const toolPolicySchema = z.object({
  bot: z.string(),
  layers: z.object({ global: z.string().optional(), repo: z.string().optional() }),
});
export type ToolPolicyState = z.output<typeof toolPolicySchema>;

/**
 * Holds the turn state outside the workspace, which the agent can write. Later steps of the same
 * job read it back; the agent's file tools are confined to the workspace.
 */
export const turnStateDir = (env: Record<string, string | undefined> = process.env) =>
  join(env.RUNNER_TEMP || tmpdir(), "centaur-turn");

async function writePrivateFile(stateDir: string, name: string, value: unknown) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(join(stateDir, name), JSON.stringify(value), { mode: 0o600 });
}

export const writeTurnState = (stateDir: string, state: TurnState) =>
  writePrivateFile(stateDir, STATE_FILE_NAME, state);

/**
 * Saves the job's OIDC request URL and token for the chat server, whose environment the agent
 * action strips of them. Returns false, writing nothing, when the job has no OIDC grant.
 */
export async function writeOidcCredentials(
  stateDir: string,
  env: Record<string, string | undefined>,
) {
  if (!OIDC_VARIABLES.every((name) => env[name])) return false;
  await writePrivateFile(
    stateDir,
    OIDC_CREDENTIALS_FILE_NAME,
    Object.fromEntries(OIDC_VARIABLES.map((name) => [name, env[name]])),
  );
  return true;
}

/** Reads the saved OIDC variables as an environment-like object; every failure is a `SafeError`. */
export async function readOidcCredentials(stateDir: string) {
  const unavailable = new SafeError("OIDC credentials unavailable");
  const saved: unknown = await readFile(join(stateDir, OIDC_CREDENTIALS_FILE_NAME), "utf8")
    .then((text) => JSON.parse(text))
    .catch(() => {
      throw unavailable;
    });
  const values = saved as Record<string, unknown> | null;
  if (!OIDC_VARIABLES.every((name) => typeof values?.[name] === "string")) throw unavailable;
  return values as Record<(typeof OIDC_VARIABLES)[number], string>;
}

/** Reads and validates a state file; a missing file keeps its `ENOENT` error and anything else invalid is a `SafeError`. */
async function readStateFile<Schema extends z.ZodType>(
  stateDir: string,
  name: string,
  schema: Schema,
): Promise<z.output<Schema>> {
  const text = await readFile(join(stateDir, name), "utf8");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new SafeError(`${name} is not valid JSON`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`);
    throw new SafeError(`${name} is invalid: ${issues.join("; ")}`);
  }
  return parsed.data;
}

export const readTurnState = (stateDir: string) =>
  readStateFile(stateDir, STATE_FILE_NAME, turnStateSchema);

export const writeToolPolicy = (stateDir: string, state: ToolPolicyState) =>
  writePrivateFile(stateDir, TOOL_POLICY_FILE_NAME, state);

export const readToolPolicy = (stateDir: string) =>
  readStateFile(stateDir, TOOL_POLICY_FILE_NAME, toolPolicySchema);

/** Claude Code settings written by `prepare` and passed to the agent with `--settings`. */
export const writeHookSettings = (stateDir: string, settings: unknown) =>
  writePrivateFile(stateDir, HOOK_SETTINGS_FILE_NAME, settings);

export const hookSettingsPath = (stateDir: string) => join(stateDir, HOOK_SETTINGS_FILE_NAME);
