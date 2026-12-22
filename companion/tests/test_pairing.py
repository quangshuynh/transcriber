"""Who may use the companion: codes, tokens, and everything that must not work."""

import logging

import pytest

from support import Running, config_for, running
from transcriber_companion.config import WEBSITE_ORIGIN
from transcriber_companion.errors import CompanionError, ErrorCode
from transcriber_companion.logs import LOGGER_NAME
from transcriber_companion.pairing import ALPHABET, MAX_ATTEMPTS, MAX_SESSIONS, PairingDesk

pytestmark = pytest.mark.security

OTHER = "https://another.example"


class Desk:
    """A desk with a clock that only moves when told to."""

    def __init__(self) -> None:
        self.now = 1_000_000.0
        self.shown: list[str] = []
        self.desk = PairingDesk(
            show_code=lambda _origin, code, _seconds: self.shown.append(code),
            pairing_seconds=300,
            session_seconds=3600,
            clock=lambda: self.now,
        )

    def pair(self, origin: str = WEBSITE_ORIGIN) -> str:
        pairing_id, _ = self.desk.start(origin)
        return self.desk.confirm(origin, pairing_id, self.shown[-1])[0]

    def refusal(self, origin: str, pairing_id: str, code: str) -> CompanionError:
        with pytest.raises(CompanionError) as refused:
            self.desk.confirm(origin, pairing_id, code)
        return refused.value


@pytest.fixture
def desk() -> Desk:
    return Desk()


def test_a_website_connects_with_the_code_from_the_window(companion: Running) -> None:
    client = companion.browser()
    started = client.post("/v1/pairing", json={})
    assert started.status_code == 201
    # The website learns that a code is being shown, and never the code itself.
    origin, code = companion.notifier.codes[-1]
    assert origin == WEBSITE_ORIGIN
    assert code not in started.text
    assert code.replace("-", "") not in started.text

    confirmation = {"pairingId": started.json()["pairingId"], "code": code}
    session = client.post("/v1/pairing/confirm", json=confirmation)
    assert session.status_code == 201
    token = session.json()["token"]
    assert len(token) >= 43

    client.headers["authorization"] = f"Bearer {token}"
    capabilities = client.get("/v1/capabilities")
    assert capabilities.status_code == 200
    assert capabilities.json()["protocol"] == {"current": 1, "minimum": 1}
    assert capabilities.json()["sessionExpiresAt"] == session.json()["expiresAt"]
    assert token not in capabilities.text
    assert companion.notifier.paired_origins == [WEBSITE_ORIGIN]


def test_nothing_works_without_a_session(companion: Running) -> None:
    client = companion.browser()
    for headers in (
        {},
        {"authorization": "Bearer"},
        {"authorization": "Bearer " + "a" * 43},
        {"authorization": "Basic dXNlcjpwYXNz"},
        {"authorization": "Bearer null"},
        {"cookie": "token=abc"},
    ):
        response = client.get("/v1/capabilities", headers=headers)
        assert response.status_code == 401
        assert response.json()["error"]["code"] == "not-paired"
        assert client.delete("/v1/session", headers=headers).status_code == 401


def test_disconnecting_ends_the_session_at_once(companion: Running) -> None:
    first, second = companion.paired(), companion.paired()
    assert first.delete("/v1/session").status_code == 204
    assert first.get("/v1/capabilities").status_code == 401
    assert second.get("/v1/capabilities").status_code == 200


def test_stopping_the_companion_ends_every_session(companion: Running) -> None:
    client = companion.paired()
    companion.stop()
    with running(companion.config) as restarted:
        headers = {"authorization": client.headers["authorization"]}
        assert restarted.browser(**headers).get("/v1/capabilities").status_code == 401


@pytest.mark.parametrize(
    "send",
    [
        {"content": b"{}", "headers": {"content-type": "text/plain"}},
        {"content": b"{}", "headers": {"content-type": "application/x-www-form-urlencoded"}},
        {"content": b"{}"},
        {"content": b"not json", "headers": {"content-type": "application/json"}},
        {"json": []},
        {"json": {"code": "ABCD"}},
    ],
)
def test_pairing_cannot_be_started_by_a_form(companion: Running, send: dict[str, object]) -> None:
    # Only JSON makes a browser ask first (a preflight); forms can post the other types anywhere.
    response = companion.browser().post("/v1/pairing", **send)  # type: ignore[arg-type]
    assert response.status_code == 400
    assert companion.notifier.codes == []


def test_pairing_requests_are_limited(companion: Running) -> None:
    client = companion.browser()
    statuses = [client.post("/v1/pairing", json={}).status_code for _ in range(8)]
    assert statuses[:5] == [201] * 5
    assert statuses[-1] == 429
    refused = client.post("/v1/pairing", json={})
    assert int(refused.headers["retry-after"]) >= 1
    assert refused.json()["error"]["retryable"] is True


def test_guessing_tokens_is_limited_without_disturbing_the_connected_site(
    companion: Running,
) -> None:
    client = companion.paired()
    guesser = companion.browser(authorization="Bearer " + "x" * 43)
    statuses = {guesser.get("/v1/capabilities").status_code for _ in range(40)}
    assert statuses == {401, 429}
    assert client.get("/v1/capabilities").status_code == 200


