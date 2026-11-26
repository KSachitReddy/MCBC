// Local web server for the control panel. Listens on 127.0.0.1 only, because it
// handles API keys. POSTs must be JSON, which stops other websites from sending
// commands to it through your browser.
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { settings } from './settings.js';
import { createLLM } from './llm.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.join(here, '..', 'public', 'index.html');

export function startServer(manager, memory, world) {
  const sseClients = new Set();
  const broadcast = (event, data) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) res.write(msg);
  };
  const snapshot = () => ({ ...manager.snapshot(), world: world.brief() });

  manager.on('log', (e) => broadcast('log', e));
  manager.on('status', () => broadcast('snapshot', snapshot()));
  world.on('line', (e) => broadcast('console', e));
  world.on('status', () => broadcast('snapshot', snapshot()));
  setInterval(() => { if (sseClients.size) broadcast('snapshot', snapshot()); }, 1000);

  const send = (res, code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const readJson = (req) => new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('invalid JSON')); } });
    req.on('error', reject);
  });

  const routes = {
    'GET /api/state': () => ({ settings: settings.publicView(), snapshot: snapshot() }),
    'POST /api/settings': (b) => { settings.update(b); return { settings: settings.publicView() }; },
    'POST /api/start': () => { manager.start(); return { ok: true }; },
    'POST /api/stop': () => { manager.stop(); return { ok: true }; },
    'POST /api/say': async (b) => { await manager.say(String(b.text || '')); return { ok: true }; },
    'POST /api/command': (b) => { manager.command(String(b.text || '')); return { ok: true }; },
    'GET /api/map': () => manager.mapData() || { offline: true },

    // Memory & journal
    'GET /api/memory': () => memory.data,
    'POST /api/memory/goal': (b) => { memory.setGoal(String(b.goal || '')); return memory.data; },
    'POST /api/memory/lesson': (b) => { memory.addLesson(String(b.text || '')); return memory.data; },
    'POST /api/memory/delete': (b) => {
      const { kind, key } = b;
      if (kind === 'lesson') memory.forgetLesson(Number(key));
      else if (kind === 'location') memory.deleteLocation(key);
      else if (kind === 'routine') memory.deleteRoutine(key);
      else if (kind === 'player') memory.deletePlayer(key);
      else if (kind === 'resource') { delete memory.k.resources[key]; memory.save(); }
      else throw new Error('unknown kind');
      return memory.data;
    },
    'POST /api/memory/reset': () => { memory.reset(); return memory.data; },
    'POST /api/memory/backup': () => { memory.backup(); return { ok: true }; },
    'POST /api/journal': (b) => {
      const days = memory.journalDays();
      const day = b.day || days[0];
      return { days, day, entries: day ? memory.readJournal(day, 800) : [] };
    },

    // Brain
    'POST /api/llm/test': async (b) => {
      const provider = b.provider || settings.get().provider;
      if (provider === 'offline') return { ok: true, reply: 'Built-in brain ready - no internet needed', ms: 0, label: 'Offline' };
      const llm = createLLM(settings.get(), provider);
      const started = Date.now();
      const reply = await llm.ping();
      return { ok: true, reply: reply.slice(0, 200), ms: Date.now() - started, label: llm.label };
    },
    'POST /api/llm/models': async (b) => {
      const provider = b.provider || settings.get().provider;
      if (provider === 'offline') return { models: ['autopilot'] };
      const s = settings.get();
      const llm = createLLM({ ...s, models: { ...s.models, [provider]: s.models[provider] || 'x' } }, provider);
      return { models: await llm.listModels() };
    },

    // Robin's world (local Minecraft server)
    'POST /api/world/state': () => ({ ...world.brief(), console: world.console.slice(-300) }),
    'POST /api/world/install': (b) => {
      settings.update({ server: { eulaAccepted: Boolean(b.eulaAccepted) } });
      if (!b.eulaAccepted) throw new Error('You must accept the Minecraft EULA to create the world.');
      world.install(String(b.version || settings.get().server.version)).catch((err) => world.line(`Install failed: ${err.message}`, 'error'));
      return { ok: true };
    },
    'POST /api/world/start': () => {
      world.start();
      return { ok: true };
    },
    'POST /api/world/stop': async () => { await world.stop(); return { ok: true }; },
    'POST /api/world/command': (b) => { world.command(b.cmd); return { ok: true }; },
    'POST /api/world/use': (b) => { world.useWorld(b.levelName, b.seed); return world.brief(); },
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(INDEX).pipe(res);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`event: history\ndata: ${JSON.stringify(manager.logs)}\n\n`);
      res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return send(res, 404, { error: 'not found' });

    if (req.method === 'POST') {
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'JSON only' });
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, { error: 'cross-origin request blocked' });
    }

    try {
      const body = req.method === 'POST' ? await readJson(req) : {};
      send(res, 200, await handler(body));
    } catch (err) {
      send(res, 400, { error: err.message });
    }
  });

  const port = settings.get().panelPort;
  server.listen(port, '127.0.0.1', () => {
    manager.log('info', `Control panel: http://localhost:${port}`);
  });
  server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${port} is busy - set PANEL_PORT in .env to another number.` : err.message);
    process.exit(1);
  });
  return server;
}
