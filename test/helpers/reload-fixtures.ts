import { vi } from "vitest";
import { approvedParameter, BOTS_ROOT } from "../../src/lambda/connection-paths.js";
import { createReceiver } from "../../src/lambda/receiver.js";
import { botStatePrefix, registryKey } from "../../src/lambda/registry.js";
import { groupMessage, TELEGRAM_USER_ID } from "./connection-fixtures.js";
import {
  connectionParameters,
  fakeAttachments,
  fakeDispatcher,
  fakeLogger,
  fakeParameterStore,
  GARDEN_BOT,
  GROUP_CHAT_ID,
  SLACK_BOT,
} from "./receiver-fixtures.js";
import { startFakeSlackApi } from "./slack-fixtures.js";
import { strictStates } from "./strict-state.js";
import { stubTelegram } from "./telegram-fixtures.js";

export const RELOAD_INTERVAL_MS = 60_000;

export const unsignedPost = (path: string) =>
  new Request(`https://example.test${path}`, { method: "POST", body: "{}" });

export const gardenTelegramParameters = () => ({
  ...connectionParameters(GARDEN_BOT, GARDEN_BOT.repo),
  [approvedParameter("garden", "telegram", "chat", GROUP_CHAT_ID)]: "{}",
  [approvedParameter("garden", "telegram", "user", TELEGRAM_USER_ID)]: "{}",
});

/** A receiver started with only the Slack bot `notes`; `addGarden` puts the Telegram bot `garden` into the store afterwards. */
export async function reloadHarness({ failGardenConnects = 0 } = {}) {
  const api = await startFakeSlackApi();
  vi.stubEnv("SLACK_API_URL", api.url);
  stubTelegram();
  const strict = strictStates({ failConnects: { [botStatePrefix("garden")]: failGardenConnects } });
  const registryState = strict.inner("");
  await registryState.connect();
  await registryState.set(registryKey("garden"), {
    platforms: { telegram: { respond_to: "all", bot_messages: "ignore" } },
  });
  const params = fakeParameterStore(connectionParameters(SLACK_BOT, SLACK_BOT.repo));
  const original = params.getByPath;
  let gate: Promise<void> | undefined;
  let failing = false;
  const getByPath = vi.fn<typeof original>(async (path) => {
    await gate;
    if (failing) throw new Error("parameter store unavailable");
    return original(path);
  });
  params.getByPath = getByPath;
  let time = 1_000_000;
  const dispatcher = fakeDispatcher();
  const logger = fakeLogger();
  const receive = await createReceiver({
    params,
    createState: strict.createState,
    attachments: fakeAttachments(),
    dispatcher,
    logger,
    now: () => time,
    reloadIntervalMs: RELOAD_INTERVAL_MS,
  });
  getByPath.mockClear();
  return {
    receive,
    dispatcher,
    logger,
    reads: () => getByPath.mock.calls.filter(([path]) => path === BOTS_ROOT).length,
    addGarden: () => Object.assign(params.values, gardenTelegramParameters()),
    failReads: () => {
      failing = true;
    },
    advance: (ms: number) => {
      time += ms;
    },
    /** Holds every parameter read until the returned function is called. */
    pauseReads: () => {
      let release = () => {};
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    gardenMessage: groupMessage,
    close: async () => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await api.close();
    },
  };
}
