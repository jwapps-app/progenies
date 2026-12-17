"""Edits that touch several records at once, each as ONE transaction.

The browser used to make these as a series of requests, so a failure partway
left a person attached to nobody, or a half-renumbered list of marriages.
"""
import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from auth.deps import get_editable_tree, require_in_tree
from database import get_db
from models import Child, Family, FamilyTree, Individual
from schemas import MarriageOrder, RelativeCreate, RelativeOut
from services.family_graph import (
    lock_tree,
    next_birth_order,
    next_marriage_order,
    parent_family_rank,
    parent_slot,
    partner_of,
    spouse_slots,
)

router = APIRouter(prefix="/api/trees/{tree_id}/individuals/{individual_id}", tags=["relatives"])


def _new_family(db: Session, tree: FamilyTree, anchor: Individual, **fields) -> Family:
    fam = Family(
        id=uuid.uuid4(),
        tree_id=tree.id,
        marriage_order=next_marriage_order(db, tree, anchor.id),
        **fields,
    )
    db.add(fam)
    db.flush()
    return fam


def _family_for_new_parent(db: Session, tree: FamilyTree, child: Individual) -> Family | None:
    """The family of origin with room for another parent: the second parent
    joins the first as a couple over the child."""
    rows = db.execute(
        select(Family, Child.relation)
        .join(Child, Child.family_id == Family.id)
        .where(Family.tree_id == tree.id, Child.individual_id == child.id)
    ).all()
    if not rows:
        return None
    fam = min(rows, key=lambda row: parent_family_rank(*row))[0]
    return fam if fam.husband_id is None or fam.wife_id is None else None


@router.post("/relatives", response_model=RelativeOut, status_code=status.HTTP_201_CREATED)
def add_relative(
    individual_id: uuid.UUID,
    payload: RelativeCreate,
    tree: FamilyTree = Depends(get_editable_tree),
    db: Session = Depends(get_db),
) -> RelativeOut:
    """Create a person already linked to an existing one."""
    lock_tree(db, tree)
    anchor = require_in_tree(db, tree, Individual, individual_id)
    person = Individual(id=uuid.uuid4(), tree_id=tree.id, **payload.person.model_dump())
    db.add(person)
    db.flush()

    child: Individual | None = None
    relation = "biological"
    if payload.relationship == "spouse":
        fam = _new_family(db, tree, anchor, unmarried=payload.unmarried, **spouse_slots(anchor, person))
    elif payload.relationship == "parent":
        fam = _family_for_new_parent(db, tree, anchor)
        slot = parent_slot(person)
        if fam is None:
            fam, child = _new_family(db, tree, person, **{slot: person.id}), anchor
        else:
            if getattr(fam, slot) is not None:
                slot = "husband_id" if slot == "wife_id" else "wife_id"
            setattr(fam, slot, person.id)
    elif payload.family_id is not None and payload.relationship == "child":
        fam = db.get(Family, payload.family_id)
        if fam is None or fam.tree_id != tree.id or anchor.id not in (fam.husband_id, fam.wife_id):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="That couple has changed since you opened this — reload and try again",
            )
        child, relation = person, payload.relation
    else:
        is_child = payload.relationship == "child"
        fam = _new_family(db, tree, anchor, gap=not is_child, **{parent_slot(anchor): anchor.id})
        child, relation = person, payload.relation if is_child else "biological"

    if child is not None:
        db.add(
            Child(
                family_id=fam.id,
                individual_id=child.id,
                birth_order=next_birth_order(db, fam.id),
                relation=relation,
            )
        )
    db.commit()
    db.refresh(person)
    return RelativeOut(person=person, family_id=fam.id)


@router.put("/marriage-order", status_code=status.HTTP_204_NO_CONTENT)
def set_marriage_order(
    individual_id: uuid.UUID,
    payload: MarriageOrder,
    tree: FamilyTree = Depends(get_editable_tree),
    db: Session = Depends(get_db),
) -> None:
    """Number a person's marriages 1, 2, 3… in the order given."""
    lock_tree(db, tree)
    require_in_tree(db, tree, Individual, individual_id)
    families = {
        f.id: f
        for f in db.scalars(select(Family).where(Family.tree_id == tree.id, partner_of(individual_id)))
    }
    if sorted(payload.family_ids) != sorted(families):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This person's marriages have changed — reload and try again",
        )
    for position, family_id in enumerate(payload.family_ids, start=1):
        families[family_id].marriage_order = position
    db.commit()
