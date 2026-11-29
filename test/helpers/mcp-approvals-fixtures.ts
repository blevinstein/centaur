import { createMemoryState } from "@chat-adapter/state-memory";
import { vi } from "vitest";
import { createAccessDecisions } from "../../src/lambda/access-decisions.js";
import { createAccessRequestStore } from "../../src/lambda/access-request-store.js";
import { telegramAdminChannel } from "../../src/lambda/admin-channel.js";
import {
  ADMIN_ID,
  ADMIN_PARAMETER,
  MCP_APPROVAL_PARAMETER,
  MCP_FINGERPRINT,
  MCP_MESSAGE_ID,
  MCP_SUBJECT,
  MCP_THREAD_ID,
} from "./access-fixtures.js";
import { GARDEN_REPOSITORY, posterSetup } from "./poster-fixtures.js";
import { GARDEN_BOT, GARDEN_SLACK_PARAMETERS } from "./receiver-fixtures.js";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

export const LINEAR = {
  name: "linear",
  fingerprint: MCP_FINGERPRINT,
  summary: "http https://mcp.example.com/mcp, secrets LINEAR_TOKEN",
};

export const mcpApprovalsRequest = (overrides: Record<string, unknown> = {}) => ({
  operation: "mcp-approvals",
  token: "jwt",
  bot: "garden",
  threadId: MCP_THREAD_ID,
  messageId: MCP_MESSAGE_ID,
  servers: [LINEAR],
  ...overrides,
});

/** A poster whose bot-prefixed state is shared with `store`, as the real poster's per-bot state is. */
export async function mcpApprovalsPoster(
  options: {
    admin?: boolean;
    repository?: string;
    approved?: boolean;
    twoConnections?: boolean;
    /** Applies this decision once, after the pending request is read and before it is marked suspended. */
    decideWhileMarking?: "/approve" | "/deny";
  } = {},
) {
  const {
    admin = true,
    repository = GARDEN_REPOSITORY,
    approved = false,
    twoConnections = false,
    decideWhileMarking,
  } = options;
  const botState = createMemoryState();
  await botState.connect();
  const h = await posterSetup({
    repository,
    parameters: {
      ...(twoConnections ? GARDEN_SLACK_PARAMETERS : {}),
      ...(admin ? { [ADMIN_PARAMETER]: ADMIN_ID } : {}),
      ...(approved ? { [MCP_APPROVAL_PARAMETER]: "{}" } : {}),
    },
    createState: (prefix) => (prefix === "bot:garden:" ? botState : createMemoryState()),
  });
  const store = createAccessRequestStore(botState);
  const pendingRequest = async () => {
    const id = await botState.get<string>(`access-subject:mcp:${MCP_SUBJECT}`);
    return typeof id === "string" ? store.read(id) : null;
  };
  const decisions = createAccessDecisions({
    bot: GARDEN_BOT,
    params: h.params,
    store,
    channel: telegramAdminChannel,
    invalidateAccess: vi.fn(),
    postToThread: vi.fn(async () => ({})),
    showApproval: vi.fn(async () => {}),
    dispatcher: h.dispatcher,
    logger: h.logger,
  });
  const decide = async (command: "/approve" | "/deny") =>
    decisions.fromCommand({
      command,
      text: (await pendingRequest())?.id ?? "",
      user: { userId: ADMIN_ID },
      isDM: true,
    });
  if (decideWhileMarking) {
    const set = botState.set.bind(botState);
    let pending = true;
    vi.spyOn(botState, "set").mockImplementation(async (key, value, ttl) => {
      if (pending && key.startsWith("access-request:")) {
        pending = false;
        await decide(decideWhileMarking);
      }
      return set(key, value, ttl);
    });
  }
  const statuses = async (overrides: Record<string, unknown> = {}) =>
    (await h.poster(mcpApprovalsRequest(overrides))) as { servers: Record<string, string> };
  /** Holds the approval's parameter write: `reached` settles once it is due, `release` lets it run. */
  const holdStoring = () => {
    const put = h.params.put.bind(h.params);
    const reached = deferred();
    const mayRun = deferred();
    h.params.put = async (name, value) => {
      if (name === MCP_APPROVAL_PARAMETER) {
        reached.resolve();
        await mayRun.promise;
      }
      return put(name, value);
    };
    return { reached: reached.promise, release: mayRun.resolve };
  };
  /**
   * Runs a suspend call and an approval so that the call checks the request pending, the decision is
   * claimed, the call marks the request and reads no decision, and only then the decision is stored.
   */
  const suspendDuringDecision = async () => {
    const subjectKey = `access-subject:mcp:${MCP_SUBJECT}`;
    const get = botState.get.bind(botState);
    const markingReached = deferred();
    const markingMayRun = deferred();
    let subjectReads = 0;
    vi.spyOn(botState, "get").mockImplementation(async (key) => {
      if (key === subjectKey && ++subjectReads === 2) {
        markingReached.resolve();
        await markingMayRun.promise;
      }
      return get(key);
    });
    const storing = holdStoring();
    const suspending = statuses({ suspend: true });
    await markingReached.promise;
    const deciding = decide("/approve");
    await storing.reached;
    markingMayRun.resolve();
    await suspending;
    storing.release();
    await deciding;
  };
  /** Runs a whole suspend call while an approval is claimed and its decision is not yet stored. */
  const suspendWhileApplying = async () => {
    const storing = holdStoring();
    const deciding = decide("/approve");
    await storing.reached;
    const result = await statuses({ suspend: true });
    storing.release();
    await deciding;
    return result;
  };
  return {
    ...h,
    decide,
    botState,
    store,
    pendingRequest,
    statuses,
    suspendDuringDecision,
    suspendWhileApplying,
  };
}
