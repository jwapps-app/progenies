"""Put back something just deleted (see services/undo.py)."""
import uuid

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from auth.deps import get_editable_tree
from database import get_db
from models import FamilyTree
from schemas import RestoreOut
from services import undo
from services.family_graph import lock_tree

router = APIRouter(prefix="/api/trees/{tree_id}", tags=["undo"])


@router.post("/restore/{undo_id}", response_model=RestoreOut)
def restore(
    undo_id: uuid.UUID,
    tree: FamilyTree = Depends(get_editable_tree),
    db: Session = Depends(get_db),
) -> RestoreOut:
    lock_tree(db, tree)
    skipped = undo.restore(db, tree, undo_id)
    db.commit()
    return RestoreOut(skipped=skipped)
