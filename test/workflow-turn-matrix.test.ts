import { describe, expect, it, vi } from "vitest";
import { prepare } from "../src/workflows/prepare.js";
import { replyToTurn, setup } from "./helpers/turn-fixtures.js";
import { message, THREAD_PREFIX } from "./helpers/workflow-fixtures.js";

const BURST = [message("1", "a"), message("2", "b"), message("3", "c")];

const prepared = async (turn: Awaited<ReturnType<typeof setup>>) => prepare(turn.deps());

describe("turn matrix: burst of N messages in one thread", () => {
  it("the first run answers every pending message and later runs skip", async () => {
    const turn = await setup(BURST);

    expect((await prepared(turn)).skip).toBe(false);
    await replyToTurn(turn);

    expect(turn.aws.objects.get(`${THREAD_PREFIX}last-processed`)).toBe("3");
    expect((await prepared(turn)).skip).toBe(true);
    expect((await prepared(turn)).skip).toBe(true);
  });

  it("one unreact covers all N messages of the burst", async () => {
    const turn = await setup(BURST);
    await prepared(turn);

    await replyToTurn(turn);

    const unreacts = turn.aws.requests.filter((request) => request.operation === "unreact");
    expect(unreacts).toMatchObject([{ messageIds: ["1", "2", "3"] }]);
  });
});

describe("turn matrix: marker write fails (REL-006)", () => {
  it("the next turn answers the same messages again", async () => {
    const turn = await setup(BURST);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await prepared(turn);

    await replyToTurn(turn, "writeMarker");

    expect(turn.aws.objects.has(`${THREAD_PREFIX}last-processed`)).toBe(false);
    expect((await prepared(turn)).skip).toBe(false);
    warn.mockRestore();
  });
});
