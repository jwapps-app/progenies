import { describe, expect, it } from "vitest";
import { nextControl } from "./chartKeyboard";

const at = (id: string, x: number, y: number) => ({ id, x, y });
const root = at("root", 0, 0);
const spouse = at("spouse", 150, 0);
const child1 = at("child1", -100, 150);
const child2 = at("child2", 100, 150);
const grandchild = at("grandchild", 0, 300);
const all = [root, spouse, child1, child2, grandchild];

describe("nextControl", () => {
  it("moves along the row and between generations", () => {
    expect(nextControl(root, all, [1, 0])).toBe(spouse);
    expect(nextControl(child2, all, [-1, 0])).toBe(child1);
    expect(nextControl(child2, all, [0, -1])).toBe(spouse);
    expect(nextControl(grandchild, all, [0, 1])).toBeNull();
  });

  it("can reach every card from the root", () => {
    const seen = new Set([root]);
    for (const from of seen)
      for (const d of [[1, 0], [-1, 0], [0, 1], [0, -1]] as [-1 | 0 | 1, -1 | 0 | 1][]) {
        const next = nextControl(from, all, d);
        if (next) seen.add(next);
      }
    expect(seen.size).toBe(all.length);
  });
});
