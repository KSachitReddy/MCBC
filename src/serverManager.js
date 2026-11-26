// Robin's own world: downloads the official Minecraft server, creates the world,
// and runs it. Players join from TLauncher with Multiplayer -> localhost.
import { spawn, spawnSync } from 'child_process';
import { EventEmitter, once } from 'events';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { settings } from './settings.js';

const MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const INFO_FILE = 'robin-server.json';
const CONSOLE_LIMIT = 400;

export class ServerManager extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.phase = null;      // starting | running | stopping (while proc exists)
    this.busy = null;       // text while installing
    this.console = [];
    this.javaCache = null;
  }

  get dir() { return path.resolve(settings.get().server.dir); }
  get jar() { return path.join(this.dir, 'server.jar'); }

  info() {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, INFO_FILE), 'utf8')); } catch { return null; }
  }

  status() {
    if (this.busy) return 'installing';
    if (this.proc) return this.phase;
    return fs.existsSync(this.jar) ? 'stopped' : 'not_installed';
  }

  brief() {
    const info = this.info();
    const s = settings.get().server;
    return {
      status: this.status(),
      busy: this.busy,
      installedVersion: info?.version || null,
      javaMajor: info?.javaMajor || null,
      levelName: s.levelName,
      worlds: this.worlds(),
      eulaAccepted: s.eulaAccepted,
    };
  }

  line(text, type = 'out') {
    const e = { t: Date.now(), type, text: String(text) };
    this.console.push(e);
    if (this.console.length > CONSOLE_LIMIT) this.console.shift();
    this.emit('line', e);
  }

  setPhase(p) { this.phase = p; this.emit('status', this.status()); }

  worlds() {
    try {
      return fs.readdirSync(this.dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && fs.existsSync(path.join(this.dir, d.name, 'level.dat')))
        .map((d) => d.name);
    } catch { return []; }
  }

  // ---------------------------------------------------------------- install
  async install(version) {
    if (this.proc) throw new Error('Stop the world first.');
    if (this.busy) throw new Error('Already installing.');
    this.busy = `Looking up Minecraft ${version}…`;
    this.emit('status', this.status());
    try {
      const manifest = await (await fetch(MANIFEST)).json();
      const entry = manifest.versions.find((v) => v.id === version);
      if (!entry) {
        const recent = manifest.versions.filter((v) => v.type === 'release').slice(0, 6).map((v) => v.id).join(', ');
        throw new Error(`Minecraft version "${version}" not found. Recent releases: ${recent}`);
      }
      const meta = await (await fetch(entry.url)).json();
      const dl = meta.downloads?.server;
      if (!dl?.url) throw new Error(`No server download exists for ${version}`);

      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = this.jar + '.part';
      this.line(`Downloading Minecraft server ${version} (${Math.round(dl.size / 1e6)} MB) from Mojang…`, 'info');
      const res = await fetch(dl.url);
      if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
      const out = fs.createWriteStream(tmp);
      const hash = crypto.createHash('sha1');
      const reader = res.body.getReader();
      let got = 0;
      let lastPct = -1;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        hash.update(buf);
        got += buf.length;
        if (!out.write(buf)) await once(out, 'drain');
        const pct = Math.floor((got / dl.size) * 10) * 10;
        if (pct !== lastPct) { lastPct = pct; this.busy = `Downloading server… ${pct}%`; this.emit('status', this.status()); }
      }
      await new Promise((r) => out.end(r));
      if (dl.sha1 && hash.digest('hex') !== dl.sha1) { fs.unlinkSync(tmp); throw new Error('Download was corrupted (checksum mismatch). Try again.'); }
      fs.renameSync(tmp, this.jar);

      const javaMajor = meta.javaVersion?.majorVersion || 21;
      fs.writeFileSync(path.join(this.dir, INFO_FILE), JSON.stringify({ version, javaMajor, installedAt: new Date().toISOString() }, null, 2));
      settings.update({ server: { version } });
      this.writeConfig();
      this.line(`Minecraft server ${version} installed. It needs Java ${javaMajor}.`, 'info');
    } finally {
      this.busy = null;
      this.emit('status', this.status());
    }
  }

  /** Writes eula.txt (only if accepted) and server.properties tuned for Robin + TLauncher. */
  writeConfig() {
    const s = settings.get().server;
    fs.mkdirSync(this.dir, { recursive: true });
    if (s.eulaAccepted) fs.writeFileSync(path.join(this.dir, 'eula.txt'), 'eula=true\n');

    const file = path.join(this.dir, 'server.properties');
    const props = new Map();
    try {
      for (const ln of fs.readFileSync(file, 'utf8').split('\n')) {
        const i = ln.indexOf('=');
        if (i > 0 && !ln.startsWith('#')) props.set(ln.slice(0, i), ln.slice(i + 1));
      }
    } catch {}
    const set = {
      'online-mode': 'false',              // TLauncher / offline accounts can join
      'enforce-secure-profile': 'false',   // chat works for offline accounts and the bot
      'spawn-protection': '0',             // Robin may build/mine near spawn
      'allow-flight': 'true',              // don't kick the bot for jumpy pathfinding
      'server-port': '25565',
      'level-name': s.levelName,
      'level-seed': s.seed || '',
      'gamemode': s.gamemode,
      'difficulty': s.difficulty,
      'motd': "Robin's world",
      'max-players': '8',
      'view-distance': '6',                // low = less RAM
      'simulation-distance': '5',
    };
    for (const [k, v] of Object.entries(set)) props.set(k, v);
    fs.writeFileSync(file, [...props].map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  }

  // ---------------------------------------------------------------- java
  findJava(needMajor) {
    const candidates = [];
    const custom = settings.get().server.javaPath;
    if (custom) candidates.push(custom);
    // Java that robin.py (uv) downloaded into runtime/java.
    const own = process.env.ROBIN_JAVA_DIR || path.resolve('runtime', 'java');
    try {
      for (const d of fs.readdirSync(own)) candidates.push(path.join(own, d, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'));
    } catch {}
    // Java that TLauncher / the Minecraft launcher downloaded for the game itself.
    for (const root of [path.join(os.homedir(), '.minecraft', 'runtime'), path.join(os.homedir(), '.tlauncher', 'jvms')]) {
      try {
        for (const a of fs.readdirSync(root)) {
          for (const sub of ['linux', '']) {
            const base = path.join(root, a, sub);
            try {
              for (const b of fs.readdirSync(base)) candidates.push(path.join(base, b, 'bin', 'java'));
            } catch {}
            candidates.push(path.join(base, 'bin', 'java'));
          }
        }
      } catch {}
    }
    candidates.push('java');

    const found = [];
    for (const c of [...new Set(candidates)]) {
      if (c !== 'java' && !fs.existsSync(c)) continue;
      const r = spawnSync(c, ['-version'], { encoding: 'utf8', timeout: 8000 });
      const m = `${r.stderr || ''}${r.stdout || ''}`.match(/version "(\d+)(?:\.(\d+))?/);
      if (!m) continue;
      const major = m[1] === '1' ? Number(m[2]) : Number(m[1]);
      found.push({ path: c, major });
    }
    found.sort((a, b) => b.major - a.major);
    const ok = found.find((j) => j.major >= needMajor);
    return { ok, found };
  }

  canDownloadJava() {
    return Boolean(process.env.ROBIN_PYTHON && process.env.ROBIN_LAUNCHER);
  }

  // Asks robin.py to download a Java runtime into runtime/java.
  downloadJava(major) {
    if (this.busy) return Promise.reject(new Error('Busy with another download.'));
    this.busy = `Downloading Java ${major}…`;
    this.emit('status', this.status());
    this.line(`Java ${major} not found. Downloading it (about 50 MB, one time only)…`, 'info');
    return new Promise((resolve, reject) => {
      const p = spawn(process.env.ROBIN_PYTHON, [process.env.ROBIN_LAUNCHER, '--install-java', String(major)], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', (b) => { out += b; });
      p.stderr.on('data', (b) => { err += b; });
      p.on('error', reject);
      p.on('close', (code) => {
        this.busy = null;
        this.emit('status', this.status());
        if (code !== 0) return reject(new Error(err.trim().split('\n').pop() || `exit ${code}`));
        this.line(`Java ${major} ready: ${out.trim()}`, 'info');
        resolve(out.trim());
      });
    });
  }

  // ---------------------------------------------------------------- run
  start() {
    if (this.proc) throw new Error('The world is already running.');
    if (!fs.existsSync(this.jar)) throw new Error('Create the world first (download the server).');
    const s = settings.get().server;
    if (!s.eulaAccepted) throw new Error('You need to accept the Minecraft EULA first.');
    this.writeConfig();

    const need = this.info()?.javaMajor || 21;
    const { ok, found } = this.findJava(need);
    if (!ok && this.canDownloadJava()) {
      // Fetch Java in the background, then start the world automatically.
      this.downloadJava(need)
        .then(() => this.start())
        .catch((err) => this.line(`Could not get Java ${need}: ${err.message}`, 'error'));
      return;
    }
    if (!ok) {
      const have = found.length ? found.map((j) => `Java ${j.major}`).join(', ') : 'none';
      throw new Error(`Needs Java ${need} (found: ${have}). Launch Minecraft ${this.info()?.version || ''} once in TLauncher so it downloads Java, or install openjdk-${need}-jre-headless.`);
    }

    this.line(`Starting world "${s.levelName}" with Java ${ok.major} and ${s.ramMB} MB RAM…`, 'info');
    const proc = spawn(ok.path, [`-Xms512M`, `-Xmx${s.ramMB}M`, '-jar', 'server.jar', 'nogui'], { cwd: this.dir, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    this.setPhase('starting');

    const onData = (buf) => {
      for (const ln of buf.toString().split(/\r?\n/)) {
        if (!ln.trim()) continue;
        this.line(ln);
        if (/Done \([\d.,]+s\)!/.test(ln)) {
          this.setPhase('running');
          this.line('World is ready. Join from TLauncher: Multiplayer → Direct Connection → localhost', 'info');
          this.emit('ready');
        }
        if (/agree to the EULA/i.test(ln)) this.line('The EULA was not accepted - tick the box in the World tab.', 'error');
        if (/FAILED TO BIND TO PORT/i.test(ln)) this.line('Port 25565 is already in use - is another server (or this world) already running?', 'error');
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (err) => this.line(`Could not start Java: ${err.message}`, 'error'));
    proc.on('exit', (code) => {
      this.proc = null;
      this.phase = null;
      this.line(`World stopped${code ? ` (exit code ${code})` : ''}.`, code ? 'error' : 'info');
      this.emit('status', this.status());
      this.emit('stopped');
    });
  }

  stop() {
    if (!this.proc) return Promise.resolve();
    this.setPhase('stopping');
    this.emit('stopping');
    this.line('Saving the world and stopping…', 'info');
    const proc = this.proc;
    return new Promise((resolve) => {
      const killer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 45_000);
      proc.once('exit', () => { clearTimeout(killer); resolve(); });
      try { proc.stdin.write('stop\n'); } catch { proc.kill(); }
    });
  }

  command(cmd) {
    if (!this.proc || this.phase !== 'running') throw new Error('The world is not running.');
    const c = String(cmd).trim().replace(/^\/+/, '');
    if (!c) return;
    this.line(`> ${c}`, 'cmd');
    this.proc.stdin.write(c + '\n');
  }

  /** Switch to a different (new or existing) world folder. */
  useWorld(levelName, seed = '') {
    if (this.proc) throw new Error('Stop the world before switching.');
    const name = String(levelName).trim().replace(/[^A-Za-z0-9_\- ]/g, '').replace(/ /g, '_');
    if (!name) throw new Error('Give the world a name.');
    settings.update({ server: { levelName: name, seed: String(seed || '').trim() } });
    this.writeConfig();
    this.line(`Selected world "${name}"${this.worlds().includes(name) ? '' : ' (it will be generated on next start)'}.`, 'info');
  }
}
