"""Authentication routes: register, login, refresh, logout, password change."""
import hashlib
import secrets
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Cookie, Depends, HTTPException, Request, Response, status
from sqlalchemy import delete, func, select, text
from sqlalchemy.orm import Session

from auth.deps import get_current_user
from auth.security import (
    create_access_token,
    create_refresh_token,
    decode_refresh_token,
    hash_password,
    verify_password,
)
from config import settings
from database import get_db
from models import RefreshSession, User
from schemas import (
    LoginRequest,
    PasswordChange,
    RegistrationStatus,
    TokenResponse,
    UserCreate,
    UserOut,
)
from services import rate_limit

router = APIRouter(prefix="/auth", tags=["auth"])

REFRESH_COOKIE = "refresh_token"

# Login throttle. Failed attempts are counted under THREE keys, each with its
# own cap per window:
#   pair  (username, ip)  10  — the normal "stop guessing this account" limit
#   ip                    20  — one host spraying many usernames
#   user                 100  — a botnet spread across many IPs on one account
# The per-pair cap is the low one so an attacker can't lock the victim out of
# their own account from elsewhere: guessing from IP A doesn't count against
# the victim logging in from IP B until the (deliberately high) per-user cap.
# Counters live in the database (services/rate_limit.py), shared by all workers.
#
# The username is stored as a truncated SHA-256 of its lowercase form, not the
# raw string: the key is attacker-chosen input, and hashing keeps each row a
# fixed size regardless of what was typed.
_THROTTLE_WINDOW = 300.0
_THROTTLE_CAPS = {"pair": 10, "ip": 20, "user": 100}

# A token presented again within this many seconds of being rotated is taken
# for a second tab that raced the first, not a thief: it is refused, but
# without revoking anything, and the tab retries with the cookie the first one
# was given. It never yields tokens, so a thief gains nothing from the window.
_ROTATION_GRACE = timedelta(seconds=10)

# Bootstrap registration is serialized on this Postgres advisory-lock key so two
# concurrent first-registrations can't both slip past the "no accounts yet"
# check and each create an administrator.
_REGISTER_LOCK_KEY = 0x70726F67  # "prog"

# Verified against when the username doesn't exist, so a miss takes the same
# time as a wrong password (no username-enumeration timing oracle).
_TIMING_PAD_HASH = hash_password("timing-pad-not-a-real-password")


def _over_cap(counts: dict[str, int], slack: int) -> bool:
    return any(n + slack > _THROTTLE_CAPS[key.split(":", 1)[0]] for key, n in counts.items())


def _throttle_keys(username: str, request: Request) -> tuple[str, str, str]:
    """(pair, ip, user) keys for one login attempt."""
    user_hash = hashlib.sha256(username.strip().lower().encode("utf-8")).hexdigest()[:32]
    ip = request.client.host if request.client else "unknown"
    return f"pair:{user_hash}:{ip}", f"ip:{ip}", f"user:{user_hash}"


def _set_refresh_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        key=REFRESH_COOKIE,
        value=token,
        httponly=True,
        samesite="lax",
        # TRUE in production (HTTPS via the Cloudflare Tunnel); dev opts out.
        secure=settings.COOKIE_SECURE,
        max_age=settings.REFRESH_TOKEN_EXPIRE_DAYS * 24 * 3600,
        path="/auth",
    )


