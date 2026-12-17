"""Shared request helpers."""
import io

PASSWORD = "password123"
GED_HEAD = "0 HEAD\n1 GEDC\n2 VERS 5.5\n1 CHAR UTF-8\n"


def ok(r, code: int = 200):
    assert r.status_code == code, f"{r.status_code}: {r.text[:400]}"
    return r.json() if r.content else None


class Tree:
    """One tree and the requests tests make against it."""

    def __init__(self, client, headers, name="T"):
        self.c, self.h = client, headers
        self.id = ok(client.post("/api/trees", headers=headers, json={"name": name}), 201)["id"]
        self.url = f"/api/trees/{self.id}"

    def req(self, method, path, json=None, client=None):
        return (client or self.c).request(method, self.url + path, headers=self.h, json=json)

    def person(self, name, **fields) -> str:
        return ok(self.req("POST", "/individuals", {"given_name": name, **fields}), 201)["id"]

    def family(self, *kids, **fields) -> str:
        body = {"children": [k if isinstance(k, dict) else {"individual_id": k, "birth_order": i} for i, k in enumerate(kids, 1)], **fields}
        return ok(self.req("POST", "/families", body), 201)["id"]

    def people(self) -> dict[str, dict]:
        return {p["id"]: p for p in ok(self.req("GET", "/individuals?include_details=true"))}

    def families(self) -> dict[str, dict]:
        return {f["id"]: f for f in ok(self.req("GET", "/families"))}

    def citations(self, pid) -> list[dict]:
        return ok(self.req("GET", f"/individuals/{pid}/citations"))

    def upload(self, body, force=False, client=None):
        return (client or self.c).post(
            f"{self.url}/import" + ("?force=true" if force else ""),
            headers=self.h,
            files={"file": ("a.ged", io.BytesIO((GED_HEAD + body + "0 TRLR\n").encode()), "text/plain")},
        )

    def export(self) -> str:
        r = self.req("GET", "/export")
        assert r.status_code == 200
        return r.text

    def snapshot(self):
        """Everything a user could notice, for before/after comparison."""
        fams = self.families()
        for f in fams.values():
            f["children"] = sorted(f["children"], key=lambda c: c["individual_id"])
            f.pop("updated_at", None)
        people = self.people()
        cites = {pid: sorted(self.citations(pid), key=lambda c: c["id"]) for pid in people}
        for p in people.values():
            p.pop("updated_at", None)
        return people, fams, cites
