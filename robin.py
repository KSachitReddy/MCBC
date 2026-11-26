"""Start Robin with nothing but uv installed:

    uv run robin.py

uv supplies Python and this script's dependencies. Node.js and npm come from the
`nodejs-wheel-binaries` package, the bot's npm packages are installed on first run,
and a Java runtime for the Minecraft server is downloaded on demand into runtime/.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
JAVA_DIR = ROOT / "runtime" / "java"


def node_bin_dir() -> Path:
    import nodejs_wheel

    base = Path(nodejs_wheel.__file__).parent
    return base if os.name == "nt" else base / "bin"


def npm_packages_up_to_date() -> bool:
    # npm writes node_modules/.package-lock.json after every install; if it is older
    # than package.json / package-lock.json, dependencies changed since then.
    marker = ROOT / "node_modules" / ".package-lock.json"
    if not marker.exists():
        return False
    stamp = marker.stat().st_mtime
    for f in ("package.json", "package-lock.json"):
        p = ROOT / f
        if p.exists() and p.stat().st_mtime > stamp:
            return False
    return True


def install_java(major: str) -> int:
    """Download a Java runtime of the given major version; print its java path."""
    import jdk

    JAVA_DIR.mkdir(parents=True, exist_ok=True)
    exe = "java.exe" if os.name == "nt" else "java"
    for existing in JAVA_DIR.glob(f"*{major}*"):
        if (existing / "bin" / exe).exists():
            print(existing / "bin" / exe)
            return 0
    print(f"Downloading Java {major} (Eclipse Temurin)…", file=sys.stderr, flush=True)
    home = Path(jdk.install(major, jre=True, path=str(JAVA_DIR)))
    print(home / "bin" / exe)
    return 0


def main() -> int:
    args = sys.argv[1:]
    if args[:1] == ["--install-java"]:
        return install_java(args[1] if len(args) > 1 else "25")

    bin_dir = node_bin_dir()
    env = os.environ.copy()
    # npm and its install scripts call `node` by name, so put the bundled one first.
    env["PATH"] = str(bin_dir) + os.pathsep + env.get("PATH", "")
    # Lets the Node side download Java itself when the server needs it.
    env["ROBIN_PYTHON"] = sys.executable
    env["ROBIN_LAUNCHER"] = str(Path(__file__).resolve())
    env["ROBIN_JAVA_DIR"] = str(JAVA_DIR)

    exe = ".exe" if os.name == "nt" else ""
    node = str(bin_dir / f"node{exe}")
    # Run npm's own .js entry point. The extension-less bin/npm stub would be loaded
    # as an ES module here, because .venv sits inside this "type": "module" project.
    wheel_root = bin_dir if os.name == "nt" else bin_dir.parent
    npm_dir = wheel_root / ("node_modules" if os.name == "nt" else "lib/node_modules") / "npm"
    npm = [node, str(npm_dir / "bin" / "npm-cli.js")]

    if not npm_packages_up_to_date():
        print("Installing Robin's Node packages (first run only)…", flush=True)
        cmd = "ci" if (ROOT / "package-lock.json").exists() else "install"
        r = subprocess.run([*npm, cmd, "--no-audit", "--no-fund"], cwd=ROOT, env=env)
        if r.returncode != 0 and cmd == "ci":
            r = subprocess.run([*npm, "install", "--no-audit", "--no-fund"], cwd=ROOT, env=env)
        if r.returncode != 0:
            print("npm install failed (see above).", file=sys.stderr)
            return r.returncode

    argv = [node, "src/index.js", *args]
    os.chdir(ROOT)
    if os.name == "nt":
        try:
            return subprocess.run(argv, env=env).returncode
        except KeyboardInterrupt:
            return 130
    # Replace this process with Node so Ctrl+C goes straight to Robin's clean shutdown.
    os.execve(node, argv, env)
    return 0  # unreachable


if __name__ == "__main__":
    sys.exit(main())
