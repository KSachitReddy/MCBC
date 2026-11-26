"""Shared helpers for the worker, registry and benchmark (config, secret, addresses, mDNS)."""

from __future__ import annotations

import hmac
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CONFIG_FILE = Path(os.environ.get("MESH_CONFIG", ROOT / "config" / "mesh.json"))
SECRET_FILE = ROOT / "config" / "mesh.secret"

WORKER_SERVICE = "_robinworker._tcp.local."
REGISTRY_SERVICE = "_robinreg._tcp.local."
AUTH_HEADER = "X-Mesh-Key"


def load_config() -> dict:
    with open(CONFIG_FILE, encoding="utf-8") as f:
        return json.load(f)


def get_secret(create: bool = False) -> str:
    """The shared secret every laptop must have. MESH_SECRET env var wins over the file."""
    env = os.environ.get("MESH_SECRET", "").strip()
    if env:
        return env
    if SECRET_FILE.exists():
        s = SECRET_FILE.read_text(encoding="utf-8").strip()
        if s:
            return s
    if not create:
        sys.exit(
            "No shared secret. Copy config/mesh.secret from the bot laptop to this laptop "
            "(or set the MESH_SECRET environment variable)."
        )
    s = secrets.token_urlsafe(32)
    SECRET_FILE.write_text(s + "\n", encoding="utf-8")
    try:
        os.chmod(SECRET_FILE, 0o600)
    except OSError:
        pass
    print(f"Created a new shared secret in {SECRET_FILE}. Copy this file to every worker laptop.")
    return s


def key_ok(given: str | None, secret: str) -> bool:
    return bool(given) and hmac.compare_digest(given.encode(), secret.encode())


def tailscale_ip() -> str | None:
    exe = shutil.which("tailscale")
    if not exe and sys.platform == "darwin":
        app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
        exe = app if os.path.exists(app) else None
    if not exe and os.name == "nt":
        win = r"C:\Program Files\Tailscale\tailscale.exe"
        exe = win if os.path.exists(win) else None
    if not exe:
        return None
    try:
        out = subprocess.run([exe, "ip", "-4"], capture_output=True, text=True, timeout=5).stdout.strip()
        return out.splitlines()[0] if out else None
    except Exception:
        return None


def lan_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # no packet is sent; just picks the outgoing interface
        return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"
    finally:
        s.close()


def find_registry_mdns(timeout: float = 4.0) -> str | None:
    """Look for a registry announced on the LAN. Returns its base URL or None."""
    try:
        from zeroconf import ServiceBrowser, ServiceListener, Zeroconf
    except ImportError:
        return None
    found: list[str] = []

    class L(ServiceListener):
        def add_service(self, zc, type_, name):
            info = zc.get_service_info(type_, name, 3000)
            if info and info.parsed_addresses():
                found.append(f"http://{info.parsed_addresses()[0]}:{info.port}")

        def update_service(self, zc, type_, name):
            pass

        def remove_service(self, zc, type_, name):
            pass

    zc = Zeroconf()
    try:
        ServiceBrowser(zc, REGISTRY_SERVICE, L())
        import time

        end = time.time() + timeout
        while not found and time.time() < end:
            time.sleep(0.2)
    finally:
        zc.close()
    return found[0] if found else None
