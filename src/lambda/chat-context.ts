import type { Logger, Message, StateAdapter } from "chat";
import type { z } from "zod";
import { channelIdOf, chatIdOf, type Platform } from "../config/index.js";
import {
  type ChannelMessage,
  type ChatMessage,
  type listThreadsRequestSchema,
  MESSAGE_TEXT_MAX,
  type readChannelRequestSchema,
  type Scanned,
  type ThreadSummary,
} from "../poster-contract.js";
import { clip, firstLine } from "../text.js";
import type { Access } from "./access.js";
import type { OidcVerifier } from "./oidc.js";
import type { ParameterStore } from "./parameters.js";
import type { PosterChat } from "./poster.js";
import { type Bot, requireBound } from "./registry.js";

export const LIST_THREADS_DEFAULT = 20;
export const READ_CHANNEL_DEFAULT = 50;
export const SNIPPET_MAX = 200;
export const TITLE_MAX = 100;
export const PARTICIPANTS_MAX = 10;

export type Visible = (message: Message) => boolean;

export interface ChannelQuery {
  chat: PosterChat;
  channelId: string;
  visible: Visible;
  limit: number;
}

export interface Scan {
  oldest: Date | undefined;
  exhausted: boolean;
}

interface Found<T> {
  found: T;
  scan: Scan;
}

interface ChannelReader {
  threads(query: ChannelQuery): Promise<Found<ThreadSummary[]>>;
  messages(query: ChannelQuery & { before?: Date | undefined }): Promise<Found<Message[]>>;
}

export interface Author {
  userId: string;
  isBot?: boolean | "unknown";
  isMe: boolean;
}

/** Authors that are the bot itself or enrolled users; other bots only when the caller opts in. */
export const visibleAuthor =
  (access: Access, includeBots: boolean) =>
  (author: Author): boolean => {
    if (author.isMe) return true;
    if (author.isBot === true) return includeBots;
    return access.userIds.has(author.userId);
  };

export const visibleTo = (access: Access, includeBots: boolean): Visible => {
  const visible = visibleAuthor(access, includeBots);
  return ({ author }) => visible(author);
};

const newScan = (exhausted = false): Scan => ({ oldest: undefined, exhausted });

const observe = (scan: Scan, { metadata }: Message) => {
  if (!scan.oldest || metadata.dateSent < scan.oldest) scan.oldest = metadata.dateSent;
};

export const toScanned = ({ oldest, exhausted }: Scan): Scanned => ({
  oldest: oldest?.toISOString() ?? null,
  exhausted,
});

export const toChatMessage = (
  message: Message,
  attachments: string[],
  text = message.text,
): ChatMessage => ({
  id: message.id,
  userId: message.author.userId,
  userName: message.author.userName,
  fromBot: message.author.isMe,
  text,
  attachments,
  sentAt: message.metadata.dateSent.toISOString(),
});

const toChannelMessage = (message: Message): ChannelMessage => ({
  ...toChatMessage(message, [], clip(message.text, MESSAGE_TEXT_MAX)),
  threadId: message.threadId,
});

const summarize = (
  summary: Omit<ThreadSummary, "title" | "snippet"> & { first: string; last: string },
) => ({
  threadId: summary.threadId,
  title: firstLine(summary.first, TITLE_MAX),
  lastActivity: summary.lastActivity,
  messageCount: summary.messageCount,
  participants: summary.participants.slice(0, PARTICIPANTS_MAX),
  snippet: clip(summary.last, SNIPPET_MAX),
});

/**
 * The receiver's stored history of a chat, newest first. The stored list is bounded by the
 * configured history window, so the scan is exhausted unless a consumer stops early.
 */
async function* storedHistory({ chat, channelId }: ChannelQuery, scan: Scan) {
  const stored: Message[] = [];
  for await (const message of chat.history.thread.collect(channelId)) stored.push(message);
  for (const message of stored.reverse()) {
    observe(scan, message);
    yield message;
  }
  scan.exhausted = true;
}

const slackCursor = (before: Date) => (before.getTime() / 1000).toFixed(6);

