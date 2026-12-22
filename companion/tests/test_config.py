import sys
from pathlib import Path

import pytest

from transcriber_companion.config import (
    WEBSITE_ORIGIN,
    Config,
    ConfigError,
    default_workspace,
    parse_media_host,
    parse_origin,
)


@pytest.mark.parametrize(
    "origin",
    [
        WEBSITE_ORIGIN,
        "https://example.com:8443",
        "http://localhost:5173",
        "http://127.0.0.1:4173",
        "http://[::1]:4173",
    ],
)
def test_exact_origins_are_accepted(origin: str) -> None:
    assert parse_origin(origin) == origin


@pytest.mark.security
@pytest.mark.parametrize(
    "origin",
    [
        "",
        "*",
        "null",
        "https://*",
        "https://*.github.io",
        "https://example.com/",
        "https://example.com/transcriber",
        "https://example.com:443",
        "https://EXAMPLE.com",
        "https://user@example.com",
        "http://example.com",
        "http://192.168.0.10:8080",
        "file:///C:/page.html",
        "chrome-extension://abcdefgh",
        "https://example.com:notaport",
        "https://example.com#x",
    ],
)
def test_vague_or_insecure_origins_are_refused(origin: str) -> None:
    with pytest.raises(ConfigError):
        parse_origin(origin)


@pytest.mark.parametrize("value", ["", "127.0.0.1", "example.com:80", "10.0.0.1:80", ":80"])
def test_the_development_media_host_must_be_this_computer(value: str) -> None:
    with pytest.raises(ConfigError):
        parse_media_host(value)


def test_defaults_are_the_published_site_and_a_private_folder() -> None:
    config = Config()
    assert config.origins == {WEBSITE_ORIGIN}
    assert config.media_hosts == frozenset()
    assert config.workspace.is_absolute()


@pytest.mark.parametrize(
    "changes",
    [
        {"port": 80},
        {"port": 70000},
        {"origins": frozenset()},
        {"max_active": 0},
        {"max_active": 50},
        {"max_file_bytes": 0},
        {"max_storage_bytes": 1},
        {"min_free_bytes": -1},
        {"retain_seconds": 0},
        {"session_seconds": -5},
    ],
)
def test_unusable_settings_are_refused(changes: dict[str, object]) -> None:
    with pytest.raises(ConfigError):
        Config(**changes)  # type: ignore[arg-type]


@pytest.mark.skipif(sys.platform == "win32", reason="Linux cache folder rules")
def test_a_relative_cache_folder_is_ignored(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setenv("XDG_CACHE_HOME", "relative/cache")
    assert default_workspace() == Path.home() / ".cache" / "transcriber-companion"
