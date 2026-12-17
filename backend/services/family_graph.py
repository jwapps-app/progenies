"""Rules about the shape of a family tree, shared by every route that edits it."""
from __future__ import annotations

import uuid

from fastapi import HTTPException, status
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from models import Child, Family, FamilyTree, Individual

# Which parents count as THE parents when a person has several families of
# origin (birth and adoptive, say) and a view has room for one pair.
_RELATION_RANK = {"biological": 0, "adopted": 1, "step": 2, "foster": 3}


def lock_tree(db: Session, tree: FamilyTree) -> None:
    """Serialize structural edits to one tree until this transaction ends.

    Checks such as "nobody is their own ancestor" or "the children are still
    the ones you saw" read several rows and then write; two editors doing that
    at once could each pass and together break the rule. FOR NO KEY UPDATE
    still lets other transactions insert rows that reference the tree.
    """
    deleted = db.scalar(
        select(FamilyTree.is_deleted)
        .where(FamilyTree.id == tree.id)
        .with_for_update(key_share=True)
    )
    if deleted is not False:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Tree not found")


# Plain reachability (no generation counter): UNION drops rows already seen, so
# it terminates on any data, loops included, whatever the depth.
_ANCESTOR_IDS = text(
    """
    WITH RECURSIVE up(id) AS (
        SELECT p.id
        FROM children ch
        JOIN families f ON f.id = ch.family_id AND f.tree_id = :tree
        JOIN LATERAL (VALUES (f.husband_id), (f.wife_id)) AS p(id) ON p.id IS NOT NULL
        WHERE ch.individual_id = :person
        UNION
        SELECT p.id
        FROM up
        JOIN children ch ON ch.individual_id = up.id
        JOIN families f ON f.id = ch.family_id AND f.tree_id = :tree
        JOIN LATERAL (VALUES (f.husband_id), (f.wife_id)) AS p(id) ON p.id IS NOT NULL
    )
    SELECT id FROM up
    """
)


def ancestor_ids(db: Session, tree: FamilyTree, person_id: uuid.UUID) -> set[uuid.UUID]:
    """Everyone above a person, through every family they are a child of. Holds
    the person themselves only if the records already loop."""
    return set(db.scalars(_ANCESTOR_IDS, {"tree": tree.id, "person": person_id}))


def parent_family_rank(fam: Family, relation: str) -> tuple:
    """Sort key: birth families first, then known links over unknown-depth
    ones, then a stable tie-break. The frontend's utils/families.ts mirrors it."""
    return (_RELATION_RANK.get(relation, len(_RELATION_RANK)), fam.gap, str(fam.id))


def spouse_slots(anchor: Individual, other: Individual) -> dict[str, uuid.UUID]:
    """Husband/wife slots for a couple, by sex; the anchor is the husband when
    neither person's sex decides it."""
    if anchor.sex == "F" or (anchor.sex != "M" and other.sex == "M"):
        return {"husband_id": other.id, "wife_id": anchor.id}
    return {"husband_id": anchor.id, "wife_id": other.id}


def parent_slot(person: Individual) -> str:
    return "wife_id" if person.sex == "F" else "husband_id"


def partner_of(person_id: uuid.UUID):
    """SQL condition: families this person is a partner in."""
    return (Family.husband_id == person_id) | (Family.wife_id == person_id)


# New entries go after the highest existing position. The count alone can
# collide with it (delete the middle of three, and count + 1 is the last one's
# number); the maximum alone ignores entries that have no position.
def next_marriage_order(db: Session, tree: FamilyTree, person_id: uuid.UUID) -> int:
    count, highest = db.execute(
        select(func.count(), func.max(Family.marriage_order)).where(
            Family.tree_id == tree.id, partner_of(person_id)
        )
    ).one()
    return max(count, highest or 0) + 1


def next_birth_order(db: Session, family_id: uuid.UUID) -> int:
    count, highest = db.execute(
        select(func.count(), func.max(Child.birth_order)).where(Child.family_id == family_id)
    ).one()
    return max(count, highest or 0) + 1
