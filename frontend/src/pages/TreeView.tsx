import { ChangeEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, ApiError, isFinal } from "../api/client";
import DescendantPyramid, {
  type MagnifyMode,
} from "../components/visualizations/DescendantPyramid";
import AncestorChart from "../components/visualizations/AncestorChart";
import Modal from "../components/ui/Modal";
import ThemeToggle from "../components/ui/ThemeToggle";
import { useTheme } from "../store/theme";
import { usePhotoCache } from "../hooks/usePhotos";
import { buildParentMap, describeRelationship, relationshipPath } from "../utils/relationship";
import { findWarnings } from "../utils/warnings";
import { exportChartPng } from "../utils/exportImage";
import { findDuplicates, personSummary } from "../utils/duplicates";
import { primaryParentFamilies, relationRank } from "../utils/families";
import { yearOf } from "../utils/gedcomDate";
import PersonForm, { PersonFields, fieldsToPayload } from "../components/PersonForm";
import MergeDialog from "../components/tree/MergeDialog";
import SourcesSection from "../components/tree/SourcesSection";
import StatsPanel from "../components/tree/StatsPanel";
import type {
  AncestorNode,
  ChildRef,
  Family,
  FamilyPair,
  ImportSummary,
  Individual,
  RelativeCreate,
  TreeNode,
} from "../types";
import { displayName } from "../types";
import {
  effectiveOrientation,
  setTreeOverride,
  type Orientation,
} from "../utils/orientation";

type ModalKind =
  | "add"
  | "edit"
  | "addSpouse"
  | "addChild"
  | "addParent"
  | "addDescendant"
  | "editFamily"
  | "stats"
  | "relate"
  | "warnings"
  | "duplicates"
  | null;

interface FamilyForm {
  married: boolean;
  married_date: string;
  married_place: string;
  divorced_date: string;
}
/** `run` reverses a change. It resolves to anything that could not be put back. */
interface UndoEntry {
  label: string;
  run: () => Promise<string[]>;
}

/** A loaded chart. `of` is the tree and person it shows; `version` is the
 * reload it was fetched in. */
interface Loaded<T> {
  of: string;
  version: number;
  root: T;
}
interface Charts {
  descendants: Loaded<TreeNode> | null;
  ancestors: Loaded<AncestorNode> | null;
}
const NO_CHARTS: Charts = { descendants: null, ancestors: null };

/** Best-effort birth year from a free-text date. Delegates to the shared
 * BC-aware parser — the old local version grabbed the FIRST digit run, which
 * for exact dates like "12 MAR 1880" returned the day (12), so "Sort by birth
 * date" persisted a wrong birth_order. Returns null when no year is present
 * (those children sort last when ordering by birth). */
const birthYear = yearOf;

/** Returns a callback whose IDENTITY never changes but which always invokes the
 * latest `fn`. Handlers passed to the chart components must be stable — they sit
 * in the chart effect's dependency array, and an unstable identity would tear
 * down and redraw the whole SVG (1,900+ nodes) on every unrelated re-render
 * (e.g. each keystroke in the search box). */
function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

