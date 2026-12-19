#!/usr/bin/env node
'use strict';

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * @typedef {{
 *   name: string,
 *   id: string,
 *   dataFlow: 'render' | 'capture',
 *   isVirtual: boolean,
 *   isActive: boolean,
 * }} AudioDevice
 */

/**
 * @typedef {{ status: number, text: string }} HttpResponse
 */

/**
 * @typedef {{ streamRedirectionId: string, deviceId: string, isRunning: boolean }} StreamRedirection
 */

/** @type {ReadonlyArray<string>} */
const CHANNELS = ['game', 'chatRender', 'chatCapture', 'media', 'aux'];

/** Per-request timeout. Without one, a half-started Engine can hang us forever. */
const REQUEST_TIMEOUT_MS = 5_000;

/** How long to wait for Sonar after launching GG (override with SONAR_START_TIMEOUT, in seconds). */
const START_TIMEOUT_MS =
  (Number(process.env.SONAR_START_TIMEOUT) || 90) * 1000;
const POLL_MS = 1_000;

/** Attempts to apply + verify a device switch before giving up. */
const SET_ATTEMPTS = 3;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── HTTP helper ──────────────────────────────────────────────────────────────

/**
 * @param {string} method
 * @param {string} url
 * @param {number} [timeoutMs]
 * @returns {Promise<HttpResponse>}
 */
