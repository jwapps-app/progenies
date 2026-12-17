import type { Tree } from "../types";

export const covers = ["Oak meadow", "Farmstead", "Hill town", "River valley"];

export function coverFor(id: string, saved: string | null) {
  const choice = Number(saved);
  if (saved && Number.isInteger(choice) && covers[choice]) return choice;
  // Stable across searches, renames and new trees.
  return Array.from(id).reduce((sum, c) => sum + c.charCodeAt(0), 0) % covers.length;
}

export function filterTrees(trees: Tree[], query: string, scope: string) {
  const term = query.trim().toLowerCase();
  return trees.filter(t => {
    if (scope === "mine" && t.role !== "owner") return false;
    if (scope === "shared" && t.role === "owner") return false;
    return [t.name, t.description, t.owner_username].some(s => s?.toLowerCase().includes(term));
  });
}
