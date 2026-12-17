"""Setup of the first account, concurrent session use, and shared throttling."""
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

import throwaway_db
from config import settings
from conftest import SETUP_TOKEN
from helpers import PASSWORD, ok


def _together(n, fn):
    """Run fn(0..n-1) at the same moment in n threads."""
    gate = threading.Barrier(n)

    def run(i):
        gate.wait()
        return fn(i)

    with ThreadPoolExecutor(n) as pool:
        return list(pool.map(run, range(n)))


def _with_cookie(app, token):
    c = TestClient(app)
    c.cookies.set("refresh_token", token, domain="testserver.local", path="/auth")
    return c


def _cookie(c):
    return next((k.value for k in c.cookies.jar if k.name == "refresh_token"), None)


def _device(client, username, password=PASSWORD):
    c = TestClient(client.app)
    body = ok(c.post("/auth/login", json={"username": username, "password": password}))
    return c, {"Authorization": f"Bearer {body['access_token']}"}


def _user(client, admin, username):
    return ok(client.post("/api/users", headers=admin, json={"username": username, "password": PASSWORD}), 201)["id"]


# ---------------------------------------------------------------- first account
def _register(c, name="first", token=SETUP_TOKEN):
    return c.post("/auth/register", json={"username": name, "password": PASSWORD, "bootstrap_token": token})


def test_setup_needs_the_token_then_closes(empty_server):
    c = empty_server
    assert ok(c.get("/auth/registration")) == {"open": True, "token_required": True, "needs_configuration": False}
    assert _register(c, token="wrong").status_code == 403
    assert _register(c, token=None).status_code == 403
    assert ok(_register(c), 201)["is_admin"] is True
    assert ok(c.get("/auth/registration"))["open"] is False
    assert _register(c, "second").status_code == 403


def test_setup_is_refused_without_a_configured_token(empty_server, monkeypatch):
    monkeypatch.setattr(settings, "BOOTSTRAP_TOKEN", "")
    c = empty_server
    assert ok(c.get("/auth/registration")) == {"open": False, "token_required": False, "needs_configuration": True}
    r = _register(c, token=None)
    assert r.status_code == 403 and "BOOTSTRAP_TOKEN" in r.json()["detail"]
    monkeypatch.setattr(settings, "ALLOW_OPEN_BOOTSTRAP", True)
    assert ok(c.get("/auth/registration"))["open"] is True
    ok(_register(c, token=None), 201)


def test_concurrent_setup_creates_one_account(empty_server):
    codes = _together(5, lambda i: _register(empty_server, f"racer{i}").status_code)
    assert sorted(codes) == [201, 403, 403, 403, 403]


# --------------------------------------------------------------------- refresh
def test_two_tabs_refreshing_together_stay_signed_in(client, admin):
    _user(client, admin, "tabs")
    for _ in range(10):
        device, headers = _device(client, "tabs")
        tabs = [_with_cookie(client.app, _cookie(device)) for _ in range(2)]
        rs = _together(2, lambda i: tabs[i].post("/auth/refresh"))
        assert sorted(r.status_code for r in rs) == [200, 409]
        loser, winner = sorted(range(2), key=lambda i: rs[i].status_code == 200)
        # The refused tab is given nothing, and its browser now holds the
        # winner's cookie, so its retry works.
        assert "set-cookie" not in rs[loser].headers and "access_token" not in rs[loser].json()
        ok(_with_cookie(client.app, _cookie(tabs[winner])).post("/auth/refresh"))
        assert client.get("/auth/me", headers=headers).status_code == 200


def test_password_reset_racing_a_refresh_leaves_no_live_session(client, admin):
    uid = _user(client, admin, "reset_race")
    for i in range(10):
        old = PASSWORD if i == 0 else f"password-{i - 1}"
        device, _ = _device(client, "reset_race", old)

        def act(which):
            if which == 0:
                return client.post(f"/api/users/{uid}/password", headers=admin, json={"password": f"password-{i}"})
            return device.post("/auth/refresh")

        reset, refreshed = _together(2, act)
        assert reset.status_code == 204
        if refreshed.status_code == 200:
            token = refreshed.json()["access_token"]
            assert client.get("/auth/me", headers={"Authorization": f"Bearer {token}"}).status_code == 401
        assert device.post("/auth/refresh").status_code == 401


def test_logout_ends_every_token_of_that_login_only(client, admin):
    _user(client, admin, "lineage")
    laptop, _ = _device(client, "lineage")
    phone, _ = _device(client, "lineage")
    stale_tab = _with_cookie(client.app, _cookie(laptop))
    ok(laptop.post("/auth/refresh"))
    successor = _cookie(laptop)
    # Logging out from a tab still holding the previous token ends its successor.
    assert stale_tab.post("/auth/logout").status_code == 204
    assert _with_cookie(client.app, successor).post("/auth/refresh").status_code == 401


def test_logout_leaves_other_devices_alone(client, admin):
    _user(client, admin, "two_devices")
    laptop, _ = _device(client, "two_devices")
    phone, _ = _device(client, "two_devices")
    assert laptop.post("/auth/logout").status_code == 204
    ok(phone.post("/auth/refresh"))


# ------------------------------------------------------------------ throttling
def test_parallel_guesses_cannot_exceed_the_cap(client, admin):
    _user(client, admin, "burst")
    codes = _together(
        16, lambda _: TestClient(client.app).post("/auth/login", json={"username": "burst", "password": "no"}).status_code
    )
    assert codes.count(401) <= 10 and codes.count(429) >= 6


def test_counters_are_shared_through_the_database(client):
    """Two server processes have nothing in common but the database, so the
    count must be there rather than in either one's memory."""
    from database import SessionLocal
    from services import rate_limit

    with SessionLocal() as one, SessionLocal() as two:
        assert rate_limit.hit(one, ["ip:shared"], 60)["ip:shared"] == 1
        assert rate_limit.hit(two, ["ip:shared"], 60)["ip:shared"] == 2
        assert rate_limit.current(one, ["ip:shared"])["ip:shared"] == 2
        assert rate_limit.hit(one, ["ip:expired"], -1)["ip:expired"] == 1
        assert rate_limit.hit(one, ["ip:expired"], 60)["ip:expired"] == 1


# ------------------------------------------------------------ the test database
@pytest.mark.parametrize(
    "url",
    [
        "postgresql://u:p@localhost/x?dbname=genealogy",
        "postgresql://u:p@localhost/x?host=prod",
        "sqlite:///progenies_test.db",
    ],
)
def test_suite_refuses_urls_that_could_point_elsewhere(url):
    with pytest.raises(RuntimeError):
        throwaway_db.url_for(url, throwaway_db.new_name())


def test_suite_only_ever_opens_databases_it_named():
    for name in ("genealogy", "genealogy_test", "progenies_test", "progenies_test_x", 'progenies_test_0"; --'):
        with pytest.raises(RuntimeError):
            throwaway_db.url_for("postgresql://u:p@localhost/latest", name)
    name = throwaway_db.new_name()
    assert throwaway_db.url_for("postgresql://u:p@localhost/latest", name).database == name
    assert throwaway_db._NAME.match(str(settings.DATABASE_URL).rsplit("/", 1)[1])
