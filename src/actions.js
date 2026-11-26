// Everything the bot can do in the world, exposed to Claude as tools.
import pf from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { isTeammate } from './settings.js';

const { goals } = pf;

export const HOSTILE = new Set([
  'zombie', 'husk', 'drowned', 'skeleton', 'stray', 'creeper', 'spider', 'cave_spider', 'enderman',
  'witch', 'slime', 'magma_cube', 'phantom', 'pillager', 'vindicator', 'evoker', 'ravager', 'blaze',
  'ghast', 'wither_skeleton', 'zombie_villager', 'silverfish', 'endermite', 'guardian', 'hoglin',
  'zoglin', 'piglin_brute', 'vex', 'bogged', 'breeze', 'warden',
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class ActionError extends Error {}

function withTimeout(promise, ms, onTimeout) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => {
      t = setTimeout(() => { onTimeout?.(); rej(new ActionError(`timed out after ${Math.round(ms / 1000)}s`)); }, ms);
    }),
  ]);
}

const fmtPos = (p) => `${Math.round(p.x)} ${Math.round(p.y)} ${Math.round(p.z)}`;

// ---------------------------------------------------------------------------
// Tool definitions (JSON schema) - kept in a fixed order so prompt caching works.
// ---------------------------------------------------------------------------
const obj = (properties, required = []) => ({ type: 'object', properties, required });
const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });

