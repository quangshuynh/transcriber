"""Which links are accepted, before anything is contacted."""

import pytest

from transcriber_companion.addresses import is_public_address
from transcriber_companion.errors import CompanionError, ErrorCode
from transcriber_companion.sources import (
    INTERNET_ARCHIVE,
    MEDIA_FILE,
    WIKIMEDIA_COMMONS,
    Source,
    parse_link,
)

pytestmark = pytest.mark.security

ARCHIVE = "https://archive.org/details/FranklinDelanoRooseveltDayOfInfamySpeech"
COMMONS = "https://commons.wikimedia.org/wiki/File:Kennedy_berliner.ogg"


def refusal(link: str) -> ErrorCode:
    with pytest.raises(CompanionError) as refused:
        parse_link(link)
    return refused.value.code


@pytest.mark.parametrize(
    ("link", "source", "page"),
    [
        (ARCHIVE, INTERNET_ARCHIVE, ARCHIVE),
        (f"{ARCHIVE}/", INTERNET_ARCHIVE, ARCHIVE),
        (f"{ARCHIVE}?start=20&ref=x#reviews", INTERNET_ARCHIVE, ARCHIVE),
        (f"{ARCHIVE}/speech%201.mp3", INTERNET_ARCHIVE, f"{ARCHIVE}/speech%201.mp3"),
        (ARCHIVE.replace("details", "embed"), INTERNET_ARCHIVE, ARCHIVE),
        (ARCHIVE.replace("archive.org", "www.archive.org"), INTERNET_ARCHIVE, ARCHIVE),
        (COMMONS, WIKIMEDIA_COMMONS, COMMONS),
        (COMMONS.replace("commons.", "commons.m."), WIKIMEDIA_COMMONS, COMMONS),
        ("https://archive.org/download/item/talk.mp3", MEDIA_FILE, None),
        ("https://media.example.com/talk.mp3?token=abc", MEDIA_FILE, None),
        ("https://media.example.com:8443/talk", MEDIA_FILE, None),
        ("https://8.8.8.8/talk.mp3", MEDIA_FILE, None),
        ("https://[2606:4700::1111]/talk.mp3", MEDIA_FILE, None),
        ("https://xn--mnchen-3ya.example/talk.mp3", MEDIA_FILE, None),
    ],
)
def test_supported_links(link: str, source: Source, page: str | None) -> None:
    found = parse_link(link)
    assert found.source is source
    assert found.page == page
    # Pages are requested by their public address; a file link must stay exactly as given.
    assert found.url == (page or link)


@pytest.mark.parametrize(
    "link",
    [
        "",
        "not a link",
        "talk.mp3",
        "//media.example.com/talk.mp3",
        "file:///etc/passwd",
        "ftp://media.example.com/talk.mp3",
        "data:audio/mp3;base64,AAAA",
        "javascript:alert(1)",
        "https://",
        "https:///talk.mp3",
        "https://user:secret@media.example.com/talk.mp3",
        "https://media.example.com@evil.example/talk.mp3",
        "https://media.example.com\\@evil.example/talk.mp3",
        "https://media.example.com/talk one.mp3",
        "https://media.example.com/talk\r\nHost: evil.example",
        "https://media.example.com/\x00",
        "https://media.example.com:0/talk.mp3",
        "https://media.example.com:99999/talk.mp3",
        "https://media.example.com:port/talk.mp3",
        "https://[::1/talk.mp3",
        "https://" + "a" * 5000 + ".example/",
        "ytsearch:kennedy",
        "-o /tmp/x https://media.example.com/talk.mp3",
        "--exec=calc",
    ],
)
def test_things_that_are_not_usable_links(link: str) -> None:
    assert refusal(link) is ErrorCode.INVALID_LINK


def test_plain_http_is_refused() -> None:
    assert refusal("http://media.example.com/talk.mp3") is ErrorCode.INSECURE_LINK


@pytest.mark.parametrize(
    "host",
    [
        "localhost",
        "LOCALHOST.",
        "sub.localhost",
        "router",
        "nas.local",
        "db.internal",
        "server.lan",
        "printer.home.arpa",
        "127.0.0.1",
        "127.1",
        "2130706433",
        "0x7f.1",
        "0x7f000001",
        "017700000001",
        "0.0.0.0",
        "10.0.0.8",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.169.254",
        "100.64.0.1",
        "198.18.0.1",
        "224.0.0.1",
        "255.255.255.255",
        "[::1]",
        "[::]",
        "[fe80::1]",
        "[fd00::1]",
        "[::ffff:127.0.0.1]",
        "[::ffff:c0a8:0101]",
        "[64:ff9b::7f00:1]",
        "[2002:7f00:1::]",
    ],
)
def test_private_networks_are_refused(host: str) -> None:
    for scheme in ("https", "http"):
        assert refusal(f"{scheme}://{host}/talk.mp3") is ErrorCode.PRIVATE_ADDRESS
        assert refusal(f"{scheme}://{host}:8080/talk.mp3") is ErrorCode.PRIVATE_ADDRESS


@pytest.mark.parametrize(
    "link",
    [
        "https://archive.org/details/@somebody",
        "https://archive.org/details/",
        "https://archive.org/embed/",
    ],
)
def test_archive_pages_that_are_not_items(link: str) -> None:
    assert refusal(link) is ErrorCode.UNSUPPORTED_SOURCE


def test_lookalike_hosts_are_ordinary_links() -> None:
    for host in (
        "archive.org.evil.example",
        "notarchive.org",
        "commons.wikimedia.org.evil.example",
    ):
        assert parse_link(f"https://{host}/details/item").source is MEDIA_FILE


def test_the_development_host_is_exactly_one_address_and_port() -> None:
    hosts = frozenset({("127.0.0.1", 4321)})
    assert parse_link("http://127.0.0.1:4321/speech.mp3", hosts).source is MEDIA_FILE
    for link in ("http://127.0.0.1:4322/x", "http://127.0.0.1/x", "http://localhost:4321/x"):
        with pytest.raises(CompanionError):
            parse_link(link, hosts)
    with pytest.raises(CompanionError):
        parse_link("http://127.0.0.1:4321/speech.mp3")


def test_the_key_recognizes_a_link_without_revealing_it() -> None:
    link = parse_link("https://media.example.com/talk.mp3?token=secret")
    assert link.key == parse_link("https://media.example.com/talk.mp3?token=secret#t=5").key
    assert link.key != parse_link("https://media.example.com/talk.mp3?token=other").key
    assert "secret" not in link.key


@pytest.mark.parametrize(
    ("address", "public"),
    [
        ("93.184.215.14", True),
        ("2606:4700:4700::1111", True),
        ("::ffff:8.8.8.8", True),
        ("64:ff9b::808:808", True),  # A public address behind NAT64, as on many phone networks.
        ("2002:808:808::1", True),
        ("::ffff:10.0.0.1", False),
        ("64:ff9b::a00:1", False),
        ("64:ff9b:1::1", False),
        ("2002:c0a8:101::1", False),
        ("2001:0:4136:e378:8000:63bf:3fff:fdd2", False),
        ("::7f00:1", False),
        ("fec0::1", False),
        ("ff02::1", False),
        ("fe80::1%eth0", False),
        ("240.0.0.1", False),
        ("192.0.2.1", False),
        ("example.com", False),
        ("", False),
    ],
)
def test_public_addresses(address: str, public: bool) -> None:
    assert is_public_address(address) is public
