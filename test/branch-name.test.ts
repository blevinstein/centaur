import { describe, expect, it } from "vitest";
import {
  isCentaurBranch,
  isThreadBranch,
  runBranch,
  threadBranch,
} from "../src/workflows/branch-name.js";
import { THREAD_KEY } from "./helpers/pr-target-fixtures.js";

describe("thread branch names", () => {
  it.each([
    ["a thread", threadBranch("sprout", THREAD_KEY)],
    [
      "a new pull request from a thread",
      threadBranch("sprout", THREAD_KEY, { runId: "9", attempt: "2" }),
    ],
    ["a scheduled prompt", runBranch("sprout", "weekly", "42")],
    ["a new thread", runBranch("sprout", "new", "42")],
    ["a prompt name with unsafe characters", runBranch("sprout", "a b/c", "42")],
  ])("recognizes the branch built for %s", (_name, branch) => {
    expect(isThreadBranch("sprout", branch)).toBe(true);
    expect(isCentaurBranch(branch)).toBe(true);
  });

  it.each([
    ["another bot's scheduled branch", runBranch("other", "weekly", "42")],
    ["a bot whose name extends this one's", threadBranch("sprout-2", THREAD_KEY)],
    ["a human branch", "feature/weekly-42"],
    ["a branch without a run id", "centaur/sprout-weekly"],
  ])("does not recognize %s", (_name, branch) => {
    expect(isThreadBranch("sprout", branch)).toBe(false);
  });

  it("builds a label with only safe characters", () => {
    expect(runBranch("sprout", "a b/c", "42")).toBe("centaur/sprout-a-b-c-42");
  });
});
