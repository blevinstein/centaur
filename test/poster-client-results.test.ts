import { describe, expect, it } from "vitest";
import { CALLER_CHECKED_OPERATIONS } from "./helpers/caller-check-fixtures.js";
import { createFakeAws } from "./helpers/workflow-fixtures.js";

const RESOLVE = { operation: "resolve-pull-request", token: "jwt", pullRequest: 3 } as const;

describe("the poster client's results", () => {
  it("returns the poster's result for the operation", async () => {
    const aws = createFakeAws(() => ({ found: true, bot: "sprout", threadKey: "k" }));

    expect(await aws.poster.call(RESOLVE)).toEqual({ found: true, bot: "sprout", threadKey: "k" });
  });

  it.each([
    ["a result of another operation", RESOLVE, { messageId: "m" }],
    ["a missing field", CALLER_CHECKED_OPERATIONS.post, {}],
    ["a field of the wrong type", CALLER_CHECKED_OPERATIONS.post, { messageId: 5 }],
    ["a flagged result without its fields", RESOLVE, { found: true }],
  ])("rejects %s", async (_name, request, result) => {
    const aws = createFakeAws(() => result);

    await expect(aws.poster.call(request)).rejects.toThrow();
  });

  it("rejects a malformed result of a read", async () => {
    const aws = createFakeAws(() => ({ messages: [{ id: "1" }] }));

    await expect(
      aws.poster.call({ operation: "read", token: "jwt", bot: "sprout", threadId: "t" }),
    ).rejects.toThrow();
  });
});
