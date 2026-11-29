import { z } from "zod";
import { CONTEXT_POLICIES, slug } from "./config/index.js";

export const UNREACT_MAX_MESSAGES = 50;
export const LIST_THREADS_MAX = 50;
export const READ_CHANNEL_MAX = 200;
export const MESSAGE_TEXT_MAX = 4000;
export const SEARCH_QUERY_MAX = 200;
export const SEARCH_CHAT_MAX = 20;
export const SEARCH_CONTEXT_MAX = 2;
export const MCP_APPROVAL_SERVERS_MAX = 20;
export const MCP_SUMMARY_MAX = 2000;
export const OUTBOUND_FILES_MAX = 4;
export const OUTBOUND_FILE_BYTES = 3 * 1024 * 1024;
/** Bounds the request, which the Lambda carries base64-encoded under its 6 MB payload limit. */
export const OUTBOUND_TOTAL_BYTES = 4 * 1024 * 1024;
export const OUTBOUND_FILENAME_MAX = 100;
export const POST_UPDATE_TEXT_MAX = 600;

/** The operations whose token is optional while `REQUIRE_POSTER_TOKEN` is off; the others always take one. */
export const OPTIONAL_TOKEN_OPERATIONS: ReadonlySet<PosterOperation> = new Set([
  "post",
  "unreact",
  "start-thread",
  "get-mcp-policy",
]);

const nonEmpty = z.string().min(1);
const count = (max: number) => z.number().int().positive().max(max);

/** A bare name: no path separators, control characters or leading dot. */
const PLAIN_FILENAME = /^[^./\\\p{Cc}][^/\\\p{Cc}]*$/u;

const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;

/** A file the poster uploads next to a reply; the bytes travel base64-encoded. */
export const outboundFileSchema = z.strictObject({
  filename: z.string().regex(PLAIN_FILENAME).max(OUTBOUND_FILENAME_MAX),
  data: z.base64().min(1).max(base64Length(OUTBOUND_FILE_BYTES)),
});

export const outboundFilesSchema = z
  .array(outboundFileSchema)
  .max(OUTBOUND_FILES_MAX)
  .refine(
    (files) =>
      files.reduce((sum, { data }) => sum + data.length, 0) <= base64Length(OUTBOUND_TOTAL_BYTES),
    {
      message: `files exceed ${OUTBOUND_TOTAL_BYTES} bytes in total`,
    },
  );

export type OutboundFile = z.infer<typeof outboundFileSchema>;

const target = {
  token: nonEmpty,
  bot: slug,
  chatId: nonEmpty,
  /** The thread the turn was dispatched for; the poster derives the one chat the turn may read from it. */
  threadId: nonEmpty,
  includeBots: z.boolean().optional(),
};

export const listThreadsRequestSchema = z.strictObject({
  operation: z.literal("list-threads"),
  ...target,
  limit: count(LIST_THREADS_MAX).optional(),
});

export const readChannelRequestSchema = z.strictObject({
  operation: z.literal("read-channel"),
  ...target,
  limit: count(READ_CHANNEL_MAX).optional(),
  /** Only messages sent before this instant (ISO 8601), for paging backwards. */
  before: z.iso.datetime().optional(),
});

export const searchChatRequestSchema = z.strictObject({
  operation: z.literal("search-chat"),
  ...target,
  query: z.string().min(1).max(SEARCH_QUERY_MAX),
  /** Only messages sent after this instant (ISO 8601). */
  after: z.iso.datetime().optional(),
  /** Only messages sent before this instant (ISO 8601). */
  before: z.iso.datetime().optional(),
  limit: count(SEARCH_CHAT_MAX).optional(),
});

export const postUpdateRequestSchema = z.strictObject({
  operation: z.literal("post-update"),
  token: nonEmpty,
  bot: slug,
  /** The thread the turn was dispatched for; the only thread an update can reach. */
  threadId: nonEmpty,
  text: z.string().trim().min(1).max(POST_UPDATE_TEXT_MAX),
});

export const threadSummarySchema = z.object({
  threadId: z.string(),
  title: z.string(),
  lastActivity: z.string(),
  messageCount: z.number().int(),
  participants: z.array(z.string()),
  snippet: z.string(),
});

export const chatMessageSchema = z.object({
  id: z.string(),
  userId: z.string(),
  userName: z.string(),
  fromBot: z.boolean(),
  text: z.string(),
  attachments: z.array(z.string()),
  sentAt: z.string(),
});

export const channelMessageSchema = chatMessageSchema.extend({ threadId: z.string() });

/** The range a read examined: the oldest message seen, and whether nothing older was left to see. */
export const scannedSchema = z.object({
  oldest: z.string().nullable(),
  exhausted: z.boolean(),
});

export const listThreadsResultSchema = z.object({
  threads: z.array(threadSummarySchema),
  scanned: scannedSchema,
});
export const readChannelResultSchema = z.object({
  messages: z.array(channelMessageSchema),
  scanned: scannedSchema,
});

const searchContextSchema = z.object({
  userId: z.string(),
  ts: z.string(),
  text: z.string(),
});

