"""Contract tests with inert launchers. No database, npm or network access."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def invoke(tmp_path):
    vault = tmp_path / "a vault"
    engine = vault / ".secondbrain"
    app_bin = engine / "app/bin"
    vault_bin = engine / "bin"
    app_bin.mkdir(parents=True)
    vault_bin.mkdir()
    for name in ("exoc", "zovo"):
        source = ROOT / "app/bin" / name
        if source.exists():
            shutil.copy2(source, app_bin / name, follow_symlinks=False)
    stub = (
        f"#!{sys.executable}\n"
        "import json, sys\nfrom pathlib import Path\n"
        "print(json.dumps([Path(sys.argv[0]).name, sys.argv[1:], sys.stdin.read()]))\n"
        "sys.exit(17)\n"
    )
    for path in (app_bin / "secondbrain", vault_bin / "secondbrain-vault"):
        path.write_text(stub)
        path.chmod(0o755)
    outside = tmp_path / "outside"
    outside.mkdir()
    for name in ("exoc", "zovo"):
        (outside / name).symlink_to(Path(os.path.relpath(app_bin / name, outside)))

    def run(name, *args, data="", cwd=vault):
        return subprocess.run(
            [outside / name, *args],
            cwd=cwd,
            env={"PATH": os.defpath, "HOME": str(tmp_path)},
            input=data,
            capture_output=True,
            text=True,
        )

    return run


@pytest.mark.parametrize(
    ("args", "forwarded"),
    [
        (["node", "status"], ["host", "status"]),
        (["node", "status", "old argument"], ["host", "status", "old argument"]),
        (["node", "worker", "once"], ["host-worker", "once"]),
        (["node", "config", "validate"], ["host-config", "validate"]),
        (["node", "other", "--json"], ["host-command", "other", "--json"]),
        (["usage", "push", "--stdin"], ["usage-push", "--stdin"]),
        (["usage", "status"], ["ledger", "status"]),
        (["unknown"], ["unknown"]),
    ],
)
def test_exoc_legacy_routing(invoke, args, forwarded):
    got = invoke("exoc", *args, data='{"a":"b c"}')
    assert got.returncode == 17
    assert json.loads(got.stdout) == ["secondbrain", forwarded, '{"a":"b c"}']


@pytest.mark.parametrize(
    ("args", "forwarded"),
    [
        (["vault", "scan"], ["scan"]),
        (["org", "me", "--json"], ["org", "whoami", "--json"]),
        (["msg", "post", "a b", "hello world"], ["org", "post", "a b", "hello world"]),
        (["board", "finish", "t_x", "--done", "result text"], ["board", "finish", "t_x", "--done", "result text"]),
        (["memory", "recall", "query with spaces"], ["memory", "recall", "query with spaces"]),
        (["host", "status"], ["host", "status"]),
        (["host", "status", "job_123", "--json"], ["host-command", "status", "job_123", "--json"]),
        (["host", "catalog"], ["host-command", "catalog"]),
        (["addon", "list", "--json"], ["features", "addon", "list", "--json"]),
        (["addon", "map", "metrics", "--json"], ["features", "addon", "map", "metrics", "--json"]),
        (["start"], ["start"]),
        (["status"], ["status"]),
        (["doctor", "--json"], ["doctor", "--json"]),
    ],
)
def test_zovo_routes(invoke, args, forwarded):
    got = invoke("zovo", *args, data='{"a":"b c"}')
    assert got.returncode == 17
    assert json.loads(got.stdout) == ["secondbrain", forwarded, '{"a":"b c"}']


def test_zovo_help_and_invalid_input(invoke):
    got = invoke("zovo")
    assert got.returncode == 0
    assert "Run your own company of AI agents." in got.stdout
    assert "addon" in got.stdout
    for args in (["other"], ["vault"], ["vault", "other"], ["addon", "map"]):
        got = invoke("zovo", *args)
        assert got.returncode == 64
        assert got.stderr


def test_zovo_init_uses_existing_vault_installer(invoke):
    got = invoke("zovo", "init", "directory with spaces")
    assert got.returncode == 17
    assert json.loads(got.stdout) == ["secondbrain-vault", ["init", "directory with spaces"], ""]



@pytest.mark.parametrize("group", ["vault", "addon"])
def test_group_help_runs_without_a_build(invoke, group):
    got = invoke("zovo", group, "--help")
    assert got.returncode == 0
    assert f"Usage: zovo {group}" in got.stdout
    assert not got.stderr
