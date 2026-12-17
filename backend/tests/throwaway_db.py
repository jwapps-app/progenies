"""Creates and drops the database a test run uses.

The suite writes to whatever database it is given, so it is never given one
that already exists: DATABASE_URL only says which SERVER to use. Every run
makes a database with a random name there, checks it is connected to exactly
that one, and drops it — by that name — at the end.
"""
from __future__ import annotations

import re
import secrets

from sqlalchemy import create_engine, text
from sqlalchemy.engine import URL, Engine, make_url

_NAME = re.compile(r"^progenies_test_[0-9a-f]{16}$")


def new_name() -> str:
    return f"progenies_test_{secrets.token_hex(8)}"


def url_for(server_url: str, name: str) -> URL:
    """The same server, another database. Anything that could redirect the
    connection elsewhere (a dbname/host query option) is refused."""
    if not _NAME.match(name):
        raise RuntimeError("Refusing to use a database this suite did not name")
    url = make_url(server_url)
    if url.get_backend_name() != "postgresql" or url.query:
        raise RuntimeError("DATABASE_URL must be a plain postgresql:// URL without options")
    return url.set(database=name)


def _admin(server_url: str) -> Engine:
    # CREATE/DROP DATABASE run from the server's own maintenance database and
    # can't run inside a transaction.
    url = url_for(server_url, new_name()).set(database="postgres")
    return create_engine(url, isolation_level="AUTOCOMMIT")


def create(server_url: str) -> tuple[str, URL]:
    name = new_name()
    url = url_for(server_url, name)
    admin = _admin(server_url)
    with admin.connect() as conn:
        conn.execute(text(f'CREATE DATABASE "{name}"'))
    admin.dispose()
    check = create_engine(url)
    with check.connect() as conn:
        actual = conn.scalar(text("SELECT current_database()"))
    check.dispose()
    if actual != name:
        raise RuntimeError("Refusing to run: connected to a database this suite did not create")
    return name, url


def drop(server_url: str, name: str) -> None:
    url_for(server_url, name)  # the name check
    admin = _admin(server_url)
    with admin.connect() as conn:
        conn.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
    admin.dispose()