function request(method, url, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const isHttps = u.protocol === 'https:';
    const lib = isHttps ? https : http;
    const req = lib.request(
      {
        hostname: u.hostname,
        port: parseInt(u.port) || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method,
        // No connection reuse: a pooled socket to a server that has since
        // restarted is a classic source of stalls, and it can keep the
        // process alive after the command has finished.
        agent: false,
        headers: { Connection: 'close' },
        rejectUnauthorized: false, // Sonar Engine uses a self-signed cert
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf-8'),
          }),
        );
      },
    );
    req.setTimeout(timeoutMs, () =>
      req.destroy(new Error(`${method} ${url} timed out after ${timeoutMs}ms`)),
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * GET + JSON parse, throwing on non-200.
 * @param {string} url
 * @returns {Promise<any>}
 */
async function getJson(url) {
  const resp = await request('GET', url);
  if (resp.status !== 200)
    throw new Error(`GET ${url} returned HTTP ${resp.status}`);
  return JSON.parse(resp.text);
}

// ─── Sonar connection ─────────────────────────────────────────────────────────

/**
 * Reads the SteelSeries Engine config and returns the Sonar web server address.
 * Throws with a human-readable status if Sonar is not (yet) available.
 * @returns {Promise<string>}
 */
async function getSonarAddress() {
  const corePropsPath = path.join(
    process.env.ProgramData || 'C:\\ProgramData',
    'SteelSeries',
    'SteelSeries Engine 3',
    'coreProps.json',
  );
  let coreProps;
  try {
    // Re-read every time: GG rewrites this with a new port on each start.
    coreProps = JSON.parse(fs.readFileSync(corePropsPath, 'utf-8'));
  } catch (e) {
    throw new Error(
      `Cannot read SteelSeries Engine config at ${corePropsPath}: ${e.message}`,
    );
  }
  if (!coreProps.ggEncryptedAddress)
    throw new Error(`No ggEncryptedAddress in ${corePropsPath}`);

  const data = await getJson(`https://${coreProps.ggEncryptedAddress}/subApps`);
  const sonar = data?.subApps?.sonar;
  if (!sonar) throw new Error('SteelSeries Engine did not report Sonar');
  if (!sonar.isEnabled)
    throw new Error('Sonar is not enabled in SteelSeries GG');
  if (!sonar.isRunning) throw new Error('Sonar is not running');
  if (!sonar.isReady) throw new Error('Sonar is not ready');
  const addr = sonar.metadata?.webServerAddress;
  if (!addr)
    throw new Error('Sonar web server address not found in Engine response');
  return addr;
}

/**
 * Sonar's web server can come up before its audio graph is initialised; in
 * that window it answers with empty device lists or 404s, and routing changes
 * get overwritten once Sonar restores its saved config. Make sure the pieces
 * we rely on are actually populated.
 * @param {string} addr
 * @returns {Promise<void>}
 */
async function checkSonarReady(addr) {
  const devices = await getJson(`${addr}/audioDevices`);
  if (!Array.isArray(devices) || devices.length === 0)
    throw new Error('Sonar has not enumerated audio devices yet');
  const redirections = await getJson(`${addr}/streamRedirections/`);
  if (!Array.isArray(redirections) || redirections.length === 0)
    throw new Error('Sonar stream redirections are not initialised yet');
}

/**
 * @param {string} addr - Sonar web server address
 * @returns {Promise<'classic' | 'streamer'>}
 */
async function getSonarMode(addr) {
  return getJson(`${addr}/mode`);
}

/**
 * @param {string} addr
 * @returns {Promise<StreamRedirection[]>}
 */
async function getStreamRedirections(addr) {
  return getJson(`${addr}/streamRedirections/`);
}

// ─── Sonar audio device listing ──────────────────────────────────────────────

/**
 * Returns all audio devices known to Sonar.
 * Sonar's own virtual mixing devices (isVad: true) are flagged as isVirtual.
 * @param {string} addr - Sonar web server address
 * @returns {Promise<AudioDevice[]>}
 */
async function listSonarDevices(addr) {
  const raw = await getJson(`${addr}/audioDevices`);
  return raw.map((d) => ({
    name: d.friendlyName,
    id: d.id,
    dataFlow: d.dataFlow,
    isVirtual: !!d.isVad,
    // Older Sonar builds may omit `state`; treat missing as active.
    isActive: d.state === undefined || d.state === 'active',
  }));
}

/** Windows endpoint IDs are case-insensitive (Sonar reports lowercase, Windows uppercase). */
const sameId = (a, b) => a.toLowerCase() === b.toLowerCase();

// ─── Device resolution ───────────────────────────────────────────────────────

/**
 * Resolves a CLI value to a device.
 *  - Values starting with "{" must exactly match a known device ID.
 *  - Otherwise: an exact (case-insensitive) name match wins, then a unique
 *    partial match. Disconnected devices are only considered if nothing
 *    active matches, and are rejected with an explanatory error.
 * @param {string} value
 * @param {AudioDevice[]} candidates - devices of the right dataFlow, non-virtual
 * @returns {AudioDevice}
 */
function resolveDevice(value, candidates) {
  const listHint = 'Run "node index.js list" to see available devices.';

  if (value.startsWith('{')) {
    const match = candidates.find((d) => sameId(d.id, value));
    if (!match)
      throw new Error(
        `No device with ID ${value}. Device IDs can change when hardware is ` +
          `reconnected or drivers are updated.\n${listHint}`,
      );
    if (!match.isActive)
      throw new Error(`"${match.name}" is not currently connected/active.`);
    return match;
  }

  const needle = value.toLowerCase();
  const active = candidates.filter((d) => d.isActive);

  const exact = active.filter((d) => d.name.toLowerCase() === needle);
  if (exact.length === 1) return exact[0];

  const partial = active.filter((d) => d.name.toLowerCase().includes(needle));
  if (partial.length === 1) return partial[0];

  if (partial.length > 1) {
    const lines = partial.map((d) => `  ${d.name}\n    ${d.id}`).join('\n');
    throw new Error(
      `"${value}" matches ${partial.length} devices:\n${lines}\n` +
        `Use a more specific name or pass the device ID instead.`,
    );
  }

  const inactive = candidates.find(
    (d) => !d.isActive && d.name.toLowerCase().includes(needle),
  );
  if (inactive)
    throw new Error(`"${inactive.name}" is not currently connected/active.`);
  throw new Error(`No device found matching "${value}". ${listHint}`);
}

// ─── Sonar API: apply changes ─────────────────────────────────────────────────

/**
 * PUT with no request body; throws on HTTP error.
 * @param {string} addr
 * @param {string} apiPath - path suffix (no leading slash, value already included)
 * @returns {Promise<HttpResponse>}
 */
async function applyPut(addr, apiPath) {
  const url = `${addr}/${apiPath}`;
  const resp = await request('PUT', url);
  if (resp.status >= 200 && resp.status < 300) return resp;
  throw new Error(
    `PUT ${url} failed (HTTP ${resp.status})${resp.text ? `: ${resp.text}` : ''}`,
  );
}

/**
 * Points a stream redirection (monitoring / mic / streaming) at a device, then
 * reads the state back to confirm Sonar actually applied it. Sonar sometimes
 * accepts the PUT and then reverts (e.g. while it is still restoring its saved
 * config after startup), so retry a few times before giving up.
 * @param {string} addr
 * @param {'monitoring' | 'mic' | 'streaming'} redirectionId
 * @param {AudioDevice} device
 * @returns {Promise<void>}
 */
async function setRedirectionDevice(addr, redirectionId, device) {
  const apiPath = `streamRedirections/${redirectionId}/deviceId/${encodeURIComponent(device.id)}`;
  let lastState = '';

  for (let attempt = 1; attempt <= SET_ATTEMPTS; attempt++) {
    await applyPut(addr, apiPath);
    await sleep(attempt * 500);

    const current = (await getStreamRedirections(addr)).find(
      (r) => r.streamRedirectionId === redirectionId,
    );
    if (current && sameId(current.deviceId, device.id)) {
      // The streaming mix is legitimately idle until streaming is turned on.
      if (!current.isRunning && redirectionId !== 'streaming')
        console.warn(
          `  Warning: Sonar accepted the device but reports the ${redirectionId} ` +
            `stream as not running.`,
        );
      console.log('  Done');
      return;
    }
    lastState = current ? current.deviceId || '(none)' : '(missing)';
    if (attempt < SET_ATTEMPTS)
      console.log(`  Not applied yet (attempt ${attempt}), retrying...`);
  }
  throw new Error(
    `Sonar did not switch ${redirectionId} to ${device.name}; ` +
      `it is still set to ${lastState}`,
  );
}

// ─── GG process management ────────────────────────────────────────────────────

const GG_EXE = 'SteelSeriesGGEZ.exe';
const GG_BASE_DIRS = [
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'SteelSeries', 'GG'),
  path.join(
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    'SteelSeries',
    'GG',
  ),
];