export const TOOL_DEFS = [
  { name: 'observe', description: 'Look around: full status, inventory, nearby blocks, mobs and players. Cheap - use whenever unsure.', input_schema: obj({}) },
  { name: 'chat', description: 'Say something in public chat. Keep it short and natural, like a real player. Never start with "/".', input_schema: obj({ message: str('What to say') }, ['message']) },
  { name: 'whisper', description: 'Send a private message to one player.', input_schema: obj({ player: str('Player name'), message: str('Message') }, ['player', 'message']) },
  { name: 'team_chat', description: 'Send a message only to your scoreboard team (uses /teammsg). Use for team plans; falls back to normal chat if teams are not set up.', input_schema: obj({ message: str('Message') }, ['message']) },
  { name: 'go_to', description: 'Walk/climb/swim to coordinates using pathfinding.', input_schema: obj({ x: num('x'), y: num('y'), z: num('z') }, ['x', 'y', 'z']) },
  { name: 'go_to_player', description: 'Walk to a player.', input_schema: obj({ player: str('Player name') }, ['player']) },
  { name: 'go_to_location', description: 'Walk to a location you saved with remember_location.', input_schema: obj({ name: str('Saved location name') }, ['name']) },
  { name: 'follow_player', description: 'Keep following a player until told to stop or you take another movement action. While following, you do not act on your own.', input_schema: obj({ player: str('Player name') }, ['player']) },
  { name: 'stop', description: 'Stop moving, following, mining or fighting.', input_schema: obj({}) },
  { name: 'explore', description: 'Wander in a direction to discover new areas and resources.', input_schema: obj({ direction: { type: 'string', enum: ['north', 'south', 'east', 'west', 'random'] }, distance: num('Blocks to travel, 10-100') }, ['direction']) },
  { name: 'collect_block', description: 'Find, walk to, mine and pick up blocks. Partial names work: "log" matches any log, "iron_ore" also matches deepslate_iron_ore. Picks the best tool automatically.', input_schema: obj({ block: str('Block name, e.g. oak_log, stone, coal_ore'), count: num('How many, default 1') }, ['block']) },
  { name: 'dig_block', description: 'Mine one specific block at coordinates.', input_schema: obj({ x: num('x'), y: num('y'), z: num('z') }, ['x', 'y', 'z']) },
  { name: 'place_block', description: 'Place a block from inventory. Without coordinates it is placed next to you.', input_schema: obj({ block: str('Block/item name'), x: num('optional x'), y: num('optional y'), z: num('optional z') }, ['block']) },
  { name: 'craft', description: 'Craft an item. Uses a nearby crafting table if needed (places one from inventory if none is near). Wood planks: oak_planks etc. Sticks: stick.', input_schema: obj({ item: str('Item name, e.g. wooden_pickaxe'), count: num('How many, default 1') }, ['item']) },
  { name: 'smelt', description: 'Smelt items in a nearby furnace (places one from inventory if needed).', input_schema: obj({ item: str('Input item, e.g. raw_iron'), fuel: str('Fuel item, e.g. coal or oak_planks'), count: num('How many, default 1') }, ['item', 'fuel']) },
  { name: 'equip', description: 'Hold or wear an item.', input_schema: obj({ item: str('Item name'), slot: { type: 'string', enum: ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'] } }, ['item']) },
  { name: 'eat', description: 'Eat the best food in inventory.', input_schema: obj({}) },
  { name: 'attack', description: 'Fight the nearest entity of a type (e.g. zombie, cow, pig) or a named player.', input_schema: obj({ target: str('Mob type or player name') }, ['target']) },
  { name: 'give_item', description: 'Walk to a player and toss them items.', input_schema: obj({ player: str('Player'), item: str('Item name'), count: num('How many, default all') }, ['player', 'item']) },
  { name: 'deposit_in_chest', description: 'Put items in the nearest chest. item="all_except_tools" stores everything except tools, armor and food.', input_schema: obj({ item: str('Item name or all_except_tools'), count: num('How many, default all') }, ['item']) },
  { name: 'take_from_chest', description: 'Take items from the nearest chest. item="list" just shows contents.', input_schema: obj({ item: str('Item name or "list"'), count: num('How many, default all') }, ['item']) },
  { name: 'sleep_in_bed', description: 'Sleep in a nearby bed (only works at night or thunderstorms).', input_schema: obj({}) },
  { name: 'wait', description: 'Do nothing for a few seconds (e.g. waiting for a teammate or for crops).', input_schema: obj({ seconds: num('1-60') }, ['seconds']) },
  { name: 'remember_lesson', description: 'Save a lesson to long-term memory so future-you does better. Use after failures, surprises, or discoveries. Be specific and actionable.', input_schema: obj({ lesson: str('e.g. "Mining stone needs a pickaxe; craft wooden_pickaxe first"') }, ['lesson']) },
  { name: 'forget_lesson', description: 'Delete a lesson that turned out to be wrong (by its index).', input_schema: obj({ index: num('Lesson index') }, ['index']) },
  { name: 'remember_location', description: 'Save your current position (or given coords) under a name, e.g. home, base_chest, iron_cave.', input_schema: obj({ name: str('Name'), note: str('optional note'), x: num('optional x'), y: num('optional y'), z: num('optional z') }, ['name']) },
  { name: 'note_about_player', description: 'Remember something about a player (their role, preferences, what they asked).', input_schema: obj({ player: str('Player'), note: str('Note') }, ['player', 'note']) },
  { name: 'set_goal', description: 'Change your long-term goal.', input_schema: obj({ goal: str('New goal') }, ['goal']) },
  {
    name: 'save_routine',
    description: 'Save a multi-step procedure that worked, so you can repeat it later with one call. Steps are tool calls.',
    input_schema: obj({
      name: str('snake_case name, e.g. make_stone_tools'),
      description: str('What it does and what it needs'),
      steps: { type: 'array', items: obj({ tool: str('Tool name'), input: { type: 'object', description: 'Tool input' } }, ['tool', 'input']) },
    }, ['name', 'description', 'steps']),
  },
  { name: 'run_routine', description: 'Run a saved routine. Stops at the first failing step.', input_schema: obj({ name: str('Routine name') }, ['name']) },
];

// ---------------------------------------------------------------------------
export function createActions(bot, memory, state) {
  const mcData = () => bot.registry;

  // --- helpers -------------------------------------------------------------
  const itemByName = (name) => {
    const n = name.toLowerCase().replace(/^minecraft:/, '').replace(/ /g, '_');
    const item = mcData().itemsByName[n];
    if (!item) throw new ActionError(`unknown item "${name}"`);
    return item;
  };
  const invCount = (name) => bot.inventory.items().filter((i) => i.name === name).reduce((s, i) => s + i.count, 0);
  const invSummary = () => {
    const counts = {};
    for (const i of bot.inventory.items()) counts[i.name] = (counts[i.name] || 0) + i.count;
    const parts = Object.entries(counts).map(([n, c]) => `${n} x${c}`);
    return parts.length ? parts.join(', ') : 'empty';
  };
  const findPlayer = (name) => {
    const p = Object.values(bot.players).find((pl) => pl.username.toLowerCase() === String(name).toLowerCase());
    if (!p) throw new ActionError(`player "${name}" is not online`);
    if (!p.entity) throw new ActionError(`player "${name}" is too far away to see; ask them for coordinates`);
    return p;
  };

  const stopEverything = () => {
    state.following = null;
    try { bot.pathfinder.setGoal(null); } catch {}
    try { bot.pathfinder.stop(); } catch {}
    try { bot.collectBlock?.cancelTask?.(); } catch {}
    try { bot.pvp?.stop(); } catch {}
    try { bot.stopDigging(); } catch {}
    bot.clearControlStates();
  };

  const goto = async (goal, ms = 90_000) => {
    state.following = null;
    if (goal.x !== undefined && goal.z !== undefined) state.target = { x: Math.round(goal.x), z: Math.round(goal.z) };
    try {
      await withTimeout(bot.pathfinder.goto(goal), ms, () => bot.pathfinder.stop());
    } finally {
      state.target = null;
    }
  };

  /** What Robin is doing right now - shown live in the control panel. */
  const setActivity = (text, extra = {}) => {
    const since = state.activity?.text === text ? state.activity.since : Date.now();
    state.activity = { text, since, ...extra };
  };

  // Outgoing chat: throttled, length-limited, never a server command.
  let lastSend = 0;
  const send = async (text, raw = false) => {
    let msg = String(text).replace(/\s+/g, ' ').trim();
    if (!raw) msg = msg.replace(/^\/+/, '');
    if (!msg) throw new ActionError('empty message');
    const chunks = msg.match(/.{1,240}(\s|$)|.{1,240}/g).slice(0, 3);
    for (const c of chunks) {
      const wait = 1200 - (Date.now() - lastSend);
      if (wait > 0) await sleep(wait);
      bot.chat(c.trim());
      lastSend = Date.now();
    }
    state.chatLog.push({ from: bot.username, text: msg, at: Date.now() });
  };

  const blockMatcher = (name) => {
    const n = name.toLowerCase().replace(/^minecraft:/, '').replace(/ /g, '_');
    const ids = Object.values(mcData().blocksByName).filter((b) => b.name === n).map((b) => b.id);
    if (ids.length) return ids;
    const fuzzy = Object.values(mcData().blocksByName).filter((b) => b.name.includes(n)).map((b) => b.id);
    if (!fuzzy.length) throw new ActionError(`unknown block "${name}"`);
    return fuzzy;
  };

  const nearestBlock = (names, maxDistance = 32) => {
    const ids = names.flatMap((n) => { try { return blockMatcher(n); } catch { return []; } });
    return bot.findBlock({ matching: ids, maxDistance });
  };

  // Find a free spot next to the bot and place an item there. Returns placed block.
  const placeNear = async (itemName) => {
    const item = bot.inventory.items().find((i) => i.name === itemName);
    if (!item) throw new ActionError(`no ${itemName} in inventory`);
    await bot.equip(item, 'hand');
    const base = bot.entity.position.floored();
    const offsets = [];
    for (let r = 1; r <= 3; r++) for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) for (const dy of [0, -1, 1]) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) === r) offsets.push(new Vec3(dx, dy, dz));
    }
    for (const off of offsets) {
      const target = base.plus(off);
      const below = bot.blockAt(target.offset(0, -1, 0));
      const here = bot.blockAt(target);
      if (!below || !here) continue;
      if (here.name !== 'air' && here.name !== 'cave_air' && here.name !== 'short_grass' && here.name !== 'grass') continue;
      if (below.boundingBox !== 'block') continue;
      try {
        await bot.lookAt(target.offset(0.5, 0.5, 0.5));
        await bot.placeBlock(below, new Vec3(0, 1, 0));
        return bot.blockAt(target);
      } catch { /* try next spot */ }
    }
    throw new ActionError(`could not find a spot to place ${itemName}`);
  };

  const ensureStation = async (blockName) => {
    let block = nearestBlock([blockName], 24);
    if (!block) {
      if (invCount(blockName) === 0) return null;
      block = await placeNear(blockName);
    }
    if (bot.entity.position.distanceTo(block.position) > 3.5) {
      await goto(new goals.GoalNear(block.position.x, block.position.y, block.position.z, 2), 30_000);
    }
    return block;
  };

  // --- observation ---------------------------------------------------------
  const INTERESTING = ['log', 'ore', 'crafting_table', 'furnace', 'chest', 'bed', 'water', 'lava', 'wheat', 'carrots', 'potatoes', 'sugar_cane', 'pumpkin', 'melon', 'stone', 'sand', 'gravel', 'clay', 'spawner'];
  const observe = () => {
    const e = bot.entity;
    const lines = [];
    lines.push(`You are ${bot.username}. Health ${Math.round(bot.health)}/20, food ${bot.food}/20, saturation ${Math.round(bot.foodSaturation)}, xp level ${bot.experience.level}.`);
    const block = bot.blockAt(e.position);
    lines.push(`Position ${fmtPos(e.position)} in ${bot.game.dimension}${block?.biome?.name ? ', biome ' + block.biome.name : ''}. ${e.isInWater ? 'You are in water. ' : ''}`);
    const tod = bot.time.timeOfDay;
    lines.push(`Time: ${tod} ticks (${bot.time.isDay ? 'day' : 'NIGHT - hostile mobs spawn'})${bot.isRaining ? ', raining' : ''}. Game mode ${bot.game.gameMode}.`);
    lines.push(`Holding: ${bot.heldItem?.name || 'nothing'}. Armor: ${[5, 6, 7, 8].map((s) => bot.inventory.slots[s]?.name).filter(Boolean).join(', ') || 'none'}.`);
    lines.push(`Inventory: ${invSummary()} (${bot.inventory.emptySlotCount()} empty slots).`);
    if (state.following) lines.push(`Mode: FOLLOWING ${state.following}.`);

    // Nearby blocks, grouped.
    const positions = bot.findBlocks({
      matching: (b) => b && INTERESTING.some((k) => b.name.includes(k)) && b.name !== 'stone_bricks',
      maxDistance: 24,
      count: 1500,
    });
    const groups = {};
    for (const p of positions) {
      const b = bot.blockAt(p);
      if (!b) continue;
      const d = e.position.distanceTo(p);
      const g = (groups[b.name] ||= { count: 0, nearest: p, dist: d });
      g.count++;
      if (d < g.dist) { g.dist = d; g.nearest = p; }
    }
    const blockLines = Object.entries(groups).sort((a, b) => a[1].dist - b[1].dist).slice(0, 18)
      .map(([n, g]) => `${n} x${g.count} (nearest ${fmtPos(g.nearest)}, ${g.dist.toFixed(0)}m)`);
    lines.push(`Nearby blocks (24m): ${blockLines.join('; ') || 'nothing notable'}.`);
    // Learn the map: remember where useful resources are.
    for (const [n, g] of Object.entries(groups)) {
      if (/(_log|_stem|_ore|crafting_table|furnace|chest|_bed|spawner|sugar_cane|melon|pumpkin)$/.test(n) || n === 'ancient_debris') memory.recordResource(n, g.nearest);
    }

    // Entities.
    const ents = Object.values(bot.entities).filter((x) => x !== e && x.position.distanceTo(e.position) < 32);
    const players = ents.filter((x) => x.type === 'player').map((x) => `${x.username}${isTeammate(x.username) ? ' (teammate)' : ''} at ${fmtPos(x.position)} (${x.position.distanceTo(e.position).toFixed(0)}m)`);
    const hostiles = ents.filter((x) => HOSTILE.has(x.name)).map((x) => `${x.name} ${x.position.distanceTo(e.position).toFixed(0)}m`);
    const others = {};
    for (const x of ents) if (x.type !== 'player' && !HOSTILE.has(x.name) && x.name && x.name !== 'item' && x.name !== 'experience_orb') others[x.name] = (others[x.name] || 0) + 1;
    const drops = ents.filter((x) => x.name === 'item').length;
    lines.push(`Players nearby: ${players.join('; ') || 'none'}.`);
    lines.push(`Hostile mobs nearby: ${hostiles.join(', ') || 'none'}.`);
    lines.push(`Other creatures: ${Object.entries(others).map(([n, c]) => `${n} x${c}`).join(', ') || 'none'}.${drops ? ` ${drops} dropped items on the ground.` : ''}`);
    const online = Object.keys(bot.players).filter((n) => n !== bot.username);
    lines.push(`Players online: ${online.join(', ') || 'only you'}.`);
    return lines.join('\n');
  };

  // --- tool implementations -----------------------------------------------
  const impl = {
    observe: async () => observe(),

    chat: async ({ message }) => { await send(message); return 'said it'; },

    whisper: async ({ player, message }) => {
      const m = String(message).replace(/\s+/g, ' ').trim().slice(0, 200);
      bot.whisper(player, m);
      state.chatLog.push({ from: bot.username, text: `(to ${player}) ${m}`, at: Date.now() });
      return `whispered to ${player}`;
    },

    team_chat: async ({ message }) => {
      const m = String(message).replace(/\s+/g, ' ').replace(/^\/+/, '').trim().slice(0, 230);
      await send(`/teammsg ${m}`, true);
      return 'sent to team (if you are not on a team, nobody received it - use chat instead)';
    },

    go_to: async ({ x, y, z }) => { await goto(new goals.GoalNear(x, y, z, 1)); return `arrived near ${fmtPos(bot.entity.position)}`; },

    go_to_player: async ({ player }) => {
      const p = findPlayer(player);
      await goto(new goals.GoalNear(p.entity.position.x, p.entity.position.y, p.entity.position.z, 2));
      return `reached ${player}`;
    },

    go_to_location: async ({ name }) => {
      const l = memory.data.locations[name];
      if (!l) throw new ActionError(`no saved location "${name}". Known: ${Object.keys(memory.data.locations).join(', ') || 'none'}`);
      await goto(new goals.GoalNear(l.x, l.y, l.z, 1), 180_000);
      return `arrived at ${name}`;
    },

    follow_player: async ({ player }) => {
      const p = findPlayer(player);
      bot.pathfinder.setGoal(new goals.GoalFollow(p.entity, 2), true);
      state.following = p.username;
      return `now following ${p.username}`;
    },

    stop: async () => { stopEverything(); return 'stopped'; },

    explore: async ({ direction, distance = 40 }) => {
      const d = Math.max(10, Math.min(100, Number(distance) || 40));
      const angle = { north: -Math.PI / 2, south: Math.PI / 2, east: 0, west: Math.PI }[direction] ?? Math.random() * Math.PI * 2;
      const p = bot.entity.position;
      const tx = Math.round(p.x + Math.cos(angle) * d);
      const tz = Math.round(p.z + Math.sin(angle) * d);
      try {
        await goto(new goals.GoalXZ(tx, tz), 60_000);
      } catch (err) {
        return `explored partway (${err.message}). Now at ${fmtPos(bot.entity.position)}\n${observe()}`;
      }
      return `explored to ${fmtPos(bot.entity.position)}\n${observe()}`;
    },

    collect_block: async ({ block, count = 1 }) => {
      const n = Math.max(1, Math.min(64, Math.round(count)));
      const ids = blockMatcher(block);
      const query = String(block).toLowerCase().replace(/^minecraft:/, '').replace(/ /g, '_');
      const before = invSummary();
      let got = 0;
      let remembered = null;
      const deadline = Date.now() + 300_000;
      setActivity(`Mining ${block}`, { progress: 0, detail: `0/${n}` });
      while (got < n && Date.now() < deadline) {
        const positions = bot.findBlocks({ matching: ids, maxDistance: 64, count: Math.min(n - got, 8) });
        if (!positions.length) {
          // Nothing in sight - use memory of where this resource was seen before.
          if (!remembered) {
            remembered = memory.nearestKnown(query, bot.entity.position);
            if (remembered && remembered.d > 16) {
              setActivity(`Going to a remembered ${remembered.name} spot at ${remembered.x} ${remembered.y} ${remembered.z}`);
              try { await goto(new goals.GoalNear(remembered.x, remembered.y, remembered.z, 3), 150_000); } catch {}
              continue;
            }
          }
          if (remembered) memory.forgetResourceNear(remembered.name, bot.entity.position);
          break;
        }
        const targets = positions.map((p) => bot.blockAt(p)).filter(Boolean);
        // Check we can actually harvest it.
        const sample = targets[0];
        if (sample.harvestTools && !Object.keys(sample.harvestTools).some((id) => bot.inventory.items().some((i) => i.type === Number(id)))) {
          throw new ActionError(`${sample.name} needs a better tool (one of: ${Object.keys(sample.harvestTools).map((id) => mcData().items[id]?.name).join(', ')})`);
        }
        try {
          await withTimeout(bot.collectBlock.collect(targets, { ignoreNoPath: true }), 120_000, () => bot.collectBlock.cancelTask());
        } catch (err) {
          if (got === 0 && /timed out/.test(err.message)) throw err;
          break;
        }
        got += targets.length;
        setActivity(`Mining ${block}`, { progress: Math.min(1, got / n), detail: `${Math.min(got, n)}/${n}` });
      }
      const after = invSummary();
      if (got === 0) throw new ActionError(`no reachable ${block} within 64 blocks - try explore`);
      return `mined about ${got} ${block}. Inventory before: ${before}. Now: ${after}`;
    },

    dig_block: async ({ x, y, z }) => {
      const b = bot.blockAt(new Vec3(x, y, z));
      if (!b || b.name === 'air') throw new ActionError('no block there');
      if (bot.entity.position.distanceTo(b.position) > 4.5) await goto(new goals.GoalLookAtBlock(b.position, bot.world), 60_000);
      const tool = bot.pathfinder.bestHarvestTool(b);
      if (tool) await bot.equip(tool, 'hand');
      if (!bot.canDigBlock(b)) throw new ActionError(`cannot dig ${b.name}`);
      await withTimeout(bot.dig(b), 60_000, () => bot.stopDigging());
      return `dug ${b.name}`;
    },

    place_block: async ({ block, x, y, z }) => {
      const name = itemByName(block).name;
      if (x === undefined || y === undefined || z === undefined) {
        const placed = await placeNear(name);
        return `placed ${name} at ${fmtPos(placed.position)}`;
      }
      const item = bot.inventory.items().find((i) => i.name === name);
      if (!item) throw new ActionError(`no ${name} in inventory`);
      const target = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
      if (bot.entity.position.distanceTo(target) > 4) await goto(new goals.GoalNear(target.x, target.y, target.z, 3), 60_000);
      await bot.equip(item, 'hand');
      const faces = [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
      for (const f of faces) {
        const ref = bot.blockAt(target.plus(f));
        if (ref && ref.boundingBox === 'block') {
          await bot.placeBlock(ref, f.scaled(-1));
          return `placed ${name} at ${fmtPos(target)}`;
        }
      }
      throw new ActionError('no solid block next to that spot to place against');
    },

    craft: async ({ item, count = 1 }) => {
      const it = itemByName(item);
      const want = Math.max(1, Math.round(count));
      let table = null;
      let recipes = bot.recipesFor(it.id, null, 1, null);
      if (!recipes.length) {
        table = await ensureStation('crafting_table');
        recipes = bot.recipesFor(it.id, null, 1, table);
        if (!recipes.length) {
          const any = bot.recipesAll(it.id, null, true);
          if (!any.length) throw new ActionError(`${it.name} cannot be crafted`);
          const r = any[0];
          const needs = {};
          for (const d of r.delta) if (d.count < 0) { const nm = mcData().items[d.id]?.name; needs[nm] = (needs[nm] || 0) - d.count; }
          const tableNote = r.requiresTable && !table ? ' It also needs a crafting_table (craft one from 4 planks).' : '';
          throw new ActionError(`missing ingredients for ${it.name}. One recipe needs: ${Object.entries(needs).map(([n, c]) => `${n} x${c}`).join(', ')}. You have: ${invSummary()}.${tableNote}`);
        }
      }
      const recipe = recipes[0];
      const times = Math.ceil(want / recipe.result.count);
      await bot.craft(recipe, times, table ?? undefined);
      memory.recordCrafted(it.name, times * recipe.result.count);
      return `crafted ${it.name}. Now have ${invCount(it.name)}.`;
    },

    smelt: async ({ item, fuel, count = 1 }) => {
      const input = itemByName(item);
      const fuelItem = itemByName(fuel);
      const n = Math.max(1, Math.min(64, Math.round(count)));
      if (invCount(input.name) < 1) throw new ActionError(`no ${input.name} in inventory`);
      if (invCount(fuelItem.name) < 1) throw new ActionError(`no ${fuelItem.name} for fuel`);
      const block = await ensureStation('furnace');
      if (!block) throw new ActionError('no furnace nearby and none in inventory (craft one from 8 cobblestone)');
      const furnace = await bot.openFurnace(block);
      try {
        const amount = Math.min(n, invCount(input.name));
        const fuelNeeded = Math.min(invCount(fuelItem.name), Math.ceil(amount / (fuelItem.name.includes('planks') ? 1.5 : 8)) + 1);
        if (!furnace.fuelItem()) await furnace.putFuel(fuelItem.id, null, fuelNeeded);
        await furnace.putInput(input.id, null, amount);
        const deadline = Date.now() + amount * 11_000 + 5000;
        let taken = 0;
        while (Date.now() < deadline && taken < amount) {
          await sleep(2000);
          if (furnace.outputItem()) { const o = await furnace.takeOutput(); taken += o?.count || 0; }
        }
        return `smelted ${taken} ${input.name}. Inventory: ${invSummary()}`;
      } finally {
        furnace.close();
      }
    },

    equip: async ({ item, slot = 'hand' }) => {
      const it = bot.inventory.items().find((i) => i.name === itemByName(item).name);
      if (!it) throw new ActionError(`no ${item} in inventory`);
      await bot.equip(it, slot);
      return `equipped ${it.name} to ${slot}`;
    },

    eat: async () => {
      const foods = mcData().foodsByName;
      const edible = bot.inventory.items().filter((i) => foods[i.name] && !['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish'].includes(i.name));
      if (!edible.length) throw new ActionError('no food in inventory - hunt animals (cow, pig, chicken, sheep) or gather crops');
      if (bot.food >= 20) return 'not hungry';
      edible.sort((a, b) => foods[b.name].foodPoints - foods[a.name].foodPoints);
      await bot.equip(edible[0], 'hand');
      await bot.consume();
      return `ate ${edible[0].name}. Food now ${bot.food}/20`;
    },

    attack: async ({ target }) => {
      const t = String(target).toLowerCase();
      const entity = bot.nearestEntity((e) => e !== bot.entity && e.position.distanceTo(bot.entity.position) < 32 &&
        ((e.type === 'player' && e.username?.toLowerCase() === t) || (e.type !== 'player' && e.name === t)));
      if (!entity) throw new ActionError(`no ${target} within 32 blocks`);
      if (entity.type === 'player' && isTeammate(entity.username)) throw new ActionError(`${entity.username} is a teammate - refusing to attack`);
      const weapon = bot.inventory.items().filter((i) => /sword|_axe/.test(i.name))
        .sort((a, b) => (mcData().items[b.type].maxDurability || 0) - (mcData().items[a.type].maxDurability || 0))[0];
      if (weapon) await bot.equip(weapon, 'hand');
      bot.pvp.attack(entity);
      const start = Date.now();
      while (entity.isValid && Date.now() - start < 30_000) {
        await sleep(500);
        if (bot.health < 6) { bot.pvp.stop(); throw new ActionError(`retreated: health low (${Math.round(bot.health)}). Eat or flee.`); }
      }
      bot.pvp.stop();
      if (entity.isValid) return `fought ${target} for 30s; it is still alive`;
      // Pick up drops.
      await sleep(600);
      const drops = Object.values(bot.entities).filter((e) => e.name === 'item' && e.position.distanceTo(bot.entity.position) < 8);
      for (const d of drops.slice(0, 5)) {
        try { await goto(new goals.GoalBlock(Math.floor(d.position.x), Math.floor(d.position.y), Math.floor(d.position.z)), 8000); } catch {}
      }
      return `killed ${target}. Inventory: ${invSummary()}`;
    },

    give_item: async ({ player, item, count }) => {
      const it = itemByName(item);
      const have = invCount(it.name);
      if (!have) throw new ActionError(`no ${it.name} to give`);
      const p = findPlayer(player);
      await goto(new goals.GoalNear(p.entity.position.x, p.entity.position.y, p.entity.position.z, 2));
      await bot.lookAt(p.entity.position.offset(0, 1.6, 0));
      const n = Math.min(have, count ? Math.round(count) : have);
      await bot.toss(it.id, null, n);
      return `tossed ${n} ${it.name} to ${player}`;
    },

    deposit_in_chest: async ({ item, count }) => {
      const block = nearestBlock(['chest', 'barrel'], 32);
      if (!block) throw new ActionError('no chest within 32 blocks');
      await goto(new goals.GoalLookAtBlock(block.position, bot.world), 30_000);
      const chest = await bot.openContainer(block);
      try {
        const keep = (i) => /pickaxe|_axe|shovel|sword|hoe|helmet|chestplate|leggings|boots|shield/.test(i.name) || mcData().foodsByName[i.name];
        const items = item === 'all_except_tools'
          ? bot.inventory.items().filter((i) => !keep(i))
          : bot.inventory.items().filter((i) => i.name === itemByName(item).name);
        if (!items.length) throw new ActionError('nothing matching to deposit');
        let stored = 0;
        for (const i of items) {
          const n = item !== 'all_except_tools' && count ? Math.min(i.count, Math.round(count) - stored) : i.count;
          if (n <= 0) break;
          await chest.deposit(i.type, null, n);
          stored += n;
        }
        if (!memory.data.locations.base_chest) memory.setLocation('base_chest', block.position, 'auto-saved storage chest');
        return `stored ${stored} items at ${fmtPos(block.position)}`;
      } finally { chest.close(); }
    },

    take_from_chest: async ({ item, count }) => {
      const block = nearestBlock(['chest', 'barrel'], 32);
      if (!block) throw new ActionError('no chest within 32 blocks');
      await goto(new goals.GoalLookAtBlock(block.position, bot.world), 30_000);
      const chest = await bot.openContainer(block);
      try {
        const contents = {};
        for (const i of chest.containerItems()) contents[i.name] = (contents[i.name] || 0) + i.count;
        const listing = Object.entries(contents).map(([n, c]) => `${n} x${c}`).join(', ') || 'empty';
        if (item === 'list') return `chest contains: ${listing}`;
        const it = itemByName(item);
        const available = contents[it.name] || 0;
        if (!available) throw new ActionError(`chest has no ${it.name}. Contents: ${listing}`);
        const n = Math.min(available, count ? Math.round(count) : available);
        await chest.withdraw(it.id, null, n);
        return `took ${n} ${it.name}`;
      } finally { chest.close(); }
    },

    sleep_in_bed: async () => {
      const bed = bot.findBlock({ matching: (b) => bot.isABed(b), maxDistance: 32 });
      if (!bed) throw new ActionError('no bed within 32 blocks (craft one: 3 wool + 3 planks)');
      await goto(new goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 1), 30_000);
      await bot.sleep(bed);
      if (!memory.data.locations.bed) memory.setLocation('bed', bed.position, 'spawn bed');
      await new Promise((r) => { const t = setTimeout(r, 15_000); bot.once('wake', () => { clearTimeout(t); r(); }); });
      return 'slept through the night';
    },

    wait: async ({ seconds }) => { await sleep(Math.max(1, Math.min(60, Number(seconds) || 5)) * 1000); return 'waited'; },

    remember_lesson: async ({ lesson }) => { memory.addLesson(lesson); return 'lesson saved'; },
    forget_lesson: async ({ index }) => { const l = memory.forgetLesson(index); return l ? `forgot: ${l.text}` : 'no such lesson'; },

    remember_location: async ({ name, note = '', x, y, z }) => {
      const pos = x !== undefined && y !== undefined && z !== undefined ? { x, y, z } : bot.entity.position;
      memory.setLocation(name, pos, note);
      return `saved ${name} at ${fmtPos(pos)}`;
    },

    note_about_player: async ({ player, note }) => { memory.notePlayer(player, note); return 'noted'; },
    set_goal: async ({ goal }) => { memory.setGoal(goal); return 'goal updated'; },

    save_routine: async ({ name, description, steps }) => {
      if (typeof steps === 'string') { try { steps = JSON.parse(steps); } catch { throw new ActionError('steps must be a list'); } }
      if (!Array.isArray(steps) || !steps.length) throw new ActionError('steps must be a non-empty list');
      for (const s of steps) {
        // Some providers send the nested input as a JSON string.
        if (typeof s.input === 'string') { try { s.input = JSON.parse(s.input || '{}'); } catch { throw new ActionError(`step ${s.tool}: input is not valid JSON`); } }
        s.input ||= {};
        if (!impl[s.tool] || ['save_routine'].includes(s.tool)) throw new ActionError(`invalid step tool "${s.tool}"`);
      }
      memory.saveRoutine(name, description, steps);
      return `routine ${name} saved with ${steps.length} steps`;
    },

    run_routine: async ({ name }, depth = 0) => {
      const r = memory.data.routines[name];
      if (!r) throw new ActionError(`no routine "${name}"`);
      if (depth > 2) throw new ActionError('routines nested too deeply');
      const log = [];
      for (const [i, step] of r.steps.entries()) {
        const res = await execute(step.tool, step.input || {}, depth + 1);
        log.push(`${i + 1}. ${step.tool}: ${res.text.split('\n')[0]}`);
        if (res.error) {
          memory.recordRoutineRun(name, false);
          return { text: `routine ${name} FAILED at step ${i + 1}:\n${log.join('\n')}`, error: true };
        }
        if (state.aborted) break;
      }
      memory.recordRoutineRun(name, true);
      return `routine ${name} done:\n${log.join('\n')}`;
    },
  };

  /** Runs one tool. Always resolves to { text, error }. */
  async function execute(name, input, depth = 0) {
    const fn = impl[name];
    if (!fn) return { text: `unknown tool ${name}`, error: true };
    // Any deliberate movement cancels follow mode.
    if (['go_to', 'go_to_player', 'go_to_location', 'explore', 'collect_block'].includes(name)) state.following = null;
    memory.bump('actions');
    if (depth === 0) setActivity(describe(name, input || {}));
    try {
      const out = await fn(input || {}, depth);
      const res = out && typeof out === 'object' ? out : { text: String(out), error: false };
      if (!['observe', 'wait'].includes(name)) memory.recordAction(name, !res.error, res.error ? res.text : '');
      return res;
    } catch (err) {
      memory.bump('failures');
      const msg = err instanceof ActionError ? err.message : `${err.name}: ${err.message}`;
      memory.recordAction(name, false, msg);
      return { text: `FAILED: ${msg}`, error: true };
    } finally {
      if (depth === 0 && name !== 'follow_player') state.activity = null;
    }
  }

  function describe(name, i) {
    switch (name) {
      case 'observe': return 'Looking around';
      case 'chat': return `Saying: "${i.message}"`;
      case 'whisper': return `Whispering to ${i.player}`;
      case 'team_chat': return 'Messaging the team';
      case 'go_to': return `Walking to ${i.x} ${i.y} ${i.z}`;
      case 'go_to_player': return `Walking to ${i.player}`;
      case 'go_to_location': return `Going to ${i.name}`;
      case 'follow_player': return `Following ${i.player}`;
      case 'explore': return `Exploring ${i.direction || ''}`.trim();
      case 'collect_block': return `Mining ${i.count || 1} ${i.block}`;
      case 'dig_block': return `Digging block at ${i.x} ${i.y} ${i.z}`;
      case 'place_block': return `Placing ${i.block}`;
      case 'craft': return `Crafting ${i.count || 1} ${i.item}`;
      case 'smelt': return `Smelting ${i.count || 1} ${i.item}`;
      case 'equip': return `Equipping ${i.item}`;
      case 'eat': return 'Eating';
      case 'attack': return `Fighting ${i.target}`;
      case 'give_item': return `Giving ${i.item} to ${i.player}`;
      case 'deposit_in_chest': return 'Storing items in a chest';
      case 'take_from_chest': return i.item === 'list' ? 'Checking a chest' : `Taking ${i.item} from a chest`;
      case 'sleep_in_bed': return 'Going to sleep';
      case 'wait': return `Waiting ${i.seconds}s`;
      case 'run_routine': return `Running routine "${i.name}"`;
      default: return name.replace(/_/g, ' ');
    }
  }

  const invMatch =(re) => bot.inventory.items().filter((i) => re.test(i.name)).reduce((s, i) => s + i.count, 0);

  return { execute, observe, stopEverything, send, invSummary, invCount, invMatch, setActivity, nearestBlock };
}
