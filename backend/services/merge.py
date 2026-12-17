"""Merging two records of the same person.

Only the two people are merged. Their families stay separate records unless
the caller names pairs to combine: two marriages to one person can be a
remarriage, and two single-parent families can have different unknown partners.
"""
from __future__ import annotations

import uuid

from fastapi import HTTPException, status
from sqlalchemy import delete, select, text, update
from sqlalchemy.orm import Session

from models import Child, Citation, Family, FamilyTree, Individual
from schemas import NOTES_MAX, FamilyPair, FieldConflict, MergeCouple, MergePreview
from services.family_graph import ancestor_ids, next_birth_order, partner_of

_PERSON_FIELDS = (
    "given_name",
    "middle_name",
    "surname",
    "married_name",
    "name_suffix",
    "nickname",
    "birth_date",
    "birth_place",
    "death_date",
    "death_place",
    "age",
    "photo_url",
    "gedcom_xref",
)
_FAMILY_FIELDS = ("married_date", "married_place", "divorced_date", "marriage_order", "gedcom_xref")
# Losing one of two file ids or marriage positions costs the reader nothing.
_NOT_WORTH_ASKING = {"gedcom_xref", "marriage_order"}


def _joined_notes(kept: str | None, other: str | None) -> str | None:
    """Both notes, when they say different things and fit; else None."""
    if not kept or not other or other in kept:
        return kept or other
    both = f"{kept}\n\n{other}"
    return both if len(both) <= NOTES_MAX else None


def _conflicts(kept, other, fields: tuple[str, ...]) -> list[FieldConflict]:
    found = []
    for field in fields:
        a, b = getattr(kept, field), getattr(other, field)
        if field in _NOT_WORTH_ASKING or not a or not b or a == b:
            continue
        if field == "photo_url":
            a, b = "its photo", "its photo"
        found.append(FieldConflict(field=field, kept=str(a), discarded=str(b)))
    if kept.notes and other.notes and _joined_notes(kept.notes, other.notes) is None:
        found.append(
            FieldConflict(field="notes", kept=kept.notes[:200], discarded=other.notes[:200])
        )
    return found


def _fill(kept, other, fields: tuple[str, ...]) -> None:
    for field in fields:
        if not getattr(kept, field) and getattr(other, field):
            setattr(kept, field, getattr(other, field))
    kept.notes = _joined_notes(kept.notes, other.notes) or kept.notes


def _partner(fam: Family, person_id: uuid.UUID) -> uuid.UUID | None:
    return fam.wife_id if fam.husband_id == person_id else fam.husband_id


def preview(db: Session, tree: FamilyTree, survivor: Individual, dup: Individual) -> MergePreview:
    """What merging would lose, what it could combine, and whether it can
    happen at all. Changes nothing."""
    conflicts = _conflicts(survivor, dup, _PERSON_FIELDS)
    if {survivor.sex, dup.sex} == {"M", "F"}:
        conflicts.append(FieldConflict(field="sex", kept=survivor.sex, discarded=dup.sex))

    def families(person: Individual, other: Individual) -> list[Family]:
        rows = db.scalars(
            select(Family).where(Family.tree_id == tree.id, partner_of(person.id)).order_by(Family.id)
        )
        return [f for f in rows if _partner(f, person.id) != other.id]

    # One record's marriage can pair with the other's only when both name the
    # same partner and agree on what kind of link it is. An empty partner slot
    # means "not recorded", which is never evidence of the same person.
    couples: list[MergeCouple] = []
    available = families(dup, survivor)
    for keep in families(survivor, dup):
        partner = _partner(keep, survivor.id)
        match = next(
            (
                f
                for f in available
                if partner is not None
                and _partner(f, dup.id) == partner
                and (f.gap, f.unmarried) == (keep.gap, keep.unmarried)
            ),
            None,
        )
        if match is not None:
            available.remove(match)
            couples.append(
                MergeCouple(
                    keep_family_id=keep.id,
                    drop_family_id=match.id,
                    partner_id=partner,
                    conflicts=_conflicts(keep, match, _FAMILY_FIELDS),
                )
            )

    # Joining two people closes a loop exactly when one descends from the other.
    related = dup.id in ancestor_ids(db, tree, survivor.id) or survivor.id in ancestor_ids(
        db, tree, dup.id
    )
    return MergePreview(
        conflicts=conflicts,
        couples=couples,
        blocked=(
            "One of these people is an ancestor of the other, so they cannot be the same person"
            if related
            else None
        ),
        married_to_each_other=db.scalar(
            select(Family.id)
            .where(Family.tree_id == tree.id, partner_of(survivor.id), partner_of(dup.id))
            .limit(1)
        )
        is not None,
    )


