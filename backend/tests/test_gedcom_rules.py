"""Imported data obeys the app's own rules, and exports lose nothing."""
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from helpers import Tree, ok


def _people(n, **extra):
    return "".join(f"0 @I{i}@ INDI\n1 NAME P{i}\n" for i in range(1, n + 1))


def _readable(t: Tree):
    """Every view of the tree must work, for every person in it."""
    for pid in t.people():
        ok(t.req("GET", f"/individuals/{pid}"))
        ok(t.req("GET", f"/descendants/{pid}"))
        ok(t.req("GET", f"/ancestors/{pid}"))
    ok(t.req("GET", "/warnings/dismissed"))
    return t.families(), t.export()


def test_long_fields_are_shortened_with_the_full_text_kept(client, admin):
    t = Tree(client, admin)
    long_name, long_date, long_place = "x" * 201, "ABT " + "1" * 80, "y" * 600
    s = ok(t.upload(
        f"0 @S1@ SOUR\n1 TITL {'t' * 700}\n"
        f"0 @I1@ INDI\n1 NAME {long_name} /S/\n1 BIRT\n2 DATE {long_date}\n2 PLAC {long_place}\n1 NOTE Original\n"
    ))
    assert any("@I1@" in w for w in s["warnings"]) and any("@S1@" in w for w in s["warnings"])
    (p,) = t.people().values()
    assert len(p["given_name"]) == 200 and len(p["birth_date"]) <= 64 and len(p["birth_place"]) == 512
    assert p["notes"].startswith("Original") and all(x in p["notes"] for x in (long_name, long_date, long_place))
    _readable(t)
    # ...and the record can be saved again from the edit form.
    body = {k: v for k, v in p.items() if k not in ("id", "tree_id", "created_at", "updated_at")}
    ok(t.req("PUT", f"/individuals/{p['id']}", body))


def test_notes_too_long_refuse_the_file_and_store_nothing(client, admin):
    t = Tree(client, admin)
    r = t.upload(_people(1) + "0 @I9@ INDI\n1 NAME Z\n1 NOTE " + "n" * 65_537 + "\n")
    assert r.status_code == 422 and "@I9@" in r.json()["detail"]
    assert t.people() == {}
    # The refusal isn't remembered as an import.
    ok(t.upload(_people(1)))


def test_shared_note_cannot_expand_without_bound(client, admin):
    t = Tree(client, admin)
    big = "0 @N1@ NOTE " + "n" * 60_000 + "\n"
    body = big + "".join(f"0 @I{i}@ INDI\n1 NOTE @N1@\n" for i in range(1000))
    assert t.upload(body).status_code == 422
    assert t.people() == {}


@pytest.mark.parametrize(
    "fam, families, links, word",
    [
        ("1 HUSB @I1@\n1 CHIL @I2@\n1 CHIL @I2@\n", 1, 1, "twice"),
        ("1 HUSB @I1@\n1 WIFE @I1@\n", 1, 0, "same person"),
        ("1 HUSB @I1@\n1 WIFE @I1@\n1 CHIL @I2@\n", 1, 1, "same person"),
        ("1 HUSB @I1@\n1 _ORDER -1\n", 1, 0, "order"),
        ("1 HUSB @I1@\n1 _ORDER 99999999999\n", 1, 0, "order"),
        ("1 HUSB @I1@\n1 CHIL @I2@\n0 @F2@ FAM\n1 HUSB @I2@\n1 CHIL @I1@\n", 2, 1, "ancestor"),
        ("1 HUSB @I1@\n1 CHIL @I2@\n0 @F2@ FAM\n1 WIFE @I2@\n1 CHIL @I3@\n0 @F3@ FAM\n1 HUSB @I3@\n1 CHIL @I1@\n", 3, 2, "ancestor"),
    ],
)
def test_impossible_links_are_dropped_with_a_warning(client, admin, fam, families, links, word):
    t = Tree(client, admin)
    s = ok(t.upload(_people(3) + "0 @F1@ FAM\n" + fam))
    assert any(word in w for w in s["warnings"]), s["warnings"]
    fams, _ = _readable(t)
    assert len(fams) == families and sum(len(f["children"]) for f in fams.values()) == links == s["children_links"]
    for f in fams.values():
        assert f["husband_id"] != f["wife_id"]
        assert f["marriage_order"] is None or f["marriage_order"] >= 0


def test_nul_bytes_do_not_break_an_import(client, admin):
    t = Tree(client, admin)
    ok(t.upload("0 @I1@ INDI\n1 NAME A\x00da\n"))
    assert [p["given_name"] for p in t.people().values()] == ["Ada"]


