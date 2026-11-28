import { describe, expect, it } from "vitest";
import {
  githubServerUrl,
  optionalPositiveNumberEnv,
  positiveIntEnv,
  requirePositiveIntEnv,
} from "../src/workflows/env.js";
import { SafeError } from "../src/workflows/safe-error.js";

describe("positiveIntEnv", () => {
  it.each([
    ["12", 12],
    ["1", 1],
  ])("reads %s", (value, expected) => {
    expect(positiveIntEnv("N", { N: value })).toBe(expected);
  });

  it.each([undefined, "", "0", "-3", "1.5", "abc", "NaN", "Infinity"])(
    "reads %j as unset",
    (value) => {
      expect(positiveIntEnv("N", { N: value })).toBeUndefined();
    },
  );
});

describe("requirePositiveIntEnv", () => {
  it("reads a positive integer", () => {
    expect(requirePositiveIntEnv("N", { N: "7" })).toBe(7);
  });

  it.each([undefined, "", "0", "-3", "1.5", "abc"])("rejects %j with a SafeError", (value) => {
    const read = () => requirePositiveIntEnv("N", { N: value });
    expect(read).toThrow(SafeError);
    expect(read).toThrow("N is not a positive integer");
  });
});

describe("optionalPositiveNumberEnv", () => {
  it.each([
    ["2.5", 2.5],
    ["10", 10],
    [undefined, undefined],
    ["", undefined],
  ])("reads %j", (value, expected) => {
    expect(optionalPositiveNumberEnv("N", { N: value })).toBe(expected);
  });

  it.each(["0", "-1", "abc", "NaN", "Infinity"])("rejects %j with a SafeError", (value) => {
    const read = () => optionalPositiveNumberEnv("N", { N: value });
    expect(read).toThrow(SafeError);
    expect(read).toThrow("N is not a positive number");
  });
});

describe("githubServerUrl", () => {
  it("defaults to github.com", () => {
    expect(githubServerUrl({})).toBe("https://github.com");
  });

  it("reads GITHUB_SERVER_URL", () => {
    expect(githubServerUrl({ GITHUB_SERVER_URL: "https://ghe.test" })).toBe("https://ghe.test");
  });
});
