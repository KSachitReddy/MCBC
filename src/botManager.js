// Owns the bot's lifecycle (start/stop/reconnect) and the live log the panel shows.
import { EventEmitter } from 'events';
import os from 'os';
import { Vec3 } from 'vec3';
import { HOSTILE } from './actions.js';
import mineflayer from 'mineflayer';
import pf from 'mineflayer-pathfinder';
import collectBlockPkg from 'mineflayer-collectblock';
import pvpPkg from 'mineflayer-pvp';
import armorManager from 'mineflayer-armor-manager';
import { settings, PROVIDERS } from './settings.js';
import { checkHost } from './hostGuard.js';
import { createActions } from './actions.js';
import { Brain } from './brain.js';
import { startReflexes } from './reflexes.js';

const LOG_LIMIT = 400;

/** One-letter map colour code for a block. */
function blockCode(n) {
  if (/water|bubble_column|kelp|seagrass/.test(n)) return 'w';
  if (/lava|magma/.test(n)) return 'l';
  if (/_ore$|ancient_debris/.test(n)) return 'o';
  if (/crafting_table|furnace|chest|barrel|_bed$|smoker|anvil|enchanting/.test(n)) return 'c';
  if (/_log$|_stem$|_wood$/.test(n)) return 't';
  if (/leaves|azalea|vine/.test(n)) return 'f';
  if (/snow|ice/.test(n)) return 'S';
  if (/sand|sandstone/.test(n)) return 's';
  if (/grass_block|moss|grass|fern|flower|tulip|dandelion|poppy|orchid|allium|bluet|daisy|cornflower|lily|bush|sweet_berry/.test(n)) return 'g';
  if (/dirt|podzol|mycelium|farmland|mud|dirt_path|rooted/.test(n)) return 'd';
  if (/planks|bricks|glass|wool|_slab|_stairs|fence|door|torch|lantern|terracotta|concrete/.test(n)) return 'p';
  if (/stone|deepslate|andesite|diorite|granite|cobble|gravel|tuff|calcite|bedrock|basalt|blackstone|netherrack|obsidian/.test(n)) return 'r';
  return 'x';
}

export class BotManager extends EventEmitter {
  constructor(memory) {
    super();
    this.memory = memory;
    this.bot = null;
    this.brain = null;
    this.state = null;
    this.actions = null;
    this.status = 'stopped'; // stopped | connecting | online | reconnecting
    this.wantRunning = false;
    this.reconnectDelay = 5000;
    this.reconnectTimer = null;
    this.logs = [];
    // Count play time only while Robin is actually in a world.
    setInterval(() => { if (this.status === 'online') memory.bump('playMinutes'); }, 60_000).unref();
  }

  log(type, text) {
    const entry = { t: Date.now(), type, text: String(text) };
    this.logs.push(entry);
    if (this.logs.length > LOG_LIMIT) this.logs.shift();
    console.log(new Date(entry.t).toISOString().slice(11, 19), `[${type}]`, entry.text);
    this.memory.journal(type, entry.text);
    this.emit('log', entry);
  }

  setStatus(s) {
    this.status = s;
    this.emit('status', s);
  }

  start() {
    if (this.wantRunning) return;
    this.wantRunning = true;
    this.reconnectDelay = 5000;
    this.connect();
  }

  stop() {
    this.wantRunning = false;
    clearTimeout(this.reconnectTimer);
    this.brain?.stop();
    try { this.actions?.stopEverything(); } catch {}
    try { this.bot?.quit('Stopped from control panel'); } catch {}
    this.setStatus('stopped');
    this.log('info', 'Bot stopped.');
  }

  async connect() {
    const mc = settings.get().mc;
    const guard = await checkHost(mc.host);
    if (!guard.ok) {
      this.log('error', `Not connecting: ${guard.reason}`);
      this.wantRunning = false;
      this.setStatus('stopped');
      return;
    }
    if (!this.wantRunning) return;
    this.setStatus('connecting');
    this.log('info', `Connecting to ${mc.host}:${mc.port} as ${mc.username} (${mc.auth} login)...`);

    let bot;
    try {
      bot = mineflayer.createBot({
        host: mc.host,
        port: Number(mc.port),
        username: mc.username,
        auth: mc.auth,
        version: mc.version || undefined,
        checkTimeoutInterval: 60_000,
        onMsaCode: (data) => this.log('info', `Microsoft login needed: open ${data.verification_uri} and enter code ${data.user_code}`),
      });
    } catch (err) {
      this.log('error', `Could not start: ${err.message}`);
      this.scheduleReconnect();
      return;
    }
    this.bot = bot;

    bot.loadPlugin(pf.pathfinder);
    bot.loadPlugin(collectBlockPkg.plugin);
    bot.loadPlugin(pvpPkg.plugin);
    bot.loadPlugin(armorManager);

    const state = { chatLog: [], following: null, aborted: false, pendingReflection: false, lastThreat: null };
    const actions = createActions(bot, this.memory, state);
    const brain = new Brain(bot, this.memory, state, actions, (type, text) => this.log(type, text));
    this.state = state;
    this.actions = actions;
    this.brain = brain;

    bot.once('spawn', () => {
      this.reconnectDelay = 5000;
      const movements = new pf.Movements(bot);
      movements.allowSprinting = true;
      movements.canDig = true;
      bot.pathfinder.setMovements(movements);
      this.setStatus('online');
      this.log('info', `Joined the world at ${bot.entity.position.floored()} (Minecraft ${bot.version}).`);
      this.memory.addEvent(`joined the server (Minecraft ${bot.version})`);
      startReflexes(bot, this.memory, state, actions);
      brain.start();
    });

    bot.on('chat', (username, message) => {
      this.log('chat', `<${username}> ${message}`);
      if (username !== bot.username) brain.onChat(username, message, 'chat');
    });
    bot.on('whisper', (username, message) => {
      if (username === bot.username) return;
      this.log('chat', `[whisper] <${username}> ${message}`);
      brain.onChat(username, message, 'whisper');
    });
    bot.on('death', () => this.log('error', 'The bot died.'));
    bot.on('playerJoined', (p) => { if (p.username !== bot.username && bot.entity) this.memory.addEvent(`${p.username} joined`); });
    bot.on('playerLeft', (p) => { if (p.username !== bot.username) this.memory.addEvent(`${p.username} left`); });

    bot.on('kicked', (reason) => this.log('error', `Kicked: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`));
    bot.on('error', (err) => {
      const hint = err.code === 'ECONNREFUSED' ? ' - is the server running and the port right? (LAN worlds get a new port each time)' : '';
      this.log('error', `${err.message}${hint}`);
    });
    bot.on('end', (reason) => {
      brain.stop();
      if (this.bot === bot) this.bot = null;
      if (this.wantRunning) {
        this.log('info', `Disconnected (${reason}).`);
        this.scheduleReconnect();
      }
    });
  }

