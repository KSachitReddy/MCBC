// Runs ONE model-written skill in isolation. Started by skills/skillLibrary.js as:
//   node --permission --allow-fs-read=<this file> --max-old-space-size=64 sandbox-runner.mjs
// Layers of protection (defence in depth, not a perfect jail):
//   1. Node permission model: no file writes/reads (except this file), no child processes,
//      no worker threads, no native addons.
//   2. Module loading is blocked (no import()/require), network globals are removed.
//   3. The code runs in a separate vm context that only sees act(), state() and log().
//   4. The parent kills this process on a wall-clock timeout, and validates every action
//      it asks for against the fixed action list before anything touches the game.
import vm from 'node:vm';
import { registerHooks } from 'node:module';

registerHooks({ resolve() { throw new Error('modules are not available in skills'); } });
const send = process.send.bind(process);
const onMessage = process.on.bind(process, 'message');
for (const k of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'Request', 'Response', 'Headers', 'navigator', 'BroadcastChannel', 'Worker']) {
  try { delete globalThis[k]; } catch {}
}
for (const k of ['getBuiltinModule', 'binding', '_linkedBinding', 'dlopen', 'kill', 'chdir', 'setuid', 'setgid']) {
  try { process[k] = undefined; } catch {}
}

const pending = new Map();
let seq = 0;
const rpc = (type, payload) => new Promise((resolve) => {
  const id = ++seq;
  pending.set(id, resolve);
  send({ type, id, ...payload });
});

onMessage(async (msg) => {
  if (msg?.type === 'reply') {
    const r = pending.get(msg.id);
    pending.delete(msg.id);
    r?.(msg.value);
    return;
  }
  if (msg?.type !== 'run') return;

  // Only plain data crosses into the skill: results are re-created from JSON inside the context.
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const bridge = (kind) => async (...args) => JSON.stringify(await rpc(kind, { args: JSON.parse(JSON.stringify(args)) }) ?? null);
  context.__act = bridge('act');
  context.__state = bridge('state');
  context.__log = (s) => { send({ type: 'log', text: String(s).slice(0, 300) }); };
  try {
    // The host functions are hidden in a closure: skill code only ever sees wrappers made
    // inside the context, whose .constructor cannot compile code (codeGeneration: false).
    vm.runInContext(`
      'use strict';
      (() => {
        const A = __act, S = __state, L = __log;
        delete globalThis.__act; delete globalThis.__state; delete globalThis.__log;
        globalThis.act = async (name, args) => JSON.parse(await A(String(name), JSON.parse(JSON.stringify(args ?? {}))));
        globalThis.state = async () => JSON.parse(await S());
        globalThis.log = (s) => { L(String(s)); };
      })();
    `, context, { timeout: 1000 });
    const script = new vm.Script(`${msg.code}\n;(async () => main(act, state, log))()`, { filename: 'skill.js' });
    const result = await script.runInContext(context, { timeout: 2000 }); // sync part only; parent enforces wall clock
    send({ type: 'done', result: JSON.parse(JSON.stringify(result ?? null)) });
  } catch (err) {
    send({ type: 'error', error: String(err?.message || err).slice(0, 500) });
  }
});
send({ type: 'ready' });
