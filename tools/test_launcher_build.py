"""Exercise the real launcher build checks without starting a database."""
import os
from pathlib import Path
import subprocess


def test_incremental_build(tmp_path):
    launcher = (Path(__file__).resolve().parents[1] / "app/bin/secondbrain").read_text()
    functions = launcher[launcher.index("needs_build()"):launcher.index("start_detached()")]

    def builds():
        script = """
set -eu
APP_ROOT="$PWD"
say() { :; }
die() { exit 1; }
npm() { echo "$*" >&2; }
""" + functions + "\nensure_build"
        return subprocess.run(["bash", "-c", script], cwd=tmp_path, check=True,
                              capture_output=True, text=True).stderr.splitlines()

    def write(name, time):
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
        os.utime(path, (time, time))

    write("shared/board.ts", 10)
    write("web/index.html", 10)
    full = ["run build:shared", "-w server run build", "-w web run build"]
    assert builds() == full
    for output in ("shared/dist/board.js", "shared/dist/board.d.ts",
                   "server/dist/index.js", "web/dist/index.html"):
        write(output, 20)
    assert builds() == []
    write("web/index.html", 30)
    assert builds() == full[-1:]
    write("shared/board.ts", 40)
    assert builds() == full
