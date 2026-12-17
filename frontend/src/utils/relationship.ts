import type { Family, Individual } from "../types";
import { relationRank } from "./families";

/** Result of computing how person B relates to person A. */
export interface RelationshipResult {
  /** Short label, e.g. "first cousin once removed" or "grandfather". */
  label: string;
  /** Full sentence, e.g. "Isaac is Abraham's son." */
  sentence: string;
  /** True when the records don't settle the exact relationship: the path
   * crossed an unknown-depth ("gap") link, or a parent isn't recorded. */
  approximate: boolean;
}

interface ParentEdge {
  parent: string;
  gap: boolean;
  /** biological | adopted | step | foster */
  relation: string;
}

/** child id → parent edges, as built by {@link buildParentMap}. */
export type ParentMap = Map<string, ParentEdge[]>;

/** How an ancestor was reached from the starting person. */
interface AncHit {
  dist: number;
  viaGap: boolean;
  /** The non-biological link types on the way, e.g. ["adopted"]. */
  kinds: string[];
  /** The person one step closer to the start; null for the start itself. */
  from: string | null;
}

function fullName(p: Individual | undefined): string {
  if (!p) return "Unknown";
  const n = [p.given_name, p.surname].filter(Boolean).join(" ").trim();
  return n || "Unknown";
}

/** N "great-" prefixes (n may be 0). */
function greats(n: number): string {
  return n <= 0 ? "" : `${Array(n).fill("great").join("-")}-`;
}

function ordinal(n: number): string {
  const names = ["zeroth", "first", "second", "third", "fourth", "fifth", "sixth", "seventh"];
  return names[n] ?? `${n}th`;
}

function removalText(n: number): string {
  if (n <= 0) return "";
  if (n === 1) return " once removed";
  if (n === 2) return " twice removed";
  if (n === 3) return " three times removed";
  return ` ${n} times removed`;
}

function ancestorTerm(gen: number, sex: string | null): string {
  const m = sex === "M";
  const f = sex === "F";
  if (gen === 1) return m ? "father" : f ? "mother" : "parent";
  const base = m ? "grandfather" : f ? "grandmother" : "grandparent";
  return greats(gen - 2) + base;
}

function descendantTerm(gen: number, sex: string | null): string {
  const m = sex === "M";
  const f = sex === "F";
  if (gen === 1) return m ? "son" : f ? "daughter" : "child";
  const base = m ? "grandson" : f ? "granddaughter" : "grandchild";
  return greats(gen - 2) + base;
}

/** B is the aunt/uncle (great- per `extra`) of A. Gendered by B's sex. */
function auntUncleTerm(extra: number, sex: string | null): string {
  const base = sex === "M" ? "uncle" : sex === "F" ? "aunt" : "aunt/uncle";
  return greats(extra) + base;
}

/** B is the niece/nephew of A; `gen` is B's distance below the shared ancestor. */
function nieceNephewTerm(gen: number, sex: string | null): string {
  const base = sex === "M" ? "nephew" : sex === "F" ? "niece" : "niece/nephew";
  if (gen === 2) return base;
  return `${greats(gen - 3)}grand-${base}`;
}

/** Build the child→parents map once and pass it to {@link describeRelationship}
 * / {@link relationshipPath} when calling them repeatedly (e.g. per row in the
 * relationship panel) — each call would otherwise rebuild it from scratch. */
export function buildParentMap(families: Family[]): ParentMap {
  const map: ParentMap = new Map();
  for (const fam of families) {
    const parents = [fam.husband_id, fam.wife_id].filter((p): p is string => !!p);
    for (const child of fam.children) {
      const edges = map.get(child.individual_id) ?? [];
      for (const parent of parents)
        edges.push({ parent, gap: fam.gap, relation: child.relation });
      map.set(child.individual_id, edges);
    }
  }
  // Birth parents first, so equally short routes go through them.
  for (const edges of map.values())
    edges.sort((a, b) => relationRank(a.relation) - relationRank(b.relation));
  return map;
}

/** Ancestors of `start` (including itself at distance 0), each by its shortest
 * route. */
