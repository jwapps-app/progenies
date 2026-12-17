"""Individual CRUD routes scoped to an owned tree."""
import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from auth.deps import get_accessible_tree, get_editable_tree, require_in_tree
from database import get_db
from models import FamilyTree, Individual
from schemas import (
    DeletionOut,
    IndividualCreate,
    IndividualOut,
    IndividualUpdate,
    MergePreview,
    MergeRequest,
)
from services import merge, undo
from services.family_graph import lock_tree

router = APIRouter(prefix="/api/trees/{tree_id}/individuals", tags=["individuals"])

# Upper bound on one photo batch. Generous enough that a whole large chart is
# one or two requests, small enough that a single call can't be made to pull
# every thumbnail in the database.
PHOTO_BATCH_MAX = 2000
# ...and on what that batch may add up to. Thumbnails are ~10 KB, so this only
# bites on unusually large ones; the client then asks for half as many ids.
PHOTO_BATCH_MAX_CHARS = 32 * 1024 * 1024


class PhotoBatchRequest(BaseModel):
    ids: list[uuid.UUID] = Field(max_length=PHOTO_BATCH_MAX)


def photos_for(db: Session, tree: FamilyTree, ids: list[uuid.UUID]) -> dict[str, str]:
    """The photo thumbnails for the given ids, keyed by id — only ids that
    belong to this tree AND have a photo appear. Shared by the authenticated
    batch route (POST /api/trees/{tree_id}/photos, registered alongside the
    chart routes in routers/visualization.py since it serves the chart) and
    the public share-link route. SELECTs just id + photo so no other column
    rides along. 413 when together they are too big to hold in memory."""
    if not ids:
        return {}
    wanted = (
        Individual.tree_id == tree.id,
        Individual.id.in_(set(ids)),
        Individual.photo_url.is_not(None),
    )
    total = db.scalar(select(func.sum(func.length(Individual.photo_url))).where(*wanted))
    if (total or 0) > PHOTO_BATCH_MAX_CHARS:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail="Too many photos at once — ask for fewer people",
        )
    stmt = select(Individual.id, Individual.photo_url).where(*wanted)
    return {str(pid): photo for pid, photo in db.execute(stmt) if photo}


@router.get("", response_model=list[IndividualOut], response_model_exclude_unset=True)
def list_individuals(
    include_photos: bool = False,
    include_details: bool = False,
    tree: FamilyTree = Depends(get_accessible_tree),
    db: Session = Depends(get_db),
) -> list[IndividualOut]:
    """List individuals. Two blobs are OMITTED from the wire by default:

    * photo thumbnails (base64 data URLs) — they multiply the payload of every
      list fetch; the detail endpoint and the batched photos endpoint serve
      them. Pass include_photos=true to embed them here.
    * free-text notes — measured at roughly a third of a large tree's list
      payload, and only the detail panel and edit form ever show them (both
      fetch the person's detail). Pass include_details=true to embed them.

    Birth/death places stay: the search box, the duplicate finder's summaries
    and the detail panel all read them straight off the list. Omitted fields
    are absent from the JSON (not null), so a client can tell "no notes" from
    "not loaded" — the edit form relies on that to never save a blank over
    notes it never received."""
    omitted: set[str] = set()
    if not include_photos:
        omitted.add("photo_url")
    if not include_details:
        omitted.add("notes")
    if not omitted:
        people = db.scalars(
            select(Individual)
            .where(Individual.tree_id == tree.id)
            .order_by(Individual.surname, Individual.given_name)
        )
        return [IndividualOut.model_validate(p) for p in people]
    # Omit the columns from the SELECT itself, so the blobs never cross the
    # database wire. (Loading full rows and nulling the DTO fields still fetched
    # every one; deferring a column would lazy-load it per row the moment
    # serialization touched it.) The omitted DTO fields stay unset, which
    # response_model_exclude_unset drops from the JSON.
    stmt = (
        select(*(c for c in Individual.__table__.c if c.key not in omitted))
        .where(Individual.tree_id == tree.id)
        .order_by(Individual.surname, Individual.given_name)
    )
    return [IndividualOut.model_validate(dict(row._mapping)) for row in db.execute(stmt)]


@router.post("", response_model=IndividualOut, status_code=status.HTTP_201_CREATED)
def create_individual(
    payload: IndividualCreate,
    tree: FamilyTree = Depends(get_editable_tree),
    db: Session = Depends(get_db),
) -> Individual:
    indi = Individual(tree_id=tree.id, **payload.model_dump())
    db.add(indi)
    db.commit()
    db.refresh(indi)
    return indi


@router.get("/{individual_id}", response_model=IndividualOut)
def get_individual(
    individual_id: uuid.UUID,
    tree: FamilyTree = Depends(get_accessible_tree),
    db: Session = Depends(get_db),
) -> Individual:
    return require_in_tree(db, tree, Individual, individual_id)


@router.put("/{individual_id}", response_model=IndividualOut)
def update_individual(
    individual_id: uuid.UUID,
    payload: IndividualUpdate,
    tree: FamilyTree = Depends(get_editable_tree),
    db: Session = Depends(get_db),
) -> Individual:
    indi = require_in_tree(db, tree, Individual, individual_id)
    for field, value in payload.model_dump(exclude_unset=True).items():
        setattr(indi, field, value)
    db.commit()
    db.refresh(indi)
    return indi


@router.delete("/{individual_id}", response_model=DeletionOut)
def delete_individual(
    individual_id: uuid.UUID,
    tree: FamilyTree = Depends(get_editable_tree),
    db: Session = Depends(get_db),
) -> DeletionOut:
    lock_tree(db, tree)
    undo_id = undo.delete_individual(db, tree, require_in_tree(db, tree, Individual, individual_id))
    db.commit()
    return DeletionOut(undo_id=undo_id)


def _merge_pair(
    db: Session, tree: FamilyTree, survivor_id: uuid.UUID, duplicate_id: uuid.UUID
) -> tuple[Individual, Individual]:
    if survivor_id == duplicate_id:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail="Cannot merge a person into themselves"
        )
    return (
        require_in_tree(db, tree, Individual, survivor_id),
        require_in_tree(db, tree, Individual, duplicate_id),
    )


@router.get("/{individual_id}/merge-preview/{duplicate_id}", response_model=MergePreview)
def preview_merge(
    individual_id: uuid.UUID,
    duplicate_id: uuid.UUID,
    tree: FamilyTree = Depends(get_editable_tree),
    db: Session = Depends(get_db),
) -> MergePreview:
    """What merging `duplicate_id` into this person would lose or combine."""
    return merge.preview(db, tree, *_merge_pair(db, tree, individual_id, duplicate_id))


@router.post("/{individual_id}/merge", status_code=status.HTTP_204_NO_CONTENT)
def merge_individual(
    individual_id: uuid.UUID,
    payload: MergeRequest,
    tree: FamilyTree = Depends(get_editable_tree),
    db: Session = Depends(get_db),
) -> None:
    """Merge the `duplicate_id` record into this person: re-point its families,
    parents and citations, fill blank fields from it, then delete it."""
    lock_tree(db, tree)
    pair = _merge_pair(db, tree, individual_id, payload.duplicate_id)
    merge.merge(db, tree, *pair, payload.combine)
    db.commit()
