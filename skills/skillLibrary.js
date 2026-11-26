// Voyager-style skill library. A model (CODE task) writes a small JavaScript skill that
// combines the fixed actions; it is tested in a sandbox against a simulated world, then run
// for real (still sandboxed, every action validated), and saved only if it worked.
//
//   skills/library/<name>.js    the code
//   skills/library/index.json   description, stats, embedding
import { fork } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { ACTIONS, validateAction } from '../src/meshActions.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, 'sandbox-runner.mjs');

const BANNED = /\b(require|import|process|globalThis|global|eval|Function|constructor|prototype|__proto__|fetch|XMLHttpRequest|WebSocket|Proxy|Reflect|Atomics|SharedArrayBuffer|WebAssembly|setInterval|__act|__state|__log)\b/;

const CODE_SYSTEM = `You write small JavaScript "skills" for a Minecraft bot. Output ONLY one JavaScript code block.

The skill must define exactly:
  async function main(act, state, log) { ... return { ok: true|false, note: "short summary" }; }

API (nothing else exists - no require, import, process, fetch, timers or globals):
  await act(action, args)  -> { ok: boolean, text: string }   performs one game action
  await state()            -> { pos, health, food, time, inventory: {item: count}, nearest_blocks_m: {name: meters}, nearby, places }
  log(text)                -> write a note to the bot's log

Allowed actions (exact names and args):
${Object.values(ACTIONS).filter((d) => !d.startsWith('use_skill') && !d.startsWith('write_skill')).map((d) => '  ' + d).join('\n')}

Rules:
- Check results: if an act() returns ok:false, adapt or return { ok:false, note: why }.
- Use state().inventory to skip steps already done. Keep it under 20 act() calls and under 60 lines.
- Return { ok: true } only if the goal was really achieved (check inventory at the end).

Example:
\`\`\`js
async function main(act, state, log) {
  let s = await state();
  const logs = () => Object.entries(s.inventory).filter(([k]) => k.endsWith('_log')).reduce((a, [, n]) => a + n, 0);
  if (logs() < 2) {
    const r = await act('gather', { item: 'log', count: 2 });
    if (!r.ok) return { ok: false, note: 'no logs: ' + r.text };
  }
  s = await state();
  const log_ = Object.keys(s.inventory).find((k) => k.endsWith('_log'));
  const r = await act('craft', { item: log_.replace('_log', '_planks'), count: 2 });
  if (!r.ok) return { ok: false, note: r.text };
  s = await state();
  return { ok: Object.keys(s.inventory).some((k) => k.endsWith('_planks')), note: 'made planks' };
}
\`\`\``;

export function extractCode(text) {
  const m = String(text || '').match(/```(?:js|javascript)?\s*\n([\s\S]*?)```/);
  return (m ? m[1] : String(text || '')).trim();
}

