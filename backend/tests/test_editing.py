"""Edits that span records: merge, undo, relatives, concurrent changes, photos."""
import base64
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from helpers import Tree, ok

PNG = (
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk"
    "+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)


@pytest.fixture
def t(client, admin):
    return Tree(client, admin)


def _merge(t, keep, dup, combine=()):
    return t.req("POST", f"/individuals/{keep}/merge", {"duplicate_id": dup, "combine": list(combine)})


def _preview(t, keep, dup):
    return ok(t.req("GET", f"/individuals/{keep}/merge-preview/{dup}"))


# ----------------------------------------------------------------------- merge
def test_merge_leaves_separate_marriages_separate(t):
    s, d, k1, k2 = (t.person(x) for x in ("S", "D", "K1", "K2"))
    f1 = t.family(k1, husband_id=s, married_date="1900")
    f2 = t.family(k2, husband_id=s, married_date="1920", gap=True)
    before = t.families()
    assert _preview(t, s, d)["couples"] == []
    assert _merge(t, s, d).status_code == 204
    assert t.families() == before and set(before) == {f1, f2}


def test_merge_combines_only_the_marriages_asked_for(t):
    s, d, w, k1, k2 = (t.person(x) for x in ("S", "D", "W", "K1", "K2"))
    keep = t.family(k1, husband_id=s, wife_id=w, married_date="1900", notes="one")
    drop = t.family(k2, k1, husband_id=d, wife_id=w, married_date="1901", married_place="Rome", notes="two")
    (couple,) = _preview(t, s, d)["couples"]
    assert (couple["keep_family_id"], couple["drop_family_id"], couple["partner_id"]) == (keep, drop, w)
    assert [(c["field"], c["kept"], c["discarded"]) for c in couple["conflicts"]] == [("married_date", "1900", "1901")]
    pair = {"keep_family_id": keep, "drop_family_id": drop}
    # Only pairs the preview offered.
    assert _merge(t, s, d, [{"keep_family_id": drop, "drop_family_id": keep}]).status_code == 409
    assert _merge(t, s, d, [pair]).status_code == 204
    (fam,) = t.families().values()
    assert (fam["married_date"], fam["married_place"], fam["notes"]) == ("1900", "Rome", "one\n\ntwo")
    assert [(c["individual_id"], c["birth_order"]) for c in fam["children"]] == [(k1, 1), (k2, 2)]


def test_merge_without_combining_keeps_a_remarriage(t):
    s, d, w = (t.person(x) for x in ("S", "D", "W"))
    t.family(husband_id=s, wife_id=w, married_date="1900", divorced_date="1905")
    t.family(husband_id=d, wife_id=w, married_date="1910")
    assert _merge(t, s, d).status_code == 204
    assert sorted(f["married_date"] for f in t.families().values()) == ["1900", "1910"]


@pytest.mark.parametrize("flip", [False, True])
def test_merge_refuses_ancestor_and_descendant(t, flip):
    a, b, c = (t.person(x) for x in "ABC")
    t.family(b, husband_id=a)
    t.family(c, husband_id=b)
    before = t.snapshot()
    pair = (c, a) if flip else (a, c)
    assert _preview(t, *pair)["blocked"]
    assert _merge(t, *pair).status_code == 422
    assert t.snapshot() == before


def test_merge_reports_conflicts_and_keeps_both_notes(t):
    s = t.person("Ann", birth_date="1900", notes="first", sex="F")
    d = t.person("Anna", birth_date="1901", notes="second", sex="M", death_date="1980")
    assert {c["field"] for c in _preview(t, s, d)["conflicts"]} == {"given_name", "birth_date", "sex"}
    assert _merge(t, s, d).status_code == 204
    (p,) = t.people().values()
    assert (p["given_name"], p["birth_date"], p["death_date"], p["notes"]) == ("Ann", "1900", "1980", "first\n\nsecond")


def test_merge_keeps_not_a_duplicate_decisions(t):
    s, d, other = (t.person("Same", surname="Name", birth_date="1900") for _ in range(3))
    assert t.req("POST", "/duplicates/dismiss", {"id_a": d, "id_b": other}).status_code < 300
    assert _merge(t, s, d).status_code == 204
    assert other not in t.req("GET", "/duplicates").text


# ------------------------------------------------------------------------ undo
def _rich_tree(t):
    mum, dad, me, wife, k1, k2, lone = (t.person(x, notes=f"note {x}") for x in ("Mum", "Dad", "Me", "Wife", "K1", "K2", "Lone"))
    t.family(me, husband_id=dad, wife_id=mum, notes="origin")
    t.family(k1, k2, husband_id=me, wife_id=wife, married_date="1950", notes="wed", gedcom_xref="@F9@")
    t.family(lone, husband_id=me, gap=True)
    src = ok(t.req("POST", "/sources", {"title": "Book"}), 201)["id"]
    ok(t.req("POST", f"/individuals/{me}/citations", {"source_id": src, "page": "7", "notes": "n"}), 201)
    ok(t.req("PUT", f"/individuals/{me}", {"photo_url": PNG}))
    return me, wife, k1


def test_undoing_a_deleted_person_restores_everything(t):
    me, *_ = _rich_tree(t)
    before = t.snapshot()
    undo = ok(t.req("DELETE", f"/individuals/{me}"))["undo_id"]
    assert t.snapshot() != before
    assert ok(t.req("POST", f"/restore/{undo}")) == {"skipped": []}
    assert t.snapshot() == before
    assert ok(t.req("GET", f"/individuals/{me}"))["photo_url"] == PNG
    assert t.req("POST", f"/restore/{undo}").status_code == 404


def test_deleting_an_only_child_leaves_no_empty_family(t):
    """Undoing "add child" deletes the child; the single-parent family made for
    it must go too, and come back if that delete is itself undone."""
    me = t.person("Me")
    kid = _add(t, me, "child")["person"]["id"]
    before = t.snapshot()
    undo = ok(t.req("DELETE", f"/individuals/{kid}"))["undo_id"]
    assert t.families() == {}
    assert ok(t.req("POST", f"/restore/{undo}")) == {"skipped": []}
    assert t.snapshot() == before


def test_undoing_a_deleted_family_restores_it(t):
    _rich_tree(t)
    before = t.snapshot()
    for fid in before[1]:
        undo = ok(t.req("DELETE", f"/families/{fid}"))["undo_id"]
        assert ok(t.req("POST", f"/restore/{undo}")) == {"skipped": []}
        assert t.snapshot() == before


def test_undo_says_what_no_longer_fits(t):
    me, wife, k1 = _rich_tree(t)
    fam = next(f for f in t.families().values() if f["wife_id"] == wife)
    undo = ok(t.req("DELETE", f"/families/{fam['id']}"))["undo_id"]
    ok(t.req("DELETE", f"/individuals/{k1}"))
    assert ok(t.req("POST", f"/restore/{undo}"))["skipped"] == ["a child who has since been deleted"]
    assert len(t.families()[fam["id"]]["children"]) == 1


def test_undo_cannot_create_a_loop(t):
    a, b = t.person("A"), t.person("B")
    undo = ok(t.req("DELETE", f"/families/{t.family(b, husband_id=a)}"))["undo_id"]
    t.family(a, husband_id=b)
    before = t.snapshot()
    assert t.req("POST", f"/restore/{undo}").status_code == 409
    assert t.snapshot() == before


def test_undo_belongs_to_its_tree_and_editors(client, admin, t):
    undo = ok(t.req("DELETE", f"/individuals/{t.person('X')}"))["undo_id"]
    assert Tree(client, admin).req("POST", f"/restore/{undo}").status_code == 404
    assert client.post(f"{t.url}/restore/{undo}").status_code == 401
    ok(t.req("POST", f"/restore/{undo}"))


# ------------------------------------------------------------------- relatives
def _add(t, anchor, relationship, name="New", code=201, **extra):
    sex = extra.pop("sex", None)
    return ok(t.req("POST", f"/individuals/{anchor}/relatives", {"relationship": relationship, "person": {"given_name": name, "sex": sex}, **extra}), code)


def test_add_each_kind_of_relative(t):
    me = t.person("Me", sex="F")
    spouse = _add(t, me, "spouse", sex="M", unmarried=True)
    fam = t.families()[spouse["family_id"]]
    assert (fam["wife_id"], fam["husband_id"], fam["unmarried"]) == (me, spouse["person"]["id"], True)
    kid = _add(t, me, "child", family_id=fam["id"], relation="adopted")
    assert t.families()[fam["id"]]["children"] == [{"individual_id": kid["person"]["id"], "birth_order": 1, "relation": "adopted"}]
    far_id = _add(t, me, "descendant")["family_id"]
    far = t.families()[far_id]
    assert far["gap"] and far["wife_id"] == me and far["marriage_order"] == 2
    # Two parents end up as one couple, whichever sexes were given.
    first, second = _add(t, me, "parent", sex="F"), _add(t, me, "parent", sex="F")
    assert first["family_id"] == second["family_id"]
    origin = t.families()[first["family_id"]]
    assert {origin["husband_id"], origin["wife_id"]} == {first["person"]["id"], second["person"]["id"]}


def test_failed_relative_leaves_nobody_behind(t):
    me, a, b = t.person("Me"), t.person("A"), t.person("B")
    other = t.family(husband_id=a, wife_id=b)
    before = t.snapshot()
    _add(t, me, "child", family_id=other, code=409)
    _add(t, me, "child", family_id=str(uuid.uuid4()), code=409)
    assert t.snapshot() == before


def test_marriage_order_is_set_as_a_whole(t):
    me = t.person("Me")
    fams = [t.family(husband_id=me, wife_id=t.person(f"W{i}")) for i in range(3)]
    order = [fams[2], fams[0], fams[1]]
    url = f"/individuals/{me}/marriage-order"
    assert t.req("PUT", url, {"family_ids": order}).status_code == 204
    assert [t.families()[f]["marriage_order"] for f in order] == [1, 2, 3]
    assert t.req("PUT", url, {"family_ids": order[:2]}).status_code == 409


def test_citation_and_its_new_source_are_one_step(t):
    me = t.person("Me")
    url = f"/individuals/{me}/citations"
    assert t.req("POST", url, {"new_source": {"title": "B"}, "page": "x" * 600}).status_code == 422
    assert ok(t.req("GET", "/sources")) == []
    ok(t.req("POST", url, {"new_source": {"title": "B"}, "page": "1"}), 201)
    assert len(ok(t.req("GET", "/sources"))) == len(t.citations(me)) == 1
    assert t.req("POST", url, {"page": "1"}).status_code == 422


# ------------------------------------------------------------ concurrent edits
def test_stale_child_list_is_refused(t):
    p, a, b, new = (t.person(x) for x in ("P", "A", "B", "NEW"))
    fid = t.family(a, b, husband_id=p)
    seen = t.families()[fid]["children"]
    put = lambda kids: t.req("PUT", f"/families/{fid}", {"children": kids, "expected": {"children": seen}})
    ok(put([*seen, {"individual_id": new, "birth_order": 3}]))
    assert put(seen[::-1]).status_code == 409
    assert new in {c["individual_id"] for c in t.families()[fid]["children"]}
    # A client that doesn't say what it saw can't replace the list at all.
    assert t.req("PUT", f"/families/{fid}", {"children": seen}).status_code == 422


def test_stale_parent_slot_is_refused(t):
    p, a, b, k = (t.person(x) for x in "PABK")
    fid = t.family(k, husband_id=p)
    put = lambda wife: t.req("PUT", f"/families/{fid}", {"wife_id": wife, "expected": {"husband_id": p, "wife_id": None}})
    ok(put(a))
    assert put(b).status_code == 409
    assert t.families()[fid]["wife_id"] == a


def test_simultaneous_edits_cannot_make_a_loop(t):
    """Each of these is fine alone; together A and B would be each other's
    parent."""
    for _ in range(8):
        a, b = t.person("A"), t.person("B")
        with ThreadPoolExecutor(2) as pool:
            codes = list(pool.map(
                lambda pc: t.req("POST", "/families", {"husband_id": pc[0], "children": [{"individual_id": pc[1]}]}, client=TestClient(t.c.app)).status_code,
                [(a, b), (b, a)],
            ))
        assert sorted(codes) == [201, 422]


# ----------------------------------------------------- which parents are shown
@pytest.mark.parametrize("order", [(0, 1), (1, 0)])
def test_birth_parents_are_shown_whatever_the_order_added(t, order):
    kid, bio, adopt = (t.person(x) for x in ("K", "Bio", "Adopt"))
    specs = [(bio, "biological"), (adopt, "adopted")]
    for i in order:
        t.family({"individual_id": kid, "relation": specs[i][1]}, husband_id=specs[i][0])
    chart = ok(t.req("GET", f"/ancestors/{kid}"))
    assert [p["id"] for p in chart["children"]] == [bio]


def test_existing_loop_still_draws(t):
    """Trees saved by older versions may contain one."""
    from database import SessionLocal
    from models import Child, Family

    a, b = t.person("A"), t.person("B")
    t.family(b, husband_id=a)
    with SessionLocal() as db:
        fam = Family(tree_id=uuid.UUID(t.id), husband_id=uuid.UUID(b))
        db.add(fam)
        db.flush()
        db.add(Child(family_id=fam.id, individual_id=uuid.UUID(a)))
        db.commit()
    ok(t.req("GET", f"/ancestors/{a}"))
    ok(t.req("GET", f"/descendants/{a}"))


# ---------------------------------------------------------------------- photos
def _data_url(kind, data):
    return f"data:image/{kind};base64,{base64.b64encode(data).decode()}"


@pytest.mark.parametrize(
    "value",
    [
        _data_url("svg+xml", b"<svg onload='x'/>"),
        _data_url("jpeg", b"ABC"),
        _data_url("jpeg", base64.b64decode(PNG.split(",")[1])),
        _data_url("gif", b"GIF89a\xff\xff\xff\xff" + b"\0" * 40),
        "data:image/png,not base64",
        "https://example.org/a.png",
    ],
)
def test_photos_must_be_small_raster_images(t, value):
    assert t.req("POST", "/individuals", {"given_name": "P", "photo_url": value}).status_code == 422


def test_photo_batch_has_a_total_size_limit(t, monkeypatch):
    import routers.individuals as individuals

    ids = [t.person(str(i), photo_url=PNG) for i in range(3)]
    monkeypatch.setattr(individuals, "PHOTO_BATCH_MAX_CHARS", len(PNG) * 2)
    assert t.req("POST", "/photos", {"ids": ids}).status_code == 413
    assert len(ok(t.req("POST", "/photos", {"ids": ids[:2]}))) == 2