  scheduleReconnect() {
    if (!this.wantRunning) return;
    this.setStatus('reconnecting');
    this.log('info', `Reconnecting in ${Math.round(this.reconnectDelay / 1000)}s...`);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => { if (this.wantRunning) this.connect(); }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 120_000);
  }

  /** Make the bot say something in game chat. */
  async say(text) {
    if (!this.bot?.entity) throw new Error('bot is not in a world');
    await this.actions.send(text);
  }

  /** Give the bot an order from the panel (highest priority). */
  command(text) {
    if (!this.brain || this.status !== 'online') throw new Error('bot is not in a world');
    this.log('chat', `<Operator> ${text}`);
    this.brain.onChat('Operator', text, 'operator');
  }

  snapshot() {
    const bot = this.bot;
    const s = settings.get();
    const base = {
      status: this.status,
      brain: s.provider === 'offline' ? 'Offline (built-in, no internet)' : `${PROVIDERS[s.provider]?.label || s.provider} - ${s.models[s.provider] || '?'}`,
      provider: s.provider,
      model: s.models[s.provider],
      freeRamMB: Math.round(os.freemem() / 1048576),
      totalRamMB: Math.round(os.totalmem() / 1048576),
      name: this.memory.data.name || 'Robin',
      playMinutes: this.memory.data.stats.playMinutes,
    };
    if (!bot?.entity || this.status !== 'online') return base;
    const inv = {};
    for (const i of bot.inventory.items()) inv[i.name] = (inv[i.name] || 0) + i.count;
    const p = bot.entity.position;
    return {
      ...base,
      username: bot.username,
      health: Math.round(bot.health ?? 0),
      food: bot.food ?? 0,
      xp: bot.experience?.level ?? 0,
      position: { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) },
      dimension: bot.game?.dimension,
      gameMode: bot.game?.gameMode,
      isDay: bot.time?.isDay,
      held: bot.heldItem?.name || null,
      following: this.state?.following || null,
      thinking: this.brain?.thinking || false,
      inventory: inv,
      players: Object.keys(bot.players).filter((n) => n !== bot.username),
      version: bot.version,
      activity: this.state?.activity
        ? { ...this.state.activity, seconds: Math.round((Date.now() - this.state.activity.since) / 1000) }
        : null,
      target: this.state?.target
        ? { ...this.state.target, distance: Math.round(Math.hypot(this.state.target.x - p.x, this.state.target.z - p.z)) }
        : null,
      task: s.provider === 'offline' ? this.brain?.autopilot.current?.label || null : null,
      thought: s.provider === 'offline' ? this.brain?.autopilot.current?.why || null : this.brain?.lastThought?.slice(0, 300) || null,
      plan: this.brain?.autopilot.checklist() || [],
    };
  }

  /** Top-down map of the area around the bot for the panel. */
  mapData(r = 24) {
    const bot = this.bot;
    if (!bot?.entity || this.status !== 'online') return null;
    const c = bot.entity.position.floored();
    let cells = '';
    const heights = [];
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        let code = '?';
        let h = 0;
        for (let y = c.y + 8; y >= c.y - 16; y--) {
          const b = bot.blockAt(new Vec3(c.x + dx, y, c.z + dz));
          if (!b) break;
          if (b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air' || b.name === 'light') continue;
          code = blockCode(b.name);
          h = y - c.y;
          break;
        }
        cells += code;
        heights.push(h);
      }
    }
    const pos = bot.entity.position;
    const rel = (e) => ({ dx: +(e.position.x - pos.x).toFixed(1), dz: +(e.position.z - pos.z).toFixed(1) });
    const entities = Object.values(bot.entities)
      .filter((e) => e !== bot.entity && Math.abs(e.position.x - pos.x) <= r && Math.abs(e.position.z - pos.z) <= r)
      .map((e) => ({
        ...rel(e),
        kind: e.type === 'player' ? 'player' : HOSTILE.has(e.name) ? 'hostile' : e.name === 'item' ? 'item' : 'creature',
        name: e.type === 'player' ? e.username : e.name,
      }));
    const places = Object.entries(this.memory.data.locations)
      .map(([name, l]) => ({ name, dx: l.x - pos.x, dz: l.z - pos.z }))
      .filter((l) => Math.abs(l.dx) <= r && Math.abs(l.dz) <= r);
    const t = this.state?.target;
    return {
      r, cells, heights, yaw: bot.entity.yaw, entities, places,
      target: t ? { dx: t.x - pos.x, dz: t.z - pos.z } : null,
      center: { x: c.x, z: c.z },
    };
  }
}
