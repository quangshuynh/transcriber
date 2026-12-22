"""The workspace deletes files, so these tests only ever point it at pytest's own folders."""

import os
import sys
import time
from collections import namedtuple
from collections.abc import Iterator
from pathlib import Path

import pytest

from transcriber_companion.errors import CompanionError, ErrorCode
from transcriber_companion.workspace import MARKER, ImportFolder, Workspace, WorkspaceError

MODULE = "transcriber_companion.workspace"
Usage = namedtuple("Usage", "total used free")


def make(root: Path, max_bytes: int = 10_000, min_free_bytes: int = 0) -> Workspace:
    workspace = Workspace(root, max_bytes=max_bytes, min_free_bytes=min_free_bytes)
    workspace.open()
    return workspace


@pytest.fixture
def workspace(tmp_path: Path) -> Iterator[Workspace]:
    opened = make(tmp_path / "workspace")
    yield opened
    opened.close()


def link(at: Path, to: Path) -> None:
    """Makes a link the way anyone could: Windows allows junctions without special rights."""
    if sys.platform == "win32" and to.is_dir():
        import _winapi

        _winapi.CreateJunction(str(to), str(at))
        return
    try:
        at.symlink_to(to)
    except OSError:
        pytest.skip("this account may not create symbolic links to files")


def test_every_import_gets_a_private_folder_with_a_random_name(workspace: Workspace) -> None:
    folders = [workspace.create() for _ in range(20)]
    assert len({folder.path.name for folder in folders}) == 20
    assert all(len(folder.path.name) == 32 for folder in folders)
    if sys.platform != "win32":
        assert folders[0].path.stat().st_mode & 0o777 == 0o700
        assert workspace.root.stat().st_mode & 0o777 == 0o700


@pytest.mark.security
@pytest.mark.parametrize(
    "name",
    ["", ".", "..", "../x", "a/b", "a\\b", "/etc/passwd", "C:\\x", "CON.", "a b", "a\0b", "A"],
)
def test_file_names_cannot_leave_the_folder(workspace: Workspace, name: str) -> None:
    with pytest.raises(ValueError, match="file name"):
        workspace.create().file(name)


@pytest.mark.security
def test_a_folder_with_other_files_is_never_adopted(tmp_path: Path) -> None:
    documents = tmp_path / "documents"
    documents.mkdir()
    (documents / "thesis.txt").write_text("years of work")
    with pytest.raises(WorkspaceError, match="already holds other files"):
        make(documents)
    assert [entry.name for entry in documents.iterdir()] == ["thesis.txt"]


@pytest.mark.security
def test_cleaning_up_leaves_everything_it_does_not_recognize(workspace: Workspace) -> None:
    kept, orphan = workspace.create(), workspace.create()
    (orphan.path / "source.mp3").write_bytes(b"x" * 100)
    stranger = workspace.root / "imports" / "holiday photos"
    stranger.mkdir()
    (workspace.root / "notes.txt").write_text("mine")
    assert workspace.orphans([kept]) == [orphan]
    assert workspace.remove(orphan)
    assert kept.path.is_dir()
    assert not orphan.path.exists()
    assert stranger.is_dir()
    assert (workspace.root / "notes.txt").exists()
    assert (workspace.root / MARKER).exists()


@pytest.mark.security
def test_only_import_folders_reach_the_delete_call(
    workspace: Workspace, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The delete call is replaced, so a mistake here fails the test without deleting anything.
    deleted: list[Path] = []
    monkeypatch.setattr(f"{MODULE}.shutil.rmtree", lambda path, **_: deleted.append(path))
    outside = tmp_path / ("a" * 32)
    outside.mkdir()
    unnamed = workspace.root / "imports" / "not-ours"
    unnamed.mkdir()
    nested = workspace.create().path / ("c" * 32)
    nested.mkdir()
    for path in (outside, unnamed, nested, workspace.root, workspace.root / "imports", tmp_path):
        with pytest.raises(ValueError, match="Not an import folder"):
            workspace.remove(ImportFolder(path))
    assert deleted == []


@pytest.mark.security
def test_a_closed_workspace_deletes_nothing(tmp_path: Path) -> None:
    # Without the lock, another companion may be using the folder by now.
    workspace = make(tmp_path / "workspace")
    folder = workspace.create()
    workspace.close()
    with pytest.raises(ValueError, match="Not an import folder"):
        workspace.remove(folder)
    assert folder.path.is_dir()


@pytest.mark.security
def test_links_are_not_followed_when_deleting(workspace: Workspace, tmp_path: Path) -> None:
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "file.txt").write_text("keep me")
    folder = workspace.create()
    link(folder.path / "wayout", elsewhere)
    assert workspace.remove(folder)
    assert (elsewhere / "file.txt").read_text() == "keep me"

    link(workspace.root / "imports" / ("b" * 32), elsewhere)
    assert workspace.orphans([]) == []
    assert (elsewhere / "file.txt").read_text() == "keep me"