export function staticCheck(code) {
  if (!code || code.length > 8000) return 'code is empty or too long';
  if (!/async\s+function\s+main\s*\(/.test(code)) return 'missing "async function main(act, state, log)"';
  const bad = code.match(BANNED);
  if (bad) return `uses forbidden identifier "${bad[0]}"`;
  return null;
}

export class SkillLibrary {
  constructor({ cfg, router, log }) {
    this.cfg = cfg;
    this.router = router;
    this.log = log || (() => {});
    this.dir = path.resolve(HERE, '..', cfg.dir || 'skills', 'library');
    this.indexFile = path.join(this.dir, 'index.json');
    fs.mkdirSync(this.dir, { recursive: true });
    this.index = {};
    try { this.index = JSON.parse(fs.readFileSync(this.indexFile, 'utf8')); } catch {}
    this.running = null;
  }

  has(name) { return Boolean(this.index[name]); }
  list() { return Object.values(this.index); }
  save() { fs.writeFileSync(this.indexFile, JSON.stringify(this.index, null, 2)); }

  /** Top-k skills for a query: embeddings via the EMBED task if any node has them, else word overlap. */
  async relevant(query, k = 5) {
    const all = this.list();
    if (all.length <= k) return all;
    const need = all.filter((s) => !s.vec);
    const res = await this.router.run('EMBED', {
      input: [query, ...need.map((s) => `${s.name}: ${s.description}`)],
      validate: (v) => (Array.isArray(v) && v.length === need.length + 1 ? { ok: true, value: v } : { ok: false, error: 'wrong embedding count' }),
    });
    if (res.ok) {
      need.forEach((s, i) => { s.vec = { model: res.model, v: res.value[i + 1] }; });
      const q = res.value[0];
      const usable = all.filter((s) => s.vec?.model === res.model);
      if (usable.length) {
        this.save();
        return usable.map((s) => ({ s, score: cosine(q, s.vec.v) })).sort((a, b) => b.score - a.score).slice(0, k).map((x) => x.s);
      }
    }
    const words = new Set(query.toLowerCase().split(/\W+/).filter((w) => w.length > 2));
    return all
      .map((s) => ({ s, score: `${s.name} ${s.description}`.toLowerCase().split(/\W+/).filter((w) => words.has(w)).length + s.successes / (s.runs + 1) }))
      .sort((a, b) => b.score - a.score).slice(0, k).map((x) => x.s);
  }

  /**
   * Runs code in the sandbox. mode 'test' simulates every action; 'real' calls doAction.
   * Returns { ok, result, actions, violations, logs, error }.
   */
  runCode(code, { mode, stateFn, doAction, ctx, timeoutMs, shouldAbort }) {
    const max = this.cfg.maxActionsPerRun || 25;
    return new Promise((resolve) => {
      const child = fork(RUNNER, [], {
        execArgv: ['--permission', `--allow-fs-read=${RUNNER}`, '--max-old-space-size=64'],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env: {},
      });
      const out = { ok: false, result: null, actions: [], violations: [], logs: [], error: null };
      let finished = false;
      const finish = (patch) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearInterval(abortPoll);
        Object.assign(out, patch);
        try { child.kill('SIGKILL'); } catch {}
        resolve(out);
      };
      const timer = setTimeout(() => finish({ error: `timed out after ${timeoutMs} ms` }), timeoutMs);
      const abortPoll = setInterval(() => { if (shouldAbort?.()) finish({ error: 'aborted (stop requested)' }); }, 300);
      let stderr = '';
      child.stderr.on('data', (b) => { stderr += b; });
      child.on('exit', () => finish({ error: out.error || `sandbox exited${stderr ? ': ' + stderr.trim().split('\n').pop() : ''}` }));
      child.on('message', async (m) => {
        if (m.type === 'ready') return child.send({ type: 'run', code });
        if (m.type === 'log') { out.logs.push(m.text); return; }
        if (m.type === 'done') {
          const r = m.result;
          const valid = r && typeof r === 'object' && typeof r.ok === 'boolean';
          return finish({ result: r, ok: valid && r.ok, error: valid ? null : 'main() must return { ok: boolean }' });
        }
        if (m.type === 'error') return finish({ error: m.error });
        if (m.type === 'state') return child.connected && child.send({ type: 'reply', id: m.id, value: await stateFn() });
        if (m.type === 'act') {
          const [name, args] = m.args || [];
          let value;
          if (out.actions.length >= max) {
            out.violations.push(`more than ${max} actions`);
            value = { ok: false, text: 'action limit reached' };
          } else {
            const v = validateAction(name, args, ctx, { allowSkills: false });
            if (!v.ok) {
              out.violations.push(v.error);
              value = { ok: false, text: `invalid action: ${v.error}` };
            } else {
              out.actions.push(`${v.action} ${JSON.stringify(v.args)}`);
              value = mode === 'test' ? { ok: true, text: 'simulated success' } : await doAction(v.action, v.args);
            }
          }
          if (child.connected) child.send({ type: 'reply', id: m.id, value });
        }
      });
    });
  }

  /** CODE task -> static check -> sandbox test (one fix attempt) -> real run -> save if it worked. */
  async write({ name, description, situation, stateFn, doAction, ctx, shouldAbort }) {
    let feedback = '';
    let code = null;
    let gen = null;
    for (let round = 0; round < 2; round++) {
      const prompt = `Write the skill "${name}": ${description}\nCurrent situation: ${JSON.stringify(situation)}${feedback}`;
      gen = await this.router.run('CODE', {
        system: CODE_SYSTEM,
        prompt,
        validate: (text) => {
          const c = extractCode(text);
          const err = staticCheck(c);
          return err ? { ok: false, error: err } : { ok: true, value: c };
        },
      });
      if (!gen.ok) return { ok: false, error: 'no model could write valid code' };
      const test = await this.runCode(gen.value, { mode: 'test', stateFn, ctx, timeoutMs: this.cfg.testTimeoutMs || 5000 });
      const problem = test.error || (test.violations.length && test.violations.join('; ')) || (!test.actions.length && 'it performed no actions') || (test.result?.ok !== true && test.result?.ok !== false && 'bad return value');
      if (!problem) { code = gen.value; break; }
      this.log('fail', `skill ${name}: sandbox test failed (${problem})${round === 0 ? ' - asking for a fix' : ''}`);
      feedback = `\n\nYour previous version failed the sandbox test: ${problem}\nPrevious code:\n\`\`\`js\n${gen.value}\n\`\`\`\nFix it.`;
    }
    if (!code) return { ok: false, error: 'skill failed the sandbox test twice' };

    this.log('info', `skill ${name}: passed the sandbox test (${gen.model} on ${gen.node}); trying it for real`);
    const real = await this.runCode(code, { mode: 'real', stateFn, doAction, ctx, timeoutMs: this.cfg.runTimeoutMs || 180000, shouldAbort });
    if (!real.ok) return { ok: false, error: `real run failed: ${real.error || real.result?.note || 'returned ok:false'}`, actions: real.actions };

    fs.writeFileSync(path.join(this.dir, `${name}.js`), `// ${description}\n// written by ${gen.model} on ${gen.node}, ${new Date().toISOString()}\n${code}\n`);
    this.index[name] = { name, description, file: `${name}.js`, created: new Date().toISOString(), model: gen.model, node: gen.node, runs: 1, successes: 1 };
    this.save();
    return { ok: true, note: real.result?.note || '', actions: real.actions };
  }

  async run(name, { stateFn, doAction, ctx, shouldAbort }) {
    const s = this.index[name];
    if (!s) return { ok: false, error: `no skill ${name}` };
    const code = fs.readFileSync(path.join(this.dir, s.file), 'utf8');
    const res = await this.runCode(code, { mode: 'real', stateFn, doAction, ctx, timeoutMs: this.cfg.runTimeoutMs || 180000, shouldAbort });
    s.runs++;
    if (res.ok) s.successes++;
    s.lastError = res.ok ? undefined : (res.error || res.result?.note || 'failed');
    // Retire skills that keep failing.
    if (s.runs >= 5 && s.successes / s.runs < 0.3) {
      fs.mkdirSync(path.join(this.dir, '..', 'retired'), { recursive: true });
      try { fs.renameSync(path.join(this.dir, s.file), path.join(this.dir, '..', 'retired', s.file)); } catch {}
      delete this.index[name];
      this.log('info', `skill ${name} retired (${s.successes}/${s.runs} successes)`);
    }
    this.save();
    return res;
  }
}

function cosine(a, b) {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return d / (Math.sqrt(na * nb) || 1);
}
