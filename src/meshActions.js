// The fixed, high-level action list models may choose from, plus strict validation.
// Everything a model (or a model-written skill) asks for goes through validateAction()
// before it can touch the game. Model output is untrusted.

export const ACTIONS = {
  gather:  'gather {"item": block name like "oak_log", "log", "stone", "coal_ore", "count": 1-64}',
  craft:   'craft {"item": item name like "oak_planks", "stick", "wooden_pickaxe", "count": 1-64}',
  smelt:   'smelt {"item": "raw_iron" etc, "fuel": optional "coal"/"oak_planks", "count": 1-64}',
  build:   'build {"block": block from inventory, optional "x","y","z" within 6 blocks} (places one block)',
  explore: 'explore {"direction": "north"|"south"|"east"|"west"|"random", "distance": 10-100}',
  fight:   'fight {"target": hostile mob or animal type like "zombie", "cow"} (never players)',
  eat:     'eat {}',
  goto:    'goto {"x","y","z"} or {"location": saved place name} or {"player": name}',
  wait:    'wait {"seconds": 1-30}',
  use_skill:   'use_skill {"name": a skill from the skills list}',
  write_skill: 'write_skill {"name": "snake_case_name", "description": what the new reusable skill should do} (only when no existing skill fits a multi-step job)',
};

const NAME = /^[a-z][a-z0-9_]{1,47}$/;
const MOB = /^[a-z][a-z_]{1,31}$/;
const DIRS = new Set(['north', 'south', 'east', 'west', 'random']);
const int = (v, lo, hi, d) => {
  const n = Math.round(Number(v ?? d));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
};
const isNum = (v) => typeof v === 'number' && Number.isFinite(v) || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));

/**
 * ctx: { bot, memory, skills } - used to check names against the real game registry.
 * Returns { ok: true, action, args } with cleaned args, or { ok: false, error }.
 */
export function validateAction(action, args, ctx, { allowSkills = true } = {}) {
  if (typeof action !== 'string' || !(action in ACTIONS)) return { ok: false, error: `unknown action "${String(action).slice(0, 30)}"` };
  if ((action === 'use_skill' || action === 'write_skill') && !allowSkills) return { ok: false, error: 'skills cannot call skills' };
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const reg = ctx.bot?.registry;
  const isItem = (n) => !reg || Boolean(reg.itemsByName[n]);
  const isBlockish = (n) => !reg || Boolean(reg.blocksByName[n]) || Object.keys(reg.blocksByName).some((b) => b.includes(n));
  const players = new Set(Object.keys(ctx.bot?.players || {}).map((p) => p.toLowerCase()));
  const out = {};

  switch (action) {
    case 'gather': {
      const item = String(a.item ?? a.block ?? '').toLowerCase().replace(/^minecraft:/, '');
      if (!NAME.test(item) || !isBlockish(item)) return { ok: false, error: `gather: unknown block "${item}"` };
      Object.assign(out, { item, count: int(a.count, 1, 64, 4) });
      break;
    }
    case 'craft': {
      const item = String(a.item ?? '').toLowerCase().replace(/^minecraft:/, '');
      if (!NAME.test(item) || !isItem(item)) return { ok: false, error: `craft: unknown item "${item}"` };
      Object.assign(out, { item, count: int(a.count, 1, 64, 1) });
      break;
    }
    case 'smelt': {
      const item = String(a.item ?? '').toLowerCase();
      const fuel = a.fuel == null ? null : String(a.fuel).toLowerCase();
      if (!NAME.test(item) || !isItem(item)) return { ok: false, error: `smelt: unknown item "${item}"` };
      if (fuel && (!NAME.test(fuel) || !isItem(fuel))) return { ok: false, error: `smelt: unknown fuel "${fuel}"` };
      Object.assign(out, { item, fuel, count: int(a.count, 1, 64, 1) });
      break;
    }
    case 'build': {
      const block = String(a.block ?? a.item ?? '').toLowerCase();
      if (!NAME.test(block) || !isItem(block)) return { ok: false, error: `build: unknown block "${block}"` };
      out.block = block;
      if ([a.x, a.y, a.z].every(isNum)) {
        const p = ctx.bot?.entity?.position;
        const [x, y, z] = [a.x, a.y, a.z].map((v) => Math.floor(Number(v)));
        if (p && Math.max(Math.abs(x - p.x), Math.abs(y - p.y), Math.abs(z - p.z)) > 6) return { ok: false, error: 'build: position more than 6 blocks away' };
        Object.assign(out, { x, y, z });
      }
      break;
    }
    case 'explore': {
      const direction = DIRS.has(a.direction) ? a.direction : 'random';
      Object.assign(out, { direction, distance: int(a.distance, 10, 100, 40) });
      break;
    }
    case 'fight': {
      const target = String(a.target ?? '').toLowerCase();
      if (!MOB.test(target)) return { ok: false, error: `fight: bad target "${target}"` };
      if (players.has(target)) return { ok: false, error: 'fight: never attack players' };
      if (reg && !reg.entitiesByName?.[target]) return { ok: false, error: `fight: unknown mob "${target}"` };
      out.target = target;
      break;
    }
    case 'eat':
      break;
    case 'goto': {
      if ([a.x, a.y, a.z].every(isNum)) {
        const [x, y, z] = [a.x, a.y, a.z].map((v) => Math.floor(Number(v)));
        const p = ctx.bot?.entity?.position;
        if (y < -64 || y > 320) return { ok: false, error: 'goto: y out of world' };
        if (p && Math.max(Math.abs(x - p.x), Math.abs(z - p.z)) > 2000) return { ok: false, error: 'goto: too far (max 2000 blocks)' };
        Object.assign(out, { x, y, z });
      } else if (typeof a.location === 'string') {
        if (!ctx.memory?.data.locations[a.location]) return { ok: false, error: `goto: no saved location "${a.location.slice(0, 30)}"` };
        out.location = a.location;
      } else if (typeof a.player === 'string') {
        if (!players.has(a.player.toLowerCase())) return { ok: false, error: `goto: player "${a.player.slice(0, 20)}" is not online` };
        out.player = Object.keys(ctx.bot.players).find((p) => p.toLowerCase() === a.player.toLowerCase());
      } else return { ok: false, error: 'goto: needs x,y,z or location or player' };
      break;
    }
    case 'wait':
      out.seconds = int(a.seconds, 1, 30, 5);
      break;
    case 'use_skill': {
      const name = String(a.name ?? '');
      if (!ctx.skills?.has(name)) return { ok: false, error: `use_skill: no skill "${name.slice(0, 40)}"` };
      out.name = name;
      break;
    }
    case 'write_skill': {
      const name = String(a.name ?? '').toLowerCase();
      const description = String(a.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
      if (!NAME.test(name)) return { ok: false, error: 'write_skill: name must be snake_case' };
      if (description.length < 8) return { ok: false, error: 'write_skill: needs a description' };
      Object.assign(out, { name, description });
      break;
    }
  }
  return { ok: true, action, args: out };
}

/** Parse a model's PLAN answer: JSON {action, args, reason}. Tolerates code fences and chatter around the JSON. */
export function parsePlan(text, ctx) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'empty' };
  let obj = null;
  const t = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try { obj = JSON.parse(t); } catch {
    const m = t.match(/\{[\s\S]*\}/);
    if (m) { try { obj = JSON.parse(m[0]); } catch {} }
  }
  if (!obj || typeof obj !== 'object') return { ok: false, error: 'not JSON' };
  const v = validateAction(obj.action, obj.args ?? {}, ctx);
  if (!v.ok) return v;
  return { ok: true, value: { action: v.action, args: v.args, reason: String(obj.reason ?? '').slice(0, 200) } };
}

