import { describe, expect, it } from "vitest";
import type { Tree } from "../types";
import { coverFor, covers, filterTrees } from "./gallery";

const trees: Tree[] = ["owner", "viewer", "editor"].map((role, i) => ({
  id: String(i), name: ["Oak", "River", "Hill"][i], role,
  description: i ? "Census records" : null, owner_username: i ? "Jane" : null,
  created_at: "", updated_at: "",
}));

describe("family tree gallery", () => {
  it("combines case-insensitive text and ownership filters", () => {
    expect(filterTrees(trees, "  OAK ", "mine")).toEqual([trees[0]]);
    expect(filterTrees(trees, "jAnE", "shared")).toEqual(trees.slice(1));
    expect(filterTrees(trees, "census", "mine")).toEqual([]);
    expect(filterTrees(trees, "", "all")).toEqual(trees);
  });
  it("supports every cover, including index zero, and rejects stale choices", () => {
    covers.forEach((_, i) => expect(coverFor("abc", String(i))).toBe(i));
    for (const key of ["-1", "99", "broken", "0.5"]) {
      expect(coverFor("abc", key)).toBe(coverFor("abc", null));
    }
  });
});
