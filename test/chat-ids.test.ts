import { describe, expect, it } from "vitest";
import { buildThreadId, channelIdOf, chatIdOf } from "../src/config/index.js";

describe("channel and thread IDs", () => {
  it.each([
    ["slack", "C0FAKE1", "1700000000.000100"],
    ["telegram", "-100000000", "7"],
  ] as const)("%s: channel and thread IDs share the chat", (platform, chatId, topicId) => {
    const channelId = channelIdOf(platform, chatId);
    expect(channelId).toBe(`${platform}:${chatId}`);
    expect(chatIdOf(channelId)).toBe(chatId);
    expect(chatIdOf(buildThreadId(platform, chatId, topicId))).toBe(chatId);
    expect(buildThreadId(platform, chatId, topicId).startsWith(`${channelId}:`)).toBe(true);
  });

  it("has no chat in an ID without a second segment", () => {
    expect(chatIdOf("slack")).toBe("");
  });
});
