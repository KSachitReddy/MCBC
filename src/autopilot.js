// Robin's offline brain: plays with no internet and no AI service.
//
// Each step it looks at its inventory and surroundings, picks the next thing on the
// survival path, explains why in the log, does it, and learns from the result:
//   - remembers where resources are (actions.js) and goes back to them
//   - gives up on a task for a while after repeated failures, and writes a lesson
//   - after dying, changes behaviour (e.g. heads home before night)
//   - records milestones and how long they took
import { isTeammate } from './settings.js';

const FOOD_ANIMALS = ['cow', 'pig', 'sheep', 'chicken', 'rabbit', 'mooshroom'];

const ALIASES = {
  wood: 'log', woods: 'log', log: 'log', logs: 'log', tree: 'log', trees: 'log', timber: 'log',
  stone: 'stone', stones: 'stone', cobble: 'stone', cobblestone: 'stone', rock: 'stone', rocks: 'stone',
  iron: 'iron_ore', coal: 'coal_ore', diamond: 'diamond_ore', diamonds: 'diamond_ore', gold: 'gold_ore',
  copper: 'copper_ore', redstone: 'redstone_ore', lapis: 'lapis_ore', emerald: 'emerald_ore', emeralds: 'emerald_ore',
  sand: 'sand', dirt: 'dirt', gravel: 'gravel', clay: 'clay',
};

const MILESTONES = [
  ['wood', 'Get wood'],
  ['wooden_pickaxe', 'Wooden pickaxe'],
  ['stone_pickaxe', 'Stone pickaxe'],
  ['stone_sword', 'Sword'],
  ['furnace', 'Furnace'],
  ['coal', 'Find coal'],
  ['torch', 'Torches'],
  ['iron_ingot', 'Smelt iron'],
  ['iron_pickaxe', 'Iron pickaxe'],
  ['iron_sword', 'Iron sword'],
  ['iron_armor', 'Iron armor'],
  ['home', 'Set up a home'],
  ['bed', 'Bed'],
  ['diamond', 'Find diamonds'],
];

const ARMOR = [['iron_chestplate', 8], ['iron_leggings', 7], ['iron_helmet', 5], ['iron_boots', 4]];

export class Autopilot {
  constructor(bot, memory, state, actions, log) {
    this.bot = bot;
    this.memory = memory;
    this.state = state;
    this.a = actions;
    this.log = log;
    this.current = null;
    this.failStreak = {};
    this.lastReply = 0;
  }

  // ------------------------------------------------------------------ public
  checklist() {
    const done = this.memory.k.milestones;
    return MILESTONES.map(([id, label]) => ({ id, label, done: Boolean(done[id]) }));
  }

  async step(chat, autonomous) {
    this.checkMilestones();
    if (this.state.pendingReflection) this.reflectOnDeath();

    for (const c of chat) {
      if (await this.handleChat(c)) return;
    }
    if (!autonomous || this.state.following) return;

    const task = this.decide();
    this.current = task;
    this.log('think', `${task.why} → ${task.label}`);
    this.log('act', `${task.tool} ${JSON.stringify(task.input)}`);
    const res = await this.a.execute(task.tool, task.input);
    this.log(res.error ? 'fail' : 'result', res.text.split('\n')[0].slice(0, 240));
    this.learnFrom(task, res);
    this.checkMilestones();
  }

  // ------------------------------------------------------------------ helpers
  inv(name) { return this.a.invCount(name); }
  m(re) { return this.a.invMatch(re); }
  get logs() { return this.m(/_(log|stem)$/); }
  get planks() { return this.m(/_planks$/); }
  get cobble() { return this.inv('cobblestone') + this.inv('cobbled_deepslate') + this.inv('blackstone'); }
  get fuel() { return this.inv('coal') + this.inv('charcoal'); }

  tier() {
    if (this.m(/^(iron|diamond|netherite)_pickaxe$/)) return 3;
    if (this.m(/^stone_pickaxe$/)) return 2;
    if (this.m(/^(wooden|golden)_pickaxe$/)) return 1;
    return 0;
  }