/**
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<{ err: Error | null, stdout: string }>}
 */
function run(file, args) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: 10_000, windowsHide: true },
      (err, stdout) => resolve({ err, stdout: String(stdout) }),
    );
  });
}

/** @returns {Promise<boolean>} */
async function isGGRunning() {
  const { err, stdout } = await run('tasklist', [
    '/fi',
    `imagename eq ${GG_EXE}`,
    '/fo',
    'csv',
    '/nh',
  ]);
  return !err && stdout.toLowerCase().includes(GG_EXE.toLowerCase());
}

/**
 * The command line GG registers for itself at login, if present. Using it
 * keeps us in sync with whatever flags the installed GG version expects.
 * @returns {Promise<string | null>}
 */
async function getRegisteredLaunchCommand() {
  for (const hive of ['HKLM', 'HKCU']) {
    const { err, stdout } = await run('reg', [
      'query',
      `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Run`,
      '/v',
      'SteelSeriesGG',
    ]);
    if (err) continue;
    const m = stdout.match(/SteelSeriesGG\s+REG_(?:EXPAND_)?SZ\s+(.+)$/m);
    if (m && m[1].toLowerCase().includes(GG_EXE.toLowerCase()))
      return m[1].trim();
  }
  return null;
}

/** @returns {string} Fallback command line, mirroring the installer's Run entry. */
function getDefaultLaunchCommand() {
  const ggDir = GG_BASE_DIRS.find((p) => fs.existsSync(path.join(p, GG_EXE)));
  if (!ggDir) {
    throw new Error(
      'SteelSeries GG installation not found. Tried:\n' +
        GG_BASE_DIRS.map((p) => `  ${path.join(p, GG_EXE)}`).join('\n'),
    );
  }
  const dataPath = path.join(
    process.env.ProgramData || 'C:\\ProgramData',
    'SteelSeries',
    'GG',
  );
  return `"${path.join(ggDir, GG_EXE)}" -dataPath="${dataPath}" -dbEnv=production -auto=true`;
}

