"""Exercise the real launcher build checks without starting a database."""
import os
from pathlib import Path
import subprocess


def test_incremental_build(tmp_path):
    launcher = (Path(__file__).resolve().parents[1] / "app/bin/secondbrain").read_text()
    functions = launcher[launcher.index("needs_build()"):launcher.index("start_detached()")]

    def builds(build_function, clock):
        script = """
set -eu
APP_ROOT="$PWD"
say() { :; }
die() { exit 1; }
npm() {
  echo "$*" >&2
  case "$*" in
    'run build:shared')
      mkdir -p shared/dist
      touch -t "$BUILD_CLOCK" shared/dist/board.js shared/dist/board.d.ts
      ;;
    '-w server run build')
      mkdir -p server/dist
      touch -t "$BUILD_CLOCK" server/dist/index.js
      ;;
    '-w web run build')
      mkdir -p web/dist
      touch -t "$BUILD_CLOCK" web/dist/index.html
      ;;
    *) return 1 ;;
  esac
}
""" + functions + '\n' + build_function
        env = {**os.environ, "BUILD_CLOCK": f"2020010100{clock:02d}.00"}
        return subprocess.run(["bash", "-c", script], cwd=tmp_path, check=True,
                              env=env, capture_output=True, text=True).stderr.splitlines()

    def write(name, clock):
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
        subprocess.run(["touch", "-t", f"2020010100{clock:02d}.00", path], check=True)

    write("shared/board.ts", 1)
    write("server/src/index.ts", 1)
    write("web/index.html", 1)
    server = ["run build:shared", "-w server run build"]
    web = ["-w web run build"]
    assert builds("ensure_server_build", 2) == server
    assert builds("ensure_server_build", 3) == []
    assert not (tmp_path / "web/dist/index.html").exists()
    assert builds("ensure_build", 4) == web
    assert builds("ensure_build", 5) == []

    write("web/index.html", 6)
    assert builds("ensure_server_build", 7) == []
    assert builds("ensure_build", 8) == web

    write("shared/board.ts", 9)
    assert builds("ensure_server_build", 10) == server
    assert builds("ensure_server_build", 11) == []
    assert builds("ensure_build", 12) == web
    assert builds("ensure_build", 13) == []



def test_zovo_json_keeps_build_progress_off_stdout(tmp_path):
    launcher = (Path(__file__).resolve().parents[1] / "app/bin/secondbrain").read_text()
    function = launcher[launcher.index("build_notice()"):launcher.index("ensure_server_build()")]
    script = """
say() { printf '%s\n' "$*"; }
warn() { printf '%s\n' "$*" >&2; }
""" + function + '\nbuild_notice "building server"'
    for json_output in (False, True):
        env = {**os.environ, "ZOVO_JSON": "1" if json_output else ""}
        result = subprocess.run(["bash", "-c", script], cwd=tmp_path, check=True,
                                env=env, capture_output=True, text=True)
        assert result.stdout == ("" if json_output else "building server\n")
        assert result.stderr == ("building server\n" if json_output else "")
