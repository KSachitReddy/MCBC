import { settings } from './settings.js';
import { Memory } from './memory.js';
import { BotManager } from './botManager.js';
import { ServerManager } from './serverManager.js';
import { startServer } from './server.js';

const memory = new Memory(settings.get().dataDir);
const manager = new BotManager(memory);
const world = new ServerManager();
startServer(manager, memory, world);

const isLocal = () => ['localhost', '127.0.0.1'].includes(settings.get().mc.host);

// When Robin's own world finishes starting, send Robin in.
world.on('ready', () => {
  if (!settings.get().server.autoStartBot) return;
  settings.update({ mc: { host: 'localhost', port: 25565 } });
  setTimeout(() => manager.start(), 1500);
});
// When the world shuts down, take Robin out instead of retrying forever.
world.on('stopping', () => { if (isLocal() && manager.wantRunning) manager.stop(); });

if (settings.get().behavior.autoStart || process.argv.includes('--start')) manager.start();
else manager.log('info', 'Open the control panel to start Robin.');

process.on('unhandledRejection', (err) => manager.log('error', `Unhandled: ${err?.message || err}`));

let quitting = false;
const shutdown = async () => {
  if (quitting) return;
  quitting = true;
  console.log('\nShutting down: saving memory and the world…');
  manager.stop();
  memory.backup();
  await world.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
