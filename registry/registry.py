"""Robin mesh REGISTRY: the address book of every worker laptop. Runs on the bot laptop.

    uv run registry/registry.py

Workers POST heartbeats here. Nodes that miss heartbeats for `dropAfterSeconds` are removed
and re-added automatically when they come back. On a LAN it also finds workers by mDNS.
Robin's router reads GET /api/nodes. Open http://localhost:8700/dashboard to watch it all.
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import httpx
import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import HTMLResponse

from mesh_common import AUTH_HEADER, REGISTRY_SERVICE, ROOT, WORKER_SERVICE, get_secret, key_ok, lan_ip, load_config

cfg = load_config()
SECRET = get_secret(create=True)
DROP_AFTER = cfg["registry"]["dropAfterSeconds"]
ROUTING_LOG = ROOT / cfg["router"]["logFile"]
BENCH_FILE = ROOT / "bench" / "capabilities.json"
EVENTS_LOG = ROOT / "logs" / "registry-events.jsonl"

nodes: dict[str, dict] = {}            # node name -> capability record + bookkeeping
gone: dict[str, float] = {}            # node name -> when it was dropped (to say "returned")
events: deque = deque(maxlen=200)
mdns_found: dict[str, tuple[str, int]] = {}   # mDNS service name -> (ip, port)
bench: dict[str, dict] = {}            # "node/model" -> results


def log_event(kind: str, node: str, detail: str = "") -> None:
    e = {"ts": time.time(), "event": kind, "node": node, "detail": detail}
    events.append(e)
    print(f"[{time.strftime('%H:%M:%S')}] {node}: {kind} {detail}", flush=True)
    try:
        EVENTS_LOG.parent.mkdir(parents=True, exist_ok=True)
        with open(EVENTS_LOG, "a", encoding="utf-8") as f:
            f.write(json.dumps(e) + "\n")
    except OSError:
        pass


def load_bench() -> None:
    try:
        for row in json.loads(BENCH_FILE.read_text(encoding="utf-8")).get("results", []):
            bench[f"{row['node']}/{row['model']}"] = row
    except (OSError, ValueError, KeyError):
        pass


def upsert(rec: dict, address: str, via: str) -> None:
    name = str(rec.get("node", ""))[:64]
    if not name:
        return
    rec = dict(rec, address=rec.get("address") or address, last_seen=time.time(), via=via)
    if name not in nodes:
        returned = name in gone
        gone.pop(name, None)
        rec["joined_at"] = time.time()
        log_event("returned" if returned else "joined", name, f"{rec['address']}:{rec.get('port')} via {via}, {len(rec.get('models', []))} models")
    else:
        rec["joined_at"] = nodes[name].get("joined_at", time.time())
        if nodes[name].get("health") != rec.get("health"):
            log_event("health", name, f"{nodes[name].get('health')} -> {rec.get('health')}")
    nodes[name] = rec


def public_nodes() -> list[dict]:
    out = []
    now = time.time()
    for n in nodes.values():
        n = dict(n, age_s=round(now - n["last_seen"], 1))
        n["models"] = [dict(m, bench=bench.get(f"{n['node']}/{m['name']}")) for m in n.get("models", [])]
        out.append(n)
    return sorted(out, key=lambda x: x["node"])


async def sweeper() -> None:
    while True:
        await asyncio.sleep(2)
        now = time.time()
        for name, n in list(nodes.items()):
            if now - n["last_seen"] > DROP_AFTER:
                del nodes[name]
                gone[name] = now
                log_event("left", name, f"missed heartbeats for {DROP_AFTER}s")


async def mdns_poller(client: httpx.AsyncClient) -> None:
    """Workers found by mDNS get polled, so they appear even if their registry URL is wrong."""
    while True:
        await asyncio.sleep(cfg["registry"]["heartbeatSeconds"])
        for ip, port in list(mdns_found.values()):
            try:
                r = await client.get(f"http://{ip}:{port}/status", headers={AUTH_HEADER: SECRET}, timeout=4)
                if r.status_code == 200:
                    rec = r.json()
                    known = nodes.get(rec.get("node"))
                    if not known or time.time() - known["last_seen"] > cfg["registry"]["heartbeatSeconds"] * 2:
                        upsert(rec, ip, "mdns")
            except Exception:
                pass


def start_mdns():
    try:
        import socket

        from zeroconf import ServiceBrowser, ServiceInfo, ServiceListener, Zeroconf
    except ImportError:
        return None

    class L(ServiceListener):
        def add_service(self, zc, type_, name):
            info = zc.get_service_info(type_, name, 3000)
            if info and info.parsed_addresses():
                mdns_found[name] = (info.parsed_addresses()[0], info.port)

        update_service = add_service

        def remove_service(self, zc, type_, name):
            mdns_found.pop(name, None)

    try:
        zc = Zeroconf()
        port = cfg["registry"]["port"]
        info = ServiceInfo(REGISTRY_SERVICE, f"robin-registry-{port}.{REGISTRY_SERVICE}",
                           addresses=[socket.inet_aton(lan_ip())], port=port)
        zc.register_service(info)
        ServiceBrowser(zc, WORKER_SERVICE, L())
        return zc
    except Exception as e:
        print(f"mDNS unavailable ({e}); heartbeats still work.", flush=True)
        return None


@asynccontextmanager
async def lifespan(app):
    load_bench()
    client = httpx.AsyncClient()
    tasks = [asyncio.create_task(sweeper())]
    zc = None
    if cfg.get("mdns"):
        zc = await asyncio.to_thread(start_mdns)
        tasks.append(asyncio.create_task(mdns_poller(client)))
    yield
    for t in tasks:
        t.cancel()
    if zc:
        zc.close()
    await client.aclose()


app = FastAPI(title="Robin mesh registry", lifespan=lifespan)


def is_local(req: Request) -> bool:
    return req.client is not None and req.client.host in ("127.0.0.1", "::1")


async def auth(x_mesh_key: str | None = Header(default=None)):
    if not key_ok(x_mesh_key, SECRET):
        raise HTTPException(401, "bad or missing X-Mesh-Key")


async def auth_or_local(request: Request, x_mesh_key: str | None = Header(default=None), key: str | None = None):
    if is_local(request) or key_ok(x_mesh_key or key, SECRET):
        return
    raise HTTPException(401, "bad or missing X-Mesh-Key")


@app.post("/api/heartbeat", dependencies=[Depends(auth)])
async def heartbeat(request: Request):
    rec = await request.json()
    if not isinstance(rec, dict):
        raise HTTPException(400, "expected a JSON object")
    upsert(rec, request.client.host if request.client else "", "heartbeat")
    return {"ok": True, "nodes": len(nodes)}


@app.get("/api/nodes", dependencies=[Depends(auth_or_local)])
async def get_nodes():
    return {"nodes": public_nodes(), "ts": time.time()}


@app.post("/api/bench", dependencies=[Depends(auth_or_local)])
async def post_bench(request: Request):
    body = await request.json()
    for row in body.get("results", []):
        if "node" in row and "model" in row:
            bench[f"{row['node']}/{row['model']}"] = row
    return {"ok": True, "stored": len(bench)}


@app.get("/api/events", dependencies=[Depends(auth_or_local)])
async def get_events():
    return {"events": list(events)[-100:]}


@app.get("/api/routing", dependencies=[Depends(auth_or_local)])
async def get_routing(n: int = 60):
    rows = []
    try:
        with open(ROUTING_LOG, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - 200_000))
            for line in f.read().decode("utf-8", "replace").splitlines()[-n:]:
                try:
                    rows.append(json.loads(line))
                except ValueError:
                    pass
    except OSError:
        pass
    return {"rows": rows}


@app.get("/dashboard", response_class=HTMLResponse, dependencies=[Depends(auth_or_local)])
async def dashboard():
    return (Path(__file__).parent / "dashboard.html").read_text(encoding="utf-8")


@app.get("/")
async def root():
    return {"service": "robin-registry", "dashboard": "/dashboard"}


if __name__ == "__main__":
    port = cfg["registry"]["port"]
    print(f"Registry on port {port}. Dashboard: http://localhost:{port}/dashboard", flush=True)
    uvicorn.run(app, host=cfg["registry"]["bind"], port=port, log_level="warning")
