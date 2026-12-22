"""Which requests are answered at all. Every request here goes through a real socket."""

import asyncio
import contextlib
import http.client
import socket
from collections.abc import Sequence
from unittest.mock import Mock

import pytest
import uvicorn
from uvicorn.server import ServerState

from support import Running
from transcriber_companion import app
from transcriber_companion.config import WEBSITE_ORIGIN
from transcriber_companion.errors import CompanionError, ErrorCode
from transcriber_companion.security import RateLimiter
from transcriber_companion.server import MAX_CONNECTIONS, _Connection

pytestmark = pytest.mark.security


def raw_request(
    companion: Running,
    headers: Sequence[tuple[str, str]],
    method: str = "GET",
    path: str = "/health",
) -> tuple[int, http.client.HTTPMessage, bytes]:
    """Sends exactly these headers, including combinations HTTP libraries refuse to send."""
    connection = http.client.HTTPConnection("127.0.0.1", companion.notifier.port, timeout=10)
    try:
        connection.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for name, value in headers:
            connection.putheader(name, value)
        connection.endheaders()
        response = connection.getresponse()
        return response.status, response.headers, response.read()
    finally:
        connection.close()


def host(companion: Running) -> tuple[str, str]:
    return ("Host", f"127.0.0.1:{companion.notifier.port}")


def test_the_website_may_ask_for_health(companion: Running) -> None:
    response = companion.browser().get("/health")
    assert response.status_code == 200
    assert response.json()["service"] == "transcriber-companion"
    assert response.headers["access-control-allow-origin"] == WEBSITE_ORIGIN
    assert "Origin" in response.headers["vary"]


def test_tools_on_this_computer_may_ask_for_health_only(companion: Running) -> None:
    status, headers, _ = raw_request(companion, [host(companion)])
    assert status == 200
    assert headers["access-control-allow-origin"] is None
    assert raw_request(companion, [host(companion)], path="/v1/capabilities")[0] == 403
    assert raw_request(companion, [host(companion)], method="POST")[0] == 403


@pytest.mark.parametrize(
    "origin",
    [
        "https://evil.example",
        "null",
        "http://quangshuynh.github.io",
        "https://quangshuynh.github.io.evil.example",
        "https://quangshuynh.github.io:8443",
        "https://QUANGSHUYNH.github.io",
        "https://other.github.io",
        "file://",
        "chrome-extension://abcdefghijklmnop",
        "",
    ],
)
def test_other_websites_learn_nothing(companion: Running, origin: str) -> None:
    status, headers, body = raw_request(companion, [host(companion), ("Origin", origin)])
    assert status == 403
    assert headers["access-control-allow-origin"] is None
    assert b"2.1.0" not in body
    assert b"transcriber-companion" not in body


@pytest.mark.parametrize(
    "name",
    [
        "",
        "evil.example",
        "evil.example:{port}",
        "localhost.evil.example:{port}",
        "127.0.0.1:{port}.evil.example",
        "127.0.0.1",
        "127.0.0.1:1",
        "0.0.0.0:{port}",
        "[::1]:{port}",
    ],
)
def test_dns_rebinding_is_refused_even_with_the_right_origin(companion: Running, name: str) -> None:
    value = name.format(port=companion.notifier.port)
    status, headers, _ = raw_request(companion, [("Host", value), ("Origin", WEBSITE_ORIGIN)])
    assert status in {400, 421}
    assert headers["access-control-allow-origin"] is None


def test_missing_and_repeated_headers_are_refused(companion: Running) -> None:
    allowed, other = ("Origin", WEBSITE_ORIGIN), ("Origin", "https://evil.example")
    assert raw_request(companion, [allowed])[0] == 400
    assert raw_request(companion, [host(companion), ("Host", "evil.example"), allowed])[0] == 400
    assert raw_request(companion, [host(companion), allowed, other])[0] == 403
    assert raw_request(companion, [host(companion), other, allowed])[0] == 403


@pytest.mark.parametrize("mode", ["no-cors", "navigate", "same-origin", "websocket"])
def test_embedded_resources_forms_and_links_are_refused(companion: Running, mode: str) -> None:
    headers = [host(companion), ("Origin", WEBSITE_ORIGIN), ("Sec-Fetch-Mode", mode)]
    assert raw_request(companion, headers)[0] == 403


def test_a_cross_site_request_without_an_origin_is_refused(companion: Running) -> None:
    # An <img> or a script tag: browsers send no Origin, but say where the request comes from.
    headers = [host(companion), ("Sec-Fetch-Site", "cross-site"), ("Sec-Fetch-Mode", "no-cors")]
    assert raw_request(companion, headers)[0] == 403