/**
 * Starts SteelSeries GG.
 *
 * SteelSeriesGGEZ.exe's manifest sets uiAccess="true", which means it cannot
 * be started with CreateProcess (what Node's spawn uses) from a normal process:
 * that fails with EACCES / ERROR_ELEVATION_REQUIRED. It has to go through
 * ShellExecute, which `cmd /c start` does for us.
 * @returns {Promise<void>}
 */
async function launchGG() {
  const command =
    (await getRegisteredLaunchCommand()) ?? getDefaultLaunchCommand();
  console.log(`Launching SteelSeries GG: ${command}`);

  await new Promise((resolve, reject) => {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `start "" ${command}`], {
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`Failed to launch SteelSeries GG (exit code ${code})`)),
    );
  });
}

/**
 * Polls until Sonar is reachable and initialised.
 * @returns {Promise<string>} Sonar web server address
 */
async function waitForSonar() {
  const deadline = Date.now() + START_TIMEOUT_MS;
  let lastError = '';
  let lastPrinted = '';

  process.stdout.write(
    `Waiting for Sonar to become ready (up to ${START_TIMEOUT_MS / 1000}s)`,
  );
  while (Date.now() < deadline) {
    try {
      const addr = await getSonarAddress();
      await checkSonarReady(addr);
      process.stdout.write(`\nSonar is ready  (${addr})\n`);
      return addr;
    } catch (err) {
      lastError = err.message;
      // Show state transitions so a stuck startup is diagnosable.
      if (lastError !== lastPrinted && !/ECONNREFUSED|ENOENT/.test(lastError)) {
        process.stdout.write(`\n  ${lastError}`);
        lastPrinted = lastError;
      } else {
        process.stdout.write('.');
      }
    }
    await sleep(POLL_MS);
  }
  process.stdout.write('\n');
  throw new Error(
    `Timed out after ${START_TIMEOUT_MS / 1000}s waiting for Sonar. ` +
      `Last status: ${lastError}\n` +
      `If SteelSeries GG is stuck, quit it from the tray and try again, or ` +
      `raise the limit with SONAR_START_TIMEOUT=<seconds>.`,
  );
}

/**
 * Returns the Sonar address, starting SteelSeries GG if needed.
 * @returns {Promise<string>}
 */
async function connectToSonar() {
  process.stdout.write('Connecting to Sonar...');
  try {
    const addr = await getSonarAddress();
    await checkSonarReady(addr);
    process.stdout.write(` ok  (${addr})\n`);
    return addr;
  } catch (err) {
    process.stdout.write(` unavailable (${err.message})\n`);
  }

  // If GG is already running, Sonar is most likely still starting up (or being
  // restarted by GG). Launching again would be a no-op for a single-instance
  // app, and force-killing it needs elevation and tears down every GG app, so
  // just wait.
  if (await isGGRunning()) {
    console.log('SteelSeries GG is running; waiting for Sonar...');
  } else {
    await launchGG();
  }
  return waitForSonar();
}

// ─── Commands ─────────────────────────────────────────────────────────────────

async function cmdGet() {
  const addr = await connectToSonar();
  const mode = await getSonarMode(addr);

  const endpoints = [
    'mode',
    'streamRedirections/',
    `volumeSettings/${mode}`,
    'audioDevices',
  ];

  for (const ep of endpoints) {
    const resp = await request('GET', `${addr}/${ep}`);
    console.log(`\n── GET /${ep} ──`);
    if (resp.status !== 200) {
      console.log(`(HTTP ${resp.status})`);
      continue;
    }
    try {
      console.log(JSON.stringify(JSON.parse(resp.text), null, 2));
    } catch {
      console.log(resp.text);
    }
  }
}

/**
 * Parses `--flag value`, `--flag=value` and short aliases.
 * @param {string[]} args
 * @param {Record<string, string>} aliases - map of accepted flag -> canonical name
 * @returns {Record<string, string>}
 */
