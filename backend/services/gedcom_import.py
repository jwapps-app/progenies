"""Map a parsed GEDCOM document into database records for a tree.

Handles the notable GEDCOM edge cases:
  * Unknown spouses  -> a real Individual row with is_unknown=TRUE (marked with
                        a custom _UNKNOWN tag on export so it round-trips).
  * Multiple wives    -> one Family row per husband-wife pairing (GEDCOM already
                         models this as separate FAM records, which we preserve).
  * Missing dates     -> stored as NULL.
  * GEDCOM XREFs      -> preserved in gedcom_xref columns for round-trip fidelity.
                         An incoming xref that already exists in the tree (e.g.
                         two files both starting at @I1@) is NOT stored — export
                         generates a fresh one — so exports never emit duplicate
                         record ids.
  * Child relation    -> PEDI under the child's FAMC link (adopted/foster/step;
                         "birth" maps to biological).
  * Shared notes      -> NOTE pointer records (1 NOTE @N1@) are dereferenced.
  * Citations         -> level-1 SOUR links under INDI become Citation rows.
  * App-only fields   -> marriage_order/gap/unmarried round-trip via custom
                         _ORDER/_GAP/_UNMAR tags on FAM records, and age via
                         _AGE on INDI records.

A file is held to the same rules as the editing API, or it could store records
the app cannot then show or save. What can be kept is kept, with a warning
naming the record: an over-long field is shortened and its full text moved to
the notes. Links that make no sense (someone married to themselves, or their
own ancestor) are dropped. Notes too long to store refuse the whole file,
because cutting them would lose text.

Record ids are assigned application-side (uuid4) at construction, so nothing
needs a flush to be referenced — a large import is one flush+commit instead of
a round trip per family.
"""
from __future__ import annotations

import re
import uuid

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from models import (
    Child,
    Citation,
    Family,
    FamilyTree,
    GedcomFile,
    ImportFingerprint,
    Individual,
    Source,
)
from schemas import (
    AGE_MAX,
    DATE_MAX,
    INT_MAX,
    NAME_MAX,
    NOTES_MAX,
    PLACE_MAX,
    SOURCE_FIELD_MAX,
    ImportSummary,
)
from services.gedcom_export import _SAFE_XREF, prune_gedcom_archive
from services.gedcom_parser import MAX_WARNINGS, GedNode, parse_gedcom

_POINTER = re.compile(r"^@[^@]+@$")
_RELATIONS = {"biological", "adopted", "step", "foster"}

# A shared note is copied into every record that points at it, so a small file
# can expand into an enormous tree. Twice the largest upload is ample for real
# files.
_MAX_TOTAL_NOTES = 50 * 1024 * 1024


def _warn(warnings: list[str], message: str) -> None:
    """Same cap as the parser (MAX_WARNINGS): a 25MB adversarial file full of
    dangling pointers must not balloon the summary into hundreds of thousands
    of strings. One final line records the suppression."""
    if len(warnings) < MAX_WARNINGS:
        warnings.append(message)
    elif len(warnings) == MAX_WARNINGS:
        warnings.append("Further warnings suppressed (limit reached)")


def _split_name(
    name_value: str | None,
) -> tuple[str | None, str | None, str | None, str | None]:
    """Split a GEDCOM NAME ("Given Middle /Surname/ Jr.") into
    (given, middle, surname, suffix).

    The GEDCOM given portion holds first + middle names with no separate tag, so
    we treat the first token as the given name and any remaining tokens as middle
    name(s). This round-trips losslessly: export re-joins them with a space.
    """
    if not name_value:
        return None, None, None, None
    before, _, rest = name_value.partition("/")
    surname, _, after = rest.partition("/")
    given_part, suffix = before.strip(), after.strip()
    if not given_part:
        # "/Smith/ John": surname-first order, not a suffix.
        given_part, suffix = suffix, ""
    tokens = given_part.split()
    return (
        tokens[0] if tokens else None,
        " ".join(tokens[1:]) or None,
        surname.strip() or None,
        suffix or None,
    )


