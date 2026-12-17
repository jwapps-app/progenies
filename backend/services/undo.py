"""Delete with a way back.

A delete cascades to rows the browser never sees (citations, dismissed pairs)
and nulls out others, so the browser cannot rebuild it. The server records
everything a delete is about to remove, and restoring re-inserts those SAME
rows with their ids — which also keeps any earlier undo step, which refers to
people by id, valid.

Records are kept for a day: Undo lives in an open page, so there is no use for
them after that, and a deleted person should not linger.
"""
from __future__ import annotations

import uuid
from datetime import datetime

from fastapi import HTTPException, status
from sqlalchemy import delete, func, select, text
from sqlalchemy.orm import Session

from models import (
    Child,
    Citation,
    DeletedRecord,
    DismissedDuplicate,
    Family,
    FamilyTree,
    Individual,
    Source,
)
from services.family_graph import ancestor_ids, partner_of


def _dump(obj) -> dict:
    """A row as JSON-safe values, every column included."""
    out = {}
    for col in obj.__table__.columns:
        value = getattr(obj, col.key)
        out[col.key] = str(value) if isinstance(value, uuid.UUID) else (
            value.isoformat() if isinstance(value, datetime) else value
        )
    return out


def _load(model, data: dict):
    values = {}
    for col in model.__table__.columns:
        value = data.get(col.key)
        if value is not None and col.type.python_type is uuid.UUID:
            value = uuid.UUID(value)
        elif value is not None and col.type.python_type is datetime:
            value = datetime.fromisoformat(value)
        values[col.key] = value
    return model(**values)


def _store(db: Session, tree: FamilyTree, kind: str, payload: dict) -> uuid.UUID:
    db.execute(
        delete(DeletedRecord).where(DeletedRecord.created_at < func.now() - text("interval '1 day'"))
    )
    record = DeletedRecord(id=uuid.uuid4(), tree_id=tree.id, kind=kind, payload=payload)
    db.add(record)
    return record.id


def _children_of(db: Session, family_ids: list[uuid.UUID]) -> dict[uuid.UUID, list[Child]]:
    out: dict[uuid.UUID, list[Child]] = {fid: [] for fid in family_ids}
    for child in db.scalars(select(Child).where(Child.family_id.in_(family_ids))):
        out[child.family_id].append(child)
    return out


def delete_family(db: Session, tree: FamilyTree, fam: Family) -> uuid.UUID:
    """Delete one family; returns the undo id. The caller holds the tree lock
    and commits."""
    kids = _children_of(db, [fam.id])[fam.id]
    payload = {"families": [{"row": _dump(fam), "children": [_dump(k) for k in kids], "removed": True}]}
    db.delete(fam)
    return _store(db, tree, "family", payload)


def delete_individual(db: Session, tree: FamilyTree, person: Individual) -> uuid.UUID:
    """Delete one person and any family left meaningless without them; returns
    the undo id. The caller holds the tree lock and commits."""
    origins = select(Child.family_id).where(Child.individual_id == person.id)
    families = list(
        db.scalars(
            select(Family).where(
                Family.tree_id == tree.id, partner_of(person.id) | Family.id.in_(origins)
            )
        )
    )
    kids = _children_of(db, [f.id for f in families])
    entries = []
    for fam in families:
        # What remains once this person is gone. Fewer than two people links
        # nobody to anybody.
        partners = [p for p in (fam.husband_id, fam.wife_id) if p is not None]
        left = [p for p in partners + [k.individual_id for k in kids[fam.id]] if p != person.id]
        removed = len(left) < 2
        if person.id not in partners:
            # They were only a child here. Leave it unless it goes, and keep a
            # lone partner's family that still records something.
            removed = removed and not (
                fam.married_date or fam.married_place or fam.divorced_date or fam.notes
            )
            if not removed:
                continue
        entries.append(
            {"row": _dump(fam), "children": [_dump(k) for k in kids[fam.id]], "removed": removed}
        )
    gone = {entry["row"]["id"] for entry in entries if entry["removed"]}
    payload = {
        "person": _dump(person),
        "families": entries,
        "child_links": [
            _dump(c)
            for c in db.scalars(select(Child).where(Child.individual_id == person.id))
            if str(c.family_id) not in gone
        ],
        "citations": [
            _dump(c) for c in db.scalars(select(Citation).where(Citation.individual_id == person.id))
        ],
        "dismissed": [
            _dump(d)
            for d in db.scalars(
                select(DismissedDuplicate).where(
                    (DismissedDuplicate.individual_a == person.id)
                    | (DismissedDuplicate.individual_b == person.id)
                )
            )
        ],
    }
    undo_id = _store(db, tree, "individual", payload)
    for fam in families:
        if str(fam.id) in gone:
            db.delete(fam)
    db.delete(person)
    return undo_id


def restore(db: Session, tree: FamilyTree, undo_id: uuid.UUID) -> list[str]:
    """Put back what a delete removed. Returns a note for each part that no
    longer fits because the tree has moved on. The caller holds the tree lock
    and commits."""
    record = db.get(DeletedRecord, undo_id)
    if record is None or record.tree_id != tree.id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="There is nothing left to restore"
        )
    payload, skipped = record.payload, []

    person = _load(Individual, payload["person"]) if "person" in payload else None
    if person is not None:
        db.add(person)
        db.flush()

    # Who and what still exists, so nothing is linked to a row that is gone.
    people = set(db.scalars(select(Individual.id).where(Individual.tree_id == tree.id)))
    current = {f.id: f for f in db.scalars(select(Family).where(Family.tree_id == tree.id))}

    for entry in payload["families"]:
        saved = _load(Family, entry["row"])
        if entry["removed"]:
            for slot in ("husband_id", "wife_id"):
                if getattr(saved, slot) is not None and getattr(saved, slot) not in people:
                    setattr(saved, slot, None)
                    skipped.append("a partner who has since been deleted")
            db.add(saved)
            db.flush()
            for child in (_load(Child, c) for c in entry["children"]):
                if child.individual_id in people:
                    db.add(child)
                else:
                    skipped.append("a child who has since been deleted")
            current[saved.id] = saved
            continue
        # The family outlived the person, with their slot emptied: refill it.
        fam = current.get(saved.id)
        slot = "husband_id" if saved.husband_id == person.id else "wife_id"
        if fam is None or getattr(fam, slot) is not None:
            skipped.append("a marriage that has since been changed")
        else:
            setattr(fam, slot, person.id)

    if person is not None:
        for link in (_load(Child, c) for c in payload["child_links"]):
            if link.family_id in current:
                db.add(link)
            else:
                skipped.append("a link to parents whose family record is gone")
        sources = set(db.scalars(select(Source.id).where(Source.tree_id == tree.id)))
        for citation in (_load(Citation, c) for c in payload["citations"]):
            if citation.source_id in sources:
                db.add(citation)
            else:
                skipped.append("a citation whose source has since been deleted")
        for pair in (_load(DismissedDuplicate, d) for d in payload["dismissed"]):
            if pair.individual_a in people and pair.individual_b in people:
                db.add(pair)

    db.delete(record)
    db.flush()
    # The tree may have been rearranged in the meantime so that the old links
    # now close a loop.
    check = {person.id} if person is not None else {
        uuid.UUID(c["individual_id"]) for e in payload["families"] for c in e["children"]
    }
    if any(pid in ancestor_ids(db, tree, pid) for pid in check):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="The tree has changed: restoring this would make someone their own ancestor",
        )
    return skipped