  plankName() {
    const log = this.bot.inventory.items().find((i) => /_(log|stem)$/.test(i.name));
    if (!log) return 'oak_planks';
    return log.name.replace(/^stripped_/, '').replace(/_(log|stem)$/, '_planks');
  }

  worn(name) { return [5, 6, 7, 8].some((s) => this.bot.inventory.slots[s]?.name === name); }

  task(key, label, why, tool, input = {}) { return { key, label, why, tool, input }; }

  /** Turn a "collect" task into exploring if it has been failing lately. */
  collect(key, block, count, why) {
    if (this.memory.isBlocked(key)) {
      return this.task(`explore_for_${key}`, `Explore to find ${block.replace(/_/g, ' ')}`,
        `I couldn't find ${block.replace(/_/g, ' ')} around here recently`, 'explore', { direction: 'random', distance: 70 });
    }
    return this.task(key, `Mine ${count} ${block.replace(/_/g, ' ')}`, why, 'collect_block', { block, count });
  }

  needPlanks(n, why) {
    if (this.planks >= n) return null;
    if (this.logs > 0) {
      const crafts = Math.min(this.logs, Math.ceil((n - this.planks) / 4));
      return this.task('planks', `Craft ${crafts * 4} planks`, why, 'craft', { item: this.plankName(), count: crafts * 4 });
    }
    return this.collect('wood', 'log', Math.max(2, Math.ceil((n - this.planks) / 4) + 1), `${why}, but I have no wood`);
  }

  needSticks(n, why) {
    if (this.inv('stick') >= n) return null;
    return this.needPlanks(2, why) || this.task('sticks', 'Craft sticks', why, 'craft', { item: 'stick', count: 4 });
  }

  needTable(why) {
    if (this.inv('crafting_table') || this.a.nearestBlock(['crafting_table'], 20)) return null;
    return this.needPlanks(4, why) || this.task('table', 'Craft a crafting table', why, 'craft', { item: 'crafting_table', count: 1 });
  }

  needFurnace(why) {
    if (this.inv('furnace') || this.a.nearestBlock(['furnace'], 20)) return null;
    if (this.cobble < 8) return this.collect('stone', 'stone', 8 - this.cobble, why);
    return this.task('furnace', 'Craft a furnace', why, 'craft', { item: 'furnace', count: 1 });
  }

  /** Get iron ingots (mine -> fuel -> smelt). Returns a task or null if we already have n. */
  needIron(n, why) {
    const ingots = this.inv('iron_ingot');
    if (ingots >= n) return null;
    const raw = this.inv('raw_iron');
    if (raw > 0 && raw + ingots >= n) {
      const f = this.needFurnace(`${why} - I need a furnace to smelt iron`);
      if (f) return f;
      if (this.fuel > 0) return this.task('smelt', `Smelt ${raw} raw iron`, why, 'smelt', { item: 'raw_iron', fuel: this.inv('coal') ? 'coal' : 'charcoal', count: raw });
      if (this.planks >= 4) return this.task('smelt', `Smelt ${raw} raw iron (planks as fuel)`, why, 'smelt', { item: 'raw_iron', fuel: this.plankName(), count: raw });
      return this.collect('coal', 'coal_ore', 3, `${why} - I need fuel`);
    }
    if (this.tier() < 2) return null; // can't mine iron yet
    return this.collect('iron', 'iron_ore', n - ingots - raw, why);
  }

