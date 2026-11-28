import { describe, expect, it } from "vitest";
import { loadAction, stepsExposing } from "./helpers/action-fixtures.js";

const steps = loadAction("turn").runs.steps;
const SIDE_EFFECTS = ["push-existing", "push-direct", "finish"];

const isSideEffect = (step: (typeof steps)[number]) =>
  step.uses?.startsWith("peter-evans/create-pull-request@") ||
  SIDE_EFFECTS.some((command) => step.run === `node "$CENTAUR_CLI" ${command}`);

describe("the turn action", () => {
  it("audits the agent's tool calls, fatally, before any step that pushes or posts", () => {
    const auditIndex = steps.findIndex(
      (step) => step.run === 'node "$CENTAUR_CLI" audit-tool-calls',
    );
    expect(auditIndex).toBeGreaterThan(-1);
    expect(steps[auditIndex]?.["continue-on-error"]).toBeUndefined();

    const effects = steps.flatMap((step, index) => (isSideEffect(step) ? [index] : []));
    expect(effects.length).toBeGreaterThan(SIDE_EFFECTS.length);
    for (const index of effects) expect(index).toBeGreaterThan(auditIndex);
  });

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
    expect(gate).toContain("steps.prepare.outputs.image_api_key_secret");
  });
});
