// @vitest-environment node
import { readFileSync } from "node:fs";

import { BUDGETS, budgetFor, localLimitFor } from "../scripts/budgets.mjs";

const lighthouse = JSON.parse(readFileSync(new URL("../lighthouserc.desktop.json", import.meta.url), "utf8")) as {
  ci: { assert: { assertMatrix: { matchingUrlPattern: string; assertions: Record<string, [string, { maxNumericValue: number }]> }[] } };
};

describe("the page budgets", () => {
  it("are the budgets on the published site, one per main page", () => {
    // The verification of the published site compares the real transfer with these numbers.
    expect(budgetFor("/")).toBe(358_400);
    expect(budgetFor("/explorar/")).toBe(716_800);
    expect(budgetFor("/municipios/")).toBe(327_680);
    expect(budgetFor("/metodo/")).toBe(122_880);
    expect(budgetFor("/municipio/3155504/")).toBe(327_680);
    expect(budgetFor("/nao-existe/")).toBeUndefined();
  });

  it("become the local limits through the measured ratio between the published site and the local run", () => {
    expect(localLimitFor("/explorar/")).toBe(Math.floor(716_800 / 0.9518));
    // Where the published page is heavier than the local one, the local limit is stricter.
    expect(localLimitFor("/")).toBeLessThan(358_400);
    expect(localLimitFor("/nao-existe/")).toBeUndefined();
  });

  it("are the limits the local Lighthouse run asserts, page by page, and nothing else", () => {
    const matrix = lighthouse.ci.assert.assertMatrix;
    expect(matrix.map((entry) => entry.matchingUrlPattern)).toEqual(BUDGETS.map((b) => b.pattern));
    for (const entry of BUDGETS) {
      const asserted = matrix.find((m) => m.matchingUrlPattern === entry.pattern);
      expect(asserted?.assertions["resource-summary:total:size"]?.[1].maxNumericValue, entry.path).toBe(
        localLimitFor(entry.path),
      );
    }
  });
});
