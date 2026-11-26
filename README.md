# Robin - a self-learning Minecraft teammate

Robin plays Minecraft survival on his own, learns from what happens, remembers everything, and talks with you in chat. You control and watch him from a web page.

## Requirements

Only **[uv](https://docs.astral.sh/uv/)**. Nothing else: no Node.js, npm, or Java install needed.

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh   # if you don't have uv yet
```

## Run

```bash
cd "/home/kommera/MC BOt"
uv run robin.py
```
Then open **http://localhost:3000**.

What happens on the first run:
- uv gets Python and the launcher's packages, which include Node.js and npm.
- `robin.py` runs `npm ci` to install the bot's packages into `node_modules/`.
- The first time you start the world, Java is downloaded into `runtime/java/` (about 50 MB). If Java is already installed, for example by TLauncher, that copy is used instead.

Later runs start right away. Arguments are passed on to the bot, so `uv run robin.py --start` starts Robin immediately.

### First time in the panel
1. **World** tab: tick the Minecraft EULA box and press **Download & create world**. This downloads the official 26.1 server from Mojang.
2. Press **Start world**. When it says it's ready, Robin joins automatically.
3. In **TLauncher**: pick version **26.1**, start the game, then Multiplayer → Direct Connection → `localhost`.
4. In chat: `Robin follow me`, `Robin get 10 wood`, `Robin status`.

Why 26.1: the bot library (Mineflayer) supports Minecraft up to 26.1, so Robin can't join 26.2 or 26.3 worlds yet.

## Brains

- **Offline (default):** no internet and no API key. A built-in survival planner that understands simple chat commands.
- **Claude / Gemini / Hugging Face / custom:** online AI. Robin can hold real conversations and plan more cleverly. Needs an API key.
- **Ollama / LM Studio:** AI running on your own computer, offline. Needs a lot of RAM.

You can switch in the **Brain** tab at any time.

## Watching what he does

- **Now doing:** the exact current action, a progress bar, why he's doing it, and his milestone checklist.
- **Map:** live top-down view showing Robin, players, monsters, animals, ores, saved places and where he's walking.
- **Live activity:** every decision, action, result and chat message.
- **Journal:** the same, saved permanently per day.

## What he remembers (`data/` folder)

| File | Contents |
|---|---|
| `data/memory.json` | Lessons, milestones, where he found resources, how well each skill works, what he can craft, places, deaths, players, goal |
| `data/journal/<date>.jsonl` | Every thought, action, result and chat message |
| `data/backups/` | Hourly copies of memory.json |

Robin's world is saved in `server/robin_world/`. Your API keys are saved in `settings.json` and only you can read that file.

## Offline brain chat commands

`follow me` · `follow <name>` · `come here` · `stop` · `get 10 wood` / `mine 5 iron` · `craft torch` · `give me coal` · `sleep` · `set home` · `go home` · `explore` · `status` · `help`