@pytest.mark.security
def test_reported_files_must_be_regular_files_in_the_folder(
    workspace: Workspace, tmp_path: Path
) -> None:
    folder = workspace.create()
    outside = tmp_path / "secret.txt"
    outside.write_text("secret")
    audio = folder.path / "audio.mp3"
    audio.write_bytes(b"audio")
    assert folder.owned(audio) == audio
    for path in (outside, folder.path / "missing.mp3", folder.path, folder.path / ".." / "x"):
        with pytest.raises(CompanionError):
            folder.owned(path)
    link(folder.path / "link.mp3", outside)
    with pytest.raises(CompanionError):
        folder.owned(folder.path / "link.mp3")


@pytest.mark.security
def test_a_workspace_that_leads_elsewhere_is_refused(tmp_path: Path) -> None:
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    workspace = make(tmp_path / "workspace")
    workspace.close()
    (workspace.root / "imports").rmdir()
    link(workspace.root / "imports", elsewhere)
    with pytest.raises(WorkspaceError, match="link to another place"):
        make(tmp_path / "workspace")


def test_two_companions_cannot_share_a_workspace(tmp_path: Path) -> None:
    first = make(tmp_path / "workspace")
    with pytest.raises(WorkspaceError, match="already using"):
        make(tmp_path / "workspace")
    first.close()
    make(tmp_path / "workspace").close()


def test_the_storage_limit_counts_what_is_stored(tmp_path: Path) -> None:
    workspace = make(tmp_path / "workspace", max_bytes=1000)
    folder = workspace.create()
    (folder.path / "source.mp3").write_bytes(b"x" * 600)
    assert workspace.used_bytes() == 600
    assert workspace.free_bytes() == 400
    workspace.require(400)
    with pytest.raises(CompanionError) as refused:
        workspace.require(401)
    assert refused.value.code is ErrorCode.STORAGE_FULL
    workspace.remove(folder)
    workspace.require(1000)
    workspace.close()


def test_disk_space_is_kept_free(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    workspace = make(tmp_path / "workspace", max_bytes=10**15, min_free_bytes=5000)
    monkeypatch.setattr(f"{MODULE}.shutil.disk_usage", lambda _path: Usage(10_000, 4000, 6000))
    assert workspace.free_bytes() == 1000
    monkeypatch.setattr(f"{MODULE}.shutil.disk_usage", lambda _path: Usage(10_000, 9000, 1000))
    assert workspace.free_bytes() == 0
    with pytest.raises(CompanionError):
        workspace.require(1)
    workspace.close()


def test_manifests_survive_and_damage_is_noticed(workspace: Workspace) -> None:
    folder = workspace.create()
    assert folder.read_manifest() is None
    folder.write_manifest('{"title": "Größe"}')
    folder.write_manifest('{"title": "Straße"}')
    assert folder.read_manifest() == '{"title": "Straße"}'
    assert folder.files() == []
    (folder.path / "import.json").write_bytes(b"\xff\xfe broken")
    assert folder.read_manifest() is None


def test_folders_expire_after_the_last_change(workspace: Workspace) -> None:
    folder = workspace.create()
    file = folder.path / "source.mp3"
    file.write_bytes(b"x")
    long_ago = time.time() - 1000
    os.utime(file, (long_ago, long_ago))
    os.utime(folder.path, (long_ago, long_ago))
    assert folder.expired(900)
    assert not folder.expired(1100)
    file.touch()
    assert not folder.expired(900)
