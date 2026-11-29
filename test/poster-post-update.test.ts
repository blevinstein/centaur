import { afterEach, describe, expect, it, vi } from "vitest";
import { UPDATE_WINDOW_MS, UPDATES_PER_THREAD_WINDOW } from "../src/lambda/post-update.js";
import { POST_UPDATE_TEXT_MAX } from "../src/poster-contract.js";
import { GARDEN_CHANNEL, NOTES_REPOSITORY } from "./helpers/chat-context-fixtures.js";
import { DM_THREAD, SLACK_UPDATE, UPDATE, updateSetup } from "./helpers/post-update-fixtures.js";
import { HOUSEHOLD_CHAT_ID } from "./helpers/poster-fixtures.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("post-update", () => {
  it("posts the trimmed text to the dispatched thread and records it in the chat history", async () => {
    const { poster, thread, appendHistory, chatMock } = await updateSetup();

    await expect(poster({ ...UPDATE, text: "  Running the build.\n" })).resolves.toEqual({
      messageId: "sent-1",
    });

    expect(chatMock.thread).toHaveBeenCalledWith(UPDATE.threadId);
    expect(thread.post).toHaveBeenCalledExactlyOnceWith("Running the build.");
    expect(appendHistory).toHaveBeenCalledExactlyOnceWith(GARDEN_CHANNEL, expect.anything());
  });

  it("posts into a Slack thread through the notes connection", async () => {
    const { poster, thread } = await updateSetup({ repository: NOTES_REPOSITORY });

    await poster(SLACK_UPDATE);

    expect(thread.post).toHaveBeenCalledExactlyOnceWith(SLACK_UPDATE.text);
  });

  it("takes no files and no extra keys", async () => {
    const { poster, thread } = await updateSetup();

    await expect(poster({ ...UPDATE, files: [] })).rejects.toThrow();
    expect(thread.post).not.toHaveBeenCalled();
  });

  describe("caller", () => {
    it.each([
      ["no token, though tokens are optional for post", { token: undefined }],
      ["an empty token", { token: "" }],
    ])("refuses %s", async (_name, override) => {
      const { poster, thread, chatMock } = await updateSetup();

      await expect(poster({ ...UPDATE, ...override })).rejects.toThrow();
      expect(thread.post).not.toHaveBeenCalled();
      expect(chatMock.thread).not.toHaveBeenCalled();
    });

    it("refuses a bot bound to another repository", async () => {
      const { poster, thread, chatMock } = await updateSetup({ repository: "octo/other" });

      await expect(poster(UPDATE)).rejects.toThrow(/not bound to octo\/other/);
      expect(chatMock.thread).not.toHaveBeenCalled();
      expect(thread.post).not.toHaveBeenCalled();
    });

    it("refuses an unknown bot", async () => {
      const { poster, thread } = await updateSetup();

      await expect(poster({ ...UPDATE, bot: "ghost" })).rejects.toThrow();
      expect(thread.post).not.toHaveBeenCalled();
    });

    it("accepts a thread of a chat that is not approved, such as a direct message", async () => {
      const { poster, thread } = await updateSetup();

      await poster({ ...UPDATE, threadId: DM_THREAD });

      expect(thread.post).toHaveBeenCalledExactlyOnceWith(UPDATE.text);
    });
  });

  describe("text", () => {
    it.each([
      ["a blank text", "   \n"],
      ["a text over the cap", "x".repeat(POST_UPDATE_TEXT_MAX + 1)],
    ])("rejects %s", async (_name, text) => {
      const { poster, thread } = await updateSetup();

      await expect(poster({ ...UPDATE, text })).rejects.toThrow();
      expect(thread.post).not.toHaveBeenCalled();
    });

    it("accepts a text exactly at the cap", async () => {
      const { poster, thread } = await updateSetup();

      await poster({ ...UPDATE, text: "x".repeat(POST_UPDATE_TEXT_MAX) });

      expect(thread.post).toHaveBeenCalledOnce();
    });

    it("posts a mention as written, like the final reply", async () => {
      const { poster, thread } = await updateSetup();

      await poster({ ...UPDATE, text: "ask <@U123> and @pat" });

      expect(thread.post).toHaveBeenCalledExactlyOnceWith("ask <@U123> and @pat");
    });
  });

  describe("hourly cap per thread", () => {
    const postMany = async (poster: (request: unknown) => Promise<unknown>, count: number) => {
      for (let i = 0; i < count; i++) await poster(UPDATE);
    };

    it("refuses the update after the cap and posts nothing more", async () => {
      const { poster, thread } = await updateSetup();

      await postMany(poster, UPDATES_PER_THREAD_WINDOW);
      await expect(poster(UPDATE)).rejects.toThrow(/too many updates in this thread/);

      expect(thread.post).toHaveBeenCalledTimes(UPDATES_PER_THREAD_WINDOW);
    });

    it("counts each thread on its own", async () => {
      const { poster, thread } = await updateSetup();

      await postMany(poster, UPDATES_PER_THREAD_WINDOW);
      await poster({ ...UPDATE, threadId: "telegram:-100500:78" });

      expect(thread.post).toHaveBeenCalledTimes(UPDATES_PER_THREAD_WINDOW + 1);
    });

    it("allows updates again once the hour has passed", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-02T03:00:00Z"));
      const { poster, thread } = await updateSetup();
      await postMany(poster, UPDATES_PER_THREAD_WINDOW);

      vi.setSystemTime(Date.now() + UPDATE_WINDOW_MS - 1);
      await expect(poster(UPDATE)).rejects.toThrow(/too many updates/);
      vi.setSystemTime(Date.now() + 2);
      await poster(UPDATE);

      expect(thread.post).toHaveBeenCalledTimes(UPDATES_PER_THREAD_WINDOW + 1);
    });
  });

  describe("failures", () => {
    it("returns the adapter's error for an unavailable topic and does not recreate it", async () => {
      const { poster, thread, telegram } = await updateSetup();
      thread.post.mockRejectedValueOnce(new Error("Bad Request: message thread not found"));

      await expect(poster(UPDATE)).rejects.toThrow(/message thread not found/);

      expect(thread.post).toHaveBeenCalledOnce();
      expect(telegram.createForumTopic).not.toHaveBeenCalled();
      expect(telegram.reopenForumTopic).not.toHaveBeenCalled();
    });

    it("logs the bot and chat but never the text", async () => {
      const { poster, logger } = await updateSetup();

      await poster({ ...UPDATE, text: "secret-looking words" });

      expect(logger.info).toHaveBeenCalledWith("posted update", {
        bot: "garden",
        chatId: HOUSEHOLD_CHAT_ID,
      });
      expect(JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls])).not.toContain(
        "secret-looking",
      );
    });
  });
});
