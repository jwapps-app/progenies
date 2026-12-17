"""Genealogy PWA — FastAPI application entrypoint."""
import logging
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import func, select, text
from sqlalchemy.exc import IntegrityError, OperationalError, ProgrammingError

from auth.router import router as auth_router
from config import settings
from database import Base, engine
from routers.duplicates import router as duplicates_router
from routers.families import router as families_router
from routers.gedcom import router as gedcom_router
from routers.users import router as users_router
from routers.individuals import router as individuals_router
from routers.relatives import router as relatives_router
from routers.trees import router as trees_router
from routers.undo import router as undo_router
from routers.visualization import router as visualization_router
from routers.public import router as public_router
from routers.sources import router as sources_router
from routers.warnings import router as warnings_router

# Ensure all models are imported so create_all sees them.
import models  # noqa: F401, E402
from models import User  # noqa: E402

# Startup messages go through uvicorn's own logger so they land in the same
# stream (and format) as its "Application startup complete" line — a plain
# module logger has no handler configured under uvicorn.
_log = logging.getLogger("uvicorn.error")

# Idempotent additive migrations applied at startup (pre-Alembic). create_all
# only creates missing tables, so new columns on existing tables are added here.
# Each statement must be safe to run repeatedly (IF NOT EXISTS).
_LIGHTWEIGHT_MIGRATIONS = (
    "ALTER TABLE individuals ADD COLUMN IF NOT EXISTS middle_name TEXT",
    "ALTER TABLE individuals ADD COLUMN IF NOT EXISTS age TEXT",
    "ALTER TABLE families ADD COLUMN IF NOT EXISTS marriage_order INTEGER",
    "ALTER TABLE families ADD COLUMN IF NOT EXISTS gap BOOLEAN NOT NULL DEFAULT FALSE",
    "ALTER TABLE families ADD COLUMN IF NOT EXISTS unmarried BOOLEAN NOT NULL DEFAULT FALSE",
    "ALTER TABLE children ADD COLUMN IF NOT EXISTS relation TEXT NOT NULL DEFAULT 'biological'",
    "ALTER TABLE individuals ADD COLUMN IF NOT EXISTS photo_url TEXT",
    "ALTER TABLE individuals ADD COLUMN IF NOT EXISTS married_name TEXT",
    "ALTER TABLE individuals ADD COLUMN IF NOT EXISTS nickname TEXT",
    # Spouse lookups (visualization, merge) filter families by husband/wife —
    # without these every such query is a sequential scan of all families.
    "CREATE INDEX IF NOT EXISTS ix_families_husband_id ON families (husband_id)",
    "CREATE INDEX IF NOT EXISTS ix_families_wife_id ON families (wife_id)",
    # Child->family lookups (ancestor CTE walks child rows by individual).
    "CREATE INDEX IF NOT EXISTS ix_children_individual_id ON children (individual_id)",
    # First-account-is-admin: add the flag, and on existing installs promote the
    # earliest account if no admin exists yet (safe to run repeatedly).
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT FALSE",
    # Public read-only share links.
    "ALTER TABLE family_trees ADD COLUMN IF NOT EXISTS share_token TEXT",
    "CREATE UNIQUE INDEX IF NOT EXISTS ix_family_trees_share_token ON family_trees (share_token)",
    # Refresh-token revocation (bumped on password reset).
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0",
    # Session lineage and rotation time (see models.RefreshSession).
    "ALTER TABLE refresh_sessions ADD COLUMN IF NOT EXISTS family_id UUID",
    "ALTER TABLE refresh_sessions ADD COLUMN IF NOT EXISTS rotated_at TIMESTAMPTZ",
    "CREATE INDEX IF NOT EXISTS ix_refresh_sessions_family_id ON refresh_sessions (family_id)",
    "ALTER TABLE individuals ADD COLUMN IF NOT EXISTS name_suffix TEXT",
    # The duplicate-import guard used to read the (pruned) file archive; carry
    # what that still remembers into the permanent ledger.
    """INSERT INTO import_fingerprints (tree_id, file_hash)
       SELECT DISTINCT tree_id, file_hash FROM gedcom_files
       WHERE direction = 'import' AND file_hash IS NOT NULL
       ON CONFLICT DO NOTHING""",
    # Undo data nobody came back for (see services/undo.py).
    "DELETE FROM deleted_records WHERE created_at < now() - interval '1 day'",
    # Citation lookups (merge re-pointing, cascade deletes) filter by these FKs.
    "CREATE INDEX IF NOT EXISTS ix_citations_individual_id ON citations (individual_id)",
    "CREATE INDEX IF NOT EXISTS ix_citations_source_id ON citations (source_id)",
    # gedcom_xref is never looked up on its own (every query filters by tree_id
    # first), so these standalone indexes — created by an earlier index=True on
    # the models — only cost write time. Names verified against what SQLAlchemy
    # generated for those columns.
    "DROP INDEX IF EXISTS ix_individuals_gedcom_xref",
    "DROP INDEX IF EXISTS ix_families_gedcom_xref",
    "DROP INDEX IF EXISTS ix_sources_gedcom_xref",
    """UPDATE users SET is_admin = TRUE
       WHERE id = (SELECT id FROM users ORDER BY created_at, id LIMIT 1)
         AND NOT EXISTS (SELECT 1 FROM users WHERE is_admin)""",
)

