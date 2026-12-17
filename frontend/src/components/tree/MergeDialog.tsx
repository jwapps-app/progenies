import { useEffect, useState } from "react";
import { api } from "../../api/client";
import type { FamilyPair, FieldConflict, Individual, MergePreview } from "../../types";
import { displayName } from "../../types";
import { personSummary } from "../../utils/duplicates";
import Modal from "../ui/Modal";

const FIELD_LABELS: Record<string, string> = {
  given_name: "Given name",
  middle_name: "Middle name",
  married_name: "Married name",
  name_suffix: "Suffix",
  birth_date: "Birth date",
  birth_place: "Birth place",
  death_date: "Death date",
  death_place: "Death place",
  photo_url: "Photo",
  married_date: "Married date",
  married_place: "Married place",
  divorced_date: "Divorced date",
};
const fieldLabel = (f: string) => FIELD_LABELS[f] ?? f[0].toUpperCase() + f.slice(1);

function Conflicts({ items }: { items: FieldConflict[] }) {
  return (
    <ul className="space-y-0.5 text-xs text-gray-600 dark:text-slate-300">
      {items.map((c) => (
        <li key={c.field}>
          {fieldLabel(c.field)}:{" "}
          {c.field === "photo_url" ? (
            "one photo is kept, the other is lost"
          ) : (
            <>
              keeps <strong className="break-words">{c.kept}</strong>, loses{" "}
              <s className="break-words">{c.discarded}</s>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Shows what a merge would lose before doing it, and asks which marriages to
 * the same partner are really one marriage. */
export default function MergeDialog({
  treeId,
  survivor,
  duplicate,
  personById,
  busy,
  onMerge,
  onClose,
}: {
  treeId: string;
  survivor: Individual;
  duplicate: Individual;
  personById: Map<string, Individual>;
  busy: boolean;
  onMerge: (combine: FamilyPair[]) => void;
  onClose: () => void;
}) {
  const [preview, setPreview] = useState<MergePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Marriages to combine, by the id of the one that would go.
  const [combine, setCombine] = useState<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    api
      .previewMerge(treeId, survivor.id, duplicate.id)
      .then((p) => {
        if (cancelled) return;
        setPreview(p);
        // Suggested only where nothing contradicts it; two different dates may
        // well be a marriage and a remarriage.
        setCombine(
          new Set(p.couples.filter((c) => c.conflicts.length === 0).map((c) => c.drop_family_id))
        );
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load");
      });
    return () => {
      cancelled = true;
    };
  }, [treeId, survivor.id, duplicate.id]);

  const toggle = (id: string) =>
    setCombine((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <Modal title="Merge two records" onClose={onClose}>
      <div className="space-y-3 text-sm text-gray-700 dark:text-slate-200">
        <p>
          Keep <strong>{personSummary(survivor)}</strong> and fold in{" "}
          <strong>{personSummary(duplicate)}</strong>, whose relatives and sources move across and
          whose record is then deleted.
        </p>
        {error && <p className="text-red-600 dark:text-red-400">{error}</p>}
        {!preview && !error && <p className="text-gray-500 dark:text-slate-400">Comparing…</p>}
        {preview?.blocked && (
          <p role="alert" className="text-red-600 dark:text-red-400">
            {preview.blocked}.
          </p>
        )}
        {preview && !preview.blocked && (
          <>
            {preview.conflicts.length > 0 && (
              <div>
                <p className="mb-1 font-medium">These differ:</p>
                <Conflicts items={preview.conflicts} />
              </div>
            )}
            {preview.married_to_each_other && (
              <p>They are recorded as each other's spouse; that marriage is removed.</p>
            )}
            {preview.couples.length > 0 && (
              <div>
                <p className="mb-1 font-medium">Married to the same person in both records:</p>
                <ul className="space-y-2">
                  {preview.couples.map((c) => (
                    <li key={c.drop_family_id}>
                      <label className="flex items-start gap-2">
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={combine.has(c.drop_family_id)}
                          onChange={() => toggle(c.drop_family_id)}
                        />
                        <span>
                          The marriages to {displayName(personById.get(c.partner_id))} are the same
                          one — combine them
                          <Conflicts items={c.conflicts} />
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
                <p className="mt-1 text-xs text-gray-500 dark:text-slate-400">
                  Left unticked, both stay, as for a couple who married twice.
                </p>
              </div>
            )}
            <p className="font-medium">This can't be undone.</p>
          </>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-gray-300 px-4 py-2 font-medium hover:bg-gray-100 dark:border-slate-600 dark:hover:bg-slate-700"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || !preview || !!preview.blocked}
            onClick={() =>
              onMerge(
                preview!.couples
                  .filter((c) => combine.has(c.drop_family_id))
                  .map(({ keep_family_id, drop_family_id }) => ({ keep_family_id, drop_family_id }))
              )
            }
            className="rounded-lg bg-brand px-5 py-2 font-medium text-white hover:bg-brand-light disabled:opacity-50"
          >
            {busy ? "Merging…" : "Merge"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