def lock_user(db: Session, user_id: uuid.UUID) -> User | None:
    """Load a user FRESH and hold their row until this transaction ends.

    Everything that issues or revokes a session goes through this, so those
    steps happen one at a time per user: a password reset can't land between
    checking a credential and issuing a token for it, and two refreshes can't
    both spend the same token."""
    return db.scalar(
        select(User)
        .where(User.id == user_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )


def revoke_all_sessions(db: Session, user: User) -> None:
    """Invalidate every token the user holds: refresh tokens lose their session
    rows and the version bump kills outstanding ACCESS tokens too. The caller
    holds the user's row (lock_user) and commits."""
    db.execute(delete(RefreshSession).where(RefreshSession.user_id == user.id))
    user.token_version += 1


def _issue_tokens(
    db: Session, response: Response, user: User, family_id: uuid.UUID | None = None
) -> TokenResponse:
    """Mint an access token + a refresh cookie backed by a new session row, and
    commit. The caller holds the user's row (lock_user), so the version written
    into the tokens is the one it just checked. `family_id` continues an
    existing login; omitted, a new one starts."""
    subject = str(user.id)
    jti = secrets.token_hex(16)
    db.add(
        RefreshSession(
            user_id=user.id,
            jti=jti,
            family_id=family_id or uuid.uuid4(),
            expires_at=datetime.now(timezone.utc)
            + timedelta(days=settings.REFRESH_TOKEN_EXPIRE_DAYS),
        )
    )
    db.flush()
    # Built BEFORE the commit: committing releases the lock and expires `user`,
    # so reading the version afterwards could pick up a newer one.
    issued = TokenResponse(
        access_token=create_access_token(subject, user.token_version),
        expires_in=settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60,
        username=user.username,
        is_admin=user.is_admin,
    )
    cookie = create_refresh_token(subject, user.token_version, jti)
    db.commit()
    _set_refresh_cookie(response, cookie)
    return issued


@router.get("/registration", response_model=RegistrationStatus)
def registration_status(db: Session = Depends(get_db)) -> RegistrationStatus:
    """Public: whether the first (administrator) account can be created, and
    what the setup form has to ask for."""
    empty = db.scalar(select(func.count(User.id))) == 0
    configured = bool(settings.BOOTSTRAP_TOKEN) or settings.ALLOW_OPEN_BOOTSTRAP
    return RegistrationStatus(
        open=empty and configured,
        token_required=empty and bool(settings.BOOTSTRAP_TOKEN),
        needs_configuration=empty and not configured,
    )


@router.post("/register", response_model=UserOut, status_code=status.HTTP_201_CREATED)
def register(payload: UserCreate, db: Session = Depends(get_db)) -> User:
    # Open registration is a bootstrap-only path: it creates the FIRST account
    # (the administrator) and then closes. Further accounts are created by the
    # admin via /api/users.
    #
    # It needs the deployment's BOOTSTRAP_TOKEN — otherwise whoever reaches a
    # freshly deployed server first becomes its administrator. With no token
    # configured it is refused, unless ALLOW_OPEN_BOOTSTRAP opts out (dev).
    # Constant-time compare: the token is a secret.
    if settings.BOOTSTRAP_TOKEN:
        presented = payload.bootstrap_token or ""
        if not secrets.compare_digest(
            presented.encode("utf-8"), settings.BOOTSTRAP_TOKEN.encode("utf-8")
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="A valid bootstrap token is required to create the first account",
            )
    # Serialize concurrent bootstrap registrations (see _REGISTER_LOCK_KEY): the
    # xact lock is held until this transaction commits/rolls back, so the count
    # check and insert are atomic against a second concurrent registration.
    db.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": _REGISTER_LOCK_KEY})
    if db.scalar(select(func.count(User.id))) > 0:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Registration is closed — ask the administrator for an account",
        )
    if not settings.BOOTSTRAP_TOKEN and not settings.ALLOW_OPEN_BOOTSTRAP:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Set BOOTSTRAP_TOKEN on the server to create the first account",
        )
    user = User(
        username=payload.username,
        password_hash=hash_password(payload.password),
        is_admin=True,
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


@router.get("/me", response_model=UserOut)
def me(user: User = Depends(get_current_user)) -> User:
    return user


@router.post("/login", response_model=TokenResponse)
def login(
    payload: LoginRequest,
    response: Response,
    request: Request,
    db: Session = Depends(get_db),
) -> TokenResponse:
    pair_key, ip_key, user_key = keys = _throttle_keys(payload.username, request)
    throttled = HTTPException(
        status_code=status.HTTP_429_TOO_MANY_REQUESTS,
        detail="Too many failed attempts — try again in a few minutes",
    )
    # Already at a cap: refuse without counting, so hammering one locked
    # account doesn't also use up the address's allowance for the others.
    if _over_cap(rate_limit.current(db, list(keys)), slack=1):
        raise throttled
    # Count the attempt BEFORE checking it and take it back on success. Counting
    # only after a failure let a burst of parallel guesses all start under the cap.
    if _over_cap(rate_limit.hit(db, list(keys), _THROTTLE_WINDOW), slack=0):
        raise throttled
    user = db.scalar(select(User).where(User.username == payload.username))
    # Always verify against SOME hash so unknown usernames take the same time.
    hashed = user.password_hash if user is not None else _TIMING_PAD_HASH
    matches = verify_password(payload.password, hashed)
    # Then take the user's row and confirm the password just verified is still
    # the current one: hashing is slow enough for a reset to land meanwhile.
    locked = lock_user(db, user.id) if matches and user is not None else None
    if locked is None or locked.password_hash != hashed:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid username or password"
        )
    # A successful login proves this is the account holder: clear the account
    # keys. The per-IP count only gets its one hit back — one valid credential
    # must not reset a host's budget for guessing at everyone else.
    rate_limit.forget(db, [pair_key, user_key])
    rate_limit.uncount(db, ip_key)
    # Opportunistic housekeeping: expired session rows (devices that never
    # refreshed again) are useless, so drop them on the write path we already
    # own instead of needing a scheduler.
    db.execute(delete(RefreshSession).where(RefreshSession.expires_at < datetime.now(timezone.utc)))
    return _issue_tokens(db, response, locked)