function parseFlags(args, aliases) {
  /** @type {Record<string, string>} */
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s, 2);
    const key = aliases[flag];
    if (!key) throw new Error(`Unknown argument: ${args[i]}`);
    const value = inline ?? args[++i];
    if (value === undefined || value === '')
      throw new Error(`${flag} requires a value`);
    out[key] = value;
  }
  return out;
}

/**
 * @param {string[]} args
 * @returns {Promise<void>}
 */
async function cmdSet(args) {
  const flags = parseFlags(args, {
    '--output': 'output',
    '-o': 'output',
    '--input': 'input',
    '-i': 'input',
  });

  if (!flags.output && !flags.input) {
    throw new Error(
      'at least one of --output or --input is required.\n' +
        'Usage: node index.js set [--output <id-or-name>] [--input <id-or-name>]',
    );
  }

  const addr = await connectToSonar();
  const allDevices = await listSonarDevices(addr);
  const physical = allDevices.filter((d) => !d.isVirtual);

  // Resolve everything before changing anything, so a typo in --input doesn't
  // leave the output half-switched.
  const output =
    flags.output &&
    resolveDevice(
      flags.output,
      physical.filter((d) => d.dataFlow === 'render'),
    );
  const input =
    flags.input &&
    resolveDevice(
      flags.input,
      physical.filter((d) => d.dataFlow === 'capture'),
    );

  if (output) {
    console.log(`\nOutput → ${output.name}\n  ${output.id}`);
    await setRedirectionDevice(addr, 'monitoring', output);
  }
  if (input) {
    console.log(`\nInput  → ${input.name}\n  ${input.id}`);
    await setRedirectionDevice(addr, 'mic', input);
  }
}

/**
 * @param {string[]} flags
 * @returns {Promise<void>}
 */
async function cmdList(flags = []) {
  const showAll = flags.includes('--all');
  const addr = await connectToSonar();

  const [all, redirections] = await Promise.all([
    listSonarDevices(addr),
    getStreamRedirections(addr).catch(() => []),
  ]);
  const visible = showAll ? all : all.filter((d) => !d.isVirtual);
  const render = visible.filter((d) => d.dataFlow === 'render');
  const capture = visible.filter((d) => d.dataFlow === 'capture');

  /** @param {string} id */
  const routedAs = (id) =>
    redirections
      .filter((r) => r.deviceId && sameId(r.deviceId, id))
      .map((r) => r.streamRedirectionId);

  /** @param {string} header @param {AudioDevice[]} devices */
  function printSection(header, devices) {
    console.log(`\n${header}`);
    if (!devices.length) {
      console.log('  (none)');
      return;
    }
    const pad = Math.max(...devices.map((d) => d.name.length)) + 2;
    for (const d of devices) {
      const tags = [];
      const routes = routedAs(d.id);
      if (routes.length) tags.push(`[${routes.join(', ')}]`);
      if (d.isVirtual) tags.push('[virtual]');
      if (!d.isActive) tags.push('[inactive]');
      console.log(
        `  ${d.name.padEnd(pad)}${d.id}${tags.length ? '  ' + tags.join(' ') : ''}`,
      );
    }
  }

  printSection('Render (playback):', render);
  printSection('Capture (mic):', capture);

  const hiddenVirtual = all.filter((d) => d.isVirtual).length;
  if (!showAll && hiddenVirtual > 0) {
    console.log(
      `\n(${hiddenVirtual} Sonar virtual devices hidden - use --all to show)`,
    );
  }

  // Flag routing that points at a device Sonar no longer knows about; this is
  // what it looks like when a headset re-enumerates with a new endpoint ID.
  for (const r of redirections) {
    if (r.streamRedirectionId === 'streaming' || !r.deviceId) continue;
    if (!all.some((d) => sameId(d.id, r.deviceId)))
      console.log(
        `\nWarning: ${r.streamRedirectionId} is routed to an unknown device ` +
          `(${r.deviceId}). Use "set" to pick a current one.`,
      );
  }
}

/**
 * @param {string[]} args
 * @param {boolean} muted
 * @returns {Promise<void>}
 */