  // ------------------------------------------------------------------ decision making
  decide() {
    const bot = this.bot;
    const pos = bot.entity.position;
    const foods = bot.registry.foodsByName;
    const hasFood = bot.inventory.items().some((i) => foods[i.name] && i.name !== 'rotten_flesh');
    const night = !bot.time.isDay;
    const k = this.memory.k;

    // 1. Food.
    if (bot.food <= 12 && !hasFood) {
      const animal = bot.nearestEntity((e) => FOOD_ANIMALS.includes(e.name) && e.position.distanceTo(pos) < 40);
      if (animal) return this.task('hunt', `Hunt a ${animal.name}`, `I'm hungry (food ${bot.food}/20) and have nothing to eat`, 'attack', { target: animal.name });
      return this.task('find_food', 'Explore to find animals', `I'm hungry (food ${bot.food}/20) and see no animals`, 'explore', { direction: 'random', distance: 60 });
    }

    // 2. Night safety - learned from deaths.
    if (night) {
      const bed = bot.findBlock({ matching: (b) => bot.isABed(b), maxDistance: 48 });
      if (bed) return this.task('sleep', 'Sleep in bed', "It's night and there's a bed nearby", 'sleep_in_bed');
      if (this.memory.data.locations.bed) return this.task('go_bed', 'Go to my bed', "It's night - heading to my bed", 'go_to_location', { name: 'bed' });
      const nightDeaths = k.deaths.filter((d) => d.night).length;
      const home = this.memory.data.locations.home;
      if (nightDeaths > 0 && home && Math.hypot(home.x - pos.x, home.z - pos.z) > 24) {
        return this.task('go_home', 'Go home for the night', `It's night and I've died at night ${nightDeaths}x before - going home`, 'go_to_location', { name: 'home' });
      }
    }

    // 3. Full inventory -> store things.
    if (bot.inventory.emptySlotCount() < 4) {
      if (this.a.nearestBlock(['chest'], 32)) return this.task('store', 'Store items in chest', 'My inventory is almost full', 'deposit_in_chest', { item: 'all_except_tools' });
      if (this.inv('chest')) return this.task('place_chest', 'Place a chest', 'Inventory full - setting up storage', 'place_block', { block: 'chest' });
      return this.needPlanks(8, 'Inventory full - I need a chest') || this.task('chest', 'Craft a chest', 'My inventory is almost full', 'craft', { item: 'chest', count: 1 });
    }

    const tier = this.tier();

    // 4. Wooden pickaxe.
    if (tier === 0) {
      const why = "I don't have a pickaxe yet";
      const needTable = !this.inv('crafting_table') && !this.a.nearestBlock(['crafting_table'], 20);
      const totalPlanks = 3 + (needTable ? 4 : 0) + (this.inv('stick') < 2 ? 2 : 0);
      return this.needPlanks(totalPlanks, why) || this.needTable(why) || this.needSticks(2, why)
        || this.task('wooden_pickaxe', 'Craft a wooden pickaxe', why, 'craft', { item: 'wooden_pickaxe', count: 1 });
    }

    // 5. Stone pickaxe.
    if (tier < 2) {
      const why = 'A stone pickaxe mines faster and can mine iron';
      if (this.cobble < 3) return this.collect('stone', 'stone', 6, why);
      return this.needSticks(2, why) || this.needTable(why) || this.task('stone_pickaxe', 'Craft a stone pickaxe', why, 'craft', { item: 'stone_pickaxe', count: 1 });
    }

    // 6. A weapon.
    if (!this.m(/_sword$/)) {
      const why = 'I need a weapon to defend myself and my team';
      if (this.cobble < 2) return this.collect('stone', 'stone', 4, why);
      return this.needSticks(1, why) || this.needTable(why) || this.task('stone_sword', 'Craft a stone sword', why, 'craft', { item: 'stone_sword', count: 1 });
    }

    // 7. Home base.
    if (!this.memory.data.locations.home) {
      return this.task('home', 'Mark this spot as home', 'I have basic tools - this is a good place for a base', 'remember_location', { name: 'home', note: 'base chosen by Robin' });
    }

    // 8. Furnace.
    const f = this.needFurnace('I need a furnace for smelting');
    if (f) return f;

    // 9. Coal + torches.
    if (this.fuel < 2 && !this.memory.isBlocked('coal')) return this.collect('coal', 'coal_ore', 4, 'Coal is fuel and makes torches');
    if (this.fuel >= 1 && this.inv('torch') < 4) {
      return this.needSticks(1, 'Torches light caves and keep mobs away') || this.task('torch', 'Craft torches', 'Torches light caves and keep mobs away', 'craft', { item: 'torch', count: 4 });
    }

    // 10. Iron pickaxe, iron sword, iron armor.
    if (tier < 3) {
      const why = 'An iron pickaxe can mine diamonds';
      return this.needIron(3, why) || this.needSticks(2, why) || this.needTable(why) || this.task('iron_pickaxe', 'Craft an iron pickaxe', why, 'craft', { item: 'iron_pickaxe', count: 1 });
    }
    if (!this.m(/^(iron|diamond|netherite)_sword$/)) {
      const why = 'An iron sword makes fights much safer';
      return this.needIron(2, why) || this.needSticks(1, why) || this.needTable(why) || this.task('iron_sword', 'Craft an iron sword', why, 'craft', { item: 'iron_sword', count: 1 });
    }
    for (const [piece, cost] of ARMOR) {
      if (this.inv(piece)) return this.task('wear', `Wear ${piece.replace(/_/g, ' ')}`, 'Armor keeps me alive', 'equip', { item: piece, slot: piece.includes('helmet') ? 'head' : piece.includes('chestplate') ? 'torso' : piece.includes('leggings') ? 'legs' : 'feet' });
      if (this.worn(piece)) continue;
      const why = `Iron armor protects me (next: ${piece.replace(/_/g, ' ')})`;
      return this.needIron(cost, why) || this.needTable(why) || this.task(piece, `Craft ${piece.replace(/_/g, ' ')}`, why, 'craft', { item: piece, count: 1 });
    }

    // 11. Bed (from sheep wool).
    if (!this.m(/_bed$/) && !this.memory.data.locations.bed && !this.memory.isBlocked('bed')) {
      if (this.inv('white_wool') >= 3) {
        const why = 'A bed lets me skip dangerous nights';
        return this.needPlanks(3, why) || this.needTable(why) || this.task('bed', 'Craft a bed', why, 'craft', { item: 'white_bed', count: 1 });
      }
      const sheep = bot.nearestEntity((e) => e.name === 'sheep' && e.position.distanceTo(pos) < 32);
      if (sheep) return this.task('wool', 'Get wool from a sheep', 'I need 3 wool for a bed', 'attack', { target: 'sheep' });
    }
    if (this.m(/_bed$/) && !this.memory.data.locations.bed) {
      return this.task('place_bed', 'Place my bed', 'Placing my bed so I can sleep', 'place_block', { block: this.bot.inventory.items().find((i) => /_bed$/.test(i.name)).name });
    }

    // 12. Stockpile and diamonds.
    if (this.logs < 16) return this.collect('wood', 'log', 8, 'Keeping a stock of wood');
    if (this.cobble < 32) return this.collect('stone', 'stone', 16, 'Keeping a stock of stone for building');
    if (this.inv('diamond') < 3 && !this.memory.isBlocked('diamond')) return this.collect('diamond', 'diamond_ore', 1, 'Diamonds make the best tools');
    if (this.fuel < 16) return this.collect('coal', 'coal_ore', 8, 'Stocking up on coal');

    return this.task('explore', 'Explore', 'All current goals done - exploring to discover new places', 'explore', { direction: 'random', distance: 80 });
  }

