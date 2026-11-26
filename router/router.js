// Robin mesh ROUTER: picks the best node + model for each task and survives failures.
//
//   const r = getRouter();
//   const res = await r.run('PLAN', { system, prompt, validate: (text) => ({ ok, value, error }) });
//   // res = { ok, value, text, node, model, latencyMs, via: 'mesh' | 'fallback' | 'none' }
//
// For each task it scores every (node, model) with the task's tag by quality tier,
// preference list, load, expected latency vs the task's budget, measured speed,
// JSON reliability and recent failures. It tries the best on distinct nodes, then the
// small local model on this laptop, and if all fail returns ok:false so the caller
// can use its rule-based default. Every attempt is appended to logs/routing.jsonl.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUTH_HEADER = 'X-Mesh-Key';

export function loadMeshConfig() {
  const file = process.env.MESH_CONFIG || path.join(ROOT, 'config', 'mesh.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function loadSecret() {
  if (process.env.MESH_SECRET) return process.env.MESH_SECRET.trim();
  try { return fs.readFileSync(path.join(ROOT, 'config', 'mesh.secret'), 'utf8').trim(); } catch { return ''; }
}

const now = () => Date.now();

export class Router {
  constructor(cfg = loadMeshConfig()) {
    this.cfg = cfg;
    this.secret = loadSecret();
    const reg = cfg.registry.url;
    this.registryUrl = (reg && reg !== 'auto' && !/^https?:\/\/(localhost|127\.0\.0\.1)/.test(reg) ? reg : `http://127.0.0.1:${cfg.registry.port}`).replace(/\/+$/, '');
    this.nodesCache = { at: 0, nodes: [], ok: false };
    this.stats = new Map();        // "node/model" -> { latencyMs, tps, fails, lastFail, ok, jsonOk, jsonTotal }
    this.recent = [];              // last routing rows, for the panel
    this.logFile = path.join(ROOT, cfg.router.logFile);
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    this.fallbackModels = null;
  }

  // ---------------------------------------------------------------- discovery
  async nodes() {
    if (now() - this.nodesCache.at < this.cfg.router.nodesCacheMs) return this.nodesCache.nodes;
    try {
      const r = await fetch(`${this.registryUrl}/api/nodes`, { headers: { [AUTH_HEADER]: this.secret }, signal: AbortSignal.timeout(3000) });
      if (!r.ok) throw new Error(`registry ${r.status}`);
      const j = await r.json();
      this.nodesCache = { at: now(), nodes: j.nodes || [], ok: true };
    } catch (err) {
      // Keep the last known list for a little while; the per-node calls will tell us who's really up.
      const stale = now() - this.nodesCache.at > 60_000;
      this.nodesCache = { at: now(), nodes: stale ? [] : this.nodesCache.nodes, ok: false, error: err.message };
    }
    return this.nodesCache.nodes;
  }

  stat(key) {
    if (!this.stats.has(key)) this.stats.set(key, { latencyMs: null, tps: null, fails: 0, lastFail: 0, ok: 0, jsonOk: 0, jsonTotal: 0 });
    const s = this.stats.get(key);
    // Failures fade: halve every minute since the last one.
    if (s.fails && s.lastFail) {
      const halvings = Math.floor((now() - s.lastFail) / 60_000);
      if (halvings > 0) { s.fails = s.fails / 2 ** halvings; s.lastFail = now(); if (s.fails < 0.1) s.fails = 0; }
    }
    return s;
  }

  // ---------------------------------------------------------------- scoring
  candidates(taskName, nodes) {
    const t = this.cfg.tasks[taskName];
    const out = [];
    for (const n of nodes) {
      if (n.health !== 'ok' || n.load?.overloaded) continue;
      for (const m of n.models || []) {
        if (!m.tags?.includes(t.tag)) continue;
        out.push(this.score(taskName, t, n, m));
      }
    }
    // Respect the minimum quality tier when anything meets it.
    const good = out.filter((c) => c.model.tier >= (t.minTier || 1));
    return (good.length ? good : out).sort((a, b) => b.score - a.score);
  }

  score(taskName, t, n, m) {
    const key = `${n.node}/${m.name}`;
    const s = this.stat(key);
    const bench = m.bench || {};
    const tps = s.tps || m.tokens_per_sec || bench.tokens_per_sec || m.tokens_per_sec_est || 5;
    const coldMs = m.loaded ? 0 : Math.min(30_000, (m.vram_gb || 4) * 1500);   // loading weights into memory
    // Prefer what we actually measured for this node+model; else estimate from speed (answers rarely use all maxTokens).
    const expectedMs = s.latencyMs != null ? s.latencyMs + coldMs
      : t.tag === 'embeddings' ? 400 + coldMs : 800 + coldMs + (t.maxTokens * 0.6 / tps) * 1000;
    const budgetRatio = expectedMs / t.budgetMs;

    const why = [];
    let score = 10 * (m.tier || 1);
    why.push(`T${m.tier}`);
    const pref = (t.prefer || []).findIndex((p) => m.name.startsWith(p) || m.name.includes(p));
    if (pref >= 0) { score += 15 - 2 * pref; why.push(`pref#${pref + 1}`); }
    const busy = (n.load?.active || 0) + (n.load?.waiting || 0);
    if (busy) { score -= 8 * busy; why.push(`busy${busy}`); }
    score -= 20 * Math.max(0, budgetRatio - 0.5);
    if (budgetRatio > 1) { score -= 40; why.push('over-budget'); }
    if (m.loaded) { score += 3; why.push('warm'); }
    if (s.fails) { score -= 25 * s.fails; why.push(`fails${s.fails.toFixed(1)}`); }
    if (t.json) {
      const rate = s.jsonTotal >= 3 ? s.jsonOk / s.jsonTotal : bench.json_ok_rate;
      if (rate != null) { score += 20 * (rate - 0.5); why.push(`json${Math.round(rate * 100)}%`); }
    }
    why.push(`~${Math.round(expectedMs / 1000)}s`);
    return { node: n, model: m, key, score: Math.round(score * 10) / 10, expectedMs, why: why.join(' ') };
  }

  // ---------------------------------------------------------------- calls
  async callNode(c, t, req, timeoutMs) {
    const base = `http://${c.node.address.includes(':') ? `[${c.node.address}]` : c.node.address}:${c.node.port}`;
    const isEmbed = t.tag === 'embeddings';
    const body = isEmbed
      ? { model: c.model.name, input: req.input }
      : { model: c.model.name, prompt: req.prompt, system: req.system, max_tokens: req.maxTokens || t.maxTokens, json_mode: Boolean(t.json), temperature: req.temperature ?? 0.4, images: req.images };
    const r = await fetch(`${base}/${isEmbed ? 'embed' : 'generate'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [AUTH_HEADER]: this.secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(r.status === 503 ? 'overloaded' : `${r.status} ${j.detail || j.error || ''}`.trim());
    return isEmbed ? { value: j.embeddings, tokensPerSec: null } : { text: j.text ?? '', tokensPerSec: j.tokens_per_sec };
  }

  async fallbackAvailable(model) {
    const fb = this.cfg.router.fallback;
    if (this.fallbackModels && now() - this.fallbackModels.at < 30_000) return this.fallbackModels.names.has(model);
    try {
      const r = await fetch(`${fb.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(2000) });
      const j = await r.json();
      this.fallbackModels = { at: now(), names: new Set((j.models || []).map((m) => m.name)) };
    } catch {
      this.fallbackModels = { at: now(), names: new Set() };
    }
    return this.fallbackModels.names.has(model);
  }

  async callFallback(t, req, timeoutMs) {
    const fb = this.cfg.router.fallback;
    const body = { model: fb.model, prompt: req.prompt, system: req.system, stream: false, keep_alive: '10m', options: { num_predict: req.maxTokens || t.maxTokens, temperature: req.temperature ?? 0.4 } };
    if (t.json) body.format = 'json';
    const r = await fetch(`${fb.ollamaUrl}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`local Ollama ${r.status}`);
    const j = await r.json();
    return { text: j.response ?? '' };
  }

  /**
   * Run one task. req: { prompt, system, input (EMBED), images (VISION), maxTokens, validate(textOrValue) }.
   * validate returns { ok, value, error }; an invalid answer counts as a failure and the next node is tried.
   */
  async run(taskName, req) {
    const t = this.cfg.tasks[taskName];
    if (!t) throw new Error(`unknown task ${taskName}`);
    const validate = req.validate || ((x) => ({ ok: x != null && x !== '', value: x }));
    const nodes = await this.nodes();
    const cands = this.candidates(taskName, nodes);
    const tried = new Set();
    let attempt = 0;
    const started = now();

    for (const c of cands) {
      if (attempt >= this.cfg.router.maxAttempts) break;
      if (tried.has(c.node.node)) continue;          // retry on a *different* node
      tried.add(c.node.node);
      attempt++;
      const t0 = now();
      const s = this.stat(c.key);
      try {
        const out = await this.callNode(c, t, req, t.budgetMs);
        const v = validate(out.value !== undefined ? out.value : out.text);
        const latency = now() - t0;
        s.latencyMs = s.latencyMs == null ? latency : Math.round(s.latencyMs * 0.7 + latency * 0.3);
        if (out.tokensPerSec) s.tps = s.tps == null ? out.tokensPerSec : Math.round((s.tps * 0.7 + out.tokensPerSec * 0.3) * 10) / 10;
        if (t.json) { s.jsonTotal++; if (v.ok) s.jsonOk++; }
        if (!v.ok) throw new Error(`invalid output: ${v.error}`);
        s.ok++;
        this.log({ task: taskName, attempt, node: c.node.node, model: c.model.name, latency_ms: latency, ok: true, score: c.score, reason: `${c.why}; ${cands.length} candidates` });
        return { ok: true, value: v.value, text: out.text, node: c.node.node, model: c.model.name, latencyMs: latency, via: 'mesh' };
      } catch (err) {
        s.fails++; s.lastFail = now();
        const msg = err.name === 'TimeoutError' ? `timeout after ${t.budgetMs}ms` : (err.cause?.code || err.message);
        this.log({ task: taskName, attempt, node: c.node.node, model: c.model.name, latency_ms: now() - t0, ok: false, error: msg, score: c.score, reason: c.why });
      }
    }

    // Small model on this laptop.
    const fb = this.cfg.router.fallback;
    if (t.tag !== 'embeddings' && t.tag !== 'vision' && fb?.model && await this.fallbackAvailable(fb.model)) {
      const t0 = now();
      try {
        const out = await this.callFallback(t, req, Math.round(t.budgetMs * 1.5));
        const v = validate(out.text);
        if (!v.ok) throw new Error(`invalid output: ${v.error}`);
        this.log({ task: taskName, attempt: attempt + 1, node: 'local-fallback', model: fb.model, latency_ms: now() - t0, ok: true, reason: cands.length ? 'all mesh nodes failed' : 'no mesh node has this task' });
        return { ok: true, value: v.value, text: out.text, node: 'local-fallback', model: fb.model, latencyMs: now() - t0, via: 'fallback' };
      } catch (err) {
        this.log({ task: taskName, attempt: attempt + 1, node: 'local-fallback', model: fb.model, latency_ms: now() - t0, ok: false, error: err.name === 'TimeoutError' ? 'timeout' : (err.cause?.code || err.message) });
      }
    }
    this.log({ task: taskName, node: '-', model: 'rule-based', ok: false, error: 'nothing reachable', latency_ms: now() - started, reason: this.nodesCache.ok ? `${cands.length} candidates, all failed` : `registry unreachable (${this.nodesCache.error})` });
    return { ok: false, via: 'none', error: 'no model reachable' };
  }

  log(row) {
    const full = { ts: Date.now() / 1000, ...row };
    this.recent.push(full);
    if (this.recent.length > 50) this.recent.shift();
    try { fs.appendFileSync(this.logFile, JSON.stringify(full) + '\n'); } catch {}
  }

  async snapshot() {
    const nodes = await this.nodes();
    return {
      registry: this.registryUrl,
      registryOk: this.nodesCache.ok,
      nodes: nodes.map((n) => ({ node: n.node, health: n.health, load: n.load, models: (n.models || []).map((m) => m.name) })),
      recent: this.recent.slice(-15),
    };
  }
}

let shared = null;
export function getRouter() {
  shared ||= new Router();
  return shared;
}