# The production image runs two uvicorn workers, each of which executes this
# startup. Schema creation is serialized on a session-level Postgres advisory
# lock so the second worker waits for the first instead of racing it into
# "relation already exists" errors.
_STARTUP_LOCK_KEY = 0x70726F68  # "proh"

_PLACEHOLDER_SECRET = "change-me-in-production"
# HS256 is keyed on this string directly; a key shorter than the HMAC output
# (32 bytes) is the weak point of the whole token scheme.
_MIN_SECRET_BYTES = 32


def _check_secret_key(key: str) -> None:
    """Refuse to run with a placeholder or short signing key: JWTs signed with
    a publicly known (or guessable) key mean anyone can mint an admin token. A
    deploy that forgets the env var must fail loudly, not silently run
    insecure."""
    stripped = key.strip()
    if stripped == _PLACEHOLDER_SECRET:
        raise RuntimeError(
            "SECRET_KEY is not set (still the placeholder). Generate one with "
            "`openssl rand -hex 32` and set it in the environment."
        )
    if len(stripped.encode("utf-8")) < _MIN_SECRET_BYTES:
        raise RuntimeError(
            f"SECRET_KEY is too short ({len(stripped.encode('utf-8'))} bytes; need at "
            f"least {_MIN_SECRET_BYTES}). Generate one with `openssl rand -hex 32`."
        )


def _apply_schema() -> None:
    """create_all + migrations under the startup advisory lock, on ONE
    connection (a session-level lock belongs to the connection that took it).
    The unlock is unconditional: a pooled connection that kept the lock would
    block the other worker's startup forever."""
    with engine.connect() as conn:
        conn.execute(text("SELECT pg_advisory_lock(:k)"), {"k": _STARTUP_LOCK_KEY})
        try:
            Base.metadata.create_all(bind=conn)
            for stmt in _LIGHTWEIGHT_MIGRATIONS:
                conn.execute(text(stmt))
            conn.commit()
        finally:
            # A failed DDL leaves the transaction aborted; roll it back (a no-op
            # after a successful commit) so the unlock itself can run.
            conn.rollback()
            conn.execute(text("SELECT pg_advisory_unlock(:k)"), {"k": _STARTUP_LOCK_KEY})
            conn.commit()