  // ------------------------------------------------------------------ learning
  learnFrom(task, res) {
    if (!res.error) {
      this.failStreak[task.key] = 0;
      return;
    }
    const n = (this.failStreak[task.key] = (this.failStreak[task.key] || 0) + 1);
    const err = res.text.replace(/^FAILED:\s*/, '');
    if (n >= 3) {
      this.failStreak[task.key] = 0;
      this.memory.block(task.key, 5, err);
      this.log('think', `"${task.label}" failed 3 times - giving up on it for 5 minutes and trying something else.`);
      this.memory.addLesson(lessonFor(task, err));
    }
  }

  reflectOnDeath() {
    this.state.pendingReflection = false;
    const d = this.memory.k.deaths.at(-1);
    if (!d) return;
    let lesson;
    if (/killed by (\w+)/.test(d.cause)) {
      const mob = d.cause.match(/killed by (\w+)/)[1];
      lesson = d.night
        ? `Died to a ${mob} at night - go home or sleep before dark`
        : `Died to a ${mob} - carry a sword and eat before fights`;
    } else {
      lesson = 'Died without a fight (fall, lava or drowning?) - be careful near cliffs, lava and deep water';
    }
    this.memory.addLesson(lesson);
    this.log('think', `I died (${d.cause}). Lesson learned: ${lesson}`);
  }

