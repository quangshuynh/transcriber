"""Which network addresses are public.

The retrieval process may only connect to the public internet. Otherwise a link, or a website that
redirects one, could make the companion fetch from the user's router, a device at home, or a cloud
machine's credentials service. The check applies to the numeric address of every connection at the
moment it is made, so neither redirects nor changing DNS answers get around it.
"""

from __future__ import annotations

import ipaddress

_NAT64 = ipaddress.ip_network("64:ff9b::/96")
_IPV4_COMPATIBLE = ipaddress.ip_network("::/96")

_LOCAL_SUFFIXES = (".localhost", ".local", ".internal", ".intranet", ".lan", ".home.arpa", ".corp")


def _is_public_ipv4(address: ipaddress.IPv4Address) -> bool:
    return address.is_global and not (address.is_multicast or address.is_reserved)


def is_public_address(text: str) -> bool:
    """Whether a numeric address is on the public internet. Anything unclear is not."""
    try:
        address = ipaddress.ip_address(text.partition("%")[0])
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv4Address):
        return _is_public_ipv4(address)
    # Several IPv6 forms carry an IPv4 address, which is where the connection really goes.
    embedded = address.ipv4_mapped or address.sixtofour
    if address in _NAT64 or address in _IPV4_COMPATIBLE:
        embedded = ipaddress.IPv4Address(int(address) & 0xFFFFFFFF)
    if embedded is not None:
        return _is_public_ipv4(embedded)
    return address.is_global and not (
        address.is_multicast or address.is_reserved or address.is_site_local
    )


def is_local_name(host: str) -> bool:
    """Whether a host name only means something on this computer or network."""
    name = host.lower().rstrip(".")
    return "." not in name or name.endswith(_LOCAL_SUFFIXES)