def test_round_trip_keeps_every_field(client, admin):
    t = Tree(client, admin)
    tricky = "a" * 232 + "@@tail\n@start of line\n" + "b" * 232 + "@one"
    src = ok(t.req("POST", "/sources", {"title": "@title", "author": "@@a", "notes": tricky}), 201)["id"]
    pid = t.person(
        "Ann", middle_name="Bea", surname="Smith", name_suffix="Jr.", married_name="Jones", nickname="@nick",
        sex="F", birth_date="@#DJULIAN@ 25 MAR 1700", birth_place="@place", age="930", notes=tricky,
    )
    ok(t.req("POST", f"/individuals/{pid}/citations", {"source_id": src, "page": "@p", "notes": tricky}), 201)
    out = t.export()
    assert max(len(line) for line in out.splitlines()) <= 255
    t2 = Tree(client, admin)
    ok(t2.upload(out.split("0 TRLR")[0].split("1 CHAR UTF-8\n")[1]))
    (before,), (after,) = t.people().values(), t2.people().values()
    same = [k for k in before if k not in ("id", "tree_id", "created_at", "updated_at", "gedcom_xref")]
    assert {k: after[k] for k in same} == {k: before[k] for k in same}
    (c1,), (c2,) = t.citations(pid), t2.citations(after["id"])
    assert (c2["page"], c2["notes"]) == (c1["page"], c1["notes"])


def test_suffix_is_read_from_either_place(client, admin):
    t = Tree(client, admin)
    ok(t.upload(
        "0 @I1@ INDI\n1 NAME John /Smith/ Jr.\n0 @I2@ INDI\n1 NAME Al /Roe/\n2 NSFX III\n0 @I3@ INDI\n1 NAME /Poe/ Edgar\n"
    ))
    assert {(p["given_name"], p["surname"], p["name_suffix"]) for p in t.people().values()} == {
        ("John", "Smith", "Jr."), ("Al", "Roe", "III"), ("Edgar", "Poe", None)
    }
    assert "1 NAME John /Smith/ Jr." in t.export()


def test_export_ids_are_unique_across_record_types(client, admin):
    t = Tree(client, admin)
    # Each id is the one the exporter would otherwise generate for another type.
    p = t.person("P", gedcom_xref="@F1@")
    ok(t.req("POST", "/sources", {"title": "S", "gedcom_xref": "@I1@"}), 201)
    t.person("Q")
    t.family(husband_id=p, gedcom_xref="@S1@")
    t.family(husband_id=p)
    ids = [line.split()[1] for line in t.export().splitlines() if line.startswith("0 @")]
    assert len(ids) == len(set(ids)) == 5 and {"@F1@", "@I1@", "@S1@"} <= set(ids)
    assert t.export() == t.export()


def test_old_imports_are_remembered_beyond_the_archive(client, admin):
    t = Tree(client, admin)
    for i in range(7):
        ok(t.upload(f"0 @I1@ INDI\n1 NAME P{i}\n"))
    assert t.upload("0 @I1@ INDI\n1 NAME P0\n").status_code == 409
    assert len(t.people()) == 7
    ok(t.upload("0 @I1@ INDI\n1 NAME P0\n", force=True))
    assert len(t.people()) == 8


def test_simultaneous_identical_imports_are_applied_once(client, admin):
    t = Tree(client, admin)
    body = _people(400)
    with ThreadPoolExecutor(3) as pool:
        codes = list(pool.map(lambda _: t.upload(body, client=TestClient(client.app)).status_code, range(3)))
    assert sorted(codes) == [200, 409, 409]
    assert len(t.people()) == 400


def test_charts_work_at_any_depth(client, admin):
    n = 1200
    t = Tree(client, admin)
    ok(t.upload(_people(n) + "".join(f"0 @F{i}@ FAM\n1 HUSB @I{i}@\n1 CHIL @I{i + 1}@\n" for i in range(1, n))))
    ids = {p["given_name"]: pid for pid, p in t.people().items()}
    # Compared as text: Python's own JSON reader gives up at this depth.
    r = t.req("GET", f"/descendants/{ids['P1']}")
    assert r.status_code == 200 and ids[f"P{n}"] in r.text and f'"generation":{n - 1}' in r.text
    r = t.req("GET", f"/ancestors/{ids[f'P{n}']}")
    assert r.status_code == 200 and ids["P1"] in r.text and f'"generation":{n - 1}' in r.text
