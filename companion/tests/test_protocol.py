"""The protocol is a contract with websites that are already deployed: these tests pin it."""

import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from transcriber_companion.errors import _DESCRIPTIONS, CompanionError, ErrorCode
from transcriber_companion.protocol import (
    Capabilities,
    ErrorInfo,
    ErrorResponse,
    Health,
    ImportRequest,
    ImportState,
    ImportStatus,
    Message,
    PairingConfirmation,
    PairingStarted,
    Progress,
    SessionCreated,
)

CONTRACT = json.loads(Path(__file__).with_name("contract.json").read_text(encoding="utf-8"))
"""An example of every message, which the website's tests read as well."""


@pytest.mark.parametrize(
    ("example", "model"),
    [
        ("health", Health),
        ("pairing", PairingStarted),
        ("session", SessionCreated),
        ("capabilities", Capabilities),
        ("importQueued", ImportStatus),
        ("importRetrieving", ImportStatus),
        ("importReady", ImportStatus),
        ("importFailed", ImportStatus),
        ("refusal", ErrorResponse),
    ],
)
def test_messages_match_the_examples_shared_with_the_website(
    example: str, model: type[Message]
) -> None:
    message = model.model_validate_json(json.dumps(CONTRACT[example]))
    assert json.loads(message.to_json()) == CONTRACT[example]


def test_the_website_knows_every_error_code() -> None:
    assert sorted(ErrorCode) == CONTRACT["errorCodes"]


def test_health_has_the_shape_every_version_keeps() -> None:
    assert json.loads(Health(version="2.1.0").to_json()) == {
        "service": "transcriber-companion",
        "version": "2.1.0",
        "protocol": {"current": 1, "minimum": 1},
    }


def test_statuses_are_camel_case_with_explicit_unknowns() -> None:
    status = ImportStatus(id="item-1", state=ImportState.QUEUED, progress=Progress())
    assert json.loads(status.to_json()) == {
        "id": "item-1",
        "state": "queued",
        "progress": {"receivedBytes": 0, "totalBytes": None, "preparedSeconds": None},
        "metadata": None,
        "audio": None,
        "error": None,
    }


@pytest.mark.parametrize(
    "body",
    [
        "",
        "null",
        "[]",
        "{}",
        '{"url": 5}',
        '{"url": ""}',
        '{"url": "https://a.example/", "outputPath": "C:/Windows"}',
        '{"url": "https://a.example/", "args": ["--exec", "calc"]}',
        json.dumps({"url": "https://a.example/" + "a" * 5000}),
    ],
)
def test_import_requests_accept_a_link_and_nothing_else(body: str) -> None:
    with pytest.raises(ValidationError):
        ImportRequest.model_validate_json(body)


@pytest.mark.parametrize("pairing_id", ["", "short", "../../etc/passwd", "a" * 65, "id with space"])
def test_pairing_ids_are_plain_text(pairing_id: str) -> None:
    with pytest.raises(ValidationError):
        PairingConfirmation(pairing_id=pairing_id, code="ABCD-EFGH")


@pytest.mark.parametrize("import_id", ["", "..", "a/b", "a\\b", "a" * 101, "naïve", "a\n"])
def test_import_ids_cannot_be_paths(import_id: str) -> None:
    with pytest.raises(ValidationError):
        ImportStatus(id=import_id, state=ImportState.QUEUED, progress=Progress())


def test_every_error_code_is_described() -> None:
    assert set(_DESCRIPTIONS) == set(ErrorCode)
    for code in ErrorCode:
        info = ErrorInfo.of(CompanionError(code))
        assert info.message.endswith(".")
        assert 400 <= CompanionError(code).status < 600


def test_error_codes_are_stable() -> None:
    # The deployed website maps these. Add codes freely; never rename or remove one.
    assert {code.value for code in ErrorCode} >= {
        "not-paired",
        "pairing-code-wrong",
        "pairing-expired",
        "rate-limited",
        "unsupported-source",
        "sign-in-required",
        "protected",
        "interrupted",
        "storage-full",
        "ffmpeg-required",
    }