export const searchResultSchema = z.object({
  channelId: z.string(),
  ts: z.string(),
  userId: z.string(),
  userName: z.string().optional(),
  fromBot: z.boolean(),
  text: z.string(),
  permalink: z.string().optional(),
  context: z
    .object({ before: z.array(searchContextSchema), after: z.array(searchContextSchema) })
    .optional(),
});

export const SEARCH_UNAVAILABLE_REASONS = [
  "no_token",
  "expired",
  "rate_limited",
  "not_enabled",
  "unsupported",
] as const;

export const searchChatResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), results: z.array(searchResultSchema) }),
  z.object({
    status: z.literal("unavailable"),
    reason: z.enum(SEARCH_UNAVAILABLE_REASONS),
    retryAfterSeconds: z.number().int().nonnegative().optional(),
    tokenAgeSeconds: z.number().int().nonnegative().optional(),
  }),
]);

export type SearchChatRequest = z.input<typeof searchChatRequestSchema>;
export type SearchResult = z.infer<typeof searchResultSchema>;
export type SearchChatResult = z.infer<typeof searchChatResultSchema>;
export type ListThreadsRequest = z.input<typeof listThreadsRequestSchema>;
export type ReadChannelRequest = z.input<typeof readChannelRequestSchema>;
export type Scanned = z.infer<typeof scannedSchema>;
export type ThreadSummary = z.infer<typeof threadSummarySchema>;
export type ChatMessage = z.infer<typeof chatMessageSchema>;
export type ChannelMessage = z.infer<typeof channelMessageSchema>;
export type ListThreadsResult = z.infer<typeof listThreadsResultSchema>;
export type ReadChannelResult = z.infer<typeof readChannelResultSchema>;

export const mcpApprovalsRequestSchema = z
  .strictObject({
    operation: z.literal("mcp-approvals"),
    token: nonEmpty,
    bot: slug,
    threadId: nonEmpty.optional(),
    messageId: nonEmpty.optional(),
    servers: z
      .array(
        z.strictObject({
          name: nonEmpty,
          fingerprint: nonEmpty,
          summary: z.string().max(MCP_SUMMARY_MAX),
        }),
      )
      .min(1)
      .max(MCP_APPROVAL_SERVERS_MAX),
    suspend: z.boolean().optional(),
  })
  .refine(({ threadId, messageId }) => (threadId === undefined) === (messageId === undefined), {
    message: "threadId and messageId must be given together",
    path: ["threadId"],
  })
  .refine(({ threadId, suspend }) => !suspend || threadId !== undefined, {
    message: "suspend requires threadId and messageId",
    path: ["suspend"],
  });

export type McpApprovalsRequest = z.infer<typeof mcpApprovalsRequestSchema>;
export const mcpApprovalsResultSchema = z.object({
  servers: z.record(z.string(), z.enum(["approved", "pending", "denied"])),
});
export type McpApprovalsResult = z.infer<typeof mcpApprovalsResultSchema>;
export type McpApprovalStatus = McpApprovalsResult["servers"][string];

/** The most messages a `read` returns; a longer thread keeps its newest ones. */
export const READ_MAX_MESSAGES = 500;

/**
 * The poster's `read` result; `policy` is absent for a thread with no stored context policy, and
 * `truncated` is present only when older messages were left out.
 */
export const readResultSchema = z.object({
  messages: z.array(chatMessageSchema),
  policy: z.enum(CONTEXT_POLICIES).optional(),
  truncated: z.literal(true).optional(),
});

/** `threadId` is present only when the request asked for it (`withThreadId`). */
export const resolvePullRequestResultSchema = z.discriminatedUnion("found", [
  z.object({ found: z.literal(false) }),
  z.object({
    found: z.literal(true),
    bot: z.string(),
    threadKey: z.string(),
    threadId: z.string().optional(),
  }),
]);

/** Each operation's result, validated on the runner; a poster that answers otherwise is an error. */
export const posterResultSchemas = {
  post: z.object({ messageId: z.string() }),
  "post-update": z.object({ messageId: z.string() }),
  "start-thread": z.object({ threadId: z.string() }),
  "resolve-destination": z.object({
    found: z.literal(false).optional(),
    chatId: z.string().optional(),
    threadId: z.string().optional(),
  }),
  read: readResultSchema,
  unreact: z.object({
    results: z.array(z.object({ messageId: z.string(), removed: z.boolean() })),
  }),
  "get-mcp-policy": z.object({ policy: z.string().nullable() }),
  register: z.object({ bot: z.string(), repo: z.string() }),
  "link-pull-request": z.object({ linked: z.boolean() }),
  "resolve-pull-request": resolvePullRequestResultSchema,
  "mcp-approvals": mcpApprovalsResultSchema,
  "list-threads": listThreadsResultSchema,
  "read-channel": readChannelResultSchema,
  "search-chat": searchChatResultSchema,
} as const;

export type PosterOperation = keyof typeof posterResultSchemas;
export type PosterResult<Operation extends PosterOperation> = z.infer<
  (typeof posterResultSchemas)[Operation]
>;
