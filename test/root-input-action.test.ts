import { describe, expect, it } from "vitest";
import { actionNames, loadAction, stepsWithEnv } from "./helpers/action-fixtures.js";

describe("composite actions with a root input", () => {
  const rooted = actionNames()
    .map((name) => [name, loadAction(name)] as const)
    .filter(([, action]) => action.inputs?.root !== undefined);

  it("exist", () => {
    expect(rooted.length).toBeGreaterThan(0);
  });

  it.each(rooted)("%s hands the root input to the CLI as CENTAUR_ROOT", (_name, action) => {
    const withRoot = stepsWithEnv(action.runs.steps, "CENTAUR_ROOT");
    expect(withRoot.length).toBeGreaterThan(0);
    for (const step of withRoot) expect(step.env?.CENTAUR_ROOT).toMatch(/inputs\.root/);
  });
});

describe("CENTAUR_ROOT", () => {
  it("is only set by actions that declare a root input", () => {
    for (const name of actionNames()) {
      const action = loadAction(name);
      if (stepsWithEnv(action.runs.steps, "CENTAUR_ROOT").length > 0) {
        expect(action.inputs?.root, name).toBeDefined();
      }
    }
  });
});