def _event(record: GedNode, tag: str) -> tuple[str | None, str | None]:
    """Return (date, place) for an event sub-record (e.g. BIRT, DEAT, MARR)."""
    node = record.child(tag)
    if node is None:
        return None, None
    return node.value_of("DATE"), node.value_of("PLAC")


class _Limits:
    """Fits values from the file into what the app accepts (see the module
    docstring), reporting anything it had to change."""

    def __init__(self, warnings: list[str]) -> None:
        self._warnings = warnings
        self._total = 0
        self._moved: list[str] = []

    def short(self, label: str, value: str | None, limit: int) -> str | None:
        """A length-limited field. The text cut off is added to the notes by
        the notes() call that must follow for the same record."""
        if value is None or len(value) <= limit:
            return value
        self._moved.append(f"Full {label} (shortened on import): {value}")
        return value[:limit].rstrip()

    def notes(self, record: str, value: str | None) -> str | None:
        if self._moved:
            _warn(self._warnings, f"{record}: some text was too long for its field and was moved to the notes")
            value = "\n\n".join([*([value] if value else []), *self._moved])
            self._moved = []
        size = len(value or "")
        self._total += size
        if size > NOTES_MAX:
            problem = f"{record} has {size:,} characters of notes; the limit is {NOTES_MAX:,}"
        elif self._total > _MAX_TOTAL_NOTES:
            problem = "The notes in this file are too large in total once shared notes are copied to each person"
        else:
            return value
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Nothing was imported. {problem}.",
        )


def _ancestry_loops(families: list[tuple[str, list[str], list[str]]]) -> set[tuple[str, str]]:
    """The (family, child) links that make someone their own ancestor, given
    (family, parents, children) for every family. Dropping them leaves no loop.

    A depth-first walk down the generations: a link to a child who is still on
    the path being walked closes a loop. Iterative, because lines can be long.
    """
    links: dict[str, list[tuple[str, str]]] = {}
    for fam, parents, kids in families:
        for parent in parents:
            links.setdefault(parent, []).extend((fam, kid) for kid in kids)
    loops: set[tuple[str, str]] = set()
    done: set[str] = set()
    for start in links:
        if start in done:
            continue
        on_path = {start}
        path = [(start, iter(links[start]))]
        while path:
            person, remaining = path[-1]
            link = next(remaining, None)
            if link is None:
                path.pop()
                on_path.discard(person)
                done.add(person)
            elif link[1] in on_path:
                loops.add(link)
            elif link[1] not in done:
                on_path.add(link[1])
                path.append((link[1], iter(links.get(link[1], ()))))
    return loops


def _flag(record: GedNode, tag: str) -> bool:
    node = record.child(tag)
    return node is not None and (node.value or "Y").strip().upper() in ("Y", "YES", "TRUE", "1")


