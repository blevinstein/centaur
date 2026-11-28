import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SafeError } from "../src/workflows/safe-error.js";
import {
  OIDC_CREDENTIALS_FILE_NAME,
  readOidcCredentials,
  readToolPolicy,
  readTurnState,
  writeOidcCredentials,
  writeToolPolicy,
  writeTurnState,
} from "../src/workflows/turn-state.js";
import { turnState } from "./helpers/pull-request-fixtures.js";
import { stateDirWithFile } from "./helpers/tool-policy-fixtures.js";
import { POSTER_ENV } from "./helpers/turn-fixtures.js";
import { createWorkspace } from "./helpers/workflow-fixtures.js";

const OIDC_ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: POSTER_ENV.ACTIONS_ID_TOKEN_REQUEST_URL,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: POSTER_ENV.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
};

describe("OIDC credentials in the turn state directory", () => {
  it("writes them privately and reads them back", async () => {
    const { stateDir } = await createWorkspace({});
    const dir = join(stateDir, "turn");

    expect(await writeOidcCredentials(dir, { ...POSTER_ENV })).toBe(true);

    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, OIDC_CREDENTIALS_FILE_NAME))).mode & 0o777).toBe(0o600);
    expect(await readOidcCredentials(dir)).toEqual(OIDC_ENV);
    expect(await readFile(join(dir, OIDC_CREDENTIALS_FILE_NAME), "utf8")).not.toContain(
      "aws-secret",
    );
  });

  it("writes nothing without both variables", async () => {
    const { stateDir } = await createWorkspace({});

    expect(
      await writeOidcCredentials(stateDir, {
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://t.example/?v=1",
      }),
    ).toBe(false);

    await expect(readOidcCredentials(stateDir)).rejects.toThrow(
      new SafeError("OIDC credentials unavailable"),
    );
  });
});

describe("turn state and tool policy files", () => {
  it("round-trips a full turn state", async () => {
    const { stateDir } = await createWorkspace({});
    const state = turnState({
      mode: "comment",
      pullRequest: 7,
      replyTo: 3,
      start: [
        { destination: "C1", platform: "slack", thread: "persistent" },
        { fromThreadId: "t" },
      ],
      source: { bot: "sprout", threadId: "t", messageIds: ["m1"] },
      suspend: {
        thread: { threadId: "t", messageId: "m1" },
        servers: [{ name: "linear", fingerprint: "ab", summary: "remote host" }],
      },
    });

    await writeTurnState(stateDir, state);

    expect(await readTurnState(stateDir)).toEqual(state);
  });

  it.each<[string, object, RegExp]>([
    [
      "a wrong field type",
      { ...turnState(), pullRequest: "7" },
      /state\.json is invalid: pullRequest/,
    ],
    ["a missing required field", { ...turnState(), bot: undefined }, /state\.json is invalid: bot/],
    ["an unknown mode", { ...turnState(), mode: "other" }, /state\.json is invalid: mode/],
    ["a bad nested value", { ...turnState(), start: [{ destination: 1 }] }, /invalid: start\.0/],
  ])("rejects a turn state with %s", async (_name, content, message) => {
    const stateDir = await stateDirWithFile("state.json", JSON.stringify(content));

    await expect(readTurnState(stateDir)).rejects.toThrow(message);
    await expect(readTurnState(stateDir)).rejects.toBeInstanceOf(SafeError);
  });

  it("round-trips a tool policy", async () => {
    const { stateDir } = await createWorkspace({});
    const policy = { bot: "sprout", layers: { global: "a", repo: "b" } };

    await writeToolPolicy(stateDir, policy);

    expect(await readToolPolicy(stateDir)).toEqual(policy);
  });

  it.each<[string, string, RegExp]>([
    ["text that is not JSON", "{", /not valid JSON/],
    ["a wrong layer type", JSON.stringify({ bot: "b", layers: { repo: 1 } }), /layers\.repo/],
    ["missing layers", JSON.stringify({ bot: "b" }), /layers/],
    ["a null document", "null", /invalid/],
  ])("rejects a tool policy with %s", async (_name, content, message) => {
    const stateDir = await stateDirWithFile("tool-policy.json", content);

    await expect(readToolPolicy(stateDir)).rejects.toThrow(message);
  });
});
