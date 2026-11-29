import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELOAD_INTERVAL_MS, reloadHarness, unsignedPost } from "./helpers/reload-fixtures.js";
import { CONNECT_FAILURE } from "./helpers/strict-state.js";

describe("a receiver whose bot list changes after startup", () => {
  let harness: Awaited<ReturnType<typeof reloadHarness>>;
  const start = async (options?: Parameters<typeof reloadHarness>[0]) => {
    harness = await reloadHarness(options);
  };
  afterEach(() => harness.close());

  it("serves a bot added after startup on its first webhook", async () => {
    await start();
    harness.addGarden();

    expect((await harness.receive(harness.gardenMessage())).status).toBe(200);

    expect(harness.dispatcher.dispatch).toHaveBeenCalledOnce();
    expect(harness.reads()).toBe(1);
  });

  it("does not read the parameters again for another unknown path inside the interval", async () => {
    await start();

    expect((await harness.receive(unsignedPost("/telegram/ghost"))).status).toBe(404);
    expect((await harness.receive(unsignedPost("/slack/phantom"))).status).toBe(404);
    harness.addGarden();
    harness.advance(RELOAD_INTERVAL_MS - 1);

    expect((await harness.receive(unsignedPost("/telegram/garden"))).status).toBe(404);
    expect(harness.reads()).toBe(1);

    harness.advance(1);

    expect((await harness.receive(unsignedPost("/telegram/garden"))).status).toBe(401);
    expect(harness.reads()).toBe(2);
  });

  it("does not reload for a known route, a GET or a path outside the route pattern", async () => {
    await start();

    await harness.receive(unsignedPost("/slack/notes"));
    await harness.receive(unsignedPost("/discord/garden"));
    await harness.receive(unsignedPost("/telegram/Bad Name"));
    await harness.receive(new Request("https://example.test/telegram/ghost"));

    expect(harness.reads()).toBe(0);
  });

  it("shares one reload among concurrent misses", async () => {
    await start();
    harness.addGarden();
    const release = harness.pauseReads();

    const responses = Promise.all([
      harness.receive(unsignedPost("/telegram/garden")),
      harness.receive(unsignedPost("/telegram/garden")),
      harness.receive(unsignedPost("/telegram/ghost")),
    ]);
    await vi.waitFor(() => expect(harness.reads()).toBe(1));
    release();

    expect((await responses).map((response) => response.status)).toEqual([401, 401, 404]);
    expect(harness.reads()).toBe(1);
  });

  it("keeps answering 404 when the parameter read fails, and logs it", async () => {
    await start();
    harness.failReads();

    expect((await harness.receive(unsignedPost("/telegram/garden"))).status).toBe(404);
    expect(harness.logger.error).toHaveBeenCalledOnce();
  });

  describe("when the added bot's connection fails to start", () => {
    beforeEach(() => start({ failGardenConnects: 1 }));

    it("is not served, logging bot and platform, and is not retried by a later reload", async () => {
      harness.addGarden();

      expect((await harness.receive(unsignedPost("/telegram/garden"))).status).toBe(404);
      expect(harness.logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("not served"),
        {
          bot: "garden",
          platform: "telegram",
          error: expect.objectContaining({ message: CONNECT_FAILURE }),
        },
      );

      harness.advance(RELOAD_INTERVAL_MS);

      expect((await harness.receive(unsignedPost("/telegram/garden"))).status).toBe(404);
      expect(harness.logger.error).toHaveBeenCalledOnce();
    });
  });
});