def import_gedcom(
    db: Session, tree: FamilyTree, content: str, filename: str | None, file_hash: str
) -> ImportSummary:
    """`file_hash` is the SHA-256 of the upload's RAW bytes, computed once by
    the route — the same digest the duplicate-import guard matched against, so
    the archive row and that guard can never disagree."""
    content = content.replace("\x00", "")  # PostgreSQL text cannot hold NUL
    doc = parse_gedcom(content)
    warnings = list(doc.warnings)
    limits = _Limits(warnings)

    # Archive the raw upload for recovery/audit.
    db.add(
        GedcomFile(
            tree_id=tree.id,
            filename=filename,
            direction="import",
            content=content,
            file_hash=file_hash,
        )
    )
    # And remember it for the duplicate-import guard, which outlives the archive.
    db.execute(
        insert(ImportFingerprint)
        .values(tree_id=tree.id, file_hash=file_hash)
        .on_conflict_do_nothing()
    )

    # Shared note records: `1 NOTE @N1@` points at `0 @N1@ NOTE <text>`. Without
    # dereferencing, the literal string "@N1@" would be stored as the note.
    note_by_xref = {
        rec.xref: rec.value for rec in doc.records_with_tag("NOTE") if rec.xref is not None
    }

    def _notes(record: GedNode) -> str | None:
        """All NOTE children (not just the first), pointers dereferenced."""
        parts: list[str] = []
        for node in record.children_with("NOTE"):
            value = node.value or ""
            if _POINTER.match(value.strip()):
                value = note_by_xref.get(value.strip(), value)
            if value:
                parts.append(value)
        return "\n\n".join(parts) or None

    # Importing into a tree that already has records with the same xrefs (two
    # files both starting at @I1@) must not store duplicates — export would
    # emit two `0 @I1@ INDI` records. Colliding incoming xrefs are dropped
    # (export will generate fresh ones); in-file pointer resolution is
    # unaffected because it uses the document's own dict, not the stored value.
    existing_xrefs: set[str] = set()
    for model in (Individual, Family, Source):
        existing_xrefs.update(
            x
            for x in db.scalars(
                select(model.gedcom_xref).where(model.tree_id == tree.id, model.gedcom_xref.is_not(None))
            )
        )
    collided = 0

    def _storable_xref(xref: str) -> str | None:
        nonlocal collided
        if not _SAFE_XREF.match(xref):
            return None  # export would replace it anyway
        if xref in existing_xrefs:
            collided += 1
            return None
        existing_xrefs.add(xref)
        return xref

    # ----- Sources (SOUR) -------------------------------------------------
    source_by_xref: dict[str, Source] = {}
    sources_imported = 0
    for rec in doc.records_with_tag("SOUR"):
        if rec.xref is None:
            continue
        src = Source(
            id=uuid.uuid4(),
            tree_id=tree.id,
            title=limits.short("title", rec.value_of("TITL"), SOURCE_FIELD_MAX),
            author=limits.short("author", rec.value_of("AUTH"), SOURCE_FIELD_MAX),
            publisher=limits.short("publisher", rec.value_of("PUBL"), SOURCE_FIELD_MAX),
            date=limits.short("date", rec.value_of("DATE"), SOURCE_FIELD_MAX),
            notes=limits.notes(f"Source {rec.xref}", _notes(rec)),
            gedcom_xref=_storable_xref(rec.xref),
        )
        db.add(src)
        source_by_xref[rec.xref] = src
        sources_imported += 1

    # ----- Individuals (INDI) --------------------------------------------
    indi_by_xref: dict[str, Individual] = {}
    # (child xref, family xref) -> relation, from PEDI under the FAMC link.
    relation_by_link: dict[tuple[str, str], str] = {}
    citations_imported = 0
    for rec in doc.records_with_tag("INDI"):
        if rec.xref is None:
            continue
        if rec.xref in indi_by_xref:
            _warn(warnings, f"Duplicate individual xref {rec.xref}; keeping the first record")
            continue
        # The primary NAME is the first one NOT tagged TYPE married — some files
        # list the married name first, and taking it as the birth name would
        # swap the maiden name away.
        name_nodes = rec.children_with("NAME")
        primary = next(
            (
                n
                for n in name_nodes
                if (n.value_of("TYPE") or "").strip().lower() != "married"
            ),
            name_nodes[0] if name_nodes else None,
        )
        given, middle, surname, suffix = _split_name(primary.value if primary else None)
        if primary is not None:
            suffix = primary.value_of("NSFX") or suffix
        nickname = (primary.value_of("NICK") if primary else None) or None
        married_name: str | None = None
        for name_node in name_nodes:
            if (name_node.value_of("TYPE") or "").strip().lower() == "married":
                married_name = _split_name(name_node.value)[2]
                break
        birth_date, birth_place = _event(rec, "BIRT")
        death_date, death_place = _event(rec, "DEAT")
        # Absent SEX stays NULL (round-trips); junk normalizes to U.
        raw_sex = rec.value_of("SEX")
        sex = raw_sex.strip().upper()[:1] if raw_sex else None
        if sex is not None and sex not in ("M", "F", "U"):
            sex = "U"
        is_unknown = _flag(rec, "_UNKNOWN")
        indi = Individual(
            id=uuid.uuid4(),
            tree_id=tree.id,
            given_name=limits.short("given name", given, NAME_MAX),
            middle_name=limits.short("middle name", middle, NAME_MAX),
            surname=limits.short("surname", surname, NAME_MAX),
            name_suffix=limits.short("suffix", suffix, NAME_MAX),
            married_name=limits.short("married name", married_name, NAME_MAX),
            nickname=limits.short("nickname", nickname, NAME_MAX),
            sex=sex,
            birth_date=limits.short("birth date", birth_date, DATE_MAX),
            birth_place=limits.short("birth place", birth_place, PLACE_MAX),
            death_date=limits.short("death date", death_date, DATE_MAX),
            death_place=limits.short("death place", death_place, PLACE_MAX),
            age=limits.short("age", rec.value_of("_AGE"), AGE_MAX),
            notes=limits.notes(f"Individual {rec.xref}", _notes(rec)),
            gedcom_xref=_storable_xref(rec.xref),
            is_unknown=is_unknown,
        )
        db.add(indi)
        indi_by_xref[rec.xref] = indi

        # Child relation: PEDI under this person's FAMC link(s).
        for famc in rec.children_with("FAMC"):
            if not famc.value:
                continue
            pedi = (famc.value_of("PEDI") or "").strip().lower()
            if not pedi:
                continue
            relation = "biological" if pedi == "birth" else pedi
            if relation not in _RELATIONS:
                relation = "biological"
            relation_by_link[(rec.xref, famc.value.strip())] = relation

        # Source citations: level-1 SOUR pointers under the individual.
        for cit_node in rec.children_with("SOUR"):
            pointer = (cit_node.value or "").strip()
            src = source_by_xref.get(pointer)
            if src is None:
                if pointer:
                    _warn(warnings, f"Individual {rec.xref}: source {pointer} not found; citation skipped")
                continue
            db.add(
                Citation(
                    id=uuid.uuid4(),
                    source_id=src.id,
                    individual_id=indi.id,
                    page=limits.short("page", cit_node.value_of("PAGE"), SOURCE_FIELD_MAX),
                    notes=limits.notes(f"Individual {rec.xref}: a citation", _notes(cit_node)),
                )
            )
            citations_imported += 1

    # ----- Families (FAM) -------------------------------------------------
    unknown_spouses_created = 0
    children_links = 0

    def _unknown_spouse(sex: str, partner: Individual) -> Individual:
        nonlocal unknown_spouses_created
        partner_name = " ".join(p for p in [partner.given_name, partner.surname] if p)
        role = "Wife" if sex == "F" else "Husband"
        placeholder = Individual(
            id=uuid.uuid4(),
            tree_id=tree.id,
            given_name=f"Unknown {role} of {partner_name}".strip()[:NAME_MAX].rstrip(),
            sex=sex,
            is_unknown=True,
        )
        db.add(placeholder)
        unknown_spouses_created += 1
        return placeholder

    # First pass: who is in each family, before anything is written.
    members: dict[str, tuple[GedNode, str | None, str | None, list[str]]] = {}
    for rec in doc.records_with_tag("FAM"):
        if rec.xref is None:
            continue
        if rec.xref in members:
            _warn(warnings, f"Duplicate family xref {rec.xref}; keeping the first record")
            continue
        husb_ref = rec.value_of("HUSB")
        wife_ref = rec.value_of("WIFE")
        if husb_ref and husb_ref not in indi_by_xref:
            _warn(warnings, f"Family {rec.xref}: husband {husb_ref} not found")
            husb_ref = None
        if wife_ref and wife_ref not in indi_by_xref:
            _warn(warnings, f"Family {rec.xref}: wife {wife_ref} not found")
            wife_ref = None
        if husb_ref and husb_ref == wife_ref:
            _warn(warnings, f"Family {rec.xref}: husband and wife are the same person; kept once")
            wife_ref = None
        kids: list[str] = []
        for node in rec.children_with("CHIL"):
            child_ref = node.value
            if not child_ref:
                continue
            if child_ref not in indi_by_xref:
                _warn(warnings, f"Family {rec.xref}: child {child_ref} not found; skipped")
            elif child_ref in (husb_ref, wife_ref):
                # A person cannot be their own parent.
                _warn(
                    warnings,
                    f"Family {rec.xref}: child {child_ref} is also a parent of this family; skipped",
                )
            elif child_ref in kids:
                _warn(warnings, f"Family {rec.xref}: child {child_ref} is listed twice; kept once")
            else:
                kids.append(child_ref)
        if husb_ref is None and wife_ref is None and not kids:
            _warn(warnings, f"Family {rec.xref}: no resolvable members; skipped")
            continue
        members[rec.xref] = (rec, husb_ref, wife_ref, kids)

    # Only links within this file can loop: its people are all new to the tree.
    loops = _ancestry_loops(
        [(xref, [p for p in (h, w) if p], kids) for xref, (_, h, w, kids) in members.items()]
    )
    for fam_xref, child_ref in sorted(loops):
        _warn(
            warnings,
            f"Family {fam_xref}: child {child_ref} would be their own ancestor; link skipped",
        )

    partners: dict[str, tuple[Individual | None, Individual | None]] = {}
    for fam_xref, (_, husb_ref, wife_ref, kids) in members.items():
        husband = indi_by_xref[husb_ref] if husb_ref else None
        wife = indi_by_xref[wife_ref] if wife_ref else None
        # A family with children needs both parents represented; fill the
        # missing slot with an explicit unknown placeholder individual.
        if kids:
            if husband is None and wife is not None:
                husband = _unknown_spouse("M", wife)
            elif wife is None and husband is not None:
                wife = _unknown_spouse("F", husband)
        partners[fam_xref] = (husband, wife)

    # Individuals and sources must reach the database before the families that
    # reference them: Family carries no ORM relationship to Individual (only
    # raw husband_id/wife_id columns), so the unit of work does not order those
    # inserts itself. One extra flush, not a per-record round trip.
    db.flush()

    for fam_xref, (rec, _, _, kids) in members.items():
        husband, wife = partners[fam_xref]
        married_date, married_place = _event(rec, "MARR")
        div_node = rec.child("DIV")
        divorced_date = div_node.value_of("DATE") if div_node is not None else None
        order_raw = rec.value_of("_ORDER")
        try:
            marriage_order = int(order_raw) if order_raw else None
        except ValueError:
            marriage_order = None
        if order_raw and (marriage_order is None or not 0 <= marriage_order <= INT_MAX):
            _warn(warnings, f"Family {fam_xref}: marriage order {order_raw[:40]!r} is not usable; ignored")
            marriage_order = None

        fam = Family(
            id=uuid.uuid4(),
            tree_id=tree.id,
            husband_id=husband.id if husband else None,
            wife_id=wife.id if wife else None,
            married_date=limits.short("marriage date", married_date, DATE_MAX),
            married_place=limits.short("marriage place", married_place, PLACE_MAX),
            divorced_date=limits.short("divorce date", divorced_date, DATE_MAX),
            notes=limits.notes(f"Family {fam_xref}", _notes(rec)),
            gedcom_xref=_storable_xref(fam_xref),
            marriage_order=marriage_order,
            gap=_flag(rec, "_GAP"),
            unmarried=_flag(rec, "_UNMAR"),
        )
        db.add(fam)
        for order, child_ref in enumerate(kids, start=1):
            if (fam_xref, child_ref) in loops:
                continue
            db.add(
                Child(
                    family_id=fam.id,
                    individual_id=indi_by_xref[child_ref].id,
                    birth_order=order,
                    relation=relation_by_link.get((child_ref, fam_xref), "biological"),
                )
            )
            children_links += 1

    if collided:
        warnings.append(
            f"{collided} record id(s) already existed in this tree; the new copies "
            "will receive fresh ids on export"
        )
    if citations_imported:
        warnings.append(f"Imported {citations_imported} source citation(s)")

    # Keep only the newest few archived uploads.
    prune_gedcom_archive(db, tree.id, "import")
    db.commit()

    return ImportSummary(
        individuals_imported=len(indi_by_xref),
        families_imported=len(members),
        children_links=children_links,
        sources_imported=sources_imported,
        unknown_spouses_created=unknown_spouses_created,
        warnings=warnings,
    )
