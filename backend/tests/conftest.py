"""Test fixtures: a TestClient against a database made for this run.

DATABASE_URL says which Postgres SERVER to use; its database part is ignored
and no existing database is opened (see throwaway_db.py). The role needs
permission to create databases. Locally:

    DATABASE_URL=postgresql://kindred:kindred@localhost:5432/postgres \
        python -m pytest tests/
"""
import os
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import throwaway_db

_SERVER_URL = os.environ.get("DATABASE_URL", "")
if not _SERVER_URL:
    raise RuntimeError("Set DATABASE_URL to a Postgres server where test databases can be created")

_created: list[str] = []


def _new_database() -> str:
    name, url = throwaway_db.create(_SERVER_URL)
    _created.append(name)
    return url.render_as_string(hide_password=False)


SETUP_TOKEN = "test-setup-token"

# Must be set before config/app import (pydantic reads env at import time).
os.environ["DATABASE_URL"] = _new_database()
os.environ["BOOTSTRAP_TOKEN"] = SETUP_TOKEN
os.environ.setdefault("SECRET_KEY", "test-secret-key-not-for-production")
os.environ.setdefault("BCRYPT_ROUNDS", "4")  # fast hashing for tests
os.environ.setdefault("COOKIE_SECURE", "false")  # TestClient runs over http

import pytest
from fastapi.testclient import TestClient


def pytest_unconfigure(config):
    while _created:
        throwaway_db.drop(_SERVER_URL, _created.pop())


@pytest.fixture(scope="session")
def client():
    from main import app

    # Entering the context runs the startup hook (create_all + migrations).
    with TestClient(app) as c:
        yield c


@pytest.fixture(scope="session")
def admin(client):
    """Create the first (admin) account the way a deployment does, with the
    setup token, and return its auth headers."""
    r = client.post(
        "/auth/register",
        json={"username": "admin", "password": "password123", "bootstrap_token": SETUP_TOKEN},
    )
    assert r.status_code == 201, r.text
    r = client.post("/auth/login", json={"username": "admin", "password": "password123"})
    assert r.status_code == 200, r.text
    tok = r.json()["access_token"]
    return {"Authorization": f"Bearer {tok}"}


@pytest.fixture
def empty_server(client):
    """The app against a second, brand-new database with no accounts in it."""
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from database import Base, get_db

    engine = create_engine(_new_database())
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine, autoflush=False)

    def _get_db():
        with session() as db:
            yield db

    client.app.dependency_overrides[get_db] = _get_db
    try:
        yield TestClient(client.app)
    finally:
        del client.app.dependency_overrides[get_db]
        engine.dispose()


@pytest.fixture(autouse=True)
def _reset_rate_limits(client):
    """Counters are shared by every test: one that deliberately trips a limit
    must not leave the next locked out."""
    from sqlalchemy import delete

    from database import SessionLocal
    from models import RateCounter

    yield
    with SessionLocal() as db:
        db.execute(delete(RateCounter))
        db.commit()
