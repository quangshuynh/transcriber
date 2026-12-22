"""Which links the companion accepts, and what each one leads to.

yt-dlp knows well over a thousand websites. The companion supports pages of the few listed here,
which are tested and publish media for reuse, plus links that go straight to a media file. A page of
any other website is refused, whatever yt-dlp could do with it.
"""

from __future__ import annotations

import hashlib
import ipaddress
import re
import socket
from dataclasses import dataclass
from typing import Literal
from urllib.parse import SplitResult, urlsplit

from .addresses import is_local_name, is_public_address
from .errors import CompanionError, ErrorCode
from .protocol import MAX_LINK_LENGTH, SourceInfo


@dataclass(frozen=True, slots=True)
class Source:
    id: str
    name: str
    kind: Literal["page", "file"]
    extractor: str
    """The one yt-dlp extractor that may handle these links."""

    @property
    def info(self) -> SourceInfo:
        return SourceInfo(id=self.id, name=self.name, kind=self.kind)


INTERNET_ARCHIVE = Source("internet-archive", "Internet Archive", "page", "archive.org")
WIKIMEDIA_COMMONS = Source("wikimedia-commons", "Wikimedia Commons", "page", "wikimedia.org")
MEDIA_FILE = Source("media-file", "Direct media link", "file", "generic")

SOURCES = (INTERNET_ARCHIVE, WIKIMEDIA_COMMONS, MEDIA_FILE)

_ARCHIVE_ITEM = re.compile(r"/(?:details|embed)/([A-Za-z0-9][A-Za-z0-9._-]*)(/[^/].*)?/?")
_COMMONS_FILE = re.compile(r"/wiki/(File:[^/]+)")

# Spaces and control characters never belong in a link, and a backslash is read as a slash by
# browsers but not by Python, so the two could disagree about where a link leads.
_NOT_IN_LINKS = re.compile(r"[\s\x00-\x20\x7f-\x9f\\]")


@dataclass(frozen=True, slots=True)
class Link:
    """A link that passed every check that needs no connection."""

    url: str
    """What to request. May contain access tokens, so it is never logged, stored, or sent back."""
    source: Source
    page: str | None
    """The public address of the page, for links to pages."""

    @property
    def key(self) -> str:
        """Recognizes the same link again without keeping it."""
        return hashlib.sha256(self.url.encode()).hexdigest()


def _numeric(host: str) -> str | None:
    """The address a host spells out, in any notation the system would accept (0x7f.1)."""
    try:
        return str(ipaddress.ip_address(host.partition("%")[0]))
    except ValueError:
        pass
    if re.fullmatch(r"[0-9a-fA-FxX.]+", host):
        try:
            return socket.inet_ntoa(socket.inet_aton(host))
        except OSError:
            return None
    return None


def _identify(parts: SplitResult, url: str) -> Link:
    host = (parts.hostname or "").rstrip(".")
    if host in {"archive.org", "www.archive.org"}:
        if item := _ARCHIVE_ITEM.fullmatch(parts.path):
            page = f"https://archive.org/details/{item[1]}{(item[2] or '').rstrip('/')}"
            return Link(url=page, source=INTERNET_ARCHIVE, page=page)
        if parts.path.startswith(("/details", "/embed")):
            raise CompanionError(ErrorCode.UNSUPPORTED_SOURCE)
    if host in {"commons.wikimedia.org", "commons.m.wikimedia.org"} and (
        file := _COMMONS_FILE.fullmatch(parts.path)
    ):
        page = f"https://commons.wikimedia.org/wiki/{file[1]}"
        return Link(url=page, source=WIKIMEDIA_COMMONS, page=page)
    return Link(url=url, source=MEDIA_FILE, page=None)


def parse_link(text: str, media_hosts: frozenset[tuple[str, int]] = frozenset()) -> Link:
    """Checks a link and decides which source handles it, without contacting anyone."""
    url = text.partition("#")[0]
    if not url or len(url) > MAX_LINK_LENGTH or _NOT_IN_LINKS.search(url):
        raise CompanionError(ErrorCode.INVALID_LINK)
    try:
        parts = urlsplit(url)
        host, port = parts.hostname or "", parts.port
        host.encode("idna")
    except ValueError:
        raise CompanionError(ErrorCode.INVALID_LINK) from None
    if parts.scheme not in {"http", "https"} or not host or port == 0 or "@" in parts.netloc:
        raise CompanionError(ErrorCode.INVALID_LINK)
    if (host, port) in media_hosts:
        return Link(url=url, source=MEDIA_FILE, page=None)

    address = _numeric(host)
    if (address is None and is_local_name(host)) or (address and not is_public_address(address)):
        raise CompanionError(ErrorCode.PRIVATE_ADDRESS)
    if parts.scheme != "https":
        raise CompanionError(ErrorCode.INSECURE_LINK)
    return _identify(parts, url)
