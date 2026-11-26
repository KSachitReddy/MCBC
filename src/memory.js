// Robin's long-term memory. Everything learned is kept in the data/ folder:
//   data/memory.json          - lessons, places, routines, players, knowledge (loaded every start)
//   data/journal/<date>.jsonl - a line for every thought, action, result and chat message
//   data/backups/             - hourly copies of memory.json (last 48 kept)
import fs from 'fs';
import path from 'path';

const MAX_LESSONS = 120;
const MAX_EVENTS = 40;
const MAX_PLAYER_NOTES = 15;
const MAX_SPOTS_PER_RESOURCE = 15;
const MAX_BACKUPS = 48;

const freshData = () => ({
  name: 'Robin',
  born: new Date().toISOString(),
  goal: 'Survive and progress: wood -> tools -> stone -> iron -> shelter, food and a bed. Help teammates.',
  lessons: [],      // { text, at }
  locations: {},    // name -> { x, y, z, note }
  players: {},      // name -> [notes]
  routines: {},     // name -> { description, steps, runs, successes }
  events: [],       // recent notable events: { text, at }
  stats: { episodes: 0, deaths: 0, actions: 0, failures: 0, playMinutes: 0 },
  knowledge: {
    resources: {},    // block name -> [{ x, y, z, at }]  where it has seen useful blocks
    actionStats: {},  // action -> { ok, fail, lastError }
    crafted: {},      // item -> total crafted
    milestones: {},   // id -> { label, at, afterMinutes }
    deaths: [],       // { at, x, y, z, cause, night }
    blocked: {},      // task -> { until, reason }  temporarily given-up tasks
  },
});

export class Memory {
  constructor(dataDir) {
    this.dir = dataDir;
    this.file = path.join(dataDir, 'memory.json');
    this.journalDir = path.join(dataDir, 'journal');
    this.backupDir = path.join(dataDir, 'backups');
    for (const d of [this.dir, this.journalDir, this.backupDir]) fs.mkdirSync(d, { recursive: true });
    this.data = freshData();
    this.load();
    this._saveTimer = null;
    setInterval(() => this.backup(), 60 * 60 * 1000).unref();
  }

  load() {
    // Migrate the old single-file location.
    const candidates = [this.file, 'memory.json'];
    for (const f of candidates) {
      try {
        const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
        const base = freshData();
        this.data = { ...base, ...raw, stats: { ...base.stats, ...(raw.stats || {}) }, knowledge: { ...base.knowledge, ...(raw.knowledge || {}) } };
        if (f !== this.file) this.saveNow();
        return;
      } catch (e) {
        if (e.code !== 'ENOENT') console.error('[memory] could not read', f, e.message);
      }
    }
  }

