// All settings live in settings.json (edited from the control panel).
// On first run they are seeded from .env so the old setup keeps working.
import 'dotenv/config';
import fs from 'fs';

const FILE = process.env.SETTINGS_FILE || 'settings.json';

export const PROVIDERS = {
  offline:     { label: 'Offline (built-in)',     kind: 'builtin',   needsKey: false, local: true,  defaultModel: 'autopilot' },
  mesh:        { label: 'Mesh (your laptops)',    kind: 'mesh',      needsKey: false, local: true,  defaultModel: 'auto' },
  claude:     { label: 'Claude (Anthropic)',     kind: 'anthropic', needsKey: true,  local: false, defaultModel: 'claude-opus-5-5' },
  gemini:      { label: 'Gemini (Google)',        kind: 'openai',    needsKey: true,  local: false, defaultModel: 'gemini-3.8-flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  huggingface: { label: 'Hugging Face',           kind: 'openai',    needsKey: true,  local: false, defaultModel: 'Qwen/Qwen2.5-72B-Instruct', baseUrl: 'https://router.huggingface.co/v1' },
  ollama:      { label: 'Ollama (local)',         kind: 'openai',    needsKey: false, local: true,  defaultModel: 'qwen2.5:7b', baseUrl: 'http://localhost:11434/v1' },
  lmstudio:    { label: 'LM Studio (local)',      kind: 'openai',    needsKey: false, local: true,  defaultModel: '', baseUrl: 'http://localhost:1234/v1' },
  custom:      { label: 'Custom (OpenAI-compatible)', kind: 'openai', needsKey: false, local: false, defaultModel: '', baseUrl: '' },
};

const list = (s) => (s || '').split(',').map((x) => x.trim()).filter(Boolean);

function defaults() {
  const e = process.env;
  const models = {};
  const baseUrls = {};
  for (const [id, p] of Object.entries(PROVIDERS)) {
    models[id] = p.defaultModel;
    baseUrls[id] = p.baseUrl || '';
  }
  if (e.CLAUDE_MODEL) models.claude = e.CLAUDE_MODEL;
  return {
    provider: e.ANTHROPIC_API_KEY ? 'claude' : 'offline',
    effort: e.CLAUDE_EFFORT || 'medium',
    keys: { claude: e.ANTHROPIC_API_KEY || '', gemini: e.GEMINI_API_KEY || '', huggingface: e.HF_TOKEN || '', custom: '' },
    models,
    baseUrls,
    mc: {
      host: e.MC_HOST || 'localhost',
      port: Number(e.MC_PORT || 25565),
      username: e.MC_USERNAME || 'Robin',
      auth: e.MC_AUTH || 'offline',
      version: e.MC_VERSION || '',
    },
    // Robin's own world: a local Minecraft server managed from the panel.
    server: {
      version: '26.1',          // newest version Mineflayer supports
      dir: 'server',
      ramMB: 1536,
      levelName: 'robin_world',
      seed: '',
      gamemode: 'survival',
      difficulty: 'normal',
      eulaAccepted: false,
      autoStartBot: true,
      javaPath: '',
    },
    behavior: {
      teammates: list(e.TEAMMATES),
      autonomous: (e.AUTONOMOUS ?? 'true').toLowerCase() !== 'false',
      idleSeconds: Number(e.IDLE_SECONDS || 8),
      maxSteps: Number(e.MAX_STEPS || 10),
      autoStart: false,
    },
    panelPort: Number(e.PANEL_PORT || 3000),
    dataDir: e.DATA_DIR || 'data',
  };
}

function merge(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' ? merge(base[k], v) : v;
  }
  return out;
}

let current = defaults();
try {
  current = merge(current, JSON.parse(fs.readFileSync(FILE, 'utf8')));
} catch (e) {
  if (e.code !== 'ENOENT') console.error('[settings] could not read', FILE, e.message);
}

function persist() {
  fs.writeFileSync(FILE, JSON.stringify(current, null, 2), { mode: 0o600 });
}

export const settings = {
  get: () => current,

  /** Applies a patch from the control panel. Empty key fields mean "keep the saved key". */
  update(patch) {
    const p = { ...patch };
    const keys = { ...current.keys };
    for (const [id, v] of Object.entries(p.keys || {})) if (typeof v === 'string' && v.trim()) keys[id] = v.trim();
    for (const id of p.clearKeys || []) keys[id] = '';
    delete p.keys;
    delete p.clearKeys;
    if (p.provider && !PROVIDERS[p.provider]) throw new Error(`unknown provider ${p.provider}`);
    if (p.behavior?.teammates && typeof p.behavior.teammates === 'string') p.behavior.teammates = list(p.behavior.teammates);
    if (p.mc?.port) p.mc.port = Number(p.mc.port);
    if (p.server?.ramMB) p.server.ramMB = Math.max(768, Math.min(8192, Number(p.server.ramMB) || 1536));
    if (p.behavior) {
      for (const k of ['idleSeconds', 'maxSteps']) if (p.behavior[k] !== undefined) p.behavior[k] = Math.max(1, Number(p.behavior[k]) || 1);
    }
    current = merge(current, p);
    current.keys = keys;
    persist();
    return current;
  },

  /** Safe to send to the browser: API keys are masked. */
  publicView() {
    const keys = {};
    for (const [id, v] of Object.entries(current.keys)) keys[id] = v ? { saved: true, hint: `…${v.slice(-4)}` } : { saved: false };
    return { ...current, keys, providers: PROVIDERS };
  },
};

export function isTeammate(name) {
  if (!name) return false;
  if (name === 'Operator') return true;
  const b = current.behavior;
  if (b.teammates.length === 0) return true;
  return b.teammates.some((t) => t.toLowerCase() === name.toLowerCase());
}
