import type { Logger, StateAdapter } from "chat";
import type { AttachmentStore } from "./attachments.js";
import { createBotChat } from "./chat.js";
import type { RepositoryDispatcher } from "./github.js";
import type { HistoryWindow } from "./history-window.js";
import type { WebHandler } from "./http.js";
import type { ParameterStore } from "./parameters.js";
import { RedeliveryRequested, releaseWebhookMarker } from "./redelivery.js";
import { type Bot, botStatePrefix, loadBots } from "./registry.js";
import { connectState } from "./state.js";
import type { TelegramApi } from "./telegram.js";

export interface ReceiverDeps {
  params: ParameterStore;
  createState: (keyPrefix: string) => StateAdapter;
  attachments: AttachmentStore;
  dispatcher: RepositoryDispatcher;
  telegram?: Pick<TelegramApi, "getMe"> | undefined;
  logger: Logger;
  history?: HistoryWindow | undefined;
  failureNoticeIntervalMs?: number | undefined;
  now?: (() => number) | undefined;
  reloadIntervalMs?: number | undefined;
}

/** Minimum time between reloads of the bot list, however many unknown paths arrive. */
export const BOT_RELOAD_INTERVAL_MS = 60_000;

const ROUTE = /^\/(telegram|slack)\/([a-z0-9][a-z0-9_-]*)$/;

export const routeKey = (bot: Pick<Bot, "platform" | "name">) => `/${bot.platform}/${bot.name}`;

export async function createReceiver({
  params,
  createState,
  attachments,
  dispatcher,
  telegram,
  logger,
  history,
  failureNoticeIntervalMs,
  now = Date.now,
  reloadIntervalMs = BOT_RELOAD_INTERVAL_MS,
}: ReceiverDeps): Promise<WebHandler> {
  const registryState = await connectState(createState(""));
  const startConnection = async (bot: Bot) => {
    try {
      const chat = createBotChat({
        bot,
        params,
        registryState,
        botState: await connectState(createState(botStatePrefix(bot.name))),
        attachments,
        dispatcher,
        telegram,
        logger,
        history,
        failureNoticeIntervalMs,
      });
      return [routeKey(bot), { bot, chat }] as const;
    } catch (error) {
      logger.error("connection failed to start; not served", {
        bot: bot.name,
        platform: bot.platform,
        error,
      });
      return undefined;
    }
  };
  const bots = await loadBots(params, logger);
  const connections = await Promise.all(bots.map(startConnection));
  const known = new Set(bots.map(routeKey));
  const routes = new Map(connections.filter((connection) => connection !== undefined));
  if (bots.length > 0 && routes.size === 0) {
    throw new Error("no connection could be started");
  }

  let reloading: Promise<void> | undefined;
  let lastReloadAt: number | undefined;
  const reloadBots = async () => {
    try {
      const added = (await loadBots(params, logger)).filter((bot) => !known.has(routeKey(bot)));
      for (const bot of added) known.add(routeKey(bot));
      for (const connection of await Promise.all(added.map(startConnection))) {
        if (connection) routes.set(...connection);
      }
    } catch (error) {
      logger.error("bot reload failed", { error });
    }
  };
  /** Shares one reload among concurrent misses and starts none within the interval of the last. */
  const reloadOnMiss = async () => {
    if (!reloading) {
      const startedAt = now();
      if (lastReloadAt !== undefined && startedAt - lastReloadAt < reloadIntervalMs) return;
      lastReloadAt = startedAt;
      reloading = reloadBots().finally(() => {
        reloading = undefined;
      });
    }
    await reloading;
  };

  return async (request) => {
    const { pathname } = new URL(request.url);
    const routed = request.method === "POST" && ROUTE.test(pathname);
    if (routed && !routes.has(pathname)) await reloadOnMiss();
    const route = routed ? routes.get(pathname) : undefined;
    const webhook = route?.chat.webhooks[route.bot.platform];
    if (!webhook || request.method !== "POST") {
      return new Response("not found", { status: 404 });
    }
    const delivery = request.clone();
    const tasks: Promise<unknown>[] = [];
    const response = await webhook(request, {
      waitUntil: (task) => tasks.push(task),
      propagateHandlerErrors: true,
    });
    const settled: PromiseSettledResult<unknown>[] = [];
    for (let drained = 0; drained < tasks.length; ) {
      const pending = tasks.slice(drained);
      drained = tasks.length;
      settled.push(...(await Promise.allSettled(pending)));
    }
    const redeliver = settled.some(
      (result) => result.status === "rejected" && result.reason instanceof RedeliveryRequested,
    );
    if (!redeliver) return response;
    const { platform } = route.bot;
    await releaseWebhookMarker(
      platform,
      route.chat.getAdapter(platform),
      route.chat.getState(),
      delivery,
    );
    return new Response("retry", { status: 500 });
  };
}