async function cmdMute(args, muted) {
  const channel = args[0];
  if (!channel || !CHANNELS.includes(channel)) {
    throw new Error(
      `valid channel required.\n` +
        `Usage: node index.js ${muted ? 'mute' : 'unmute'} <channel>\n` +
        `Channels: ${CHANNELS.join(', ')}`,
    );
  }

  const addr = await connectToSonar();
  const mode = await getSonarMode(addr);

  console.log(`\n${muted ? 'Muting' : 'Unmuting'} ${channel}`);
  await applyPut(addr, `volumeSettings/${mode}/${channel}/Mute/${muted}`);
  console.log('Done');
}

/**
 * @param {string[]} args
 * @returns {Promise<void>}
 */
async function cmdVolume(args) {
  const channel = args[0];
  const levelStr = args[1];

  if (!channel || !CHANNELS.includes(channel) || levelStr === undefined) {
    throw new Error(
      `channel and level required.\n` +
        `Usage: node index.js volume <channel> <0.0-1.0>\n` +
        `Channels: ${CHANNELS.join(', ')}`,
    );
  }

  const level = Number(levelStr);
  if (levelStr.trim() === '' || isNaN(level) || level < 0 || level > 1) {
    throw new Error(`level must be between 0.0 and 1.0, got "${levelStr}"`);
  }

  const addr = await connectToSonar();
  const mode = await getSonarMode(addr);

  const volumePath =
    mode === 'classic'
      ? `volumeSettings/classic/${channel}/Volume/${level}`
      : `volumeSettings/streamer/monitoring/${channel}/Volume/${level}`;

  console.log(`\n${channel} volume → ${level}`);
  await applyPut(addr, volumePath);
  console.log('Done');
}

async function cmdStart() {
  await connectToSonar();
}

function printHelp() {
  console.log(`SteelSeries Sonar Device CLI

Commands:
  set [--output <id-or-name>] [--input <id-or-name>]
        Set the monitoring output device, the mic input device, or both.
        Values starting with "{" are treated as Windows audio endpoint IDs;
        anything else is matched against Sonar's device names (exact match
        first, then partial). The change is read back to confirm it applied.

        --output, -o    Render device (speakers / headphones)
        --input,  -i    Capture device (microphone)

  mute <channel>        Mute a channel
  unmute <channel>      Unmute a channel
  volume <channel> <n>  Set channel volume (0.0-1.0)

        Channels: game, chatRender, chatCapture, media, aux

  list [--all]          List Sonar audio devices and current routing
                        (Sonar virtual devices hidden by default)
  get                   Show current Sonar routing config
  start                 Launch SteelSeries GG if not running and wait for Sonar to become ready
  help                  Show this message

Environment:
  SONAR_START_TIMEOUT   Seconds to wait for Sonar after launching GG (default 90)

Examples:
  node index.js set --output "Arctis 9 Game"
  node index.js set --input "Arctis 9 Chat"
  node index.js set --output "Arctis 9 Game" --input "Arctis 9 Chat"
  node index.js set --output "{0.0.0.00000000}.{9351f935-...}"
  node index.js mute chatCapture
  node index.js volume game 0.8
  node index.js list`);
}

// ─── Entry point ──────────────────────────────────────────────────────────────

const [, , cmd, ...args] = process.argv;

(async () => {
  try {
    switch (cmd) {
      case 'get':
        await cmdGet();
        break;
      case 'set':
        await cmdSet(args);
        break;
      case 'list':
        await cmdList(args);
        break;
      case 'mute':
        await cmdMute(args, true);
        break;
      case 'unmute':
        await cmdMute(args, false);
        break;
      case 'volume':
        await cmdVolume(args);
        break;
      case 'start':
        await cmdStart();
        break;
      case 'help':
      case '--help':
      case '-h':
      case undefined:
        printHelp();
        break;
      default:
        console.error(`Unknown command: "${cmd}"\n`);
        printHelp();
        process.exitCode = 1;
    }
  } catch (err) {
    console.error(`\nError: ${err.message}`);
    process.exitCode = 1;
  }
})();
