import { describe, expect, it } from "vitest";
import { z } from "zod";
import { extractResult } from "../src/workflows/finish.js";
import { replyOutput, replySchema } from "../src/workflows/prompt.js";
import {
  executionText,
  replySchemaCombinations,
  schemaOptions,
} from "./helpers/workflow-fixtures.js";

describe("replySchema", () => {
  it.each([
    [
      "every field of a chat turn",
      { canStaySilent: true, allowExisting: true, suspendable: ["a"] },
    ],
    [
      "every field of a comment turn",
      { mode: "comment" as const, canStaySilent: true, allowNewPr: true },
    ],
  ])("describes %s", (_name, overrides) => {
    const { properties } = replySchema(schemaOptions(overrides));

    expect(Object.keys(properties).length).toBeGreaterThanOrEqual(6);
    for (const [field, schema] of Object.entries(properties)) {
      expect(schema, field).toHaveProperty("description", expect.stringMatching(/\S/));
    }
  });

  it.each(replySchemaCombinations())(
    "accepts and rejects the same outputs as the parser: %j",
    (options) => {
      const emitted = z.fromJSONSchema(replySchema(options));
      const parser = replyOutput(options);
      const outputs = [
        { reply: "hi" },
        { reply: "" },
        {},
        { ignore: true },
        { reply: "hi", unknown: 1 },
        { reply: "hi", new_thread_title: "" },
      ];

      for (const output of outputs) {
        expect(emitted.safeParse(output).success, JSON.stringify(output)).toBe(
          parser.safeParse(output).success,
        );
      }
      expect(emitted.safeParse({ reply: "hi" }).success).toBe(true);
      expect(emitted.safeParse({}).success).toBe(options.canStaySilent);
    },
  );
});

describe("extractResult", () => {
  it("renames every structured output field", () => {
    const result = extractResult(
      JSON.stringify([
        {
          type: "result",
          session_id: "s1",
          structured_output: {
            reply: "r",
            new_thread_title: "t",
            pr_title: "pt",
            pr_body: "pb",
            pr_action: "new",
            existing_pr_number: 7,
            suspend_for: ["linear"],
            files: ["a.png"],
          },
        },
      ]),
    );

    expect(result).toEqual({
      reply: "r",
      ignore: false,
      title: "t",
      prTitle: "pt",
      prBody: "pb",
      prAction: "new",
      existingPr: 7,
      suspendFor: ["linear"],
      files: ["a.png"],
      sessionId: "s1",
    });
  });

  it.each([{}, { reply: "x", ignore: true }])("rejects %j as no reply", (output) => {
    expect(() => extractResult(executionText(output))).toThrow(/no structured reply/);
  });
});
