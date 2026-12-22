from collections.abc import Iterator
from pathlib import Path

import pytest

from support import Running, config_for, running


@pytest.fixture
def companion(tmp_path: Path) -> Iterator[Running]:
    with running(config_for(tmp_path)) as service:
        yield service
