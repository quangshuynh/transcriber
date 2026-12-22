"""Pairing: how the person at this computer lets a website use the companion.

The website asks to connect, the companion shows a short code in its own window, and the person
types it on the website. That proves the same person controls both, which nothing the website could
send by itself would. The code works once, for that one website and request, and only for a few
minutes; a handful of wrong guesses discards it.

In return the website gets a random session token. The companion keeps only the token's hash, in
memory, so a session ends when it expires, when the website disconnects, or when the companion
stops. No secret is built into the website or written to disk.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
import time
from collections.abc import Callable
from dataclasses import dataclass

from .errors import CompanionError, ErrorCode

ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
"""Letters and digits that cannot be mistaken for each other: no I, L, O, 0, or 1."""

CODE_LENGTH = 8
"""About 39 bits. With five guesses a code, guessing one is not a practical attack."""

MAX_ATTEMPTS = 5
MAX_PENDING = 4
MAX_SESSIONS = 8


@dataclass(slots=True)
class _Pending:
    id: str
    code: str
    expires_at: float
    attempts_left: int = MAX_ATTEMPTS


@dataclass(frozen=True, slots=True)
class Session:
    origin: str
    expires_at: float
    key: bytes
    """The token's hash, which is all the companion remembers of it."""


def _normalize(code: str) -> str:
    return "".join(code.split()).replace("-", "").upper()


def _hash(token: str) -> bytes:
    return hashlib.sha256(token.encode("utf-8", "surrogatepass")).digest()


class PairingDesk:
    """Hands out codes, exchanges them for sessions, and checks and ends sessions."""

    def __init__(
        self,
        *,
        show_code: Callable[[str, str, float], None],
        pairing_seconds: float,
        session_seconds: float,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._show_code = show_code
        self._pairing_seconds = pairing_seconds
        self._session_seconds = session_seconds
        # Wall-clock time, so that sleeping through the night counts.
        self._clock = clock
        self._pending: dict[str, _Pending] = {}
        self._sessions: dict[bytes, Session] = {}

    def start(self, origin: str) -> tuple[str, float]:
        """Shows a new code for this website, replacing any it asked for before."""
        now = self._clock()
        self._pending.pop(origin, None)
        self._pending = {
            other: pending for other, pending in self._pending.items() if pending.expires_at > now
        }
        if len(self._pending) >= MAX_PENDING:
            raise CompanionError(ErrorCode.RATE_LIMITED, retry_after=self._pairing_seconds)
        code = "".join(secrets.choice(ALPHABET) for _ in range(CODE_LENGTH))
        pending = _Pending(
            id=secrets.token_urlsafe(16), code=code, expires_at=now + self._pairing_seconds
        )
        self._pending[origin] = pending
        self._show_code(origin, f"{code[:4]}-{code[4:]}", self._pairing_seconds)
        return pending.id, self._pairing_seconds

    def confirm(self, origin: str, pairing_id: str, code: str) -> tuple[str, Session]:
        """Exchanges the code for a session token, which is returned once and never stored."""
        pending = self._pending.get(origin)
        if (
            pending is None
            or pending.expires_at <= self._clock()
            or not hmac.compare_digest(pending.id, pairing_id)
        ):
            raise CompanionError(ErrorCode.PAIRING_EXPIRED)
        entered = _normalize(code).encode("utf-8", "surrogatepass")
        if not hmac.compare_digest(entered, pending.code.encode()):
            pending.attempts_left -= 1
            if pending.attempts_left == 0:
                del self._pending[origin]
                raise CompanionError(ErrorCode.PAIRING_EXPIRED)
            raise CompanionError(ErrorCode.PAIRING_CODE_WRONG, attempts_left=pending.attempts_left)
        del self._pending[origin]
        return self._open_session(origin)

    def _open_session(self, origin: str) -> tuple[str, Session]:
        now = self._clock()
        self._sessions = {
            key: session for key, session in self._sessions.items() if session.expires_at > now
        }
        while len(self._sessions) >= MAX_SESSIONS:
            # Dictionaries keep insertion order: this is the oldest one.
            del self._sessions[next(iter(self._sessions))]
        token = secrets.token_urlsafe(32)
        session = Session(origin, now + self._session_seconds, _hash(token))
        self._sessions[session.key] = session
        return token, session

    def authenticate(self, origin: str, token: str) -> Session:
        """Returns the session this token opened for this website, while it lasts."""
        session = self._sessions.get(_hash(token))
        if session is None or session.origin != origin:
            raise CompanionError(ErrorCode.NOT_PAIRED)
        if session.expires_at <= self._clock():
            del self._sessions[session.key]
            raise CompanionError(ErrorCode.NOT_PAIRED)
        return session

    def revoke(self, session: Session) -> bool:
        """Ends a session. Returns whether the website still has another one, in another tab."""
        self._sessions.pop(session.key, None)
        now = self._clock()
        return any(
            other.origin == session.origin and other.expires_at > now
            for other in self._sessions.values()
        )