def _warn_if_not_set_up() -> None:
    """The first registration creates the administrator. Without a
    BOOTSTRAP_TOKEN it is either refused or open to anyone who can reach the
    server; both deserve a line in the log while no account exists."""
    if settings.BOOTSTRAP_TOKEN:
        return
    with engine.connect() as conn:
        users = conn.scalar(select(func.count(User.id)))
    if users == 0 and settings.ALLOW_OPEN_BOOTSTRAP:
        _log.warning(
            "No user accounts exist and ALLOW_OPEN_BOOTSTRAP is on: anyone who "
            "can reach this server can register first and become the administrator."
        )
    elif users == 0:
        _log.warning(
            "No user accounts exist and BOOTSTRAP_TOKEN is not set, so the "
            "administrator account cannot be created yet. Set BOOTSTRAP_TOKEN "
            "(openssl rand -hex 16), restart, and enter it on the setup page."
        )


def _startup() -> None:
    """Wait for the database, create tables, and apply additive migrations."""
    _check_secret_key(settings.SECRET_KEY)
    last_error: Exception | None = None
    for _ in range(30):
        try:
            _apply_schema()
            break
        except OperationalError as exc:  # database not ready yet
            last_error = exc
            time.sleep(1)
        except ProgrammingError as exc:
            # "already exists" from an object the other worker created between
            # our check and our CREATE. The lock makes that a theoretical race
            # now, but a retry is harmless and the alternative is a dead worker.
            _log.warning("Schema step failed (%s); retrying", exc.orig or exc)
            last_error = exc
            time.sleep(1)
    else:
        if last_error is not None:
            raise last_error
    _warn_if_not_set_up()


@asynccontextmanager
async def _lifespan(app: FastAPI):
    _startup()
    yield


app = FastAPI(
    title=settings.APP_NAME,
    version="1.0.0",
    description="Genealogy & Family Tree PWA",
    lifespan=_lifespan,
    # Schema + interactive docs are gated: exposed only where DOCS_ENABLED is set
    # (dev), disabled in production so the API surface isn't published.
    docs_url="/docs" if settings.DOCS_ENABLED else None,
    redoc_url="/redoc" if settings.DOCS_ENABLED else None,
    openapi_url="/openapi.json" if settings.DOCS_ENABLED else None,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins_list,
    allow_origin_regex=settings.CORS_ORIGIN_REGEX or None,
    allow_credentials=True,
    # Enumerate rather than "*": the app only ever issues these methods/headers,
    # and a credentialed CORS config should be as narrow as it can be.
    # X-Share-Token carries the public read-only link token (kept out of the
    # URL so it doesn't land in proxy/access logs and browser history).
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "X-Share-Token"],
)


# Two editors colliding is an ordinary event, not a server fault: say so in
# words the UI can show, instead of a bare 500.
_LOCK_CONFLICTS = {"55P03", "40P01"}  # lock_not_available, deadlock_detected


@app.exception_handler(OperationalError)
def _busy(_request: Request, exc: OperationalError) -> JSONResponse:
    if getattr(exc.orig, "pgcode", None) not in _LOCK_CONFLICTS:
        raise exc
    # 503, not 409: nothing is wrong with the request, so repeating it can work.
    return JSONResponse(
        status_code=503,
        content={"detail": "Someone else is changing this right now — try again in a moment"},
    )


@app.exception_handler(IntegrityError)
def _conflict(_request: Request, exc: IntegrityError) -> JSONResponse:
    _log.warning("Integrity conflict: %s", type(exc.orig).__name__)
    return JSONResponse(
        status_code=409,
        content={"detail": "This was changed by someone else — reload and try again"},
    )


@app.get("/health", tags=["health"])
def health() -> dict[str, str]:
    return {"status": "ok"}


app.include_router(auth_router)
app.include_router(trees_router)
app.include_router(individuals_router)
app.include_router(relatives_router)
app.include_router(families_router)
app.include_router(undo_router)
app.include_router(gedcom_router)
app.include_router(visualization_router)
app.include_router(duplicates_router)
app.include_router(warnings_router)
app.include_router(sources_router)
app.include_router(public_router)
app.include_router(users_router)
