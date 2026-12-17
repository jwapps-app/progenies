import { describe, expect, it } from "vitest";
import type { Family } from "../types";
import { primaryParentFamilies } from "./families";

const fam = (id: string, relation: string, over: Partial<Family> = {}) =>
  ({
    id,
    husband_id: `dad-${id}`,
    wife_id: null,
    gap: false,
    children: [{ individual_id: "kid", birth_order: 1, relation }],
    ...over,
  }) as Family;

const pick = (...families: Family[]) => primaryParentFamilies(families).get("kid")?.id;

describe("primaryParentFamilies", () => {
  it("prefers birth parents whatever the order", () => {
    const [adopted, birth] = [fam("a", "adopted"), fam("b", "biological")];
    expect(pick(adopted, birth)).toBe("b");
    expect(pick(birth, adopted)).toBe("b");
  });

  it("prefers a known link, then the lowest id", () => {
    expect(pick(fam("a", "biological", { gap: true }), fam("b", "biological"))).toBe("b");
    expect(pick(fam("b", "foster"), fam("a", "foster"))).toBe("a");
  });

  it("ignores families with no parent recorded", () => {
    expect(pick(fam("a", "biological", { husband_id: null }), fam("b", "step"))).toBe("b");
    expect(pick(fam("a", "biological", { husband_id: null }))).toBeUndefined();
  });
});
