"""Request counters shared by every worker process.

A counter is one row per key with a fixed window: the first hit opens the
window, later hits increment it, and the first hit after it expires starts a
new one. The increment is a single atomic upsert, so concurrent requests — in
one worker or several — can never both read the same count.

Both functions COMMIT: a counter must survive the caller's request failing
(that failure is usually the thing being counted).
"""
from __future__ import annotations

import random

from sqlalchemy import text
from sqlalchemy.orm import Session

_HIT = text(
    """
    INSERT INTO rate_counters AS c (key, hits, expires_at)
    SELECT k, 1, now() + make_interval(secs => :window)
    FROM unnest(CAST(:keys AS text[])) AS k
    ORDER BY k
    ON CONFLICT (key) DO UPDATE SET
        hits = CASE WHEN c.expires_at <= now() THEN 1 ELSE c.hits + 1 END,
        expires_at = CASE WHEN c.expires_at <= now() THEN EXCLUDED.expires_at ELSE c.expires_at END
    RETURNING key, hits
    """
)

# Expired rows are dead weight, not wrong, so they are swept on a small random
# share of hits instead of every one.
_SWEEP_CHANCE = 0.01


def hit(db: Session, keys: list[str], window_seconds: float) -> dict[str, int]:
    """Count one event against each key; returns the new counts."""
    counts = {
        row.key: row.hits
        for row in db.execute(_HIT, {"keys": sorted(set(keys)), "window": window_seconds})
    }
    if random.random() < _SWEEP_CHANCE:
        sweep(db)
    db.commit()
    return counts


def current(db: Session, keys: list[str]) -> dict[str, int]:
    """Counts in the live window, without adding to them."""
    rows = db.execute(
        text("SELECT key, hits FROM rate_counters WHERE key = ANY(:keys) AND expires_at > now()"),
        {"keys": keys},
    )
    return {row.key: row.hits for row in rows}


def forget(db: Session, keys: list[str]) -> None:
    """Drop the given counters. Does not commit."""
    db.execute(text("DELETE FROM rate_counters WHERE key = ANY(:keys)"), {"keys": keys})


def uncount(db: Session, key: str) -> None:
    """Take back one hit. Does not commit."""
    db.execute(
        text("UPDATE rate_counters SET hits = hits - 1 WHERE key = :key AND hits > 0"), {"key": key}
    )


def sweep(db: Session) -> None:
    """Delete expired counters, skipping any another request is updating."""
    db.execute(
        text(
            "DELETE FROM rate_counters WHERE key IN ("
            " SELECT key FROM rate_counters WHERE expires_at <= now()"
            " LIMIT 1000 FOR UPDATE SKIP LOCKED)"
        )
    )
