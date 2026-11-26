"""Robin mesh WORKER: runs on every laptop that lends its AI models to Robin.

    uv run worker/worker.py            # serve the local Ollama models to the mesh
    uv run worker/worker.py --setup    # detect hardware, suggest free models, pull them if you agree

It detects the hardware, lists the local Ollama models, tags what each one is good at,
measures speed, and sends a heartbeat (its "capability record") to the registry.
Robin calls POST /generate or POST /embed; Ollama itself stays private on 127.0.0.1.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import httpx
import psutil
import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from mesh_common import (
    AUTH_HEADER,
    WORKER_SERVICE,
    find_registry_mdns,
    get_secret,
    key_ok,
    lan_ip,
    load_config,
    tailscale_ip,
)

# --------------------------------------------------------------------------- hardware


def _run(cmd: list[str], timeout: float = 6) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:
        return ""


def detect_hardware() -> dict:
    vm = psutil.virtual_memory()
    hw = {
        "os": f"{platform.system()} {platform.release()}",
        "cpu": platform.processor() or platform.machine(),
        "cores": psutil.cpu_count(logical=False) or psutil.cpu_count(),
        "ram_gb": round(vm.total / 2**30, 1),
        "ram_free_gb": round(vm.available / 2**30, 1),
        "gpus": [],
        "accel": "cpu",
        "usable_vram_gb": 0.0,
    }
    if sys.platform == "darwin":
        hw["cpu"] = _run(["sysctl", "-n", "machdep.cpu.brand_string"]).strip() or hw["cpu"]
        if platform.machine() == "arm64":
            # Apple Silicon shares RAM with the GPU; macOS lets the GPU use ~2/3 of it.
            hw["accel"] = "metal"
            hw["usable_vram_gb"] = round(hw["ram_gb"] * 0.65, 1)
            hw["gpus"].append({"name": "Apple GPU (unified memory)", "vram_total_gb": hw["usable_vram_gb"], "vram_free_gb": None})
        return hw

    smi = shutil.which("nvidia-smi") or (r"C:\Windows\System32\nvidia-smi.exe" if os.name == "nt" else None)
    if smi:
        out = _run([smi, "--query-gpu=name,memory.total,memory.free,utilization.gpu", "--format=csv,noheader,nounits"])
        for line in out.strip().splitlines():
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 3:
                try:
                    hw["gpus"].append({
                        "name": parts[0],
                        "vram_total_gb": round(float(parts[1]) / 1024, 1),
                        "vram_free_gb": round(float(parts[2]) / 1024, 1),
                        "util_pct": float(parts[3]) if len(parts) > 3 and parts[3].replace(".", "").isdigit() else None,
                    })
                except ValueError:
                    pass
        if hw["gpus"]:
            hw["accel"] = "cuda"
    if not hw["gpus"] and shutil.which("rocm-smi"):
        out = _run(["rocm-smi", "--showmeminfo", "vram", "--json"])
        try:
            for card, v in json.loads(out).items():
                total = int(v.get("VRAM Total Memory (B)", 0)) / 2**30
                used = int(v.get("VRAM Total Used Memory (B)", 0)) / 2**30
                hw["gpus"].append({"name": f"AMD {card}", "vram_total_gb": round(total, 1), "vram_free_gb": round(total - used, 1)})
            hw["accel"] = "rocm" if hw["gpus"] else "cpu"
        except Exception:
            pass
    if not hw["gpus"] and sys.platform.startswith("linux"):
        # Older AMD cards (e.g. Radeon HD 7850 / GCN 1.0) have no ROCm support; Ollama
        # uses them through Vulkan (OLLAMA_VULKAN=1), which needs the amdgpu kernel driver.
        for dev in sorted(Path("/sys/class/drm").glob("card[0-9]*/device")):
            try:
                if (dev / "vendor").read_text().strip() != "0x1002":
                    continue
                driver = (dev / "driver").resolve().name
                if driver == "amdgpu":
                    total = int((dev / "mem_info_vram_total").read_text()) / 2**30
                    used = int((dev / "mem_info_vram_used").read_text()) / 2**30
                    hw["gpus"].append({"name": f"AMD GPU {(dev / 'device').read_text().strip()}",
                                       "vram_total_gb": round(total, 1), "vram_free_gb": round(total - used, 1)})
                    hw["accel"] = "vulkan"
                elif driver == "radeon":
                    hw["gpu_note"] = ("AMD GPU is on the old 'radeon' driver, so Ollama can't use it. "
                                      "Run: sudo bash setup-gpu.sh, then reboot.")
            except (OSError, ValueError):
                continue
    if hw["gpus"]:
        hw["usable_vram_gb"] = max(g["vram_total_gb"] for g in hw["gpus"])
    return hw


# --------------------------------------------------------------------------- model knowledge

CODE_NAMES = ("coder", "code", "starcoder", "codellama", "codegemma", "devstral")
VISION_NAMES = ("llava", "vision", "-vl", "vl:", "moondream", "bakllava", "minicpm-v")
EMBED_NAMES = ("embed", "minilm", "bge-", "e5-")


def parse_params(text: str | None) -> float:
    m = re.match(r"([\d.]+)\s*([BMK])", (text or "").upper())
    if not m:
        return 0.0
    n = float(m.group(1))
    return {"B": n, "M": n / 1000, "K": n / 1e6}[m.group(2)]


def params_from_name(name: str) -> float:
    m = re.search(r"(\d+(?:\.\d+)?)b\b", name.lower())
    return float(m.group(1)) if m else 0.0


def tier_for(params_b: float) -> int:
    if params_b < 2:
        return 1
    if params_b < 5:
        return 2
    if params_b < 10:
        return 3
    if params_b < 20:
        return 4
    return 5


def tags_for(name: str, caps: list[str], params_b: float) -> list[str]:
    n = name.lower()
    if "embedding" in caps or any(k in n for k in EMBED_NAMES):
        return ["embeddings"]
    tags = ["chat"]
    if params_b >= 2.5 or params_b == 0:
        tags.append("planning")
    if any(k in n for k in CODE_NAMES) or params_b >= 6:
        tags.append("code")
    if "vision" in caps or any(k in n for k in VISION_NAMES):
        tags.append("vision")
    return tags


# name, size on disk (GB), purpose. All are free downloads from ollama.com/library.
CATALOG = {
    "tiny": [("llama3.2:3b", 2.0, "chat + simple planning"), ("qwen2.5:1.5b", 1.0, "fast chat"),
             ("all-minilm", 0.05, "embeddings")],
    "small": [("qwen2.5:3b", 1.9, "planning (good JSON)"), ("llama3.2:3b", 2.0, "chat"),
              ("qwen2.5-coder:3b", 1.9, "code"), ("nomic-embed-text", 0.27, "embeddings")],
    "mid": [("qwen2.5:7b", 4.7, "planning (good JSON)"), ("qwen2.5-coder:7b", 4.7, "code"),
            ("llama3.2:3b", 2.0, "fast chat"), ("nomic-embed-text", 0.27, "embeddings"),
            ("gemma3:4b", 3.3, "vision + chat (optional)")],
    "large": [("qwen2.5:14b", 9.0, "planning"), ("qwen2.5-coder:14b", 9.0, "code"),
              ("llama3.2:3b", 2.0, "fast chat"), ("nomic-embed-text", 0.27, "embeddings"),
              ("qwen2.5vl:7b", 6.0, "vision (optional)")],
    "xl": [("qwen2.5:32b", 20.0, "planning"), ("qwen2.5-coder:32b", 20.0, "code"),
           ("llama3.1:8b", 4.9, "chat"), ("nomic-embed-text", 0.27, "embeddings"),
           ("qwen2.5vl:7b", 6.0, "vision (optional)")],
}


def recommend(hw: dict) -> tuple[str, list[tuple[str, float, str]]]:
    v = hw["usable_vram_gb"]
    ram = hw["ram_gb"]
    if v >= 22:
        cls = "xl"
    elif v >= 11:
        cls = "large"
    elif v >= 5.5:
        cls = "mid"          # e.g. RTX 4050 6 GB: 7B Q4 fits fully on the GPU
    elif v >= 3.5 or ram >= 15:
        cls = "small"
    else:
        cls = "tiny"
    why = {
        "xl": f"{v} GB VRAM: 32B models fit.",
        "large": f"{v} GB VRAM: 14B models fit.",
        "mid": f"{v} GB VRAM: 7B-8B Q4 models fit on the GPU (one at a time).",
        "small": f"{v} GB VRAM / {ram} GB RAM: 3B models are the sweet spot.",
        "tiny": (f"{v} GB VRAM / {ram} GB RAM: 1.5B models run fully on the GPU, 3B models partly."
                 if v else f"Only {ram} GB RAM and no usable GPU: stick to 1.5B-3B models."),
    }[cls]
    return why, CATALOG[cls]


# --------------------------------------------------------------------------- state


class Worker:
    def __init__(self, cfg: dict, name: str, port: int):
        self.cfg = cfg
        self.wcfg = cfg["worker"]
        self.name = name
        self.port = port
        self.ollama = self.wcfg["ollamaUrl"].rstrip("/")
        self.hw = detect_hardware()
        self.models: dict[str, dict] = {}
        self.ollama_ok = False
        self.ollama_version = None
        self.active = 0
        self.waiting = 0
        self.served = 0
        self.failed = 0
        self.sem = asyncio.Semaphore(self.wcfg["maxConcurrent"])
        self.tps: dict[str, float] = {}       # model -> measured tokens/sec (moving average)
        self.started = time.time()
        self.ts_ip = tailscale_ip()

    def address(self) -> str:
        return self.wcfg.get("advertiseAddress") or self.ts_ip or ""

    async def refresh_models(self, client: httpx.AsyncClient) -> None:
        try:
            tags = (await client.get(f"{self.ollama}/api/tags", timeout=5)).json().get("models", [])
            ps = (await client.get(f"{self.ollama}/api/ps", timeout=5)).json().get("models", [])
            if not self.ollama_version:
                self.ollama_version = (await client.get(f"{self.ollama}/api/version", timeout=5)).json().get("version")
            self.ollama_ok = True
        except Exception:
            self.ollama_ok = False
            return
        loaded = {m["name"]: m for m in ps}
        vram_budget = self.hw["usable_vram_gb"]
        out = {}
        for m in tags:
            name = m["name"]
            d = m.get("details") or {}
            caps = m.get("capabilities")
            if caps is None:  # older Ollama: ask /api/show once
                caps = self.models.get(name, {}).get("capabilities")
                if caps is None:
                    try:
                        caps = (await client.post(f"{self.ollama}/api/show", json={"model": name}, timeout=10)).json().get("capabilities", ["completion"])
                    except Exception:
                        caps = ["completion"]
            params = parse_params(d.get("parameter_size")) or params_from_name(name)
            size_gb = m.get("size", 0) / 2**30
            need_gb = round(size_gb * 1.2 + 0.3, 1)            # weights + KV cache, rough
            on_gpu = self.hw["accel"] != "cpu" and need_gb <= vram_budget
            est_tps = round((200 if on_gpu else 25) / max(params, 0.5), 1)
            lm = loaded.get(name)
            out[name] = {
                "name": name,
                "tags": tags_for(name, caps, params),
                "capabilities": caps,
                "params_b": round(params, 1),
                "quant": d.get("quantization_level"),
                "tier": tier_for(params),
                "size_gb": round(size_gb, 2),
                "vram_gb": round(lm["size_vram"] / 2**30, 2) if lm else need_gb,
                "loaded": bool(lm),
                "fits_gpu": on_gpu,
                "tokens_per_sec": self.tps.get(name),
                "tokens_per_sec_est": est_tps,
            }
        self.models = out

    def record(self) -> dict:
        vm = psutil.virtual_memory()
        hw = dict(self.hw, ram_free_gb=round(vm.available / 2**30, 1), cpu_pct=psutil.cpu_percent())
        overloaded = self.waiting >= self.wcfg["maxQueue"]
        return {
            "node": self.name,
            "address": self.address(),
            "port": self.port,
            "health": "ok" if self.ollama_ok else "ollama_down",
            "ollama_version": self.ollama_version,
            "hardware": hw,
            "load": {"active": self.active, "waiting": self.waiting, "max_concurrent": self.wcfg["maxConcurrent"],
                     "max_queue": self.wcfg["maxQueue"], "overloaded": overloaded},
            "served": self.served,
            "failed": self.failed,
            "uptime_s": int(time.time() - self.started),
            "models": list(self.models.values()) if self.ollama_ok else [],
        }


# --------------------------------------------------------------------------- API


class GenerateIn(BaseModel):
    model: str = Field(max_length=200)
    prompt: str = Field(max_length=60_000)
    system: str | None = Field(default=None, max_length=20_000)
    max_tokens: int = Field(default=256, ge=1, le=4096)
    json_mode: bool = False
    temperature: float = Field(default=0.4, ge=0, le=2)
    images: list[str] | None = Field(default=None, max_length=4)


class EmbedIn(BaseModel):
    model: str = Field(max_length=200)
    input: list[str] = Field(max_length=64)


def build_app(w: Worker, secret: str, cfg: dict) -> FastAPI:
    client = httpx.AsyncClient(timeout=httpx.Timeout(w.wcfg["requestTimeoutSeconds"], connect=5))

    async def auth(x_mesh_key: str | None = Header(default=None)):
        if not key_ok(x_mesh_key, secret):
            raise HTTPException(401, "bad or missing X-Mesh-Key")

    @asynccontextmanager
    async def lifespan(app):
        await w.refresh_models(client)
        tasks = [asyncio.create_task(refresh_loop()), asyncio.create_task(heartbeat_loop())]
        zc = start_mdns(w) if cfg.get("mdns") else None
        yield
        for t in tasks:
            t.cancel()
        if zc:
            zc.close()
        await client.aclose()

    app = FastAPI(title=f"Robin worker {w.name}", lifespan=lifespan)

    async def refresh_loop():
        while True:
            await asyncio.sleep(15)
            await w.refresh_models(client)

    async def heartbeat_loop():
        reg_cfg = cfg["registry"]
        url = None
        delay = reg_cfg["heartbeatSeconds"]
        was_ok = None
        while True:
            if not url:
                url = await asyncio.to_thread(resolve_registry, reg_cfg["url"], cfg["mdns"])
            try:
                r = await client.post(f"{url}/api/heartbeat", json=w.record(), headers={AUTH_HEADER: secret}, timeout=5)
                if r.status_code == 401:
                    print("Registry rejected our secret. Copy config/mesh.secret from the bot laptop.", flush=True)
                r.raise_for_status()
                if was_ok is not True:
                    print(f"Registered with {url} as '{w.name}'.", flush=True)
                was_ok, delay = True, reg_cfg["heartbeatSeconds"]
            except Exception as e:
                if was_ok is not False:
                    print(f"Registry {url} not reachable ({type(e).__name__}); retrying…", flush=True)
                was_ok = False
                delay = min(delay * 2, 30)                  # back off on unstable links
                if reg_cfg["url"] == "auto":
                    url = None                              # look again next time
            await asyncio.sleep(delay)

    @app.get("/health")
    async def health():
        return {"ok": w.ollama_ok, "node": w.name}

    @app.get("/status", dependencies=[Depends(auth)])
    async def status():
        return w.record()

    async def until_done_or_gone(request: Request, aw):
        """Await aw, but cancel it if the caller hangs up (the router gave up), freeing the GPU."""
        task = asyncio.ensure_future(aw)
        while True:
            done, _ = await asyncio.wait({task}, timeout=1)
            if done:
                return task.result()
            if await request.is_disconnected():
                task.cancel()
                raise HTTPException(499, "caller went away")

    @app.post("/generate", dependencies=[Depends(auth)])
    async def generate(req: GenerateIn, request: Request):
        m = w.models.get(req.model)
        if not m:
            raise HTTPException(404, f"model {req.model} is not installed on {w.name}")
        if "embeddings" in m["tags"]:
            raise HTTPException(400, "this is an embedding model; use /embed")
        if w.waiting >= w.wcfg["maxQueue"]:
            w.failed += 1
            return JSONResponse({"error": "overloaded", "node": w.name}, status_code=503, headers={"Retry-After": "5"})
        w.waiting += 1
        try:
            await until_done_or_gone(request, w.sem.acquire())
        except HTTPException:
            # acquire() may have succeeded just as we cancelled; give the slot back if so
            w.waiting -= 1
            raise
        w.waiting -= 1
        w.active += 1
        t0 = time.time()
        try:
            body = {
                "model": req.model, "prompt": req.prompt, "stream": False, "keep_alive": w.wcfg["keepAlive"],
                "options": {"num_predict": req.max_tokens, "temperature": req.temperature},
            }
            if req.system:
                body["system"] = req.system
            if req.json_mode:
                body["format"] = "json"
            if req.images:
                body["images"] = req.images
            if "thinking" in m["capabilities"]:
                body["think"] = False
            try:
                r = await until_done_or_gone(request, client.post(f"{w.ollama}/api/generate", json=body))
            except HTTPException:
                w.failed += 1
                raise
            except httpx.TimeoutException:
                w.failed += 1
                raise HTTPException(504, "model timed out")
            except httpx.HTTPError as e:
                w.failed += 1
                w.ollama_ok = False
                raise HTTPException(502, f"Ollama not reachable: {e}")
            if r.status_code != 200:
                w.failed += 1
                raise HTTPException(502, f"Ollama error {r.status_code}: {r.text[:300]}")
            j = r.json()
            ev, dur = j.get("eval_count") or 0, (j.get("eval_duration") or 0) / 1e9
            tps = round(ev / dur, 1) if dur > 0 and ev > 2 else None
            if tps:
                old = w.tps.get(req.model)
                w.tps[req.model] = round(tps if old is None else old * 0.7 + tps * 0.3, 1)
                m["tokens_per_sec"] = w.tps[req.model]
            w.served += 1
            return {
                "text": j.get("response", ""), "model": req.model, "node": w.name,
                "tokens": ev, "tokens_per_sec": tps, "latency_ms": int((time.time() - t0) * 1000),
                "load_ms": int((j.get("load_duration") or 0) / 1e6),
            }
        finally:
            w.active -= 1
            w.sem.release()

    @app.post("/embed", dependencies=[Depends(auth)])
    async def embed(req: EmbedIn):
        m = w.models.get(req.model)
        if not m or "embeddings" not in m["tags"]:
            raise HTTPException(404, f"no embedding model {req.model} on {w.name}")
        t0 = time.time()
        try:
            r = await client.post(f"{w.ollama}/api/embed", json={"model": req.model, "input": req.input, "keep_alive": w.wcfg["keepAlive"]})
            r.raise_for_status()
        except httpx.HTTPError as e:
            w.failed += 1
            raise HTTPException(502, f"Ollama embed failed: {e}")
        w.served += 1
        return {"embeddings": r.json().get("embeddings", []), "model": req.model, "node": w.name,
                "latency_ms": int((time.time() - t0) * 1000)}

    return app


def resolve_registry(url: str, use_mdns: bool) -> str:
    if url and url != "auto":
        return url.rstrip("/")
    if use_mdns:
        found = find_registry_mdns()
        if found:
            return found
    return "http://127.0.0.1:8700"


def start_mdns(w: Worker):
    """Announce this worker on the LAN so a registry can find it without any address typed in."""
    try:
        from zeroconf import ServiceInfo, Zeroconf
    except ImportError:
        return None
    ip = lan_ip()
    try:
        zc = Zeroconf()
        info = ServiceInfo(
            WORKER_SERVICE,
            f"{w.name}-{w.port}.{WORKER_SERVICE}",
            addresses=[socket.inet_aton(ip)],
            port=w.port,
            properties={"node": w.name},
        )
        threading.Thread(target=zc.register_service, args=(info,), daemon=True).start()
        return zc
    except Exception as e:
        print(f"mDNS announce failed ({e}); heartbeats still work.", flush=True)
        return None


# --------------------------------------------------------------------------- setup CLI


def setup(cfg: dict, assume_yes: bool) -> int:
    hw = detect_hardware()
    print("\n== This laptop ==")
    print(f"OS: {hw['os']}   CPU: {hw['cpu']} ({hw['cores']} cores)   RAM: {hw['ram_gb']} GB ({hw['ram_free_gb']} GB free)")
    if hw["gpus"]:
        for g in hw["gpus"]:
            print(f"GPU: {g['name']}  VRAM {g['vram_total_gb']} GB" + (f" ({g['vram_free_gb']} GB free)" if g.get("vram_free_gb") is not None else ""))
    else:
        print("GPU: none usable (models will run on the CPU, slowly)")

    base = cfg["worker"]["ollamaUrl"].rstrip("/")
    try:
        have = {m["name"] for m in httpx.get(f"{base}/api/tags", timeout=5).json().get("models", [])}
    except Exception:
        print(f"\nOllama is not running at {base}. Install it from https://ollama.com/download and start it, then run this again.")
        return 1

    why, models = recommend(hw)
    print(f"\n== Recommended free models ==\n{why}")
    todo = []
    for name, gb, purpose in models:
        mark = "installed" if name in have else f"{gb} GB download"
        print(f"  {name:<22} {purpose:<28} [{mark}]")
        if name not in have:
            todo.append(name)
    if not todo:
        print("\nEverything recommended is already installed.")
        return 0
    total = sum(gb for n, gb, _ in models if n in todo)
    if not assume_yes:
        ans = input(f"\nDownload {len(todo)} model(s), about {total:.1f} GB? Free, but uses disk and bandwidth. [y/N] ").strip().lower()
        if ans not in ("y", "yes"):
            print("Nothing downloaded.")
            return 0
    for name in todo:
        print(f"\nPulling {name}…")
        last = ""
        with httpx.stream("POST", f"{base}/api/pull", json={"model": name}, timeout=None) as r:
            for line in r.iter_lines():
                if not line:
                    continue
                j = json.loads(line)
                if j.get("error"):
                    print(f"  failed: {j['error']}")
                    break
                msg = j.get("status", "")
                if j.get("total"):
                    msg += f" {100 * j.get('completed', 0) // j['total']}%"
                if msg != last:
                    print(f"\r  {msg:<60}", end="", flush=True)
                    last = msg
        print()
    print("\nDone. Start the worker with the start-worker script.")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--setup", action="store_true", help="detect hardware and offer to pull recommended models")
    ap.add_argument("--yes", action="store_true", help="with --setup: pull without asking")
    ap.add_argument("--name", help="node name (default: config worker.name or hostname)")
    ap.add_argument("--port", type=int, help="port (default: config worker.port)")
    ap.add_argument("--registry", help="registry URL (overrides config)")
    args = ap.parse_args()
    cfg = load_config()
    if args.setup:
        return setup(cfg, args.yes)
    if args.registry:
        cfg["registry"]["url"] = args.registry
    secret = get_secret()
    name = args.name or cfg["worker"]["name"] or socket.gethostname()
    port = args.port or cfg["worker"]["port"]
    w = Worker(cfg, name, port)
    print(f"Worker '{name}' on port {port}. Hardware: {w.hw['accel']}, {w.hw['usable_vram_gb']} GB VRAM, {w.hw['ram_gb']} GB RAM.", flush=True)
    if w.ts_ip:
        print(f"Tailscale IP: {w.ts_ip}", flush=True)
    uvicorn.run(build_app(w, secret, cfg), host=cfg["worker"]["bind"], port=port, log_level="warning")
    return 0


if __name__ == "__main__":
    sys.exit(main())
