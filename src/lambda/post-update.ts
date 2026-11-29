import type { Logger, StateAdapter } from "chat";
import type { z } from "zod";
import { chatIdOf } from "../config/index.js";
import type { postUpdateRequestSchema } from "../poster-contract.js";
import { threadKey } from "../thread-key.js";
import type { CallerClaim } from "./caller-check.js";
import { postInThread } from "./channel-history.js";
import type { PosterChat } from "./poster.js";
import type { Bot } from "./registry.js";

/** The most updates one thread takes in a window, whatever the per-turn cap the runner enforces. */
export const UPDATES_PER_THREAD_WINDOW = 20;
export const UPDATE_WINDOW_MS = 60 * 60 * 1000;

export const updateCountKey = (bot: string, threadId: string) =>
  `progress-count:${threadKey(bot, threadId)}`;

interface UpdateCount {
  count: number;
  /** Epoch milliseconds at which the window, and the record, expire. */
  resetAt: number;
}

export interface PostUpdateDeps {
  requireCaller: (claim: CallerClaim) => Promise<void>;
  openThreadChat: (
    bot: string,
    threadId: string,
  ) => Promise<{ bot: Bot; chat: PosterChat; state: StateAdapter }>;
  logger: Pick<Logger, "info" | "warn">;
  now?: () => number;
}

export function createPostUpdate({
  requireCaller,
  openThreadChat,
  logger,
  now = () => Date.now(),
}: PostUpdateDeps) {
  /** Read-modify-write: the state adapter has no atomic increment, so concurrent calls can overshoot by a few. */
  const countUpdate = async (state: StateAdapter, key: string) => {
    const current = await state.get<UpdateCount>(key);
    const at = now();
    const live = current && current.resetAt > at ? current : undefined;
    if (live && live.count >= UPDATES_PER_THREAD_WINDOW) {
      throw new Error("too many updates in this thread");
    }
    const next = { count: (live?.count ?? 0) + 1, resetAt: live?.resetAt ?? at + UPDATE_WINDOW_MS };
    await state.set(key, next, next.resetAt - at);
  };

  return async (request: z.output<typeof postUpdateRequestSchema>) => {
    await requireCaller(request);
    const { bot, chat, state } = await openThreadChat(request.bot, request.threadId);
    await countUpdate(state, updateCountKey(bot.name, request.threadId));
    const sent = await postInThread(
      { chat, botName: bot.name, logger },
      request.threadId,
      request.text,
    );
    logger.info("posted update", { bot: bot.name, chatId: chatIdOf(request.threadId) });
    return { messageId: sent.id };
  };
}
