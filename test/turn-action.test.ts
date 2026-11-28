import { describe, expect, it } from "vitest";
import { loadAction } from "./helpers/action-fixtures.js";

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
});