export default function TreeViewPage() {
  const { treeId } = useParams<{ treeId: string }>();
  const [individuals, setIndividuals] = useState<Individual[]>([]);
  const [families, setFamilies] = useState<Family[]>([]);
  const [rootId, setRootId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Each chart is stored WITH what it was loaded for, so "is this the one that
  // was asked for?" can't be answered from a record that has drifted from it.
  const [charts, setCharts] = useState<Charts>(NO_CHARTS);
  const [chartError, setChartError] = useState<string | null>(null);
  const [chartAttempt, setChartAttempt] = useState(0);
  const [viewMode, setViewMode] = useState<"descendants" | "ancestors">("descendants");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // What the last undo could not put back.
  const [undoGaps, setUndoGaps] = useState<string[]>([]);
  // This user's access to the tree: "owner" | "editor" | "viewer". A "viewer"
  // (read-only collaborator) sees the tree but every editing control is hidden.
  // Defaults to "viewer" (fail closed) until getTree reports the real role —
  // defaulting to "owner" briefly offered edit controls on shared trees.
  const [treeRole, setTreeRole] = useState<string>("viewer");
  const [ownerUsername, setOwnerUsername] = useState<string | null>(null);
  const [treeName, setTreeName] = useState<string>("");
  const canEdit = treeRole !== "viewer";
  const [importing, setImporting] = useState(false);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [showConverging, setShowConverging] = useState(true);
  const [magnify, setMagnify] = useState<MagnifyMode>("loupe");
  const [orientation, setOrientation] = useState<Orientation>(() =>
    treeId ? effectiveOrientation(treeId) : "vertical"
  );
  const theme = useTheme((s) => s.theme);
  // Re-read the effective orientation when switching trees.
  useEffect(() => {
    if (treeId) setOrientation(effectiveOrientation(treeId));
  }, [treeId]);
  // Flip THIS tree's orientation (persists as a per-tree override of the global default).
  const toggleOrientation = () => {
    if (!treeId) return;
    const next: Orientation = orientation === "vertical" ? "horizontal" : "vertical";
    setTreeOverride(treeId, next);
    setOrientation(next);
  };
  // Relationship calculator: the people being compared (first is the reference).
  const [relateIds, setRelateIds] = useState<string[]>([]);
  // Person search.
  const [search, setSearch] = useState("");
  // Relationship path highlighted on the chart (person ids), or null.
  const [highlightIds, setHighlightIds] = useState<Set<string> | null>(null);
  // Pairs the user confirmed are NOT duplicates (sorted-id keys "a|b").
  const [dismissedPairs, setDismissedPairs] = useState<Set<string>>(new Set());
  // Data-integrity warnings the user reviewed and dismissed (stable keys).
  const [dismissedWarningKeys, setDismissedWarningKeys] = useState<Set<string>>(new Set());
  // Married-in spouses whose family-of-origin has been expanded above them in the
  // chart, keyed by person id → the (pruned) descendant tree of their topmost
  // ancestor, so the upward graft shows parents, grandparents AND siblings.
  const [expandedFamily, setExpandedFamily] = useState<Record<string, TreeNode>>({});
  // Add-spouse modal: create a new person, or link one already in the tree.
  const [spouseMode, setSpouseMode] = useState<"new" | "existing">("new");
  const [linkSpouseId, setLinkSpouseId] = useState<string>("");
  // Whether the new pairing is a marriage (vs. known co-parents who never married).
  const [spouseMarried, setSpouseMarried] = useState(true);
  // Family editor: the family being edited and its form fields.
  const [editFamilyId, setEditFamilyId] = useState<string | null>(null);
  const [famForm, setFamForm] = useState<FamilyForm>({
    married: true,
    married_date: "",
    married_place: "",
    divorced_date: "",
  });

  const [modal, setModal] = useState<ModalKind>(null);
  // The merge being reviewed.
  const [merge, setMerge] = useState<{ survivorId: string; duplicateId: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [childFamilyChoice, setChildFamilyChoice] = useState<string>("new");
  const [childRelation, setChildRelation] = useState<string>("biological");
  // Undo stack — each entry knows how to reverse the change that pushed it.
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);

  /**
   * Make one change: hold the buttons, reload, then offer to undo it. Resolves
   * to false, with the reason on screen, if it didn't happen.
   */
  async function save<T>(
    failure: string,
    change: (treeId: string) => Promise<T>,
    undo?: (result: T) => UndoEntry
  ): Promise<{ result: T } | false> {
    if (!treeId) return false;
    const tid = treeId;
    setBusy(true);
    setError(null);
    setUndoGaps([]);
    try {
      const result = await change(tid);
      if (treeIdRef.current !== tid) return false; // moved on to another tree
      await reload();
      if (undo) {
        const entry = undo(result);
        setUndoStack((s) => [...s.slice(-19), entry]);
      }
      return { result };
    } catch (err) {
      if (treeIdRef.current !== tid) return false;
      // Refused because the tree has moved on: show how it stands now.
      if (err instanceof ApiError && err.status === 409) await reload();
      setError(err instanceof Error ? err.message : failure);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleUndo() {
    const entry = undoStack[undoStack.length - 1];
    if (!entry || !treeId) return;
    const tid = treeId;
    setBusy(true);
    setError(null);
    setUndoGaps([]);
    const drop = () => setUndoStack((s) => s.filter((e) => e !== entry));
    try {
      const gaps = await entry.run();
      if (treeIdRef.current !== tid) return;
      drop();
      setUndoGaps(gaps);
      await reload();
    } catch (err) {
      if (treeIdRef.current !== tid) return;
      // Keep the entry if trying again could work (the connection dropped);
      // let go of it if the server said no, so it can't block the ones below.
      if (isFinal(err)) {
        drop();
        await reload();
      }
      setError(err instanceof Error ? `Undo failed: ${err.message}` : "Undo failed");
    } finally {
      setBusy(false);
    }
  }

  // Click a person → focus that branch (re-root) and open their panel.
  function handleSelect(id: string) {
    setSelectedId(id);
    setRootId(id);
  }

  function showWholeTree() {
    if (individuals.length > 0) setRootId(defaultRoot(individuals, families));
    setSelectedId(null);
  }

  function handleExportImage() {
    const svg = document.querySelector("main svg") as SVGSVGElement | null;
    if (!svg) return;
    const bg = theme === "dark" ? "#0b1220" : "#ffffff";
    exportChartPng(svg, `family-tree-${viewMode}.png`, bg).catch((err) =>
      setError(err instanceof Error ? err.message : "Image export failed")
    );
  }

  // Download the GEDCOM through the API client (which attaches the Bearer
  // token). A plain <a href> navigation sends no Authorization header, so the
  // endpoint 401s — the old link was broken.
  async function handleExportGedcom() {
    if (!treeId) return;
    setError(null);
    try {
      const text = await api.exportGedcom(treeId);
      const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${(treeName || "family-tree").replace(/[^\w.-]+/g, "_")}.ged`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "GEDCOM export failed");
    }
  }

  async function handleMerge(combine: FamilyPair[]) {
    if (!merge) return;
    const { survivorId, duplicateId } = merge;
    await save("Failed to merge", async (tid) => {
      await api.mergeIndividual(tid, survivorId, duplicateId, combine);
      // Before the reload, which would drop a root that no longer exists.
      setRootId((r) => (r === duplicateId ? survivorId : r));
      setSelectedId((s) => (s === duplicateId ? survivorId : s));
    });
    setMerge(null); // back to the list of duplicates
  }

  // Guards a slow response from a previous tree landing after a URL switch.
  const treeIdRef = useRef(treeId);
  treeIdRef.current = treeId;
  // Chart payloads carry no photos (a large chart with thumbnails on every
  // card was ~20x the size without). They're fetched in one batch per chart
  // and attached to the nodes; cached per tree, so re-rooting only asks for
  // ids not seen yet.
  const photos = usePhotoCache(treeId ?? "", api.photos);

  async function loadData(initial = false) {
    if (!treeId) return;
    const tid = treeId;
    // Only block the UI (and unmount the chart) on the FIRST load of a tree.
    // Reloads after edits refresh state in place, so the chart keeps its
    // pan/zoom instead of flashing "Loading…" and redrawing from scratch.
    if (initial) setLoading(true);
    try {
      const [inds, fams] = await Promise.all([
        api.listIndividuals(tid),
        api.listFamilies(tid),
      ]);
      if (treeIdRef.current !== tid) return; // stale response for another tree
      photos.sync(inds); // before the charts ask for photos again
      setIndividuals(inds);
      setFamilies(fams);
      // Deleted, by this user (an undone "add" included) or another.
      setSelectedId((s) => (inds.some((i) => i.id === s) ? s : null));
    } catch (err) {
      if (treeIdRef.current === tid)
        setError(err instanceof Error ? err.message : "Failed to load tree data");
    } finally {
      if (initial && treeIdRef.current === tid) setLoading(false);
    }
  }

  useEffect(() => {
    // Tree switched: reset per-tree state BEFORE fetching so nothing from the
    // previous tree (selection, undo entries, banners) leaks into this one.
    setSelectedId(null);
    setRootId(null);
    setUndoStack([]);
    setUndoGaps([]);
    setMerge(null);
    setModal(null);
    setCharts(NO_CHARTS);
    setError(null);
    setSummary(null);
    setIndividuals([]);
    setFamilies([]);
    // Reset the role to "viewer" (fail closed) and clear the previous tree's
    // name/owner — otherwise a shared tree shows the LAST tree's edit controls
    // until (or forever if) getTree resolves.
    setTreeRole("viewer");
    setOwnerUsername(null);
    setTreeName("");
    void loadData(true);
    // Tree metadata (name/role/owner) changes only on switch, not on edits.
    if (treeId) {
      const tid = treeId;
      api
        .getTree(tid)
        .then((tree) => {
          if (treeIdRef.current !== tid) return;
          setTreeRole(tree.role);
          setOwnerUsername(tree.owner_username);
          setTreeName(tree.name);
        })
        .catch((err) => {
          if (treeIdRef.current === tid)
            setError(err instanceof Error ? err.message : "Failed to load tree details");
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [treeId]);

  // Keep rootId valid as data changes; default to the top ancestor (the whole
  // tree) rather than the first alphabetical name.
  useEffect(() => {
    if (individuals.length === 0) {
      if (rootId !== null) setRootId(null);
      return;
    }
    if (!rootId || !individuals.some((i) => i.id === rootId)) {
      setRootId(defaultRoot(individuals, families));
    }
  }, [individuals, families, rootId]);

  // Everyone's parents, for "up a level" and for expanding a spouse's ancestry.
  const parentFamilies = useMemo(() => primaryParentFamilies(families), [families]);
  const parentOf = (personId: string): string | null => {
    const family = parentFamilies.get(personId);
    return family?.husband_id ?? family?.wife_id ?? null;
  };
  const rootParentId = rootId ? parentOf(rootId) : null;

  // The chart to show is the one loaded for this tree and person. After an edit
  // it stays up while its replacement loads, so pan and zoom survive.
  const wanted = `${treeId}:${rootId}`;
  const descendantChart = charts.descendants?.of === wanted ? charts.descendants.root : null;
  const ancestorChart = charts.ancestors?.of === wanted ? charts.ancestors.root : null;
  const fresh = charts[viewMode]?.of === wanted && charts[viewMode]?.version === reloadKey;

  useEffect(() => {
    if (!treeId || !rootId || fresh) return;
    let cancelled = false;
    setChartError(null);
    // Cached photos attach before the chart goes into state; any the batch
    // fetch adds afterwards re-render it via a shallow clone of the same root
    // object — same root id, so the chart keeps its pan/zoom instead of
    // refitting. The clone only lands while that exact object is in state.
    const request =
      viewMode === "ancestors"
        ? api.ancestors(treeId, rootId).then((root) => {
            if (cancelled) return;
            const loaded = { of: wanted, version: reloadKey, root };
            const pending = photos.load(root);
            setCharts((c) => ({ ...c, ancestors: loaded }));
            void pending.then((added) => {
              if (added)
                setCharts((c) =>
                  c.ancestors === loaded
                    ? { ...c, ancestors: { ...loaded, root: { ...root } } }
                    : c
                );
            });
          })
        : api.descendants(treeId, rootId).then((root) => {
            if (cancelled) return;
            const loaded = { of: wanted, version: reloadKey, root };
            const pending = photos.load(root);
            setCharts((c) => ({ ...c, descendants: loaded }));
            void pending.then((added) => {
              if (added)
                setCharts((c) =>
                  c.descendants === loaded
                    ? { ...c, descendants: { ...loaded, root: { ...root } } }
                    : c
                );
            });
          });
    request.catch((err) => {
      if (!cancelled) setChartError(err instanceof Error ? err.message : "Failed to load chart");
    });
    return () => {
      cancelled = true;
    };
  }, [treeId, rootId, reloadKey, viewMode, wanted, fresh, photos, chartAttempt]);

  async function reload() {
    await loadData();
    setReloadKey((k) => k + 1);
    // Expanded spouse-ancestry grafts were fetched before the edit — refetch
    // rather than keep showing pre-edit data (they reload lazily on toggle).
    setExpandedFamily({});
  }

  const personById = useMemo(
    () => new Map(individuals.map((i) => [i.id, i])),
    [individuals]
  );
  // The individuals LIST omits photo thumbnails and notes (payload size); fetch
  // the selected person's detail lazily so the panel and edit form get both.
  const [selectedDetail, setSelectedDetail] = useState<Individual | null>(null);
  useEffect(() => {
    if (!treeId || !selectedId) {
      setSelectedDetail(null);
      return;
    }
    let cancelled = false;
    api
      .getIndividual(treeId, selectedId)
      .then((d) => !cancelled && setSelectedDetail(d))
      .catch(
        (err) =>
          !cancelled &&
          setError(err instanceof Error ? err.message : "Failed to load person details")
      );
    return () => {
      cancelled = true;
    };
  }, [treeId, selectedId, reloadKey]);

  const selectedBase = selectedId ? personById.get(selectedId) ?? null : null;
  const selected =
    selectedBase && selectedDetail && selectedDetail.id === selectedBase.id
      ? { ...selectedBase, photo_url: selectedDetail.photo_url, notes: selectedDetail.notes }
      : selectedBase;
  // TRUE once the selected person's photo and notes are actually known (the
  // list item alone has neither — the keys are absent, not null).
  const selectedDetailLoaded = !!selected && selectedDetail?.id === selected.id;

  // Open the edit form only once the detail is in hand: a form seeded from the
  // bare list item would show blank notes/photo and, on save, write those
  // blanks over the values it never received.
  async function openEdit() {
    if (!treeId || !selectedId) return;
    if (!selectedDetailLoaded) {
      setBusy(true);
      try {
        setSelectedDetail(await api.getIndividual(treeId, selectedId));
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load person details");
        return;
      } finally {
        setBusy(false);
      }
    }
    setModal("edit");
  }

  // Families in which a given person is a spouse, with the co-parent resolved.
  function spouseFamiliesOf(personId: string) {
    return families
      .filter((f) => f.husband_id === personId || f.wife_id === personId)
      .map((f) => {
        const coParentId = f.husband_id === personId ? f.wife_id : f.husband_id;
        const coParent = coParentId ? personById.get(coParentId) ?? null : null;
        return { family: f, coParent };
      });
  }

  // The person's parents across the families they're a child of, birth parents
  // first, each with how they are one ("ancestor": generations unknown).
  function parentsOf(personId: string): { person: Individual; relation: string }[] {
    const out = new Map<string, { person: Individual; relation: string }>();
    const links = families
      .flatMap((family) =>
        family.children
          .filter((c) => c.individual_id === personId)
          .map((c) => ({ family, relation: family.gap ? "ancestor" : c.relation }))
      )
      .sort((a, b) => relationRank(a.relation) - relationRank(b.relation));
    for (const { family, relation } of links) {
      for (const pid of [family.husband_id, family.wife_id]) {
        const person = pid ? personById.get(pid) : undefined;
        if (person && !out.has(person.id)) out.set(person.id, { person, relation });
      }
    }
    return [...out.values()];
  }

  // The person's children (resolved, ordered by birth order then family).
  function childrenOf(personId: string): Individual[] {
    const out: Individual[] = [];
    const seen = new Set<string>();
    for (const f of families) {
      if (f.husband_id !== personId && f.wife_id !== personId) continue;
      const kids = [...f.children].sort(
        (a, b) => (a.birth_order ?? Infinity) - (b.birth_order ?? Infinity)
      );
      for (const c of kids) {
        if (seen.has(c.individual_id)) continue;
        const p = personById.get(c.individual_id);
        if (p) {
          seen.add(c.individual_id);
          out.push(p);
        }
      }
    }
    return out;
  }

  // ----- Mutations --------------------------------------------------------
  async function handleCreatePerson(fields: PersonFields) {
    const done = await save(
      "Failed to add person",
      (tid) => api.createIndividual(tid, fieldsToPayload(fields)),
      (person) => undoByDeleting(`Add ${displayName(person)}`, person.id)
    );
    if (!done) return;
    setModal(null);
    setRootId((r) => r ?? done.result.id);
    setSelectedId(done.result.id);
  }

  /** Undo for "add": delete the person. The server also removes a family left
   * with nobody to link. */
  function undoByDeleting(label: string, personId: string): UndoEntry {
    const tid = treeId!;
    return {
      label,
      run: async () => {
        await api.deleteIndividual(tid, personId);
        return [];
      },
    };
  }

  /** Undo for "delete": the server kept what it removed. */
  function undoByRestoring(label: string, undoId: string): UndoEntry {
    const tid = treeId!;
    return { label, run: async () => (await api.restore(tid, undoId)).skipped };
  }

  async function handleEditPerson(fields: PersonFields) {
    if (!selected) return;
    const before = selected;
    // Send only what was changed: the rest of the form may be out of date by
    // now, and writing it back would revert someone else's edit. Undo likewise.
    const after = fieldsToPayload(fields);
    const keys = (Object.keys(after) as (keyof Individual)[]).filter(
      (k) => (after[k] ?? null) !== (before[k] ?? null)
    );
    if (keys.length === 0) {
      setModal(null);
      return;
    }
    const pick = (from: Partial<Individual>): Partial<Individual> =>
      Object.fromEntries(keys.map((k) => [k, from[k] ?? null]));
    const done = await save(
      "Failed to save changes",
      (tid) => api.updateIndividual(tid, before.id, pick(after)),
      () => ({
        label: `Edit ${displayName(before)}`,
        run: async () => {
          await api.updateIndividual(before.tree_id, before.id, pick(before));
          return [];
        },
      })
    );
    if (done) setModal(null);
  }

  async function handleDeletePerson() {
    if (!selected) return;
    const person = selected;
    if (!confirm(`Delete ${displayName(person)}? This also removes their family links.`)) return;
    await save(
      "Failed to delete",
      (tid) => api.deleteIndividual(tid, person.id),
      ({ undo_id }) => undoByRestoring(`Delete ${displayName(person)}`, undo_id)
    );
  }

  /** Create a person already attached to the selected one, as one step. */
  async function addRelative(
    body: Omit<RelativeCreate, "person">,
    fields: PersonFields
  ): Promise<{ result: { person: Individual } } | false> {
    if (!selected) return false;
    const anchorId = selected.id;
    const done = await save(
      `Failed to add ${body.relationship}`,
      (tid) => api.addRelative(tid, anchorId, { ...body, person: fieldsToPayload(fields) }),
      ({ person }) =>
        undoByDeleting(`Add ${body.relationship} ${displayName(person)}`, person.id)
    );
    if (done) setModal(null);
    return done;
  }

  const handleAddSpouse = (fields: PersonFields) =>
    addRelative({ relationship: "spouse", unmarried: !spouseMarried }, fields);

  // Marry the selected person to someone ALREADY in the tree (e.g. a relative who
  // is also a spouse). Creates only the marriage family — neither person is new,
  // so undoing just removes that family.
  async function handleLinkExistingSpouse() {
    if (!selected || !linkSpouseId) return;
    const other = personById.get(linkSpouseId);
    if (!other) return;
    const done = await save(
      "Failed to link spouse",
      (tid) =>
        api.createFamily(tid, {
          ...assignSpouseSlots(selected, other),
          unmarried: !spouseMarried,
          children: [],
        }),
      (fam) => ({
        label: `Marry ${displayName(selected)} & ${displayName(other)}`,
        run: async () => {
          await api.deleteFamily(fam.tree_id, fam.id);
          return [];
        },
      })
    );
    if (done) setModal(null);
  }

  function openAddSpouse() {
    setSpouseMode("new");
    setLinkSpouseId("");
    setSpouseMarried(true);
    setModal("addSpouse");
  }

  const handleAddChild = (fields: PersonFields) =>
    addRelative(
      {
        relationship: "child",
        relation: childRelation,
        ...(childFamilyChoice === "new" ? {} : { family_id: childFamilyChoice }),
      },
      fields
    );

  // Add an older-generation person ABOVE the selected one (e.g. when research
  // turns up an earlier ancestor), and re-root the view on them so they sit at
  // the top.
  async function handleAddParent(fields: PersonFields) {
    const done = await addRelative({ relationship: "parent" }, fields);
    if (!done) return;
    setRootId(done.result.person.id);
    setSelectedId(done.result.person.id);
  }

  // Add a known descendant of unknown depth: a person known to descend from the
  // selected one, but with the intervening generations unknown (rendered dotted).
  const handleAddDescendant = (fields: PersonFields) =>
    addRelative({ relationship: "descendant" }, fields);

  function openRelate() {
    // Seed with the selected person (if any) plus an empty slot to compare.
    setRelateIds([selected?.id ?? "", ""]);
    setModal("relate");
  }

  // Highlight the relationship path between two people on the chart.
  function showPath(aId: string, bId: string) {
    const path = relationshipPath(aId, bId, families);
    if (path.length > 1) {
      setHighlightIds(new Set(path));
      setModal(null);
    } else {
      setError("No connecting path to highlight between those two people.");
    }
  }

  // The person's marriages, ordered by marriage_order (1st, 2nd, …).
  function orderedMarriages(personId: string) {
    return spouseFamiliesOf(personId).sort(
      (a, b) =>
        (a.family.marriage_order ?? Infinity) - (b.family.marriage_order ?? Infinity) ||
        a.family.id.localeCompare(b.family.id)
    );
  }

  // Move a marriage up/down in order.
  async function moveMarriage(personId: string, familyId: string, dir: -1 | 1) {
    const before = orderedMarriages(personId).map((m) => m.family.id);
    const idx = before.indexOf(familyId);
    const swap = idx + dir;
    if (idx < 0 || swap < 0 || swap >= before.length) return;
    const after = [...before];
    [after[idx], after[swap]] = [after[swap], after[idx]];
    const tid = treeId!;
    await save(
      "Failed to reorder marriages",
      () => api.setMarriageOrder(tid, personId, after),
      () => ({
        label: "Reorder marriages",
        run: async () => {
          await api.setMarriageOrder(tid, personId, before);
          return [];
        },
      })
    );
  }

  // ----- Family / marriage editing ----------------------------------------
  function openEditFamily(family: Family) {
    setEditFamilyId(family.id);
    setFamForm({
      married: !family.unmarried,
      married_date: family.married_date ?? "",
      married_place: family.married_place ?? "",
      divorced_date: family.divorced_date ?? "",
    });
    setModal("editFamily");
  }

  const blankToNull = (s: string) => (s.trim() === "" ? null : s.trim());

  async function handleSaveFamily() {
    const fam = families.find((f) => f.id === editFamilyId);
    if (!fam) return;
    const before = {
      unmarried: fam.unmarried,
      married_date: fam.married_date,
      married_place: fam.married_place,
      divorced_date: fam.divorced_date,
    };
    const done = await save(
      "Failed to save marriage",
      (tid) =>
        api.updateFamily(tid, fam.id, {
          unmarried: !famForm.married,
          married_date: blankToNull(famForm.married_date),
          married_place: blankToNull(famForm.married_place),
          divorced_date: blankToNull(famForm.divorced_date),
        }),
      () => ({
        label: "Edit marriage",
        run: async () => {
          await api.updateFamily(fam.tree_id, fam.id, before);
          return [];
        },
      })
    );
    if (done) setModal(null);
  }

  // Remove a partnership. With children, keep them under the OTHER partner (just
  // drop this person from the couple); childless, delete the family outright.
  async function handleRemoveMarriage(family: Family, coParentId: string | null) {
    if (!selected) return;
    const label = coParentId
      ? `the marriage of ${displayName(selected)} & ${displayName(personById.get(coParentId))}`
      : "this marriage";
    const hasKids = family.children.length > 0;
    const msg = hasKids
      ? `Remove ${label}? Their ${family.children.length} child(ren) will stay with ${displayName(selected)}.`
      : `Remove ${label}?`;
    if (!confirm(msg)) return;
    if (!hasKids) {
      const deleted = await save(
        "Failed to remove marriage",
        (tid) => api.deleteFamily(tid, family.id),
        ({ undo_id }) => undoByRestoring("Remove marriage", undo_id)
      );
      if (deleted) setModal(null);
      return;
    }
    const setSlot = (from: string | null, to: string | null) =>
      api.updateFamily(
        family.tree_id,
        family.id,
        family.husband_id === coParentId
          ? { husband_id: to, expected: { husband_id: from } }
          : { wife_id: to, expected: { wife_id: from } }
      );
    const done = await save(
      "Failed to remove marriage",
      () => setSlot(coParentId, null),
      () => ({
        label: "Remove marriage",
        run: async () => {
          await setSlot(null, coParentId);
          return [];
        },
      })
    );
    if (done) setModal(null);
  }

  /** Replace a family's list of children, provided it is still the list on
   * screen (the server refuses otherwise). */
  async function saveChildren(
    family: Family,
    children: ChildRef[],
    label: string,
    failure: string
  ) {
    const before = family.children.map(childRef);
    const replace = (from: ChildRef[], to: ChildRef[]) =>
      api.updateFamily(family.tree_id, family.id, { children: to, expected: { children: from } });
    await save(
      failure,
      () => replace(before, children),
      () => ({
        label,
        run: async () => {
          await replace(children, before);
          return [];
        },
      })
    );
  }

  const numbered = (children: ChildRef[]): ChildRef[] =>
    children.map((c, i) => ({ ...childRef(c), birth_order: i + 1 }));

  // Reorder a child within its family (renumbers birth_order).
  async function moveChild(family: Family, childId: string, dir: -1 | 1) {
    const list = [...family.children].sort(
      (a, b) => (a.birth_order ?? Infinity) - (b.birth_order ?? Infinity)
    );
    const idx = list.findIndex((c) => c.individual_id === childId);
    const swap = idx + dir;
    if (idx < 0 || swap < 0 || swap >= list.length) return;
    [list[idx], list[swap]] = [list[swap], list[idx]];
    await saveChildren(family, numbered(list), "Reorder children", "Failed to reorder children");
  }

  // Order a family's children oldest-first by birth date. Children with no
  // parseable birth year keep their current relative order and sort to the end.
  async function sortChildrenByBirth(family: Family) {
    const current = [...family.children].sort(
      (a, b) => (a.birth_order ?? Infinity) - (b.birth_order ?? Infinity)
    );
    const withPos = current.map((c, i) => ({
      c,
      pos: i,
      year: birthYear(personById.get(c.individual_id)?.birth_date ?? null),
    }));
    withPos.sort((a, b) => {
      if (a.year === null && b.year === null) return a.pos - b.pos;
      if (a.year === null) return 1;
      if (b.year === null) return -1;
      return a.year - b.year; // oldest (earliest / most-negative BC) first
    });
    await saveChildren(
      family,
      numbered(withPos.map((w) => w.c)),
      "Sort children",
      "Failed to sort children"
    );
  }

  // Detach a child from a family (removes the parent link; the person stays).
  async function detachChild(family: Family, childId: string) {
    const name = displayName(personById.get(childId));
    if (!confirm(`Remove ${name} as a child of this family? The person is kept.`)) return;
    await saveChildren(
      family,
      family.children.map(childRef).filter((c) => c.individual_id !== childId),
      `Detach ${name}`,
      "Failed to detach child"
    );
  }

  // Change a child's relationship type (biological/adopted/step/foster) in a family.
  async function setChildRelationship(family: Family, childId: string, relation: string) {
    await saveChildren(
      family,
      family.children.map((c) =>
        c.individual_id === childId ? { ...childRef(c), relation } : childRef(c)
      ),
      "Change relationship",
      "Failed to update child relationship"
    );
  }

  async function handleImport(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !treeId) return;
    setImporting(true);
    setError(null);
    setSummary(null);
    try {
      const result = await api.importGedcom(treeId, file).catch((err) => {
        const repeated =
          err instanceof ApiError && err.status === 409 && err.message.includes("already imported");
        if (!repeated) throw err;
        const again = confirm(
          "This exact file was already imported into this tree. Importing it again would " +
            "duplicate every person in it. Import it anyway?"
        );
        return again ? api.importGedcom(treeId, file, true) : null;
      });
      if (!result) return; // a repeat, and they chose not to
      setSummary(result);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import failed");
    } finally {
      setImporting(false);
      e.target.value = "";
    }
  }

  const sortedIndividuals = useMemo(
    () => [...individuals].sort((a, b) => displayName(a).localeCompare(displayName(b))),
    [individuals]
  );

  // People who have at least one parent recorded — used to offer "expand
  // ancestry" on a married-in spouse box.
  const peopleWithParents = useMemo(() => new Set(parentFamilies.keys()), [parentFamilies]);

  // Drop any expanded spouse-ancestry when switching trees.
  useEffect(() => {
    setExpandedFamily({});
  }, [treeId]);

  // Walk up from a person via their parents (preferring the father) to the
  // topmost ancestor, returning the path [person, parent, …, topmost].
  function ancestorPathTo(personId: string): string[] {
    const path = [personId];
    const seen = new Set(path);
    let cur = personId;
    for (;;) {
      const parent = parentOf(cur);
      if (!parent || seen.has(parent)) break;
      path.push(parent);
      seen.add(parent);
      cur = parent;
    }
    return path;
  }

  // Toggle the family-of-origin expansion above a married-in spouse. On expand
  // we fetch the descendant tree of their topmost ancestor and prune it to the
  // direct line + each ancestor's other children (siblings/aunts/uncles), cutting
  // the spouse's OWN descendants (already shown in the main tree).
  async function handleToggleAncestry(spouseId: string) {
    if (!treeId) return;
    const tid = treeId;
    if (expandedFamily[spouseId]) {
      setExpandedFamily((m) => {
        const next = { ...m };
        delete next[spouseId];
        return next;
      });
      return;
    }
    const path = ancestorPathTo(spouseId);
    if (path.length < 2) return;
    const onPath = new Set(path);
    const prune = (node: TreeNode) => {
      if (node.id === spouseId || !onPath.has(node.id)) {
        node.unions = [];
        return;
      }
      for (const u of node.unions) {
        if (u.spouse) prune(u.spouse);
        for (const c of u.children) prune(c);
      }
    };
    try {
      const tree = await api.descendants(tid, path[path.length - 1]);
      if (treeIdRef.current !== tid) return; // stale response for another tree
      prune(tree);
      await photos.load(tree); // grafts are small — wait so they render complete
      if (treeIdRef.current !== tid) return;
      setExpandedFamily((m) => ({ ...m, [spouseId]: tree }));
    } catch (err) {
      if (treeIdRef.current === tid)
        setError(err instanceof Error ? err.message : "Failed to load family");
    }
  }

  // Data-integrity warnings, split into active and user-dismissed ("reviewed, it's fine").
  const allWarnings = useMemo(() => findWarnings(individuals, families), [individuals, families]);
  const warnings = useMemo(
    () => allWarnings.filter((w) => !dismissedWarningKeys.has(w.key)),
    [allWarnings, dismissedWarningKeys]
  );
  const dismissedWarnings = useMemo(
    () => allWarnings.filter((w) => dismissedWarningKeys.has(w.key)),
    [allWarnings, dismissedWarningKeys]
  );

  // Load the dismissed-warning keys for this tree.
  useEffect(() => {
    if (!treeId) return;
    let cancelled = false;
    api
      .listDismissedWarnings(treeId)
      .then((keys) => !cancelled && setDismissedWarningKeys(new Set(keys)))
      .catch(
        (err) =>
          !cancelled &&
          setError(err instanceof Error ? err.message : "Failed to load dismissed warnings")
      );
    return () => {
      cancelled = true;
    };
  }, [treeId]);

  async function handleDismissWarning(key: string) {
    if (!treeId) return;
    try {
      // Pessimistic: update local state only once the server agrees, so a
      // failed call can't leave the warning hidden locally but alive remotely.
      await api.dismissWarning(treeId, key);
      setDismissedWarningKeys((s) => new Set(s).add(key));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to dismiss");
    }
  }

  async function handleRestoreWarning(key: string) {
    if (!treeId) return;
    try {
      await api.undismissWarning(treeId, key);
      setDismissedWarningKeys((s) => {
        const next = new Set(s);
        next.delete(key);
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to restore");
    }
  }

  // Candidate duplicates, minus pairs already dismissed as "not a duplicate".
  const allDuplicates = useMemo(() => findDuplicates(individuals), [individuals]);
  const duplicates = useMemo(
    () => allDuplicates.filter((p) => !dismissedPairs.has(pairKey(p.a.id, p.b.id))),
    [allDuplicates, dismissedPairs]
  );
  const dismissedDuplicates = useMemo(
    () => allDuplicates.filter((p) => dismissedPairs.has(pairKey(p.a.id, p.b.id))),
    [allDuplicates, dismissedPairs]
  );

  // Load the dismissed-duplicate pairs for this tree.
  useEffect(() => {
    if (!treeId) return;
    let cancelled = false;
    api
      .listDismissedDuplicates(treeId)
      .then((pairs) => {
        if (!cancelled)
          setDismissedPairs(new Set(pairs.map((p) => pairKey(p.individual_a, p.individual_b))));
      })
      .catch(
        (err) =>
          !cancelled &&
          setError(err instanceof Error ? err.message : "Failed to load dismissed duplicates")
      );
    return () => {
      cancelled = true;
    };
  }, [treeId]);

  async function handleDismissDuplicate(idA: string, idB: string) {
    if (!treeId) return;
    try {
      await api.dismissDuplicate(treeId, idA, idB);
      setDismissedPairs((s) => new Set(s).add(pairKey(idA, idB)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to dismiss");
    }
  }

  async function handleRestoreDuplicate(idA: string, idB: string) {
    if (!treeId) return;
    try {
      await api.undismissDuplicate(treeId, idA, idB);
      setDismissedPairs((s) => {
        const next = new Set(s);
        next.delete(pairKey(idA, idB));
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to restore");
    }
  }

  // Search matches over name, dates, places, and age (first 15).
  const searchMatches = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return sortedIndividuals
      .filter((p) =>
        [
          displayName(p),
          p.surname,
          p.married_name,
          p.nickname,
          p.birth_date,
          p.birth_place,
          p.death_date,
          p.death_place,
          p.age,
        ]
          .filter(Boolean)
          .some((s) => s!.toLowerCase().includes(q))
      )
      .slice(0, 15);
  }, [search, sortedIndividuals]);

  function goToPerson(id: string) {
    handleSelect(id);
    setSearch("");
  }

  function openAddChild() {
    const fams = selected ? orderedMarriages(selected.id) : [];
    setChildFamilyChoice(fams.length > 0 ? fams[0].family.id : "new");
    setChildRelation("biological");
    setModal("addChild");
  }

  // Add a child straight to a couple (from the chart "+" on a spouse box).
  function addChildToCouple(aId: string, bId: string) {
    const fam = orderedMarriages(aId).find((m) => m.coParent?.id === bId)?.family;
    if (!fam) return;
    setSelectedId(aId);
    setChildFamilyChoice(fam.id);
    // Reset the relation — without this, the chart's "+" inherited whatever
    // the LAST added child was (e.g. adopted) and silently applied it.
    setChildRelation("biological");
    setModal("addChild");
  }

  // Stable identities for the chart callbacks (see useStableCallback) — these go
  // into the chart effects' dependency arrays.
  const onChartSelect = useStableCallback(handleSelect);
  const onChartAddChild = useStableCallback(addChildToCouple);
  const onChartToggleAncestry = useStableCallback(handleToggleAncestry);
  // Stable so the memoized root-person <select> isn't re-diffed by unrelated
  // re-renders (e.g. each keystroke in the search box).
  const onRootChange = useCallback((id: string | null) => setRootId(id), []);

  // "Husband ♂ + Wife ♀" label for the couple-picker, with unknown/empty slots,
  // and the dates, which tell apart a couple who married twice.
  function coupleLabel(family: Family): string {
    const h = family.husband_id ? personById.get(family.husband_id) ?? null : null;
    const w = family.wife_id ? personById.get(family.wife_id) ?? null : null;
    const part = (p: Individual | null, glyph: string) =>
      p ? `${displayName(p)} ${glyph}` : `(no partner)`;
    const dates = marriageDates(family);
    return `${part(h, "♂")}  +  ${part(w, "♀")}${dates ? ` (${dates})` : ""}`;
  }

  const chartPlaceholder = (
    <Centered>
      {chartError ? (
        <div className="text-center">
          <p className="mb-3">The chart couldn't be loaded.</p>
          <PanelButton onClick={() => setChartAttempt((n) => n + 1)}>Try again</PanelButton>
        </div>
      ) : (
        "Building chart…"
      )}
    </Centered>
  );

  return (
    <div className="flex h-full flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b border-gray-200 bg-white px-4 py-3 dark:border-slate-700 dark:bg-slate-800">
        <Link to="/" className="text-sm font-medium text-brand hover:underline dark:text-brand-soft">
          ← Trees
        </Link>
        {individuals.length > 0 && (
          <div className="flex items-center gap-2">
            <div className="relative">
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setSearch("");
                  if (e.key === "Enter" && searchMatches[0]) goToPerson(searchMatches[0].id);
                }}
                placeholder="🔍 Find a person…"
                className="w-44 rounded-lg border border-gray-300 px-3 py-1.5 text-sm focus:border-brand focus:outline-none dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100"
              />
              {search.trim() && (
                <ul className="absolute z-30 mt-1 max-h-72 w-64 overflow-auto rounded-lg border border-gray-200 bg-white py-1 shadow-lg dark:border-slate-600 dark:bg-slate-800">
                  {searchMatches.length === 0 ? (
                    <li className="px-3 py-2 text-sm text-gray-400 dark:text-slate-500">No matches</li>
                  ) : (
                    searchMatches.map((p) => (
                      <li key={p.id}>
                        <button
                          onMouseDown={() => goToPerson(p.id)}
                          className="block w-full px-3 py-1.5 text-left text-sm hover:bg-gray-100 dark:hover:bg-slate-700"
                        >
                          <span className="text-gray-800 dark:text-slate-100">{displayName(p)}</span>
                          {(p.birth_date || p.death_date || p.age) && (
                            <span className="ml-2 text-xs text-gray-400 dark:text-slate-500">
                              {[p.birth_date, p.death_date].filter(Boolean).join("–") || p.age}
                            </span>
                          )}
                        </button>
                      </li>
                    ))
                  )}
                </ul>
              )}
            </div>
            <button
              onClick={() => rootParentId && setRootId(rootParentId)}
              disabled={!rootParentId}
              title={rootParentId ? "Show this person's parent (up a level)" : "Already at the top of the tree"}
              className="rounded-lg border border-gray-300 dark:border-slate-600 px-2.5 py-1.5 text-sm font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700 disabled:opacity-40"
            >
              ▲ Up
            </button>
            <button
              onClick={showWholeTree}
              title="Show the whole tree (top ancestor)"
              className="rounded-lg border border-gray-300 dark:border-slate-600 px-2.5 py-1.5 text-sm font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700"
            >
              ⌂ Whole tree
            </button>
            <label className="text-sm font-medium text-gray-600 dark:text-slate-300">Root person</label>
            <RootPersonSelect people={sortedIndividuals} value={rootId ?? ""} onChange={onRootChange} />
            <div
              className="flex rounded-lg bg-gray-100 p-0.5 text-xs font-medium dark:bg-slate-700"
              title="Show descendants (down) or ancestors (up)"
            >
              {(
                [
                  ["descendants", "↓ Descendants"],
                  ["ancestors", "↑ Ancestors"],
                ] as const
              ).map(([m, label]) => (
                <button
                  key={m}
                  onClick={() => setViewMode(m)}
                  className={`rounded-md px-2 py-1 ${
                    viewMode === m
                      ? "bg-white text-brand shadow dark:bg-slate-900 dark:text-brand-soft"
                      : "text-gray-500 dark:text-slate-400"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {viewMode === "descendants" && (
              <>
                <label
                  className="flex items-center gap-1.5 text-sm text-gray-600 dark:text-slate-300"
                  title="Show a married-in spouse's other marriages (step-relations)"
                >
                  <input
                    type="checkbox"
                    checked={showConverging}
                    onChange={(e) => setShowConverging(e.target.checked)}
                  />
                  Step-relations
                </label>
                <label
                  className="flex items-center gap-1.5 text-sm text-gray-600 dark:text-slate-300"
                  title="How hovering magnifies a zoomed-out tree"
                >
                  Magnify
                  <select
                    value={magnify}
                    onChange={(e) => setMagnify(e.target.value as MagnifyMode)}
                    className="rounded-lg border border-gray-300 dark:border-slate-600 px-2 py-1.5 text-sm focus:border-brand focus:outline-none dark:bg-slate-700 dark:text-slate-100"
                  >
                    <option value="loupe">Loupe</option>
                    <option value="bulge">Bulge</option>
                    <option value="off">Off</option>
                  </select>
                </label>
                <button
                  onClick={toggleOrientation}
                  title="Switch between top-down and left-to-right layout (remembered for this tree)"
                  className="flex items-center gap-1.5 rounded-lg border border-gray-300 px-2.5 py-1.5 text-sm text-gray-600 hover:bg-gray-100 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
                >
                  {orientation === "vertical" ? "⬇ Top-down" : "➡ Left-right"}
                </button>
              </>
            )}
          </div>
        )}

        <div className="ml-auto flex items-center gap-2">
          {canEdit && (duplicates.length > 0 || dismissedDuplicates.length > 0) && (
            <button
              onClick={() => setModal("duplicates")}
              title={
                duplicates.length > 0
                  ? `${duplicates.length} possible duplicate(s)`
                  : "Review dismissed duplicates"
              }
              className={`rounded-lg border px-2.5 py-1.5 text-sm font-medium ${
                duplicates.length > 0
                  ? "border-gray-300 text-gray-700 hover:bg-gray-100 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-700"
                  : "border-gray-200 text-gray-400 hover:bg-gray-100 dark:border-slate-700 dark:text-slate-500 dark:hover:bg-slate-700"
              }`}
            >
              ⧉ {duplicates.length > 0 ? duplicates.length : ""}
            </button>
          )}
          {canEdit && (warnings.length > 0 || dismissedWarnings.length > 0) && (
            <button
              onClick={() => setModal("warnings")}
              title={
                warnings.length > 0
                  ? `${warnings.length} possible data issue(s)`
                  : "Review dismissed data issues"
              }
              className={`rounded-lg border px-2.5 py-1.5 text-sm font-medium ${
                warnings.length > 0
                  ? "border-amber-300 text-amber-700 hover:bg-amber-50 dark:border-amber-800 dark:text-amber-300 dark:hover:bg-amber-950/40"
                  : "border-gray-200 text-gray-400 hover:bg-gray-100 dark:border-slate-700 dark:text-slate-500 dark:hover:bg-slate-700"
              }`}
            >
              ⚠ {warnings.length > 0 ? warnings.length : ""}
            </button>
          )}
          {!canEdit && (
            <span
              title={
                ownerUsername
                  ? `Read-only — shared with you by ${ownerUsername}`
                  : "Read-only access"
              }
              className="rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1.5 text-sm font-medium text-gray-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400"
            >
              👁 Read-only
            </span>
          )}
          {individuals.length > 0 && (
            <button
              onClick={() => setModal("stats")}
              title="Tree statistics"
              className="rounded-lg border border-gray-300 px-2.5 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-100 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              📊
            </button>
          )}
          <ThemeToggle />
          {canEdit && (
            <button
              onClick={handleUndo}
              disabled={undoStack.length === 0 || busy}
              title={
                undoStack.length > 0
                  ? `Undo: ${undoStack[undoStack.length - 1].label}`
                  : "Nothing to undo"
              }
              className="rounded-lg border border-gray-300 dark:border-slate-600 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700 disabled:opacity-40"
            >
              ↶ Undo
            </button>
          )}
          {canEdit && (
            <button
              onClick={() => setModal("add")}
              className="rounded-lg bg-brand px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-light"
            >
              + Add person
            </button>
          )}
          {canEdit && (
            <label className="cursor-pointer rounded-lg border border-gray-300 dark:border-slate-600 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700">
              {importing ? "Importing…" : "Import GEDCOM"}
              <input
                type="file"
                accept=".ged,.gedcom,text/plain"
                onChange={handleImport}
                disabled={importing}
                className="hidden"
              />
            </label>
          )}
          {individuals.length > 0 && (
            <button
              onClick={handleExportImage}
              title="Download the current chart as a PNG image"
              className="rounded-lg border border-gray-300 dark:border-slate-600 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700"
            >
              Export image
            </button>
          )}
          {treeId && individuals.length > 0 && (
            <button
              onClick={handleExportGedcom}
              title="Download this tree as a GEDCOM (.ged) file"
              className="rounded-lg border border-gray-300 dark:border-slate-600 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700"
            >
              Export GEDCOM
            </button>
          )}
        </div>
      </header>

      {(error ?? chartError) && (
        <p role="alert" className="bg-red-50 px-4 py-2 text-sm text-red-700 dark:bg-red-950/50 dark:text-red-300">
          {error ?? chartError}
        </p>
      )}
      {undoGaps.length > 0 && (
        <div className="flex items-start justify-between gap-3 bg-amber-50 px-4 py-2 text-sm text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
          <div>
            Undone, except for what the tree no longer has room for:
            <ul className="list-disc pl-5">
              {undoGaps.map((gap) => (
                <li key={gap}>{gap}</li>
              ))}
            </ul>
          </div>
          <button
            onClick={() => setUndoGaps([])}
            className="shrink-0 font-medium hover:underline"
            aria-label="Dismiss"
          >
            ✕
          </button>
        </div>
      )}
      {summary && (
        <div className="flex items-start justify-between gap-3 bg-green-50 px-4 py-2 text-sm text-green-800 dark:bg-green-950/50 dark:text-green-300">
          <div>
            Imported {summary.individuals_imported} individuals, {summary.families_imported} families,{" "}
            {summary.children_links} parent-child links
            {summary.sources_imported > 0 && `, ${summary.sources_imported} source(s)`}
            {summary.unknown_spouses_created > 0 &&
              `, created ${summary.unknown_spouses_created} unknown spouse placeholder(s)`}
            .
            {summary.warnings.length > 0 && (
              <details className="mt-1">
                <summary className="cursor-pointer font-medium">
                  {summary.warnings.length} warning(s)
                </summary>
                <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-5">
                  {summary.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>
          <button
            onClick={() => setSummary(null)}
            className="shrink-0 font-medium hover:underline"
            aria-label="Dismiss import summary"
          >
            ✕
          </button>
        </div>
      )}
      {highlightIds && (
        <div className="flex items-center gap-3 bg-amber-50 px-4 py-2 text-sm text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
          <span>⚭ Highlighting the relationship path ({highlightIds.size} people).</span>
          <button
            onClick={() => setHighlightIds(null)}
            className="font-medium underline hover:no-underline"
          >
            Clear
          </button>
        </div>
      )}

      <main className="flex flex-1 overflow-hidden bg-slate-50 dark:bg-slate-900">
        <div className="relative min-w-0 flex-1">
        {loading ? (
          <Centered>Loading…</Centered>
        ) : individuals.length === 0 ? (
          <Centered>
            <div className="max-w-sm text-center">
              <h2 className="mb-2 text-lg font-semibold text-gray-700 dark:text-slate-200">
                {canEdit ? "Start your family tree" : "This tree is empty"}
              </h2>
              {canEdit ? (
                <>
                  <p className="mb-5 text-sm text-gray-500 dark:text-slate-400">
                    Add the first person to begin, then add their spouses and children. Already have a
                    GEDCOM file? Import it instead.
                  </p>
                  <button
                    onClick={() => setModal("add")}
                    className="rounded-lg bg-brand px-5 py-2.5 font-medium text-white hover:bg-brand-light"
                  >
                    + Add the first person
                  </button>
                </>
              ) : (
                <p className="text-sm text-gray-500 dark:text-slate-400">
                  Nobody has been added yet. You have read-only access
                  {ownerUsername ? `, shared with you by ${ownerUsername}` : ""}.
                </p>
              )}
            </div>
          </Centered>
        ) : viewMode === "ancestors" ? (
          ancestorChart ? (
            <AncestorChart
              root={ancestorChart}
              onSelect={onChartSelect}
              theme={theme}
              highlightIds={highlightIds ?? undefined}
            />
          ) : (
            chartPlaceholder
          )
        ) : descendantChart ? (
          <DescendantPyramid
            root={descendantChart}
            onSelect={onChartSelect}
            showConverging={showConverging}
            magnify={magnify}
            onAddChild={canEdit ? onChartAddChild : undefined}
            theme={theme}
            highlightIds={highlightIds ?? undefined}
            spousesWithParents={peopleWithParents}
            expandedFamily={expandedFamily}
            onToggleAncestry={onChartToggleAncestry}
            orientation={orientation}
          />
        ) : (
          chartPlaceholder
        )}

        {(viewMode === "ancestors" ? ancestorChart : descendantChart) && (
          <div className="pointer-events-none absolute bottom-3 left-3 rounded-lg bg-white/80 px-3 py-1.5 text-xs text-gray-500 shadow dark:bg-slate-800/80 dark:text-slate-400">
            {viewMode === "ancestors"
              ? "Ancestors fan upward · drag to pan · click a person to centre on them"
              : "Scroll to zoom · drag to pan · hover to magnify · click a person to focus their branch"}
          </div>
        )}
        </div>

        {/* Detail / relations panel — docks beside the tree so it never covers it. */}
        {selected && (
          <aside className="w-72 shrink-0 overflow-y-auto border-l border-gray-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-800">
            <div className="mb-2 flex items-start justify-between">
              <div className="flex items-center gap-2">
                {selected.photo_url && (
                  <img
                    src={selected.photo_url}
                    alt=""
                    className="h-10 w-10 rounded-full object-cover ring-1 ring-gray-200 dark:ring-slate-600"
                  />
                )}
                <h3 className="font-semibold text-gray-800 dark:text-slate-100">{displayName(selected)}</h3>
              </div>
              <button
                onClick={() => setSelectedId(null)}
                className="text-gray-400 hover:text-gray-600 dark:text-slate-500 dark:hover:text-slate-300"
                aria-label="Close"
              >
                ✕
              </button>
            </div>
            <dl className="mb-4 space-y-1 text-sm text-gray-600 dark:text-slate-300">
              {selected.married_name && selected.surname && selected.married_name !== selected.surname && (
                <Detail label="née" value={selected.surname} />
              )}
              <Detail label="Nickname" value={selected.nickname} />
              <Detail label="Sex" value={sexLabel(selected.sex)} />
              <Detail label="Born" value={joinDatePlace(selected.birth_date, selected.birth_place)} />
              <Detail label="Died" value={joinDatePlace(selected.death_date, selected.death_place)} />
              <Detail label="Age" value={selected.age} />
              <Detail label="Notes" value={selected.notes ?? null} wrap />
              {selected.is_unknown && (
                <p className="italic text-gray-400 dark:text-slate-500">Placeholder (unknown) individual</p>
              )}
            </dl>

            {treeId && (
              <SourcesSection
                key={`${treeId}:${selected.id}`}
                treeId={treeId}
                personId={selected.id}
                canEdit={canEdit}
                reloadKey={reloadKey}
                onError={setError}
              />
            )}

            {(() => {
              const parents = parentsOf(selected.id);
              // Include single-parent families that have children (no co-parent
              // recorded) so their child links stay editable — e.g. changing a
              // child's relation to adopted. Empty partnerless "ghost" families
              // (no co-parent AND no children) are still hidden.
              const partners = orderedMarriages(selected.id).filter(
                (m) => m.coParent || m.family.children.length > 0
              );
              const kids = childrenOf(selected.id);
              if (!parents.length && !partners.length && !kids.length) return null;
              return (
                <div className="mb-4 space-y-3 border-t border-gray-100 pt-3 text-sm dark:border-slate-700">
                  {parents.length > 0 && (
                    <Parents parents={parents} onPick={handleSelect} />
                  )}
                  {partners.length > 0 && (
                    <div>
                      <p className="mb-1 text-xs font-medium text-gray-500 dark:text-slate-400">
                        {partners.length > 1 ? "Partners (order)" : "Partner"}
                      </p>
                      <ul className="space-y-1.5">
                        {partners.map(({ family, coParent }, i, arr) => (
                          <li key={family.id} className="flex items-start gap-1.5">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                {coParent ? (
                                  <>
                                    <RelativeLink person={coParent} onPick={handleSelect} />
                                    <StatusBadge family={family} />
                                  </>
                                ) : (
                                  <span className="italic text-gray-500 dark:text-slate-400">
                                    (no other parent)
                                  </span>
                                )}
                              </div>
                              {marriageDates(family) && (
                                <div className="text-xs text-gray-400 dark:text-slate-500">
                                  {marriageDates(family)}
                                </div>
                              )}
                            </div>
                            <span className="flex shrink-0 items-center">
                              {canEdit && (
                                <button
                                  onClick={() => openEditFamily(family)}
                                  className="px-1 text-gray-400 hover:text-brand disabled:opacity-30 dark:text-slate-500 dark:hover:text-brand-soft"
                                  title="Edit this marriage"
                                >
                                  ✎
                                </button>
                              )}
                              {canEdit && arr.length > 1 && (
                                <>
                                  <button
                                    onClick={() => moveMarriage(selected.id, family.id, -1)}
                                    disabled={i === 0 || busy}
                                    className="px-1 text-gray-400 hover:text-gray-700 disabled:opacity-30 dark:text-slate-500 dark:hover:text-slate-200"
                                    title="Move earlier"
                                  >
                                    ▲
                                  </button>
                                  <button
                                    onClick={() => moveMarriage(selected.id, family.id, 1)}
                                    disabled={i === arr.length - 1 || busy}
                                    className="px-1 text-gray-400 hover:text-gray-700 disabled:opacity-30 dark:text-slate-500 dark:hover:text-slate-200"
                                    title="Move later"
                                  >
                                    ▼
                                  </button>
                                </>
                              )}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {kids.length > 0 &&
                    (() => {
                      // Group children under the family (marriage) they belong to,
                      // so the ▲▼ arrows renumber birth_order within that family.
                      // Reordering is per-family; a person with two marriages gets
                      // one arrow-list per set of children.
                      const childFamilies = orderedMarriages(selected.id).filter(
                        (m) => m.family.children.length > 0
                      );
                      const multi = childFamilies.length > 1;
                      return (
                        <div>
                          <p className="mb-1 text-xs font-medium text-gray-500 dark:text-slate-400">
                            Children{canEdit ? " (birth order — oldest first)" : ""}
                          </p>
                          <div className="space-y-2">
                            {childFamilies.map(({ family, coParent }) => {
                              const ordered = [...family.children]
                                .sort(
                                  (a, b) =>
                                    (a.birth_order ?? Infinity) - (b.birth_order ?? Infinity)
                                )
                                .map((c) => ({ ref: c, person: personById.get(c.individual_id) }))
                                .filter((x) => x.person);
                              if (ordered.length === 0) return null;
                              return (
                                <div key={family.id}>
                                  {multi && (
                                    <p className="mb-0.5 text-[11px] text-gray-400 dark:text-slate-500">
                                      with {coParent ? displayName(coParent) : "(unknown)"}
                                    </p>
                                  )}
                                  <ul className="space-y-1.5">
                                    {ordered.map(({ ref, person }, i, arr) => (
                                      <li
                                        key={ref.individual_id}
                                        className="flex items-center gap-1"
                                      >
                                        <div className="min-w-0 flex-1 truncate">
                                          <RelativeLink person={person!} onPick={handleSelect} />
                                        </div>
                                        {canEdit ? (
                                          <select
                                            value={ref.relation}
                                            onChange={(e) =>
                                              setChildRelationship(
                                                family,
                                                ref.individual_id,
                                                e.target.value
                                              )
                                            }
                                            disabled={busy}
                                            title="Relationship to this parent"
                                            className="shrink-0 rounded border border-gray-200 bg-white px-1 py-0.5 text-[11px] text-gray-600 focus:border-brand focus:outline-none disabled:opacity-50 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-300"
                                          >
                                            <option value="biological">Bio</option>
                                            <option value="adopted">Adopted</option>
                                            <option value="step">Step</option>
                                            <option value="foster">Foster</option>
                                          </select>
                                        ) : (
                                          ref.relation !== "biological" && (
                                            <span className="shrink-0 rounded bg-amber-100 px-1 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-950/50 dark:text-amber-300">
                                              {ref.relation}
                                            </span>
                                          )
                                        )}
                                        {canEdit && arr.length > 1 && (
                                          <span className="flex shrink-0 items-center">
                                            <button
                                              onClick={() => moveChild(family, ref.individual_id, -1)}
                                              disabled={i === 0 || busy}
                                              className="px-0.5 text-gray-400 hover:text-gray-700 disabled:opacity-30 dark:text-slate-500 dark:hover:text-slate-200"
                                              title="Move earlier (older)"
                                            >
                                              ▲
                                            </button>
                                            <button
                                              onClick={() => moveChild(family, ref.individual_id, 1)}
                                              disabled={i === arr.length - 1 || busy}
                                              className="px-0.5 text-gray-400 hover:text-gray-700 disabled:opacity-30 dark:text-slate-500 dark:hover:text-slate-200"
                                              title="Move later (younger)"
                                            >
                                              ▼
                                            </button>
                                          </span>
                                        )}
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()}
                </div>
              );
            })()}

            <div className="grid grid-cols-2 gap-2 text-sm">
              {canEdit && (
                <>
                  <PanelButton onClick={() => setModal("addParent")}>▲ Add parent</PanelButton>
                  <PanelButton onClick={openAddSpouse}>Add spouse</PanelButton>
                  <PanelButton onClick={openAddChild}>Add child</PanelButton>
                  <PanelButton
                    onClick={() => setModal("addDescendant")}
                    title="Add a known descendant when the generations between are unknown"
                  >
                    Add descendant
                  </PanelButton>
                  <PanelButton onClick={openEdit}>Edit</PanelButton>
                </>
              )}
              <PanelButton onClick={openRelate}>Relationship…</PanelButton>
              <PanelButton onClick={showWholeTree} className="col-span-2">
                ⌂ Whole tree
              </PanelButton>
              {canEdit && (
                <button
                  onClick={handleDeletePerson}
                  disabled={busy}
                  className="col-span-2 rounded-lg border border-red-200 px-3 py-1.5 font-medium text-red-600 hover:bg-red-50 disabled:opacity-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950/40"
                >
                  Delete
                </button>
              )}
            </div>
          </aside>
        )}
      </main>

      {/* Modals */}
      {modal === "add" && (
        <Modal title="Add person" onClose={() => setModal(null)}>
          <PersonForm submitLabel="Add person" busy={busy} onSubmit={handleCreatePerson} />
        </Modal>
      )}
      {modal === "stats" && (
        <Modal title={`${treeName || "Tree"} — statistics`} onClose={() => setModal(null)}>
          <StatsPanel individuals={individuals} families={families} />
        </Modal>
      )}
      {modal === "edit" && selected && (
        <Modal title={`Edit ${displayName(selected)}`} onClose={() => setModal(null)}>
          <PersonForm
            initial={selected}
            submitLabel="Save changes"
            busy={busy}
            onSubmit={handleEditPerson}
          />
        </Modal>
      )}
      {modal === "addSpouse" && selected && (
        <Modal title={`Add spouse of ${displayName(selected)}`} onClose={() => setModal(null)}>
          <div className="mb-4 flex rounded-lg bg-gray-100 p-1 text-sm font-medium dark:bg-slate-700">
            {(
              [
                ["new", "New person"],
                ["existing", "Someone in the tree"],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                onClick={() => setSpouseMode(m)}
                className={`flex-1 rounded-md py-1.5 ${
                  spouseMode === m
                    ? "bg-white text-brand shadow dark:bg-slate-900 dark:text-brand-soft"
                    : "text-gray-500 dark:text-slate-400"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <label
            className="mb-4 flex items-center gap-2 text-sm text-gray-700 dark:text-slate-200"
            title="Uncheck for known co-parents who were never married (shown as a dotted link, no marriage symbol)"
          >
            <input
              type="checkbox"
              checked={spouseMarried}
              onChange={(e) => setSpouseMarried(e.target.checked)}
            />
            Married
            <span className="text-xs text-gray-400 dark:text-slate-500">
              (uncheck for unmarried co-parents)
            </span>
          </label>
          {spouseMode === "new" ? (
            <PersonForm
              submitLabel={spouseMarried ? "Add spouse" : "Add co-parent"}
              busy={busy}
              onSubmit={handleAddSpouse}
            />
          ) : (
            <>
              <p className="mb-3 text-sm text-gray-500 dark:text-slate-400">
                Link {displayName(selected)} to someone already in this tree — useful when the two
                are also related another way (e.g. cousins who marry).
              </p>
              <label className="mb-4 block">
                <span className="mb-1 block text-xs font-medium text-gray-600 dark:text-slate-300">
                  Spouse
                </span>
                <select
                  value={linkSpouseId}
                  onChange={(e) => setLinkSpouseId(e.target.value)}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100"
                >
                  <option value="">— choose a person —</option>
                  {(() => {
                    // Build the excluded set ONCE — re-running spouseFamiliesOf
                    // inside the filter was O(people × families) per render.
                    const excluded = new Set<string>([selected.id]);
                    for (const sf of spouseFamiliesOf(selected.id)) {
                      if (sf.coParent) excluded.add(sf.coParent.id);
                    }
                    return sortedIndividuals
                      .filter((i) => !excluded.has(i.id))
                      .map((i) => (
                        <option key={i.id} value={i.id}>
                          {displayName(i)}
                        </option>
                      ));
                  })()}
                </select>
              </label>
              <button
                onClick={handleLinkExistingSpouse}
                disabled={!linkSpouseId || busy}
                className="w-full rounded-lg bg-brand py-2.5 font-medium text-white hover:bg-brand-light disabled:opacity-50"
              >
                {busy ? "Linking…" : spouseMarried ? "Link as spouse" : "Link as co-parent"}
              </button>
            </>
          )}
        </Modal>
      )}
      {modal === "addParent" && selected && (
        <Modal title={`Add parent of ${displayName(selected)}`} onClose={() => setModal(null)}>
          <p className="mb-3 text-sm text-gray-500 dark:text-slate-400">
            Adds an older-generation person above {displayName(selected)} and re-roots the view on
            them. Set the sex to place them as father or mother; add the other parent the same way.
          </p>
          <PersonForm submitLabel="Add parent" busy={busy} onSubmit={handleAddParent} />
        </Modal>
      )}
      {modal === "addChild" && selected && (
        <Modal title={`Add child of ${displayName(selected)}`} onClose={() => setModal(null)}>
          {spouseFamiliesOf(selected.id).length > 0 && (
            <label className="mb-3 block">
              <span className="mb-1 block text-xs font-medium text-gray-600 dark:text-slate-300">
                Which couple are the parents?
              </span>
              <select
                value={childFamilyChoice}
                onChange={(e) => setChildFamilyChoice(e.target.value)}
                className="w-full rounded-lg border border-gray-300 dark:border-slate-600 px-3 py-2 text-sm focus:border-brand focus:outline-none dark:bg-slate-700 dark:text-slate-100"
              >
                {orderedMarriages(selected.id).map(({ family }) => (
                  <option key={family.id} value={family.id}>
                    {coupleLabel(family)}
                  </option>
                ))}
                <option value="new">New co-parent / single parent…</option>
              </select>
            </label>
          )}
          <label className="mb-3 block">
            <span className="mb-1 block text-xs font-medium text-gray-600 dark:text-slate-300">
              Relationship to parents
            </span>
            <select
              value={childRelation}
              onChange={(e) => setChildRelation(e.target.value)}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100"
            >
              <option value="biological">Biological</option>
              <option value="adopted">Adopted</option>
              <option value="step">Step</option>
              <option value="foster">Foster</option>
            </select>
          </label>
          <PersonForm submitLabel="Add child" busy={busy} onSubmit={handleAddChild} />
        </Modal>
      )}
      {modal === "addDescendant" && selected && (
        <Modal title={`Add descendant of ${displayName(selected)}`} onClose={() => setModal(null)}>
          <p className="mb-3 text-sm text-gray-500 dark:text-slate-400">
            Use this when you know someone descends from {displayName(selected)} but not the
            generations in between. They'll be connected by a <strong>dotted line</strong> to show
            the lineage is incomplete.
          </p>
          <PersonForm submitLabel="Add descendant" busy={busy} onSubmit={handleAddDescendant} />
        </Modal>
      )}
      {modal === "editFamily" &&
        editFamilyId &&
        (() => {
          const fam = families.find((f) => f.id === editFamilyId);
          if (!fam || !selected) return null;
          const coParentId = fam.husband_id === selected.id ? fam.wife_id : fam.husband_id;
          const coParent = coParentId ? personById.get(coParentId) ?? null : null;
          const kids = [...fam.children].sort(
            (a, b) => (a.birth_order ?? Infinity) - (b.birth_order ?? Infinity)
          );
          const fieldCls =
            "w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100";
          const setF = (patch: Partial<FamilyForm>) => setFamForm((f) => ({ ...f, ...patch }));
          return (
            <Modal
              title={`${displayName(selected)} & ${coParent ? displayName(coParent) : "unknown partner"}`}
              onClose={() => setModal(null)}
            >
              <div className="space-y-3 text-sm">
                <label className="flex items-center gap-2 text-gray-700 dark:text-slate-200">
                  <input
                    type="checkbox"
                    checked={famForm.married}
                    onChange={(e) => setF({ married: e.target.checked })}
                  />
                  Married
                  <span className="text-xs text-gray-400 dark:text-slate-500">
                    (uncheck for unmarried co-parents)
                  </span>
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-gray-600 dark:text-slate-300">
                      Married date
                    </span>
                    <input
                      value={famForm.married_date}
                      onChange={(e) => setF({ married_date: e.target.value })}
                      placeholder="e.g. 1850 or ABT 1850"
                      className={fieldCls}
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-gray-600 dark:text-slate-300">
                      Married place
                    </span>
                    <input
                      value={famForm.married_place}
                      onChange={(e) => setF({ married_place: e.target.value })}
                      className={fieldCls}
                    />
                  </label>
                </div>
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-gray-600 dark:text-slate-300">
                    Divorced date <span className="text-gray-400">(if applicable)</span>
                  </span>
                  <input
                    value={famForm.divorced_date}
                    onChange={(e) => setF({ divorced_date: e.target.value })}
                    className={fieldCls}
                  />
                </label>

                {kids.length > 0 && (
                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <p className="text-xs font-medium text-gray-600 dark:text-slate-300">
                        Children (birth order — oldest first)
                      </p>
                      {kids.length > 1 && (
                        <button
                          onClick={() => sortChildrenByBirth(fam)}
                          disabled={busy}
                          className="text-xs text-brand hover:underline disabled:opacity-40 dark:text-brand-soft"
                          title="Reorder oldest-first using each child's birth date"
                        >
                          Sort by birth date
                        </button>
                      )}
                    </div>
                    <ul className="space-y-1">
                      {kids.map((c, i) => (
                        <li key={c.individual_id} className="flex items-center gap-1.5">
                          <span className="w-5 shrink-0 text-right text-gray-400 dark:text-slate-500">
                            {i + 1}.
                          </span>
                          <span className="min-w-0 flex-1 truncate text-gray-700 dark:text-slate-200">
                            {displayName(personById.get(c.individual_id))}
                          </span>
                          <select
                            value={c.relation}
                            onChange={(e) => setChildRelationship(fam, c.individual_id, e.target.value)}
                            disabled={busy}
                            className="shrink-0 rounded border border-gray-300 bg-transparent px-1 py-0.5 text-xs dark:border-slate-600 dark:bg-slate-700 dark:text-slate-200"
                            title="Relationship to parents"
                          >
                            <option value="biological">bio</option>
                            <option value="adopted">adopted</option>
                            <option value="step">step</option>
                            <option value="foster">foster</option>
                          </select>
                          <button
                            onClick={() => moveChild(fam, c.individual_id, -1)}
                            disabled={i === 0 || busy}
                            className="px-1 text-gray-400 hover:text-gray-700 disabled:opacity-30 dark:text-slate-500 dark:hover:text-slate-200"
                            title="Move earlier"
                          >
                            ▲
                          </button>
                          <button
                            onClick={() => moveChild(fam, c.individual_id, 1)}
                            disabled={i === kids.length - 1 || busy}
                            className="px-1 text-gray-400 hover:text-gray-700 disabled:opacity-30 dark:text-slate-500 dark:hover:text-slate-200"
                            title="Move later"
                          >
                            ▼
                          </button>
                          <button
                            onClick={() => detachChild(fam, c.individual_id)}
                            disabled={busy}
                            className="px-1 text-gray-400 hover:text-red-600 disabled:opacity-30 dark:text-slate-500 dark:hover:text-red-400"
                            title="Remove from this family (keeps the person)"
                          >
                            ✕
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="flex gap-2 pt-1">
                  <button
                    onClick={() => handleRemoveMarriage(fam, coParentId)}
                    disabled={busy || (!coParentId && kids.length > 0)}
                    className="rounded-lg border border-red-200 px-3 py-2 font-medium text-red-600 hover:bg-red-50 disabled:opacity-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950/40"
                  >
                    Remove marriage
                  </button>
                  <button
                    onClick={handleSaveFamily}
                    disabled={busy}
                    className="ml-auto rounded-lg bg-brand px-5 py-2 font-medium text-white hover:bg-brand-light disabled:opacity-50"
                  >
                    {busy ? "Saving…" : "Save"}
                  </button>
                </div>
              </div>
            </Modal>
          );
        })()}
      {modal === "relate" && (
        <Modal title="Relationship" onClose={() => setModal(null)}>
          <RelationshipPanel
            ids={relateIds}
            setIds={setRelateIds}
            people={sortedIndividuals}
            byId={personById}
            families={families}
            onShowPath={showPath}
          />
        </Modal>
      )}
      {modal === "warnings" && (
        <Modal title={`Possible data issues (${warnings.length})`} onClose={() => setModal(null)}>
          <p className="mb-3 text-xs text-gray-500 dark:text-slate-400">
            These are heuristic checks (dates are free text, so some may be false alarms).
          </p>
          {warnings.length === 0 ? (
            <p className="text-sm text-gray-500 dark:text-slate-400">No issues to review.</p>
          ) : (
            <ul className="space-y-2 text-sm">
              {warnings.map((w) => (
                <li
                  key={w.key}
                  className="rounded-lg border border-amber-200 bg-amber-50 p-2 dark:border-amber-900/60 dark:bg-amber-950/30"
                >
                  <p className="text-amber-800 dark:text-amber-200">{w.message}</p>
                  <div className="mt-1 flex gap-3">
                    {w.personId && (
                      <button
                        onClick={() => {
                          handleSelect(w.personId!);
                          setModal(null);
                        }}
                        className="text-xs text-brand hover:underline dark:text-brand-soft"
                      >
                        ↗ Go to person
                      </button>
                    )}
                    <button
                      onClick={() => handleDismissWarning(w.key)}
                      title="I've reviewed this — stop flagging it"
                      className="text-xs text-gray-500 hover:underline dark:text-slate-400"
                    >
                      Dismiss
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {dismissedWarnings.length > 0 && (
            <details className="mt-4 text-sm">
              <summary className="cursor-pointer text-xs font-medium text-gray-500 dark:text-slate-400">
                Dismissed ({dismissedWarnings.length}) — reviewed and accepted
              </summary>
              <ul className="mt-2 space-y-2">
                {dismissedWarnings.map((w) => (
                  <li key={w.key} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-gray-500 dark:text-slate-400">
                      {w.message}
                    </span>
                    <button
                      onClick={() => handleRestoreWarning(w.key)}
                      className="shrink-0 text-xs text-brand hover:underline dark:text-brand-soft"
                    >
                      Re-flag
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </Modal>
      )}
      {merge && treeId && personById.has(merge.survivorId) && personById.has(merge.duplicateId) && (
        <MergeDialog
          treeId={treeId}
          survivor={personById.get(merge.survivorId)!}
          duplicate={personById.get(merge.duplicateId)!}
          personById={personById}
          busy={busy}
          onMerge={handleMerge}
          onClose={() => setMerge(null)}
        />
      )}
      {modal === "duplicates" && !merge && (
        <Modal title={`Possible duplicates (${duplicates.length})`} onClose={() => setModal(null)}>
          <p className="mb-3 text-xs text-gray-500 dark:text-slate-400">
            Same name with a matching (or unknown) birth year. Merging moves all of one person's
            relationships onto the other and deletes the duplicate. You'll see what would be lost
            first.
          </p>
          {duplicates.length === 0 ? (
            <p className="text-sm text-gray-500 dark:text-slate-400">No duplicates to review.</p>
          ) : (
            <ul className="space-y-3 text-sm">
              {duplicates.map(({ a, b }) => (
                <li
                  key={`${a.id}-${b.id}`}
                  className="rounded-lg border border-gray-200 p-2 dark:border-slate-700"
                >
                  <div className="text-gray-700 dark:text-slate-200">{personSummary(a)}</div>
                  <div className="text-gray-700 dark:text-slate-200">{personSummary(b)}</div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      onClick={() => setMerge({ survivorId: a.id, duplicateId: b.id })}
                      disabled={busy}
                      className="flex-1 rounded-lg border border-gray-300 px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      Keep #1, merge #2 in
                    </button>
                    <button
                      onClick={() => setMerge({ survivorId: b.id, duplicateId: a.id })}
                      disabled={busy}
                      className="flex-1 rounded-lg border border-gray-300 px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      Keep #2, merge #1 in
                    </button>
                    <button
                      onClick={() => handleDismissDuplicate(a.id, b.id)}
                      disabled={busy}
                      title="Confirm these are different people — stop flagging this pair"
                      className="rounded-lg px-2 py-1 text-xs font-medium text-gray-500 hover:bg-gray-100 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-700"
                    >
                      Not a duplicate
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {dismissedDuplicates.length > 0 && (
            <details className="mt-4 text-sm">
              <summary className="cursor-pointer text-xs font-medium text-gray-500 dark:text-slate-400">
                Dismissed ({dismissedDuplicates.length}) — confirmed not duplicates
              </summary>
              <ul className="mt-2 space-y-2">
                {dismissedDuplicates.map(({ a, b }) => (
                  <li key={`${a.id}-${b.id}`} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-gray-500 dark:text-slate-400">
                      {displayName(a)} &amp; {displayName(b)}
                    </span>
                    <button
                      onClick={() => handleRestoreDuplicate(a.id, b.id)}
                      className="shrink-0 text-xs text-brand hover:underline dark:text-brand-soft"
                    >
                      Re-flag
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </Modal>
      )}
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full items-center justify-center text-gray-500 dark:text-slate-400">{children}</div>;
}

/** The toolbar's root-person picker. Memoized — with thousands of people the
 * option list is expensive to re-diff, and typing in the (unrelated) search box
 * re-renders the page on every keystroke. Only re-renders when the people list,
 * selected root, or (stable) onChange actually change. */
const RootPersonSelect = memo(function RootPersonSelect({
  people,
  value,
  onChange,
}: {
  people: Individual[];
  value: string;
  onChange: (id: string | null) => void;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value || null)}
      className="rounded-lg border border-gray-300 dark:border-slate-600 px-3 py-1.5 text-sm focus:border-brand focus:outline-none dark:bg-slate-700 dark:text-slate-100"
    >
      {people.map((indi) => (
        <option key={indi.id} value={indi.id}>
          {displayName(indi)}
        </option>
      ))}
    </select>
  );
});

function PanelButton({
  children,
  onClick,
  disabled,
  className = "",
  title,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  title?: string;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`rounded-lg border border-gray-300 dark:border-slate-600 px-3 py-1.5 font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700 disabled:opacity-40 ${className}`}
    >
      {children}
    </button>
  );
}

const relateSelectClass =
  "w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100";

/** Pick a reference person and one or more others; shows how each relates. */
function RelationshipPanel({
  ids,
  setIds,
  people,
  byId,
  families,
  onShowPath,
}: {
  ids: string[];
  setIds: React.Dispatch<React.SetStateAction<string[]>>;
  people: Individual[];
  byId: Map<string, Individual>;
  families: Family[];
  onShowPath: (aId: string, bId: string) => void;
}) {
  const refId = ids[0] ?? "";
  const setAt = (i: number, val: string) => setIds(ids.map((x, j) => (j === i ? val : x)));
  // One parent map shared by every row — describeRelationship/relationshipPath
  // would otherwise each rebuild it per row per render.
  const parentMap = useMemo(() => buildParentMap(families), [families]);

  return (
    <div className="space-y-3 text-sm">
      <p className="text-xs text-gray-500 dark:text-slate-400">
        Pick a reference person, then one or more others to see how each relates to them.
      </p>
      {ids.map((id, i) => {
        const rel =
          i > 0 && refId && id ? describeRelationship(refId, id, byId, families, parentMap) : null;
        const path = rel ? relationshipPath(refId, id, families, parentMap) : [];
        return (
          <div key={i}>
            <div className="flex items-center gap-2">
              <span className="w-20 shrink-0 text-xs font-medium text-gray-500 dark:text-slate-400">
                {i === 0 ? "Reference" : `Person ${i + 1}`}
              </span>
              <select
                value={id}
                onChange={(e) => setAt(i, e.target.value)}
                className={relateSelectClass}
              >
                <option value="">— choose a person —</option>
                {people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {displayName(p)}
                  </option>
                ))}
              </select>
              {ids.length > 2 && i > 0 && (
                <button
                  onClick={() => setIds(ids.filter((_, j) => j !== i))}
                  className="px-1 text-gray-400 hover:text-red-600 dark:text-slate-500 dark:hover:text-red-400"
                  title="Remove"
                >
                  ✕
                </button>
              )}
            </div>
            {rel && (
              <div className="ml-20 mt-1 pl-2">
                <p
                  className={
                    rel.approximate
                      ? "text-amber-600 dark:text-amber-400"
                      : "text-gray-700 dark:text-slate-200"
                  }
                >
                  {rel.sentence}
                </p>
                {path.length > 1 && (
                  <button
                    onClick={() => onShowPath(refId, id)}
                    className="text-xs text-brand hover:underline dark:text-brand-soft"
                  >
                    ↗ Show on tree
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
      <button
        onClick={() => setIds([...ids, ""])}
        className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-100 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-700"
      >
        + Add another person
      </button>
    </div>
  );
}

function Detail({ label, value, wrap }: { label: string; value: string | null; wrap?: boolean }) {
  if (!value) return null;
  return (
    <div className={wrap ? "" : "flex gap-2"}>
      <dt className="w-12 shrink-0 text-gray-400 dark:text-slate-500">{label}</dt>
      <dd className={wrap ? "whitespace-pre-wrap" : ""}>{value}</dd>
    </div>
  );
}

/** A clickable relative name that re-roots/selects on click. */
function RelativeLink({ person, onPick }: { person: Individual; onPick: (id: string) => void }) {
  return (
    <button
      onClick={() => onPick(person.id)}
      className="truncate text-left text-brand hover:underline dark:text-brand-soft"
      title={`Go to ${displayName(person)}`}
    >
      {displayName(person)}
    </button>
  );
}

/** The person's parents, each marked unless they are a birth parent. */
function Parents({
  parents,
  onPick,
}: {
  parents: { person: Individual; relation: string }[];
  onPick: (id: string) => void;
}) {
  return (
    <div>
      <p className="mb-1 text-xs font-medium text-gray-500 dark:text-slate-400">Parents</p>
      <ul className="space-y-0.5">
        {parents.map(({ person, relation }) => (
          <li key={person.id} className="flex items-center gap-1.5">
            <RelativeLink person={person} onPick={onPick} />
            {relation !== "biological" && (
              <span className="shrink-0 rounded bg-amber-100 px-1 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-950/50 dark:text-amber-300">
                {relation === "adopted" ? "adoptive" : relation}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Small status chip for a partnership: married / unmarried. */
function StatusBadge({ family }: { family: Family }) {
  const unmarried = family.unmarried;
  return (
    <span
      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
        unmarried
          ? "bg-gray-100 text-gray-500 dark:bg-slate-700 dark:text-slate-400"
          : "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"
      }`}
    >
      {unmarried ? "partner" : "⚭ married"}
    </span>
  );
}

/** Compact "m. <date·place> · div. <date>" string for a family, or null. */
function marriageDates(f: Family): string | null {
  const married = joinDatePlace(f.married_date, f.married_place);
  const parts: string[] = [];
  if (married) parts.push(`m. ${married}`);
  if (f.divorced_date) parts.push(`div. ${f.divorced_date}`);
  return parts.join(" · ") || null;
}

/** Assign husband/wife slots for a marriage, by sex, defaulting the anchor to husband. */
function assignSpouseSlots(
  anchor: Individual,
  other: Individual
): { husband_id: string; wife_id: string } {
  if (anchor.sex === "F") return { husband_id: other.id, wife_id: anchor.id };
  if (anchor.sex === "M") return { husband_id: anchor.id, wife_id: other.id };
  if (other.sex === "M") return { husband_id: other.id, wife_id: anchor.id };
  return { husband_id: anchor.id, wife_id: other.id };
}

/** Order-independent key for a pair of person ids. */
function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/** A child link payload, preserving birth order and relation type. */
function childRef(c: ChildRef): ChildRef {
  return { individual_id: c.individual_id, birth_order: c.birth_order, relation: c.relation };
}

function sexLabel(sex: string | null): string | null {
  if (sex === "M") return "Male";
  if (sex === "F") return "Female";
  return null;
}

function joinDatePlace(date: string | null, place: string | null): string | null {
  return [date, place].filter(Boolean).join(" · ") || null;
}

/**
 * Best default root for the whole-tree view: the top-most ancestor (someone who
 * is not a child in any family) with the most descendants. Falls back to the
 * first individual if there are no clear ancestors (e.g. a cycle).
 */
function defaultRoot(individuals: Individual[], families: Family[]): string {
  const childIds = new Set<string>();
  for (const f of families) for (const c of f.children) childIds.add(c.individual_id);

  const childrenByParent = new Map<string, string[]>();
  for (const f of families) {
    for (const pid of [f.husband_id, f.wife_id]) {
      if (!pid) continue;
      const list = childrenByParent.get(pid) ?? [];
      for (const c of f.children) list.push(c.individual_id);
      childrenByParent.set(pid, list);
    }
  }
  const descendantCount = (id: string): number => {
    const seen = new Set<string>();
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const c of childrenByParent.get(cur) ?? []) {
        if (!seen.has(c)) {
          seen.add(c);
          stack.push(c);
        }
      }
    }
    return seen.size;
  };

  const tops = individuals.filter((i) => !childIds.has(i.id));
  const candidates = tops.length > 0 ? tops : individuals;
  let best = candidates[0];
  let bestCount = -1;
  for (const c of candidates) {
    const n = descendantCount(c.id);
    if (n > bestCount) {
      bestCount = n;
      best = c;
    }
  }
  return best.id;
}