  checkMilestones() {
    const m = (id, cond) => { if (cond) this.memory.milestone(id, MILESTONES.find((x) => x[0] === id)[1]); };
    m('wood', this.logs > 0 || this.planks > 0);
    m('wooden_pickaxe', this.tier() >= 1);
    m('stone_pickaxe', this.tier() >= 2);
    m('stone_sword', this.m(/_sword$/) > 0);
    m('furnace', this.inv('furnace') > 0 || Boolean(this.memory.k.crafted.furnace));
    m('coal', this.fuel > 0);
    m('torch', this.inv('torch') > 0);
    m('iron_ingot', this.inv('iron_ingot') > 0);
    m('iron_pickaxe', this.tier() >= 3);
    m('iron_sword', this.m(/^(iron|diamond|netherite)_sword$/) > 0);
    m('iron_armor', ARMOR.some(([p]) => this.worn(p) || this.inv(p)));
    m('home', Boolean(this.memory.data.locations.home));
    m('bed', this.m(/_bed$/) > 0 || Boolean(this.memory.data.locations.bed));
    m('diamond', this.inv('diamond') > 0);
  }

  // ------------------------------------------------------------------ chat commands
  async reply(text) {
    try { await this.a.send(text); } catch {}
  }

  async handleChat(c, { quiet = false } = {}) {
    if (c.from === this.bot.username) return false;
    const me = this.bot.username.toLowerCase();
    const raw = c.text.trim();
    const lower = raw.toLowerCase();
    const addressed = c.kind !== 'chat' || lower.includes(me) || Object.keys(this.bot.players).length <= 2;
    if (!addressed) return false;

    const operator = c.kind === 'operator';
    const say = async (t) => { if (operator) this.log('info', `Robin: ${t}`); else await this.reply(t); };
    const text = lower.replace(new RegExp(`\\b${me}\\b[,:!]?`, 'g'), '').trim();

    if (!isTeammate(c.from)) {
      if (quiet) return false;
      if (Date.now() - this.lastReply > 30_000 && /\b(hi|hello|hey)\b/.test(text)) { this.lastReply = Date.now(); await say(`hi ${c.from}!`); }
      return false;
    }

    const run = async (tool, input, ack) => {
      if (ack) await say(ack);
      this.current = { label: ack || tool };
      this.log('act', `${tool} ${JSON.stringify(input)}`);
      const res = await this.a.execute(tool, input);
      this.log(res.error ? 'fail' : 'result', res.text.split('\n')[0].slice(0, 240));
      if (res.error) await say(`couldn't do it: ${res.text.replace(/^FAILED:\s*/, '').slice(0, 120)}`);
      return res;
    };
    const itemName = (s) => {
      const w = s.trim().replace(/\s+/g, '_').replace(/s$/, '');
      return ALIASES[s.trim()] || ALIASES[w] || w;
    };

    let mt;
    if (/\b(stop|halt|freeze|cancel)\b/.test(text)) { await say('ok, stopping'); return true; }

    if ((mt = text.match(/\bfollow\s+(?!me\b|you\b)(\w+)/))) { await run('follow_player', { player: mt[1] }, `following ${mt[1]}`); return true; }
    if (/\bfollow\b/.test(text)) {
      if (operator) { await say('Tell me who to follow, e.g. "follow Steve"'); return true; }
      await run('follow_player', { player: c.from }, 'following you!');
      return true;
    }

    if (/\b(come( here)?|over here|tp to me|to me)\b/.test(text) && !operator) {
      await run('go_to_player', { player: c.from }, 'on my way');
      return true;
    }

    if ((mt = text.match(/\b(?:get|collect|mine|gather|chop|find)\s+(?:me\s+)?(\d+)?\s*([a-z_ ]+)/))) {
      const count = Number(mt[1]) || 8;
      const block = itemName(mt[2].replace(/\b(please|pls|some|blocks?)\b/g, '').trim());
      const res = await run('collect_block', { block, count: Math.min(count, 64) }, `getting ${count} ${block.replace(/_/g, ' ')}`);
      if (!res.error) await say(`done! got the ${block.replace(/_/g, ' ')}`);
      return true;
    }

    if ((mt = text.match(/\b(?:craft|make)\s+(?:me\s+)?(?:an?\s+)?(\d+)?\s*([a-z_ ]+)/))) {
      const item = mt[2].trim().replace(/\s+/g, '_');
      const res = await run('craft', { item, count: Number(mt[1]) || 1 }, `crafting ${item.replace(/_/g, ' ')}`);
      if (!res.error) await say(`made ${item.replace(/_/g, ' ')}`);
      return true;
    }

    if ((mt = text.match(/\bgive\s+(?:me\s+)?(?:all\s+)?(?:your\s+)?(\d+)?\s*([a-z_ ]+)/))) {
      if (operator) { await say('I can only give items to players in the game.'); return true; }
      let item = itemName(mt[2]);
      if (item === 'log') item = this.bot.inventory.items().find((i) => /_log$/.test(i.name))?.name || 'oak_log';
      if (item === 'stone') item = 'cobblestone';
      await run('give_item', { player: c.from, item, count: Number(mt[1]) || undefined }, 'here you go');
      return true;
    }

    if (/\b(sleep|go to bed)\b/.test(text)) { await run('sleep_in_bed', {}, 'going to bed'); return true; }

    if (/\b(set|make|this is)\s+(home|base)\b|\bhome here\b/.test(text)) {
      const p = this.bot.players[c.from]?.entity?.position || this.bot.entity.position;
      await run('remember_location', { name: 'home', x: p.x, y: p.y, z: p.z, note: `set by ${c.from}` }, "got it, this is home now");
      return true;
    }
    if (/\b(go|come|head)\s+home\b/.test(text)) { await run('go_to_location', { name: 'home' }, 'heading home'); return true; }

    if (/\bexplore\b/.test(text)) { await run('explore', { direction: 'random', distance: 80 }, 'going exploring!'); return true; }

    if (/\b(status|what are you doing|wyd|how are you|hp|health|inventory|inv)\b/.test(text)) {
      const next = this.checklist().find((x) => !x.done);
      await say(`hp ${Math.round(this.bot.health)}/20, food ${this.bot.food}/20. doing: ${this.current?.label || 'nothing'}. next goal: ${next?.label || 'explore'}`);
      return true;
    }

    if (quiet) return false;
    if (/\b(hi|hello|hey|yo|sup)\b/.test(text)) { await say(`hey ${operator ? 'boss' : c.from}!`); return false; }

    if (/\b(help|commands)\b/.test(text) || c.kind !== 'chat' || lower.includes(me)) {
      await say('offline brain commands: follow, come, stop, get 10 wood, craft torch, give me coal, sleep, set home, go home, explore, status');
      return false;
    }
    return false;
  }
}

function lessonFor(task, err) {
  if (/no reachable|not find|within \d+ blocks/i.test(err)) return `${task.label}: none nearby here - explore further away to find more`;
  if (/needs a better tool/i.test(err)) return `${task.label}: ${err}`;
  if (/missing ingredients/i.test(err)) return `${task.label}: gather all ingredients first (${err.slice(0, 100)})`;
  if (/timed out/i.test(err)) return `${task.label}: often times out - the path may be blocked; try another spot`;
  return `${task.label} can fail: ${err.slice(0, 120)}`;
}
