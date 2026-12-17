import type { Family } from "../types";

const RELATION_RANK: Record<string, number> = { biological: 0, adopted: 1, step: 2, foster: 3 };

export function relationRank(relation: string): number {
  return RELATION_RANK[relation] ?? 4;
}

/**
 * Child id → the family to show as THE parents when there is room for one: a
 * birth family before an adoptive, step or foster one, known links before
 * unknown-depth ones, then the lowest id. The same rule as the server's
 * ancestor chart (parent_family_rank in services/family_graph.py), so "Up a
 * level" goes to the parents the chart shows.
 */
export function primaryParentFamilies(families: Family[]): Map<string, Family> {
  const best = new Map<string, { family: Family; rank: [number, number, string] }>();
  for (const family of families) {
    if (!family.husband_id && !family.wife_id) continue;
    for (const child of family.children) {
      const rank: [number, number, string] = [
        relationRank(child.relation),
        family.gap ? 1 : 0,
        family.id,
      ];
      const current = best.get(child.individual_id);
      if (!current || precedes(rank, current.rank)) {
        best.set(child.individual_id, { family, rank });
      }
    }
  }
  return new Map([...best].map(([child, { family }]) => [child, family]));
}

function precedes(a: [number, number, string], b: [number, number, string]): boolean {
  const i = a.findIndex((v, k) => v !== b[k]);
  return i !== -1 && a[i] < b[i];
}
