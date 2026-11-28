import test, { type TestFn } from "node:test";

export type AcceptanceSuite = "integration" | "quality";

export function acceptanceSuite(value = process.env.ACCEPTANCE_SUITE): AcceptanceSuite {
  if (value === undefined || value === "integration") return "integration";
  if (value === "quality") return value;
  throw new Error(`Unknown acceptance suite: ${value}`);
}

// Register only the requested suite: absent quality measurements remain Missing
// in readiness, rather than being represented as skipped/passed quality tests.
export function suiteTests(scope: AcceptanceSuite, selected = acceptanceSuite(), register = test) {
  return (name: string, fn: TestFn): Promise<void> =>
    scope === selected
      ? register(name, fn) : Promise.resolve();
}