function ancestors(start: string, parentMap: ParentMap, bloodOnly: boolean): Map<string, AncHit> {
  const result = new Map<string, AncHit>([
    [start, { dist: 0, viaGap: false, kinds: [], from: null }],
  ]);
  const queue: string[] = [start];
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    const here = result.get(id)!;
    for (const { parent, gap, relation } of parentMap.get(id) ?? []) {
      if (result.has(parent)) continue; // breadth-first: already by a route as short
      const birth = relation === "biological";
      if (bloodOnly && !birth) continue;
      result.set(parent, {
        dist: here.dist + 1,
        viaGap: here.viaGap || gap,
        kinds: birth || here.kinds.includes(relation) ? here.kinds : [...here.kinds, relation],
        from: id,
      });
      queue.push(parent);
    }
  }
  return result;
}

interface Connection {
  /** The nearest common ancestor. */
  id: string;
  a: Map<string, AncHit>;
  b: Map<string, AncHit>;
}

/** How A and B connect through their nearest common ancestor: by blood, unless
 * an adoptive, step or foster link connects them more closely. */
function nearestConnection(aId: string, bId: string, parentMap: ParentMap): Connection | null {
  let best: (Connection & { total: number }) | null = null;
  for (const bloodOnly of [true, false]) {
    const a = ancestors(aId, parentMap, bloodOnly);
    const b = ancestors(bId, parentMap, bloodOnly);
    for (const [id, hit] of a) {
      const other = b.get(id);
      if (!other) continue;
      const total = hit.dist + other.dist;
      if (!best || total < best.total) best = { id, a, b, total };
    }
  }
  return best;
}

const bySex = (sex: string | null, m: string, f: string, n: string) =>
  sex === "M" ? m : sex === "F" ? f : n;

/** Where a couple stands: married beats divorced beats never married, when
 * they have more than one family together. */
type Standing = "married" | "former" | "partner";
const STANDINGS: Standing[] = ["married", "former", "partner"];

function standingOf(f: Family): Standing {
  return f.unmarried ? "partner" : f.divorced_date ? "former" : "married";
}

/** Everyone a person shares a family with, and where each pair stands. */
function partnersOf(id: string, families: Family[]): Map<string, Standing> {
  const out = new Map<string, Standing>();
  for (const f of families) {
    const other = f.husband_id === id ? f.wife_id : f.wife_id === id ? f.husband_id : null;
    if (!other) continue;
    const standing = standingOf(f);
    const known = out.get(other);
    if (!known || STANDINGS.indexOf(standing) < STANDINGS.indexOf(known)) out.set(other, standing);
  }
  return out;
}

function partnerTerm(standing: Standing, sex: string | null): string {
  if (standing === "partner") return "partner";
  return (standing === "former" ? "ex-" : "") + bySex(sex, "husband", "wife", "spouse");
}

/** Parents by birth or adoption — the ones in-law terms are built on. */
function legalParentsOf(id: string, parentMap: ParentMap): string[] {
  return (parentMap.get(id) ?? [])
    .filter((e) => !e.gap && (e.relation === "biological" || e.relation === "adopted"))
    .map((e) => e.parent);
}

/** Relationship of B to A through one marriage (when there's no blood tie):
 * sibling-, parent-, and child-in-law, and step-parent/child. A marriage that
 * ended makes it "former"; a couple who never married has no in-laws, so those
 * are spelled out ("brother's partner"). */
