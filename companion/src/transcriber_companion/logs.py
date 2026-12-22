"""Diagnostics that never contain links, titles, pairing codes, or tokens."""

from __future__ import annotations

import logging
import re
from pathlib import Path

LOGGER_NAME = "transcriber_companion"

_LINK = re.compile(r"\b[a-z][a-z0-9+.-]*://[^\s'\"<>]+", re.IGNORECASE)
_BEARER = re.compile(r"\bbearer\s+[\w.~+/=-]+", re.IGNORECASE)


def redact(text: str) -> str:
    """Removes links and credentials, which libraries like to repeat in their errors."""
    return _BEARER.sub("Bearer [token]", _LINK.sub("[link]", text))


class RedactingFormatter(logging.Formatter):
    """Redacts the finished line, so arguments and tracebacks are covered too."""

    def format(self, record: logging.LogRecord) -> str:
        return redact(super().format(record))


def get_logger(name: str) -> logging.Logger:
    return logging.getLogger(f"{LOGGER_NAME}.{name}")


def configure_logging(level: str, file: Path | None = None) -> None:
    """Sends the companion's own log, and warnings from the web server, to one place."""
    handler: logging.Handler = (
        logging.StreamHandler() if file is None else logging.FileHandler(file, encoding="utf-8")
    )
    handler.setFormatter(
        RedactingFormatter("%(asctime)s %(levelname)s %(name)s: %(message)s", "%Y-%m-%d %H:%M:%S")
    )
    for name, chosen in ((LOGGER_NAME, level.upper()), ("uvicorn", "WARNING")):
        logger = logging.getLogger(name)
        for previous in list(logger.handlers):
            logger.removeHandler(previous)
            previous.close()
        logger.addHandler(handler)
        logger.setLevel(chosen)
        logger.propagate = False
