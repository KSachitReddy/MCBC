// Fast, instinctive behaviour that runs without asking Claude:
// eating when hungry, wearing the best armor, and fighting back when attacked.
import pf from 'mineflayer-pathfinder';
import { HOSTILE } from './actions.js';

const { goals } = pf;

export function startReflexes(bot, memory, state, actions) {
  let eating = false;
  let defending = false;
  const timers = [];
  bot.once('end', () => timers.forEach(clearInterval));

  // Eat when hungry (sooner when hurt, so health regenerates).
  timers.push(setInterval(async () => {
    if (!bot.entity || eating || defending) return;
    if (bot.food > 14 || (bot.food > 8 && bot.health >= 18)) return;
    if (!bot.inventory.items().some((i) => bot.registry.foodsByName[i.name])) return;
    eating = true;
    try { await actions.execute('eat', {}); } catch {} finally { eating = false; }
  }, 3000));

  // Defend against hostile mobs that get close or hurt us.
  // Flee: badly hurt with a hostile close by -> run the other way for a few seconds.
  let fleeing = false;
  const flee = async (threat) => {
    if (fleeing) return;
    fleeing = true;
    try {
      bot.pvp.stop();
      actions.stopEverything();
      bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(threat, 20)), true);
      memory.addEvent(`fled from a ${threat.name} at ${Math.round(bot.health)} health`);
      await new Promise((r) => setTimeout(r, 5000));
      bot.pathfinder.setGoal(null);
    } catch {} finally { fleeing = false; }
  };

  const defend = async () => {
    if (defending || fleeing || !bot.entity) return;
    const danger = bot.nearestEntity((e) => HOSTILE.has(e.name) && e.position.distanceTo(bot.entity.position) < 10);
    if (danger && (bot.health <= 6 || (danger.name === 'creeper' && bot.health < 10))) return flee(danger);
    const threat = bot.nearestEntity((e) => HOSTILE.has(e.name) && e.position.distanceTo(bot.entity.position) < 6 && e.name !== 'enderman');
    if (!threat) return;
    if (threat.name === 'creeper' && bot.health < 10) return; // let the brain decide to flee
    defending = true;
    state.lastThreat = threat.name;
    try {
      const sword = bot.inventory.items().find((i) => i.name.endsWith('_sword')) || bot.inventory.items().find((i) => i.name.endsWith('_axe'));
      if (sword) await bot.equip(sword, 'hand');
      bot.pvp.attack(threat);
      const start = Date.now();
      while (threat.isValid && Date.now() - start < 15_000 && bot.health > 6) await new Promise((r) => setTimeout(r, 300));
      bot.pvp.stop();
      if (!threat.isValid) memory.addEvent(`defended yourself and killed a ${threat.name}`);
      else if (bot.health <= 5) memory.addEvent(`low health (${Math.round(bot.health)}) while fighting a ${threat.name}`);
    } catch {} finally { defending = false; }
  };

  bot.on('entityHurt', (e) => { if (e === bot.entity) defend(); });
  timers.push(setInterval(defend, 1000));

  // Track deaths so the brain can learn from them.
  bot.on('death', () => {
    memory.bump('deaths');
    const pos = bot.entity?.position;
    const cause = state.lastThreat ? `probably killed by ${state.lastThreat}` : 'cause unknown (fall, lava, drowning or starvation?)';
    if (pos) memory.recordDeath(pos, cause, !bot.time?.isDay);
    memory.addEvent(`YOU DIED at ${pos ? `${Math.round(pos.x)} ${Math.round(pos.y)} ${Math.round(pos.z)}` : 'unknown position'}, ${cause}. Your items dropped there.`);
    if (pos) memory.setLocation('last_death', pos, 'items dropped here - recover them within 5 minutes');
    state.pendingReflection = true;
    actions.stopEverything();
  });
}