function inLawLabel(
  aId: string,
  bId: string,
  byId: Map<string, Individual>,
  families: Family[],
  parentMap: ParentMap
): string | null {
  const sex = byId.get(bId)?.sex ?? null;
  const isParent = (p: string, c: string) => legalParentsOf(c, parentMap).includes(p);
  const areSiblings = (x: string, y: string) => {
    const px = legalParentsOf(x, parentMap);
    return x !== y && legalParentsOf(y, parentMap).some((p) => px.includes(p));
  };
  const sibling = (s: string | null) => bySex(s, "brother", "sister", "sibling");
  const parent = (s: string | null) => bySex(s, "father", "mother", "parent");
  const child = (s: string | null) => bySex(s, "son", "daughter", "child");

  const found: { standing: Standing; inLaw: string; unmarried: string }[] = [];
  // B is with a sibling/child/parent of A.
  for (const [s, standing] of partnersOf(bId, families)) {
    const theirs = byId.get(s)?.sex ?? null;
    const add = (inLaw: string, who: string) =>
      found.push({ standing, inLaw, unmarried: `${who}'s partner` });
    if (areSiblings(s, aId)) add(`${sibling(sex)}-in-law`, sibling(theirs));
    if (isParent(aId, s)) add(`${child(sex)}-in-law`, child(theirs));
    if (isParent(s, aId)) add(bySex(sex, "stepfather", "stepmother", "step-parent"), parent(theirs));
  }
  // B is a sibling/parent/child of someone A is with.
  for (const [s, standing] of partnersOf(aId, families)) {
    const add = (inLaw: string, who: string) =>
      found.push({ standing, inLaw, unmarried: `partner's ${who}` });
    if (areSiblings(s, bId)) add(`${sibling(sex)}-in-law`, sibling(sex));
    if (isParent(bId, s)) add(`${parent(sex)}-in-law`, parent(sex));
    if (isParent(s, bId)) add(bySex(sex, "stepson", "stepdaughter", "stepchild"), child(sex));
  }
  found.sort((x, y) => STANDINGS.indexOf(x.standing) - STANDINGS.indexOf(y.standing));
  const best = found[0];
  if (!best) return null;
  if (best.standing === "partner") return best.unmarried;
  return best.standing === "former" ? `former ${best.inLaw}` : best.inLaw;
}

/** `start` … up to `end`, following how each was reached. */
function pathUp(end: string, hits: Map<string, AncHit>): string[] {
  const path: string[] = [];
  for (let id: string | null = end; id !== null; id = hits.get(id)!.from) path.push(id);
  return path.reverse();
}

/** The chain of person ids connecting A and B through their nearest common
 * ancestor (A … ancestor … B), for highlighting on the chart. Empty if none. */
export function relationshipPath(
  aId: string,
  bId: string,
  families: Family[],
  parentMap: ParentMap = buildParentMap(families)
): string[] {
  if (aId === bId) return [aId];
  const best = nearestConnection(aId, bId, parentMap);
  if (!best) return [];
  const up = pathUp(best.id, best.a); // A → … → c
  const down = pathUp(best.id, best.b); // B → … → c
  return [...up, ...down.slice(0, -1).reverse()]; // A … c … B
}

const LINK_PREFIX: Record<string, { child: string; parent: string; sibling: string }> = {
  adopted: { child: "adopted ", parent: "adoptive ", sibling: "adoptive " },
  step: { child: "step", parent: "step", sibling: "step" },
  foster: { child: "foster ", parent: "foster ", sibling: "foster " },
};
const LINK_PHRASE: Record<string, string> = {
  adopted: "by adoption",
  step: "by a step relation",
  foster: "by fostering",
};

/** "half-", "" or "full or half ", judging by the birth parents recorded. Two
 * people who share one parent are only known to be HALF siblings when the
 * other parent of each is known too. */
function siblingPrefix(
  aId: string,
  bId: string,
  byId: Map<string, Individual>,
  parentMap: ParentMap
): string {
  const parents = (id: string) =>
    new Set((parentMap.get(id) ?? []).filter((e) => e.relation === "biological").map((e) => e.parent));
  const pa = parents(aId);
  const pb = parents(bId);
  if ([...pa].filter((p) => pb.has(p)).length >= 2) return "";
  const known = (ids: Set<string>) => [...ids].filter((p) => !byId.get(p)?.is_unknown).length;
  return known(pa) >= 2 && known(pb) >= 2 ? "half-" : "full or half ";
}

/** The family label of B to A (e.g. "half-sister", "adopted son"), ignoring
 * any marriage between them. Returns null when there is no common ancestor. */
