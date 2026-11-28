import { describe, expect, it } from "vitest";
import { buildDispatchPayload, dispatchPayload } from "../src/dispatch-payload.js";
import { threadKey } from "../src/thread-key.js";
import { GARDEN_BOT } from "./helpers/receiver-fixtures.js";

describe("dispatch payload", () => {
  it("parses on the runner side exactly as the Lambda built it", () => {
    const built = buildDispatchPayload(GARDEN_BOT.name, "thread-1", "message-1");

    expect(dispatchPayload.parse(JSON.parse(JSON.stringify(built)))).toEqual(built);
    expect(built.thread_key).toBe(threadKey(GARDEN_BOT.name, "thread-1"));
  });

  it("accepts a payload from an older receiver without self or thread_key", () => {
    expect(dispatchPayload.parse({ bot: GARDEN_BOT.name, thread_id: "thread-1" })).toEqual({
      bot: GARDEN_BOT.name,
      thread_id: "thread-1",
    });
  });
});
