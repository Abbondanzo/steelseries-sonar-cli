# steelseries-sonar-cli

CLI to get/set audio device routing in [SteelSeries Sonar](https://steelseries.com/gg/sonar) via its local HTTP API.

If SteelSeries GG is not running, commands will start it automatically and wait (up to 90s, configurable with `SONAR_START_TIMEOUT=<seconds>`) for Sonar to finish initialising. If GG is already running but Sonar isn't ready yet, commands wait for it rather than restarting GG.

## Usage

```
node index.js <command> [options]
```

### Commands

**`set`** - Set the monitoring output and/or microphone input device.

```
node index.js set --output <id-or-name> --input <id-or-name>
```

Values starting with `{` are treated as Windows audio endpoint IDs; anything else is matched against Sonar's device list (exact name first, then a unique partial match; disconnected devices are skipped). After each change the routing is read back from Sonar and retried if it didn't stick.

Endpoint IDs can change when a headset is re-paired or drivers update, so names are usually more reliable than IDs. `list` shows which device each stream is routed to and warns if Sonar is pointing at a device that no longer exists.

```sh
node index.js set --output "Arctis 9 Game"
node index.js set --input "Arctis 9 Chat"
node index.js set --output "Arctis 9 Game" --input "Arctis 9 Chat"
node index.js set --output "{0.0.0.00000000}.{9351f935-...}"
```

**`mute <channel>`** / **`unmute <channel>`** - Mute or unmute a channel.

**`volume <channel> <0.0-1.0>`** - Set a channel's volume.

Channels: `game`, `chatRender`, `chatCapture`, `media`, `aux`

```sh
node index.js mute chatCapture
node index.js unmute chatCapture
node index.js volume game 0.8
```

**`list [--all]`** - List audio devices known to Sonar and the current routing. Sonar's own virtual devices are hidden by default.

```
node index.js list
node index.js list --all
```

**`get`** - Dump the current Sonar routing config (all known API endpoints).

**`start`** - Start SteelSeries GG if it is not already running and wait for Sonar to become ready. All other commands do this automatically, so `start` is mainly useful for scripting or shell startup.

```sh
node index.js start
```

## No dependencies

Uses only Node.js built-ins (`http`, `https`, `fs`, `path`, `child_process`). Node 14+ required.
