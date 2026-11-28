import { createMemoryState } from "@chat-adapter/state-memory";
import { expect, vi } from "vitest";
import { encodeClaim } from "../../src/lambda/admin-claim-record.js";
import { createReceiver } from "../../src/lambda/receiver.js";
import { writeRegistryEntry } from "../../src/lambda/registry.js";
import { ADMIN_ID, ADMIN_PARAMETER, CLAIM_CODE, CLAIM_PARAMETER } from "./access-fixtures.js";
import {
  fakeAttachments,
  fakeDispatcher,
  fakeLogger,
  fakeParameterStore,
  GARDEN_BOT,
  PARAMETERS,
  REGISTERED_ENTRY,
} from "./receiver-fixtures.js";
import type { strictStates } from "./strict-state.js";

const sentResult = (
  body: { chat_id?: string | number; message_thread_id?: number },
  id: number,
) => ({
  message_id: id,
  date: 0,
  chat: { id: body.chat_id ?? 1, type: "private" },
  ...(body.message_thread_id === undefined ? {} : { message_thread_id: body.message_thread_id }),
});

/** Answers `getMe` and echoes each `sendMessage` target back in a result with a fresh message ID. */
export function stubTelegram() {
  const sent: { chat_id: string | number; text: string }[] = [];
  let messageId = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith("/sendMessage")) sent.push(body);
      const result = url.endsWith("/getMe")
        ? { id: 1, is_bot: true, first_name: "Garden", username: "garden_bot" }
        : sentResult(body, ++messageId);
      return new Response(JSON.stringify({ ok: true, result }));
    }),
  );
  return sent;
}

export const telegramUpdate = (
  message: {
    chatId: number;
    chatType: string;
    userId: number;
    text: string;
    topic?: number;
    date?: number;
    messageId?: number;
  },
  bot = GARDEN_BOT,
) =>
  new Request(`https://example.test/telegram/${bot.name}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": bot.webhookSecret,
    },
    body: JSON.stringify({
      update_id: message.messageId ?? 1,
      message: {
        message_id: message.messageId ?? 10,
        date: message.date ?? 1,
        chat: { id: message.chatId, type: message.chatType },
        ...(message.topic === undefined
          ? {}
          : { message_thread_id: message.topic, is_topic_message: true }),
        from: { id: message.userId, is_bot: false, first_name: "Pat" },
        text: message.text,
        ...(message.text.startsWith("/")
          ? {
              entities: [
                { type: "bot_command", offset: 0, length: /^\/\w+/.exec(message.text)?.[0].length },
              ],
            }
          : {}),
      },
    }),
  });

/** Delivers one Telegram DM `text` from `userId` through a receiver over in-memory state. */
export async function startUpdate(
  userId: string,
  text: string,
  { claim, strict }: { claim?: Date | undefined; strict?: ReturnType<typeof strictStates> } = {},
) {
  const params = fakeParameterStore({
    ...PARAMETERS,
    [ADMIN_PARAMETER]: ADMIN_ID,
    "/centaur/bots/garden/platforms/telegram/approved-users/1001": "{}",
    ...(claim ? { [CLAIM_PARAMETER]: encodeClaim("garden", CLAIM_CODE, claim) } : {}),
  });
  const dispatcher = fakeDispatcher();
  const state = strict?.inner("") ?? createMemoryState();
  await state.connect();
  await writeRegistryEntry(state, "garden", REGISTERED_ENTRY);
  const handler = await createReceiver({
    params,
    createState: strict?.createState ?? (() => state),
    attachments: fakeAttachments(),
    dispatcher,
    logger: fakeLogger(),
  });
  const response = await handler(
    telegramUpdate({ chatId: Number(userId), chatType: "private", userId: Number(userId), text }),
  );
  expect(response.status).toBe(200);
  return { params, dispatcher };
}
