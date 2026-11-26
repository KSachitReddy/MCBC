"""Benchmark every model on every discovered node and write a capability table.

    uv run bench/bench.py                      # all nodes, all models
    uv run bench/bench.py --node laptop-a --rounds 5
    uv run bench/bench.py --model qwen2.5

Measures latency, tokens/sec and how often PLAN-style answers are valid JSON with an allowed
action. Writes bench/capabilities.json and bench/capabilities.md and sends the results to the
registry, where the router uses them (json_ok_rate) to prefer reliable planners.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import httpx

from mesh_common import AUTH_HEADER, ROOT, get_secret, load_config

ALLOWED = {"gather", "craft", "smelt", "build", "explore", "fight", "eat", "goto", "wait", "use_skill", "write_skill"}

SYSTEM = (
    'You are the planner for a Minecraft survival bot. Reply with JSON only: '
    '{"action": "<one of gather, craft, smelt, build, explore, fight, eat, goto, wait>", "args": {...}, "reason": "<few words>"}'
)
STATES = [
    {"goal": "get a wooden pickaxe", "state": {"health": 20, "food": 18, "time": "day", "inventory": {}, "nearest_blocks_m": {"log": 6}}},
    {"goal": "get a stone pickaxe", "state": {"health": 20, "food": 9, "time": "day", "inventory": {"wooden_pickaxe": 1, "bread": 3, "stick": 4}, "nearest_blocks_m": {"stone": 3}}},
    {"goal": "survive the night", "state": {"health": 8, "food": 16, "time": "night", "inventory": {"stone_sword": 1}, "nearby": ["zombie@5"]}},
    {"goal": "make iron tools", "state": {"health": 20, "food": 20, "time": "day", "inventory": {"raw_iron": 3, "coal": 2, "furnace": 1}}},
]


def valid_plan(text: str) -> bool:
    try:
        j = json.loads(text.strip().removeprefix("```json").removesuffix("```").strip())
    except ValueError:
        return False
    return isinstance(j, dict) and j.get("action") in ALLOWED and isinstance(j.get("args", {}), dict)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--node")
    ap.add_argument("--model")
    ap.add_argument("--rounds", type=int, default=3)
    ap.add_argument("--registry")
    args = ap.parse_args()

    cfg = load_config()
    secret = get_secret()
    reg = args.registry or (cfg["registry"]["url"] if cfg["registry"]["url"] != "auto" else f"http://127.0.0.1:{cfg['registry']['port']}")
    h = {AUTH_HEADER: secret}
    try:
        nodes = httpx.get(f"{reg}/api/nodes", headers=h, timeout=5).json()["nodes"]
    except Exception as e:
        print(f"Registry {reg} not reachable: {e}")
        return 1
    if args.node:
        nodes = [n for n in nodes if n["node"] == args.node]
    if not nodes:
        print("No nodes online.")
        return 1

    results = []
    for n in nodes:
        base = f"http://{n['address']}:{n['port']}"
        for m in n["models"]:
            if args.model and args.model not in m["name"]:
                continue
            row = {"node": n["node"], "model": m["name"], "tags": m["tags"], "tier": m["tier"], "ts": time.time()}
            print(f"{n['node']:<16} {m['name']:<26}", end=" ", flush=True)
            try:
                if "embeddings" in m["tags"]:
                    lat = []
                    for _ in range(args.rounds):
                        t0 = time.time()
                        r = httpx.post(f"{base}/embed", headers=h, json={"model": m["name"], "input": ["gather oak logs", "craft a furnace"]}, timeout=120)
                        r.raise_for_status()
                        lat.append((time.time() - t0) * 1000)
                    row.update(latency_ms=int(statistics.median(lat)), dims=len(r.json()["embeddings"][0]))
                    print(f"embed {row['latency_ms']} ms, {row['dims']} dims")
                else:
                    lat, tps, ok = [], [], 0
                    # warm-up so the first round's model load doesn't skew latency
                    httpx.post(f"{base}/generate", headers=h, json={"model": m["name"], "prompt": "hi", "max_tokens": 1}, timeout=300)
                    for i in range(args.rounds):
                        s = STATES[i % len(STATES)]
                        t0 = time.time()
                        r = httpx.post(f"{base}/generate", headers=h, timeout=300, json={
                            "model": m["name"], "system": SYSTEM, "prompt": json.dumps(s), "max_tokens": 120, "json_mode": True})
                        r.raise_for_status()
                        j = r.json()
                        lat.append((time.time() - t0) * 1000)
                        if j.get("tokens_per_sec"):
                            tps.append(j["tokens_per_sec"])
                        ok += valid_plan(j["text"])
                    row.update(latency_ms=int(statistics.median(lat)),
                               tokens_per_sec=round(statistics.median(tps), 1) if tps else None,
                               json_ok_rate=round(ok / args.rounds, 2))
                    print(f"{row['latency_ms']:>6} ms  {row['tokens_per_sec'] or '?':>6} tok/s  JSON ok {ok}/{args.rounds}")
            except Exception as e:
                row["error"] = str(e)[:200]
                print(f"FAILED: {row['error']}")
            results.append(row)

    out_json = ROOT / "bench" / "capabilities.json"
    old = {}
    try:
        old = {f"{r['node']}/{r['model']}": r for r in json.loads(out_json.read_text())["results"]}
    except Exception:
        pass
    old.update({f"{r['node']}/{r['model']}": r for r in results})
    merged = sorted(old.values(), key=lambda r: (r["node"], r["model"]))
    out_json.write_text(json.dumps({"updated": time.time(), "results": merged}, indent=2))

    lines = ["# Capability table", "", f"Updated {time.strftime('%Y-%m-%d %H:%M')}", "",
             "| node | model | tags | tier | latency | tok/s | JSON ok |", "|---|---|---|---|---|---|---|"]
    for r in merged:
        jr = f"{int(r['json_ok_rate'] * 100)}%" if r.get("json_ok_rate") is not None else "–"
        lat = f"{r['latency_ms']} ms" if "latency_ms" in r else f"error: {r.get('error', '')[:40]}"
        lines.append(f"| {r['node']} | {r['model']} | {', '.join(r['tags'])} | {r['tier']} | {lat} | {r.get('tokens_per_sec') or '–'} | {jr} |")
    (ROOT / "bench" / "capabilities.md").write_text("\n".join(lines) + "\n")

    try:
        httpx.post(f"{reg}/api/bench", headers=h, json={"results": [r for r in results if "error" not in r]}, timeout=5)
    except Exception:
        print("(could not send results to the registry; they are still saved in bench/)")
    print(f"\nWrote {out_json} and bench/capabilities.md")
    return 0


if __name__ == "__main__":
    sys.exit(main())