@router.post("/refresh", response_model=TokenResponse)
def refresh(
    response: Response,
    refresh_token: str | None = Cookie(default=None, alias=REFRESH_COOKIE),
    db: Session = Depends(get_db),
) -> TokenResponse:
    if refresh_token is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Missing refresh token")
    decoded = decode_refresh_token(refresh_token)
    if decoded is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid refresh token")
    subject, version, jti = decoded
    try:
        user_id = uuid.UUID(subject)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid refresh token")
    user = lock_user(db, user_id)
    if user is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="User not found")
    if version != user.token_version:
        # Token predates a password reset — revoked.
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session revoked")
    session = db.scalar(
        select(RefreshSession).where(RefreshSession.jti == jti, RefreshSession.user_id == user.id)
    )
    now = datetime.now(timezone.utc)
    if session is not None and session.rotated_at is None:
        session.rotated_at = now
        # Tokens spent earlier in this login have served their purpose; their
        # absence reads as reuse just the same (below).
        db.execute(
            delete(RefreshSession).where(
                RefreshSession.user_id == user.id, RefreshSession.rotated_at < now - _ROTATION_GRACE
            )
        )
        return _issue_tokens(db, response, user, family_id=session.family_id)
    if session is not None and now - session.rotated_at < _ROTATION_GRACE:
        # Another tab spent this token moments ago (see _ROTATION_GRACE).
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="Session already refreshed — retry"
        )
    # The signature checks out and the version is current, but this token was
    # spent a while ago. The only way it is being presented now is a replay —
    # either the cookie was stolen and the thief refreshed first (so the
    # legitimate client is presenting the stale one), or the thief is replaying
    # after the legitimate client moved on. Either way the honest party can't
    # be told apart from the attacker, so every session is revoked and both
    # must log in again.
    revoke_all_sessions(db, user)
    db.commit()
    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Refresh token reuse detected — all sessions revoked",
    )


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(
    response: Response,
    refresh_token: str | None = Cookie(default=None, alias=REFRESH_COOKIE),
    db: Session = Depends(get_db),
) -> Response:
    # Retire the server-side session so the cookie is dead even if a copy of it
    # survives somewhere (browser sync, a backup). A cookie that doesn't decode
    # has nothing to retire — clearing it is still the right response.
    if refresh_token is not None:
        decoded = decode_refresh_token(refresh_token)
        session = (
            db.scalar(select(RefreshSession).where(RefreshSession.jti == decoded[2]))
            if decoded is not None
            else None
        )
        if session is not None:
            # Under the user's lock, so a refresh in another tab is either
            # already in the table (and goes with its family) or will find its
            # token gone.
            lock_user(db, session.user_id)
            same_login = RefreshSession.jti == session.jti
            if session.family_id is not None:
                same_login |= RefreshSession.family_id == session.family_id
            db.execute(delete(RefreshSession).where(same_login))
            db.commit()
    response.delete_cookie(REFRESH_COOKIE, path="/auth")
    response.status_code = status.HTTP_204_NO_CONTENT
    return response


@router.post("/password", response_model=TokenResponse)
def change_password(
    payload: PasswordChange,
    response: Response,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> TokenResponse:
    """Self-service password change. Proving the current password is what
    stops a hijacked session (stolen access token) from locking the real owner
    out. Every other session is revoked; the caller gets a fresh token pair so
    THIS session stays signed in."""
    hashed = user.password_hash
    if not verify_password(payload.current_password, hashed):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Current password is incorrect"
        )
    new_hash = hash_password(payload.new_password)
    locked = lock_user(db, user.id)
    if locked is None or locked.password_hash != hashed:
        # Reset by someone else since the check above; theirs stands.
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session revoked")
    locked.password_hash = new_hash
    revoke_all_sessions(db, locked)
    return _issue_tokens(db, response, locked)