/** Map a validated high-level action onto Robin's existing tools. */
export function toTool(action, args, bot) {
  switch (action) {
    case 'gather': return ['collect_block', { block: args.item, count: args.count }];
    case 'craft': return ['craft', { item: args.item, count: args.count }];
    case 'smelt': {
      let fuel = args.fuel;
      if (!fuel) {
        const items = bot.inventory.items().map((i) => i.name);
        fuel = ['coal', 'charcoal'].find((f) => items.includes(f)) || items.find((n) => n.endsWith('_planks')) || items.find((n) => n.endsWith('_log')) || 'coal';
      }
      return ['smelt', { item: args.item, fuel, count: args.count }];
    }
    case 'build': return ['place_block', args];
    case 'explore': return ['explore', args];
    case 'fight': return ['attack', { target: args.target }];
    case 'eat': return ['eat', {}];
    case 'goto':
      if (args.location) return ['go_to_location', { name: args.location }];
      if (args.player) return ['go_to_player', { player: args.player }];
      return ['go_to', { x: args.x, y: args.y, z: args.z }];
    case 'wait': return ['wait', { seconds: args.seconds }];
    default: return null;
  }
}

/** Small JSON snapshot of the world for prompts (kept short so small models cope). */
export function compactState(bot, memory, state) {
  const p = bot.entity.position;
  const inv = {};
  for (const i of bot.inventory.items()) inv[i.name] = (inv[i.name] || 0) + i.count;
  const near = {};
  const want = ['log', 'stone', 'coal_ore', 'iron_ore', 'crafting_table', 'furnace', 'chest', 'water', 'sand'];
  try {
    const ids = new Set();
    const nameOf = {};
    for (const b of Object.values(bot.registry.blocksByName)) {
      const hit = want.find((w) => (w === 'log' ? b.name.endsWith('_log') : w === 'stone' ? b.name === 'stone' : b.name === w || b.name === `deepslate_${w}`));
      if (hit) { ids.add(b.id); nameOf[b.id] = hit; }
    }
    for (const pos of bot.findBlocks({ matching: [...ids], maxDistance: 24, count: 60 })) {
      const n = nameOf[bot.blockAt(pos)?.type];
      const d = Math.round(pos.distanceTo(p));
      if (n && (near[n] == null || d < near[n])) near[n] = d;
    }
  } catch {}
  const mobs = Object.values(bot.entities)
    .filter((e) => e !== bot.entity && e.position.distanceTo(p) < 16 && (e.type === 'hostile' || e.type === 'mob' || e.type === 'animal' || e.type === 'player'))
    .slice(0, 8)
    .map((e) => `${e.type === 'player' ? 'player:' + e.username : e.name}@${Math.round(e.position.distanceTo(p))}`);
  return {
    pos: [Math.round(p.x), Math.round(p.y), Math.round(p.z)],
    health: Math.round(bot.health),
    food: bot.food,
    time: bot.time.isDay ? 'day' : 'night',
    inventory: inv,
    nearest_blocks_m: near,
    nearby: mobs,
    places: Object.keys(memory.data.locations),
    following: state.following || null,
  };
}