const READERS: Record<Platform, ChannelReader> = {
  telegram: {
    async threads(query) {
      const groups = new Map<
        string,
        {
          first: string;
          last: string;
          lastActivity: string;
          participants: Set<string>;
          count: number;
        }
      >();
      const scan = newScan();
      for await (const message of storedHistory(query, scan)) {
        if (!query.visible(message)) continue;
        const group = groups.get(message.threadId) ?? {
          first: "",
          last: message.text,
          lastActivity: message.metadata.dateSent.toISOString(),
          participants: new Set<string>(),
          count: 0,
        };
        group.first = message.text;
        group.participants.add(message.author.userName);
        group.count += 1;
        groups.set(message.threadId, group);
      }
      const found = [...groups].slice(0, query.limit).map(([threadId, group]) =>
        summarize({
          threadId,
          first: group.first,
          last: group.last,
          lastActivity: group.lastActivity,
          messageCount: group.count,
          participants: [...group.participants],
        }),
      );
      return { found, scan };
    },
    async messages(query) {
      const found: Message[] = [];
      const scan = newScan();
      for await (const message of storedHistory(query, scan)) {
        if (query.before && message.metadata.dateSent >= query.before) continue;
        if (!query.visible(message)) continue;
        found.push(message);
        if (found.length >= query.limit) break;
      }
      return { found, scan };
    },
  },
  slack: {
    async threads({ chat, channelId, visible, limit }) {
      const { adapter } = chat.channel(channelId);
      if (!adapter.listThreads) throw new Error(`${adapter.name} cannot list threads`);
      const { threads, nextCursor } = await adapter.listThreads(channelId, { limit });
      const scan = newScan(!nextCursor);
      for (const { rootMessage } of threads) observe(scan, rootMessage);
      const found = threads
        .filter(({ rootMessage }) => visible(rootMessage))
        .map(({ id, rootMessage, replyCount, lastReplyAt }) =>
          summarize({
            threadId: id,
            first: rootMessage.text,
            last: rootMessage.text,
            lastActivity: (lastReplyAt ?? rootMessage.metadata.dateSent).toISOString(),
            messageCount: (replyCount ?? 0) + 1,
            participants: [rootMessage.author.userName],
          }),
        );
      return { found, scan };
    },
    async messages({ chat, channelId, visible, limit, before }) {
      const { adapter } = chat.channel(channelId);
      if (!adapter.fetchChannelMessages) throw new Error(`${adapter.name} cannot read channels`);
      const { messages, nextCursor } = await adapter.fetchChannelMessages(channelId, {
        limit,
        direction: "backward",
        ...(before ? { cursor: slackCursor(before) } : {}),
      });
      const scan = newScan(!nextCursor);
      for (const message of messages) observe(scan, message);
      return { found: messages.filter(visible).reverse(), scan };
    },
  },
};

/** The messages of one channel the poster's `read-channel` would read, through the query's filter. */
export const readChannelMessages = (platform: Platform, query: ChannelQuery) =>
  READERS[platform].messages(query);

type ChatTarget = Pick<
  z.output<typeof listThreadsRequestSchema>,
  "token" | "bot" | "chatId" | "threadId"
>;

export interface ChatContextDeps {
  params: ParameterStore;
  oidc: OidcVerifier;
  openThreadChat: (
    bot: string,
    threadId: string,
  ) => Promise<{ bot: Bot; chat: PosterChat; state: StateAdapter }>;
  requireApprovedChat: (bot: Bot, chatId: string) => Promise<Access>;
  logger: Pick<Logger, "warn">;
}

export function createChatContext({
  params,
  oidc,
  openThreadChat,
  requireApprovedChat,
  logger,
}: ChatContextDeps) {
  /** The bot, chat and access for a request whose caller is bound to the bot and whose `chatId` is the approved chat of the dispatched thread. */
  const target = async (request: ChatTarget) => {
    await requireBound(params, oidc, request.token, request.bot);
    const { bot, chat, state } = await openThreadChat(request.bot, request.threadId);
    const access = await requireApprovedChat(bot, request.chatId);
    const channelId = channelIdOf(bot.platform, request.chatId);
    if (chat.thread(request.threadId).channelId !== channelId) {
      throw new Error(`chat ${request.chatId} is not the chat of the dispatched thread`);
    }
    return { bot, chat, state, access, channelId };
  };

  const read = async <T>(
    operation: string,
    request: z.output<typeof listThreadsRequestSchema> | z.output<typeof readChannelRequestSchema>,
    limit: number,
    run: (reader: ChannelReader, query: ChannelQuery) => Promise<T>,
  ) => {
    const { bot, chat, access, channelId } = await target(request);
    const query = {
      chat,
      channelId,
      limit,
      visible: visibleTo(access, request.includeBots ?? false),
    };
    try {
      return await run(READERS[bot.platform], query);
    } catch (error) {
      logger.warn("chat context read failed", {
        operation,
        bot: bot.name,
        chatId: request.chatId,
        limit,
        errorType: error instanceof Error ? error.name : typeof error,
      });
      throw error;
    }
  };

  return {
    target,
    /** The sender filter of the chat tools, for a thread whose chat the bot is approved for. */
    async visibleInThread(botName: string, threadId: string): Promise<Visible> {
      const { bot, chat } = await openThreadChat(botName, threadId);
      const channelId = chat.thread(threadId).channelId;
      const access = await requireApprovedChat(bot, chatIdOf(channelId));
      return visibleTo(access, false);
    },
    async listThreads(request: z.output<typeof listThreadsRequestSchema>) {
      const limit = request.limit ?? LIST_THREADS_DEFAULT;
      const { found, scan } = await read(request.operation, request, limit, (reader, query) =>
        reader.threads(query),
      );
      return { threads: found, scanned: toScanned(scan) };
    },
    async readChannel(request: z.output<typeof readChannelRequestSchema>) {
      const limit = request.limit ?? READ_CHANNEL_DEFAULT;
      const before = request.before ? new Date(request.before) : undefined;
      const { found, scan } = await read(request.operation, request, limit, (reader, query) =>
        reader.messages({ ...query, before }),
      );
      return { messages: found.slice(0, limit).map(toChannelMessage), scanned: toScanned(scan) };
    },
  };
}