function familyLabel(
  aId: string,
  bId: string,
  byId: Map<string, Individual>,
  parentMap: ParentMap
): { label: string; approximate: boolean } | null {
  const best = nearestConnection(aId, bId, parentMap);
  if (!best) return null;
  const hitA = best.a.get(best.id)!;
  const hitB = best.b.get(best.id)!;
  const { dist: dA } = hitA;
  const { dist: dB } = hitB;
  const viaGap = hitA.viaGap || hitB.viaGap;
  const kinds = [...new Set([...hitA.kinds, ...hitB.kinds])];
  const sex = byId.get(bId)?.sex ?? null;

  if (viaGap) {
    if (dA === 0) return { label: "descendant (generations unknown)", approximate: true };
    if (dB === 0) return { label: "ancestor (generations unknown)", approximate: true };
    return { label: "relative (exact relationship unknown)", approximate: true };
  }

  const link = kinds.length === 1 ? LINK_PREFIX[kinds[0]] : undefined;
  if (dA === 0 && dB === 1 && link)
    return { label: link.child + descendantTerm(1, sex), approximate: false };
  if (dB === 0 && dA === 1 && link)
    return {
      label: kinds[0] === "step" && !sex ? "step-parent" : link.parent + ancestorTerm(1, sex),
      approximate: false,
    };
  if (dA === 1 && dB === 1 && link)
    return {
      label: link.sibling + bySex(sex, "brother", "sister", "sibling"),
      approximate: false,
    };
  if (dA === 1 && dB === 1 && kinds.length === 0) {
    const prefix = siblingPrefix(aId, bId, byId, parentMap);
    return {
      label: prefix + bySex(sex, "brother", "sister", "sibling"),
      approximate: prefix.startsWith("full or half"),
    };
  }

  let label: string;
  if (dA === 0) label = descendantTerm(dB, sex);
  else if (dB === 0) label = ancestorTerm(dA, sex);
  else if (dA === 1 && dB === 1) label = bySex(sex, "brother", "sister", "sibling");
  else if (dB === 1) label = auntUncleTerm(dA - 2, sex);
  else if (dA === 1) label = nieceNephewTerm(dB, sex);
  else label = `${ordinal(Math.min(dA, dB) - 1)} cousin${removalText(Math.abs(dA - dB))}`;
  if (kinds.length) label += ` (${kinds.map((k) => LINK_PHRASE[k] ?? k).join(" and ")})`;
  return { label, approximate: false };
}

/**
 * Describe how person B relates to person A (e.g. "B is A's grandfather").
 * Reports a couple AND any family tie (e.g. "wife — also his half-sister"),
 * since a couple can be related in more than one way. Unknown-depth ("gap")
 * links make the result approximate.
 */
export function describeRelationship(
  aId: string,
  bId: string,
  byId: Map<string, Individual>,
  families: Family[],
  parentMap: ParentMap = buildParentMap(families)
): RelationshipResult {
  const A = byId.get(aId);
  const B = byId.get(bId);
  const nameA = fullName(A);
  const nameB = fullName(B);

  if (aId === bId) {
    return { label: "same person", sentence: `${nameA} is the same person.`, approximate: false };
  }

  const blood = familyLabel(aId, bId, byId, parentMap);
  const standing = partnersOf(aId, families).get(bId);

  if (standing) {
    const term = partnerTerm(standing, B?.sex ?? null);
    const poss = A?.sex === "M" ? "his" : A?.sex === "F" ? "her" : "their";
    const extra = blood ? ` (also ${poss} ${blood.label})` : "";
    return {
      label: blood ? `${term} & ${blood.label}` : term,
      sentence: `${nameB} is ${nameA}'s ${term}${extra}.`,
      approximate: blood?.approximate ?? false,
    };
  }

  if (!blood) {
    const inLaw = inLawLabel(aId, bId, byId, families, parentMap);
    if (inLaw) {
      return { label: inLaw, sentence: `${nameB} is ${nameA}'s ${inLaw}.`, approximate: false };
    }
    return {
      label: "no relationship",
      sentence: `No relationship found between ${nameA} and ${nameB} in this tree.`,
      approximate: false,
    };
  }

  if (blood.label.startsWith("full or half")) {
    return {
      label: blood.label,
      sentence: `${nameB} is ${nameA}'s ${blood.label} — they share a parent, but the other isn't recorded for both.`,
      approximate: true,
    };
  }

  if (blood.approximate) {
    const detail =
      blood.label.startsWith("descendant")
        ? `${nameB} is a descendant of ${nameA}, but the number of generations is unknown.`
        : blood.label.startsWith("ancestor")
          ? `${nameB} is an ancestor of ${nameA}, but the number of generations is unknown.`
          : `${nameA} and ${nameB} are related, but an incomplete lineage means the exact relationship is unknown.`;
    return { label: blood.label, sentence: detail, approximate: true };
  }

  return { label: blood.label, sentence: `${nameB} is ${nameA}'s ${blood.label}.`, approximate: false };
}