def merge(
    db: Session, tree: FamilyTree, survivor: Individual, dup: Individual, combine: list[FamilyPair]
) -> None:
    """Fold `dup` into `survivor`. The caller holds the tree lock and commits;
    anything raised here leaves every record as it was."""
    plan = preview(db, tree, survivor, dup)
    if plan.blocked:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=plan.blocked)
    offered = {(c.keep_family_id, c.drop_family_id) for c in plan.couples}
    chosen = {(p.keep_family_id, p.drop_family_id) for p in combine}
    if not chosen <= offered:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="These marriages have changed since you looked — review the merge again",
        )

    _fill(survivor, dup, _PERSON_FIELDS)
    if survivor.sex in (None, "U") and dup.sex not in (None, "U"):
        survivor.sex = dup.sex
    if not dup.is_unknown:
        survivor.is_unknown = False
    db.flush()

    # If the two were married to each other, that marriage is now nothing: drop
    # it when childless, or keep it as a single-parent family for its children.
    for fam in list(
        db.scalars(
            select(Family).where(Family.tree_id == tree.id, partner_of(survivor.id), partner_of(dup.id))
        )
    ):
        if db.scalar(select(Child.individual_id).where(Child.family_id == fam.id).limit(1)) is None:
            db.delete(fam)
        elif fam.husband_id == dup.id:
            fam.husband_id = None
        else:
            fam.wife_id = None
    db.flush()

    for slot in (Family.husband_id, Family.wife_id):
        db.execute(
            update(Family)
            .where(Family.tree_id == tree.id, slot == dup.id)
            .values({slot.key: survivor.id})
        )

    # Re-point child links. A link in a family the survivor is ALREADY a child
    # of would collide on the (family, individual) primary key, so those go.
    survivor_child_fams = set(
        db.scalars(select(Child.family_id).where(Child.individual_id == survivor.id))
    )
    db.execute(
        update(Child)
        .where(Child.individual_id == dup.id, Child.family_id.not_in(survivor_child_fams))
        .values(individual_id=survivor.id)
    )
    db.execute(delete(Child).where(Child.individual_id == dup.id))
    db.execute(
        update(Citation).where(Citation.individual_id == dup.id).values(individual_id=survivor.id)
    )
    # "X and the duplicate are different people" holds for the survivor too.
    db.execute(
        text(
            """
            INSERT INTO dismissed_duplicates (tree_id, individual_a, individual_b)
            SELECT tree_id, LEAST(other, CAST(:keep AS uuid)), GREATEST(other, CAST(:keep AS uuid))
            FROM (
                SELECT tree_id,
                       CASE WHEN individual_a = :dup THEN individual_b ELSE individual_a END AS other
                FROM dismissed_duplicates
                WHERE tree_id = :tree AND (individual_a = :dup OR individual_b = :dup)
            ) pairs
            WHERE other <> :keep
            ON CONFLICT DO NOTHING
            """
        ),
        {"tree": tree.id, "dup": dup.id, "keep": survivor.id},
    )
    db.flush()
    db.expire_all()

    for keep_id, drop_id in chosen:
        keep, drop = db.get(Family, keep_id), db.get(Family, drop_id)
        _fill(keep, drop, _FAMILY_FIELDS)
        have = set(db.scalars(select(Child.individual_id).where(Child.family_id == keep.id)))
        position = next_birth_order(db, keep.id)
        for child in db.scalars(
            select(Child).where(Child.family_id == drop.id).order_by(Child.birth_order, Child.individual_id)
        ).all():
            if child.individual_id in have:
                continue
            db.add(
                Child(
                    family_id=keep.id,
                    individual_id=child.individual_id,
                    birth_order=position,
                    relation=child.relation,
                )
            )
            position += 1
        db.delete(drop)
        db.flush()

    db.delete(dup)
    db.flush()