  saveNow() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file); // atomic: never leaves a half-written memory file
  }

  save() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      try { this.saveNow(); } catch (err) { console.error('[memory] save failed', err.message); }
    }, 500);
  }

  backup() {
    try {
      this.saveNow();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      fs.copyFileSync(this.file, path.join(this.backupDir, `memory-${stamp}.json`));
      const files = fs.readdirSync(this.backupDir).filter((f) => f.startsWith('memory-')).sort();
      for (const f of files.slice(0, Math.max(0, files.length - MAX_BACKUPS))) fs.unlinkSync(path.join(this.backupDir, f));
    } catch (err) { console.error('[memory] backup failed', err.message); }
  }

  /** Append one line to today's journal. */
  journal(type, text, extra) {
    const day = new Date().toISOString().slice(0, 10);
    const line = JSON.stringify({ t: new Date().toISOString(), type, text, ...(extra || {}) }) + '\n';
    fs.appendFile(path.join(this.journalDir, `${day}.jsonl`), line, () => {});
  }

  readJournal(day, limit = 500) {
    const file = path.join(this.journalDir, `${day}.jsonl`);
    try {
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
      return lines.slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }

  journalDays() {
    try { return fs.readdirSync(this.journalDir).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, 10)).sort().reverse(); } catch { return []; }
  }

  // --- goal, lessons, places, players, routines -------------------------------
  setGoal(goal) { this.data.goal = goal; this.save(); this.journal('learn', `goal set: ${goal}`); }

  addLesson(text) {
    const t = text.trim();
    if (!t) return;
    if (this.data.lessons.some((l) => l.text.toLowerCase() === t.toLowerCase())) return;
    this.data.lessons.push({ text: t, at: new Date().toISOString() });
    if (this.data.lessons.length > MAX_LESSONS) this.data.lessons.splice(0, this.data.lessons.length - MAX_LESSONS);
    this.save();
    this.journal('learn', `lesson: ${t}`);
  }

  forgetLesson(index) {
    const removed = this.data.lessons.splice(index, 1);
    this.save();
    return removed[0];
  }

  setLocation(name, pos, note = '') {
    this.data.locations[name] = { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z), note };
    this.save();
    this.journal('learn', `place "${name}" at ${Math.round(pos.x)} ${Math.round(pos.y)} ${Math.round(pos.z)}`);
  }

  notePlayer(name, note) {
    const notes = (this.data.players[name] ||= []);
    notes.push(note.trim());
    if (notes.length > MAX_PLAYER_NOTES) notes.shift();
    this.save();
  }

  saveRoutine(name, description, steps) {
    const old = this.data.routines[name];
    this.data.routines[name] = { description, steps, runs: old?.runs || 0, successes: old?.successes || 0 };
    this.save();
    this.journal('learn', `routine "${name}" saved (${steps.length} steps)`);
  }

  recordRoutineRun(name, ok) {
    const r = this.data.routines[name];
    if (!r) return;
    r.runs += 1;
    if (ok) r.successes += 1;
    this.save();
  }

  deleteRoutine(name) { delete this.data.routines[name]; this.save(); }
  deleteLocation(name) { delete this.data.locations[name]; this.save(); }
  deletePlayer(name) { delete this.data.players[name]; this.save(); }

  /** Wipe everything learned (keeps the goal). A backup is made first. */
  reset() {
    this.backup();
    const goal = this.data.goal;
    this.data = { ...freshData(), goal };
    this.save();
  }

  addEvent(text) {
    this.data.events.push({ text, at: new Date().toISOString() });
    if (this.data.events.length > MAX_EVENTS) this.data.events.shift();
    this.save();
    this.journal('event', text);
  }

  bump(stat, n = 1) { this.data.stats[stat] = (this.data.stats[stat] || 0) + n; this.save(); }

  // --- knowledge: things learned automatically from playing --------------------
  get k() { return this.data.knowledge; }

  /** Remember where a useful block was seen (skips spots already known nearby). */
  recordResource(name, pos) {
    const list = (this.k.resources[name] ||= []);
    if (list.some((p) => Math.abs(p.x - pos.x) + Math.abs(p.y - pos.y) + Math.abs(p.z - pos.z) < 12)) return;
    list.push({ x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z), at: new Date().toISOString() });
    if (list.length > MAX_SPOTS_PER_RESOURCE) list.shift();
    this.save();
  }

  forgetResourceNear(name, pos, radius = 16) {
    const list = this.k.resources[name];
    if (!list) return;
    this.k.resources[name] = list.filter((p) => Math.hypot(p.x - pos.x, p.z - pos.z) > radius);
    this.save();
  }

  /** Nearest remembered spot for any resource whose name contains `query`. */
  nearestKnown(query, from) {
    let best = null;
    for (const [name, spots] of Object.entries(this.k.resources)) {
      if (!name.includes(query)) continue;
      for (const p of spots) {
        const d = Math.hypot(p.x - from.x, p.y - from.y, p.z - from.z);
        if (!best || d < best.d) best = { ...p, name, d };
      }
    }
    return best;
  }

  recordAction(name, ok, error) {
    const s = (this.k.actionStats[name] ||= { ok: 0, fail: 0, lastError: '' });
    if (ok) s.ok += 1; else { s.fail += 1; s.lastError = String(error || '').slice(0, 160); }
    this.save();
  }

  recordCrafted(item, n) {
    const first = !this.k.crafted[item];
    this.k.crafted[item] = (this.k.crafted[item] || 0) + n;
    this.save();
    if (first) this.journal('learn', `learned to craft ${item}`);
  }

  milestone(id, label) {
    if (this.k.milestones[id]) return false;
    const minutes = this.data.stats.playMinutes;
    this.k.milestones[id] = { label, at: new Date().toISOString(), afterMinutes: minutes };
    this.save();
    this.addEvent(`MILESTONE: ${label} (after ${minutes} min of play)`);
    return true;
  }

  recordDeath(pos, cause, night) {
    this.k.deaths.push({ at: new Date().toISOString(), x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z), cause, night });
    if (this.k.deaths.length > 50) this.k.deaths.shift();
    this.save();
  }

  block(task, minutes, reason) {
    this.k.blocked[task] = { until: Date.now() + minutes * 60_000, reason };
    this.save();
  }
  isBlocked(task) {
    const b = this.k.blocked[task];
    if (!b) return false;
    if (Date.now() > b.until) { delete this.k.blocked[task]; this.save(); return false; }
    return true;
  }

  /** Text block describing everything remembered, for the AI prompt. */
  summary() {
    const d = this.data;
    const lines = [];
    lines.push(`LONG-TERM GOAL: ${d.goal}`);
    lines.push(`STATS: ${JSON.stringify(d.stats)}`);

    lines.push('\nLESSONS LEARNED (index: lesson):');
    if (d.lessons.length === 0) lines.push('  (none yet - you are new to this world)');
    d.lessons.forEach((l, i) => lines.push(`  ${i}: ${l.text}`));

    const locs = Object.entries(d.locations);
    lines.push('\nKNOWN LOCATIONS:');
    if (locs.length === 0) lines.push('  (none)');
    for (const [n, l] of locs) lines.push(`  ${n}: ${l.x} ${l.y} ${l.z}${l.note ? ' - ' + l.note : ''}`);

    const res = Object.entries(this.k.resources).filter(([, s]) => s.length);
    if (res.length) {
      lines.push('\nRESOURCES YOU HAVE SEEN (name: spots):');
      for (const [n, spots] of res) lines.push(`  ${n}: ${spots.slice(-4).map((p) => `${p.x} ${p.y} ${p.z}`).join(' | ')}`);
    }

    const crafted = Object.keys(this.k.crafted);
    if (crafted.length) lines.push(`\nITEMS YOU KNOW HOW TO CRAFT: ${crafted.join(', ')}`);

    const weak = Object.entries(this.k.actionStats).filter(([, s]) => s.fail >= 3 && s.fail > s.ok);
    if (weak.length) {
      lines.push('\nACTIONS THAT OFTEN FAIL FOR YOU:');
      for (const [n, s] of weak) lines.push(`  ${n}: ${s.ok} ok / ${s.fail} failed. Last error: ${s.lastError}`);
    }

    const routines = Object.entries(d.routines);
    lines.push('\nSAVED ROUTINES (run with run_routine):');
    if (routines.length === 0) lines.push('  (none)');
    for (const [n, r] of routines) lines.push(`  ${n}: ${r.description} [${r.successes}/${r.runs} successful runs, ${r.steps.length} steps]`);

    const players = Object.entries(d.players);
    if (players.length) {
      lines.push('\nWHAT YOU KNOW ABOUT PLAYERS:');
      for (const [n, notes] of players) lines.push(`  ${n}: ${notes.join(' | ')}`);
    }

    if (this.k.deaths.length) {
      lines.push('\nYOUR DEATHS (most recent last):');
      for (const x of this.k.deaths.slice(-5)) lines.push(`  ${x.at.slice(0, 16)} at ${x.x} ${x.y} ${x.z}: ${x.cause}${x.night ? ' (at night)' : ''}`);
    }

    if (d.events.length) {
      lines.push('\nRECENT EVENTS (oldest first):');
      for (const e of d.events.slice(-12)) lines.push(`  [${e.at.slice(11, 19)}] ${e.text}`);
    }
    return lines.join('\n');
  }
}
