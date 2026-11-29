import { describe, expect, it } from "vitest";
import { loadAction, stepsExposing } from "./helpers/action-fixtures.js";

const steps = loadAction("turn").runs.steps;
describe("the turn action", () => {
  it("hands the image key only to prepare and to an agent step gated on image generation", () => {
    const exposed = stepsExposing(steps, "inputs.openrouter_api_key");
    const prepareStep = steps.find((step) => step.id === "prepare");
    const agentStep = steps.find((step) => step.id === "agent");

    expect(exposed).toContain(prepareStep);
    expect(exposed).toContain(agentStep);
    expect(exposed.filter((step) => step !== prepareStep && step !== agentStep)).toEqual([]);
    const gate = Object.values(agentStep?.env ?? {}).find((value) =>
      value.includes("inputs.openrouter_api_key"),
    );
    expect(gate).toContain("steps.prepare.outputs.image_generation");
  });
});