def test_codes_are_random_and_easy_to_read(desk: Desk) -> None:
    for _ in range(200):
        desk.desk.start(WEBSITE_ORIGIN)
    codes = {code.replace("-", "") for code in desk.shown}
    assert len(codes) == 200
    assert all(len(code) == 8 and set(code) <= set(ALPHABET) for code in codes)
    assert not set(ALPHABET) & set("ILO01")


def test_codes_may_be_typed_loosely(desk: Desk) -> None:
    pairing_id, _ = desk.desk.start(WEBSITE_ORIGIN)
    typed = f" {desk.shown[-1].lower().replace('-', ' ')} "
    assert desk.desk.confirm(WEBSITE_ORIGIN, pairing_id, typed)


def test_a_code_works_once(desk: Desk) -> None:
    pairing_id, _ = desk.desk.start(WEBSITE_ORIGIN)
    code = desk.shown[-1]
    desk.desk.confirm(WEBSITE_ORIGIN, pairing_id, code)
    assert desk.refusal(WEBSITE_ORIGIN, pairing_id, code).code is ErrorCode.PAIRING_EXPIRED


def test_a_code_expires(desk: Desk) -> None:
    pairing_id, _ = desk.desk.start(WEBSITE_ORIGIN)
    desk.now += 301
    refused = desk.refusal(WEBSITE_ORIGIN, pairing_id, desk.shown[-1])
    assert refused.code is ErrorCode.PAIRING_EXPIRED


def test_a_code_belongs_to_one_website_and_one_request(desk: Desk) -> None:
    pairing_id, _ = desk.desk.start(WEBSITE_ORIGIN)
    code = desk.shown[-1]
    assert desk.refusal(OTHER, pairing_id, code).code is ErrorCode.PAIRING_EXPIRED
    replaced, _ = desk.desk.start(WEBSITE_ORIGIN)
    assert desk.refusal(WEBSITE_ORIGIN, pairing_id, code).code is ErrorCode.PAIRING_EXPIRED
    assert desk.desk.confirm(WEBSITE_ORIGIN, replaced, desk.shown[-1])


def test_a_few_wrong_guesses_discard_the_code(desk: Desk) -> None:
    pairing_id, _ = desk.desk.start(WEBSITE_ORIGIN)
    right = desk.shown[-1]
    left = [desk.refusal(WEBSITE_ORIGIN, pairing_id, "WRNG-WRNG").attempts_left for _ in range(4)]
    assert left == [4, 3, 2, 1]
    assert MAX_ATTEMPTS == 5
    assert desk.refusal(WEBSITE_ORIGIN, pairing_id, "x").code is ErrorCode.PAIRING_EXPIRED
    assert desk.refusal(WEBSITE_ORIGIN, pairing_id, right).code is ErrorCode.PAIRING_EXPIRED


@pytest.mark.parametrize("code", ["", "é", "\ud800", "0" * 32, "ABCD-EFGH-JKMN"])
def test_odd_codes_are_simply_wrong(desk: Desk, code: str) -> None:
    pairing_id, _ = desk.desk.start(WEBSITE_ORIGIN)
    assert desk.refusal(WEBSITE_ORIGIN, pairing_id, code).code is ErrorCode.PAIRING_CODE_WRONG


def test_tokens_expire_and_belong_to_one_website(desk: Desk) -> None:
    token = desk.pair()
    assert desk.desk.authenticate(WEBSITE_ORIGIN, token).origin == WEBSITE_ORIGIN
    with pytest.raises(CompanionError):
        desk.desk.authenticate(OTHER, token)
    desk.now += 3601
    with pytest.raises(CompanionError):
        desk.desk.authenticate(WEBSITE_ORIGIN, token)


def test_only_the_newest_sessions_are_kept(desk: Desk) -> None:
    tokens = [desk.pair() for _ in range(MAX_SESSIONS + 1)]
    assert len(set(tokens)) == len(tokens)
    with pytest.raises(CompanionError):
        desk.desk.authenticate(WEBSITE_ORIGIN, tokens[0])
    for token in tokens[1:]:
        desk.desk.authenticate(WEBSITE_ORIGIN, token)


def test_the_companion_does_not_keep_the_token_itself(desk: Desk) -> None:
    token = desk.pair()
    assert token not in repr(desk.desk.__dict__)


def test_many_websites_cannot_flood_the_window(desk: Desk) -> None:
    for number in range(4):
        desk.desk.start(f"https://site{number}.example")
    with pytest.raises(CompanionError) as refused:
        desk.desk.start("https://site5.example")
    assert refused.value.code is ErrorCode.RATE_LIMITED
    desk.now += 301
    desk.desk.start("https://site5.example")


def test_codes_and_tokens_never_reach_the_log(
    companion: Running, caplog: pytest.LogCaptureFixture
) -> None:
    logging.getLogger(LOGGER_NAME).propagate = True
    with caplog.at_level("DEBUG", LOGGER_NAME):
        client = companion.paired()
        client.delete("/v1/session")
    assert "Paired" in caplog.text
    token = client.headers["authorization"].removeprefix("Bearer ")
    assert token not in caplog.text
    assert companion.notifier.codes[-1][1] not in caplog.text


def test_another_allowed_website_needs_its_own_pairing(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    config = config_for(tmp_path_factory.mktemp("two"), origins=frozenset({WEBSITE_ORIGIN, OTHER}))
    with running(config) as companion:
        client = companion.paired(WEBSITE_ORIGIN)
        client.headers["origin"] = OTHER
        assert client.get("/v1/capabilities").status_code == 401
        assert companion.paired(OTHER).get("/v1/capabilities").status_code == 200