def test_preflight_names_exactly_what_the_website_needs(companion: Running) -> None:
    preflight = {
        "access-control-request-method": "PUT",
        "access-control-request-headers": "authorization,content-type",
    }
    response = companion.browser(**preflight).options("/v1/imports/a")
    assert response.status_code == 204
    assert response.headers["access-control-allow-origin"] == WEBSITE_ORIGIN
    assert response.headers["access-control-allow-methods"] == "GET, POST, PUT, DELETE"
    assert "access-control-allow-credentials" not in response.headers
    assert "*" not in "".join(response.headers.values())

    assert (
        companion.browser("https://evil.example", **preflight).options("/health").status_code == 403
    )
    for changed in (
        {"access-control-request-method": "PATCH"},
        {"access-control-request-headers": "authorization,x-anything"},
    ):
        assert companion.browser(**(preflight | changed)).options("/health").status_code == 403


def test_every_answer_is_private_and_inert(companion: Running) -> None:
    for path in ("/health", "/nothing"):
        headers = companion.browser().get(path).headers
        assert headers["cache-control"] == "no-store"
        assert headers["x-content-type-options"] == "nosniff"
        assert headers["content-security-policy"].startswith("default-src 'none'")
        assert "server" not in headers


def test_oversized_requests_are_refused_unread(companion: Running) -> None:
    client = companion.browser()
    assert client.post("/health", content=b"x" * 20_000).status_code == 413
    # The declared length alone is enough; nothing is read or stored first.
    declared = [host(companion), ("Origin", WEBSITE_ORIGIN), ("Content-Length", str(10**12))]
    assert raw_request(companion, declared, method="POST")[0] == 413
    assert client.get("/health", headers={"x-padding": "a" * 40_000}).status_code == 413


def test_unused_connections_do_not_block_the_companion(companion: Running) -> None:
    """Any website can open some without anyone being asked, as nothing is sent through them."""
    website = companion.paired()
    with contextlib.ExitStack() as unused:
        for _ in range(200):
            address = ("127.0.0.1", companion.notifier.port)
            unused.enter_context(socket.create_connection(address, timeout=10))
        assert website.get("/v1/capabilities").status_code == 200
        assert raw_request(companion, [host(companion)])[0] == 200


def test_a_burst_of_connections_makes_room_at_once() -> None:
    """A request of the connected website may arrive in the middle of it."""

    async def burst() -> int:
        config, state = uvicorn.Config(app=Mock()), ServerState()
        for _ in range(200):
            transport = Mock(spec=asyncio.Transport)
            transport.get_extra_info.return_value = None
            transport.is_closing.return_value = False
            _Connection(config, state, {}).connection_made(transport)
        return len(state.connections)

    assert asyncio.run(burst()) < MAX_CONNECTIONS


def test_a_request_that_does_not_end_is_given_up(
    companion: Running, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(app, "BODY_SECONDS", 0.2)
    announced = [("Content-Type", "application/json"), ("Content-Length", "100")]
    headers = [host(companion), ("Origin", WEBSITE_ORIGIN), *announced]
    assert raw_request(companion, headers, method="POST", path="/v1/pairing")[0] == 400


def test_unknown_paths_answer_like_the_protocol(companion: Running) -> None:
    client = companion.browser()
    for path in ("/", "/v1", "/v1/files/../../etc/passwd", "/health/", "/docs", "/openapi.json"):
        response = client.get(path)
        assert response.status_code == 404, path
        assert response.json()["error"]["code"] == "not-found"
    assert client.delete("/health").json()["error"]["code"] == "request-refused"


def test_only_loopback_is_listening(companion: Running) -> None:
    addresses = {
        info[4][0] for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
    }
    for address in addresses - {"127.0.0.1"}:
        with socket.socket() as other:
            other.settimeout(1)
            assert other.connect_ex((str(address), companion.notifier.port)) != 0


def test_rate_limits_refill_and_say_how_long_to_wait() -> None:
    now = 100.0
    limiter = RateLimiter({"pair": (3, 60), "other": (1, 60)}, clock=lambda: now)
    for _ in range(3):
        limiter.check("pair")
    with pytest.raises(CompanionError) as refused:
        limiter.check("pair")
    assert refused.value.code is ErrorCode.RATE_LIMITED
    assert refused.value.retry_after == pytest.approx(20)
    limiter.check("other")  # One purpose never uses up another's allowance.
    now += 20
    limiter.check("pair")
    now += 10_000  # A long pause restores the burst, and no more than the burst.
    for _ in range(3):
        limiter.check("pair")
    with pytest.raises(CompanionError):
        limiter.check("pair")
