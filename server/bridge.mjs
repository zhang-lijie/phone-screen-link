import http from 'node:http';
import { KEY_CODES, WIRELESS_AUTO_WARNING_CODES } from '../shared/keys.mjs';
import { errorDetail, normalizeHost, normalizePort, redactedErrorDetail } from '../shared/validation.mjs';
import { chooseDevice } from '../shared/device-selection.mjs';
import { DEFAULT_USB_SERIAL, isMissingAdbError } from './adb.mjs';
import { discoverTermuxSources, importTermuxConfig } from './termux-import.mjs';

const DEFAULT_HOST = '127.0.0.1';
const WIRELESS_WARNING_CODES = new Set(Object.values(WIRELESS_AUTO_WARNING_CODES));
const ENGINE_PORT = Number.parseInt(process.env.ENGINE_PORT ?? '', 10) || 8000;
const ALLOWED_ORIGINS = new Set([
  'http://127.0.0.1:8000',
  'http://localhost:8000',
  `http://127.0.0.1:${ENGINE_PORT}`,
  `http://localhost:${ENGINE_PORT}`,
]);
const MAX_BODY_BYTES = 64 * 1024;
const TOO_LARGE = Symbol('too-large');
const INVALID_JSON = Symbol('invalid-json');
const PREFLIGHT_METHODS = {
  '/health': 'GET, OPTIONS',
  '/api/devices': 'GET, OPTIONS',
  '/api/devices/select': 'POST, OPTIONS',
  '/keyevent': 'POST, OPTIONS',
  '/api/screenshot': 'POST, OPTIONS',
  '/chat': 'POST, OPTIONS',
  '/chat/stream': 'POST, OPTIONS',
  '/api/chat-screen': 'POST, OPTIONS',
  '/api/chat-command': 'POST, OPTIONS',
  '/api/chat-config': 'GET, POST, OPTIONS',
  '/api/chat-preflight': 'GET, OPTIONS',
  '/api/chat-preflight/ghost/install': 'POST, OPTIONS',
  '/api/chat-preflight/import-sources': 'GET, OPTIONS',
  '/api/chat-preflight/model/import': 'POST, OPTIONS',
  '/api/chat-preflight/model/test': 'POST, OPTIONS',
  '/api/wireless': 'GET, OPTIONS',
  '/api/wireless/pair': 'POST, OPTIONS',
  '/api/wireless/legacy': 'POST, OPTIONS',
  '/api/wireless/usb': 'POST, OPTIONS',
  '/api/wireless/auto': 'POST, OPTIONS',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

// Shared after readJsonBody: a too-large request has already been answered
// with 413; malformed JSON still needs the 400 here.
function bodyError(res, body) {
  if (body === TOO_LARGE) return true;
  if (body === INVALID_JSON) {
    sendJson(res, 400, { error: 'invalid json' });
    return true;
  }
  return false;
}

function readJsonBody(req, res) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settle(TOO_LARGE);
        req.resume();
        sendJson(res, 413, { error: 'payload too large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        settle(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        settle(INVALID_JSON);
      }
    });
    req.on('error', () => settle(INVALID_JSON));
  });
}

function validatePairingInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('pairing input is required');
  }
  normalizeHost(input.pairHost, 'pairHost');
  normalizePort(input.pairPort, 'pairPort');
  if (typeof input.pairCode !== 'string' || !/^\d{6}$/.test(input.pairCode)) {
    throw new Error('pairCode must be exactly 6 digits');
  }
  normalizeHost(input.connectHost, 'connectHost');
  normalizePort(input.connectPort, 'connectPort');
}

function validateLegacyInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('legacy input is required');
  }
  normalizeHost(input.host, 'host');
  normalizePort(input.port, 'port');
  if (input.enableTcpip !== undefined && typeof input.enableTcpip !== 'boolean') {
    throw new Error('enableTcpip must be a boolean');
  }
}

function wirelessStatusPayload(status) {
  return {
    ok: true,
    mode: status?.mode,
    method: status?.method,
    serial: status?.serial,
    online: status?.online,
    usbOnline: status?.usbOnline === true,
    selected: status?.selected,
    devices: status?.devices,
  };
}

function wirelessDiscoveryPayload(result) {
  return {
    usbSerial: result?.usbSerial,
    pairHost: result?.pairHost ?? null,
    pairPort: result?.pairPort ?? null,
    connectHost: result?.connectHost ?? null,
    connectPort: result?.connectPort ?? null,
    warnings: Array.isArray(result?.warnings)
      ? [...new Set(result.warnings.filter((warning) => WIRELESS_WARNING_CODES.has(warning)))]
      : [],
  };
}

// `chat` is `{ run(userText, lang, config) }`, wired in scripts/start.mjs
// around the agent loop; `config` is the store snapshot the /chat gate already
// loaded. `chatConfig` is the backend store: it gates /chat and backs the
// /api/chat-config routes. `connectionService` owns pairing, persistence, and
// the active ADB transport.
export function createBridge({
  adb,
  host,
  port,
  chatConfig,
  chat,
  chatPreflight = null,
  connectionService,
  preferredSerial = DEFAULT_USB_SERIAL,
}) {
  const bindHost = host ?? DEFAULT_HOST;
  let server;
  let boundAddress;
  let savedScreenTimeout = null; // original timeout while chat keeps screen awake
  // Small change-detection cache. adb.getSerial() stays the single source of
  // truth for the active serial; this only lets us drop a saved screen timeout
  // when the phone actually changes — including changes made externally by
  // connectionService (pairing, legacy connect, switchToUsb, supervise).
  let lastSerial = null;

  function activeSerial() {
    return typeof adb.getSerial === 'function' ? adb.getSerial() : null;
  }

  function activeMode() {
    return typeof adb.getMode === 'function' ? adb.getMode() : 'usb';
  }

  // Adopt a USB selection as the active connection so ghost (getSerial), key
  // events, chat and the page all follow the same phone.
  function applyConnection(serial) {
    const previous = activeSerial() ?? lastSerial;
    if (serial && serial !== previous && typeof adb.setConnection === 'function') {
      adb.setConnection({
        mode: 'usb',
        serial,
        method: typeof adb.getMethod === 'function' ? adb.getMethod() : 'pair',
        usbSerial: serial,
      });
    }
    if (serial !== lastSerial) {
      const hadSerial = lastSerial !== null && lastSerial !== undefined;
      lastSerial = serial ?? null;
      // A saved timeout belongs to the phone that was awake; never write it
      // to a different device on a later `restore`.
      if (hadSerial || serial !== null) savedScreenTimeout = null;
    }
  }

  // Mirror an externally changed serial into the cache and forget a stale
  // saved timeout, without re-applying the serial ourselves.
  function observeSerial() {
    const current = activeSerial();
    if (current && current !== lastSerial) {
      const hadSerial = lastSerial !== null && lastSerial !== undefined;
      lastSerial = current;
      if (hadSerial) savedScreenTimeout = null;
    }
    return current;
  }

  async function deviceState() {
    // Legacy adb doubles (and older bridges) may not expose the USB list; in
    // that case the active serial itself is the only selection information.
    if (typeof adb.listDevices !== 'function') return { devices: null, adbMissing: false };
    let devices = [];
    let adbMissing = false;
    try {
      devices = await adb.listDevices();
    } catch (err) {
      if (!isMissingAdbError(err)) throw err;
      adbMissing = true;
    }
    return { devices, adbMissing };
  }

  // The USB list is the source of truth for multi-device selection, using the
  // current -> remembered -> preferred -> only-device -> null policy. In wifi
  // mode we never replace the active wireless endpoint with a USB device.
  async function resolveSerial(knownDevices) {
    const current = observeSerial();
    if (activeMode() === 'wifi') return current ?? DEFAULT_USB_SERIAL;
    const { devices } = knownDevices
      ? { devices: knownDevices }
      : await deviceState();
    if (devices === null) return current ?? DEFAULT_USB_SERIAL;
    const chosen = chooseDevice({ devices, selected: current, preferred: preferredSerial });
    if (chosen && chosen !== current) applyConnection(chosen);
    // With an empty USB list there is no selection, even though adb still
    // carries a configured fallback serial. The page must not keep streaming
    // to a phone that is not there.
    return chosen;
  }

  async function requireSelected(res) {
    const serial = await resolveSerial();
    if (!serial) {
      sendJson(res, 409, { error: 'device selection required' });
      return null;
    }
    return serial;
  }

  // A request may name the device to act on (the dual-display control focus).
  // When a serial is supplied it is used as-is (callers online-check it via
  // adb.isOnline); otherwise fall back to the bridge's selected serial.
  async function resolveTargetSerial(res, requested) {
    if (typeof requested === 'string' && requested !== '') return requested;
    return await requireSelected(res);
  }

  async function handleHealth(req, res) {
    // Reuse the same device enumeration resolveSerial already needs: a second
    // `adb get-state` here doubled the process count of every health poll.
    const { devices } = await deviceState();
    const serial = await resolveSerial(devices);
    const mode = activeMode();
    let online = false;
    if (serial) {
      if (mode !== 'wifi' && Array.isArray(devices)) {
        online = devices.some((device) => device.serial === serial && device.state === 'device');
      } else {
        online = await adb.isOnline(serial);
      }
    }
    sendJson(res, 200, { ok: true, online, serial, mode });
  }
  async function handleDevices(req, res) {
    const { devices, adbMissing } = await deviceState();
    const selected = await resolveSerial(devices);
    sendJson(res, 200, {
      devices: devices ?? [], selected, adbMissing, preferred: preferredSerial,
    });
  }
  async function handleDeviceSelect(req, res) {
    const body = await readJsonBody(req, res);
    if (bodyError(res, body)) return;
    const serial = body?.serial;
    if (typeof serial !== 'string' || serial === '') {
      sendJson(res, 400, { error: 'serial required' });
      return;
    }
    // Validate against the live list, but do not resolve (and apply) an
    // intermediate preferred device just to replace it immediately.
    const { devices } = await deviceState();
    if (!Array.isArray(devices)
      || !devices.some((device) => device.serial === serial && device.selectable)) {
      sendJson(res, 409, { error: 'device not available' });
      return;
    }
    applyConnection(serial);
    sendJson(res, 200, { ok: true, selected: serial });
  }
  async function handleWireless(req, res) {
    if (!connectionService) {
      sendJson(res, 503, { error: 'wireless connection unavailable' });
      return;
    }
    try {
      sendJson(res, 200, wirelessStatusPayload(await connectionService.status()));
    } catch (err) {
      sendJson(res, 502, { error: errorDetail(err, 'wireless status failed') });
    }
  }
  async function handleWirelessAuto(req, res) {
    if (!connectionService || typeof connectionService.discoverWirelessConfig !== 'function') {
      sendJson(res, 503, { error: 'wireless connection unavailable' });
      return;
    }
    try {
      const discovery = await connectionService.discoverWirelessConfig();
      sendJson(res, 200, wirelessDiscoveryPayload(discovery));
    } catch (err) {
      if (err?.code === 'USB_OFFLINE') {
        sendJson(res, 409, { error: errorDetail(err, 'USB device is offline') });
        return;
      }
      sendJson(res, 502, { error: errorDetail(err, 'wireless auto discovery failed') });
    }
  }
  async function handleWirelessPair(req, res) {
    if (!connectionService) {
      sendJson(res, 503, { error: 'wireless connection unavailable' });
      return;
    }
    const body = await readJsonBody(req, res);
    if (bodyError(res, body)) return;
    try {
      validatePairingInput(body);
    } catch (err) {
      sendJson(res, 400, { error: errorDetail(err, 'invalid pairing input') });
      return;
    }
    try {
      const status = await connectionService.pairAndConnect(body);
      sendJson(res, 200, wirelessStatusPayload(status));
    } catch (err) {
      sendJson(res, 502, {
        error: redactedErrorDetail(err, body.pairCode, 'wireless pairing failed'),
      });
    }
  }
  async function handleWirelessLegacy(req, res) {
    if (!connectionService || typeof connectionService.connectLegacy !== 'function') {
      sendJson(res, 503, { error: 'wireless connection unavailable' });
      return;
    }
    const body = await readJsonBody(req, res);
    if (bodyError(res, body)) return;
    try {
      validateLegacyInput(body);
    } catch (err) {
      sendJson(res, 400, { error: errorDetail(err, 'invalid legacy input') });
      return;
    }
    try {
      const status = await connectionService.connectLegacy(body);
      sendJson(res, 200, wirelessStatusPayload(status));
    } catch (err) {
      if (err?.code === 'USB_OFFLINE') {
        sendJson(res, 409, { error: errorDetail(err, 'USB device is offline') });
        return;
      }
      sendJson(res, 502, { error: errorDetail(err, 'legacy wireless connect failed') });
    }
  }
  async function handleWirelessUsb(req, res) {
    if (!connectionService) {
      sendJson(res, 503, { error: 'wireless connection unavailable' });
      return;
    }
    try {
      sendJson(res, 200, wirelessStatusPayload(await connectionService.switchToUsb()));
    } catch (err) {
      sendJson(res, 502, { error: errorDetail(err, 'usb switch failed') });
    }
  }
  async function handleKeyevent(req, res) {
    const body = await readJsonBody(req, res);
    if (bodyError(res, body)) return;
    const key = body?.key;
    if (typeof key !== 'string' || !Object.hasOwn(KEY_CODES, key)) {
      sendJson(res, 400, { error: 'unknown key' });
      return;
    }
    const serial = await resolveTargetSerial(res, body?.serial);
    if (!serial) return;
    if (!(await adb.isOnline(serial))) {
      sendJson(res, 503, { error: 'device offline' });
      return;
    }
    await adb.keyEvent(key, serial);
    sendJson(res, 200, { ok: true });
  }
  async function handleScreenshot(req, res) {
    const body = await readJsonBody(req, res);
    if (bodyError(res, body)) return;
    const serial = await resolveTargetSerial(res, body?.serial);
    if (!serial) return;
    if (!(await adb.isOnline(serial))) {
      sendJson(res, 503, { error: 'device offline' });
      return;
    }
    try {
      const png = await adb.screenshot(serial);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-disposition': `attachment; filename="screenshot-${serial.slice(-4)}-${stamp}.png"`,
      });
      res.end(png);
    } catch (err) {
      sendJson(res, 502, { error: err instanceof Error ? err.message : 'screenshot failed' });
    }
  }
  async function handleChatStream(req, res) {
    const body = await readJsonBody(req, res);
    if (bodyError(res, body)) return;
    if (!body || typeof body.message !== 'string') {
      sendJson(res, 400, { error: 'message required' });
      return;
    }
    if (!chat?.runStream || !chatConfig || (typeof chat.isAvailable === 'function' && !chat.isAvailable())) {
      sendJson(res, 503, { error: 'chat unavailable' });
      return;
    }
    const config = chatConfig.load();
    if (config.enabled !== true || typeof config.model !== 'string' || config.model === '') {
      sendJson(res, 503, { error: 'chat disabled' });
      return;
    }
    const serial = await resolveTargetSerial(res, body?.serial);
    if (!serial) return;
    if (!(await adb.isOnline(serial))) {
      sendJson(res, 503, { error: 'device offline' });
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const sendEvent = (event) => {
      if (res.writableEnded) return;
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const controller = new AbortController();
    // `req` 'close' fires as soon as the request body is fully read, which
    // is long before the client is done with the stream. Listen on the
    // response instead: it closes only when the client actually disconnects.
    const onClose = () => controller.abort();
    res.on('close', onClose);
    try {
      await chat.runStream(body.message, typeof body.lang === 'string' ? body.lang : undefined, config, sendEvent, controller.signal, serial);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      sendEvent({ type: 'error', message: detail });
    } finally {
      res.off('close', onClose);
      if (!res.writableEnded) res.end();
    }
  }
  async function handleChat(req, res) {
    const body = await readJsonBody(req, res);
    if (bodyError(res, body)) return;
    // The request body is never trusted for configuration: only `message`
    // and `lang` are read from it. Enablement and model come from the
    // backend store and are checked before the agent can reach the model.
    if (body === null || typeof body !== 'object') {
      sendJson(res, 400, { error: 'message required' });
      return;
    }
    const message = body.message;
    if (typeof message !== 'string') {
      sendJson(res, 400, { error: 'message required' });
      return;
    }
    const lang = typeof body.lang === 'string' ? body.lang : undefined;
    if (!chat || !chatConfig || (typeof chat.isAvailable === 'function' && !chat.isAvailable())) {
      sendJson(res, 503, { error: 'chat unavailable' });
      return;
    }
    const config = chatConfig.load();
    if (config.enabled !== true || typeof config.model !== 'string' || config.model === '') {
      sendJson(res, 503, { error: 'chat disabled' });
      return;
    }
    // Broadcast mode (sync-all on): run one agent turn per requested serial and
    // return per-phone results so the UI can show each phone's outcome.
    if (Array.isArray(body?.serials) && body.serials.length) {
      const results = [];
      for (const target of body.serials) {
        if (typeof target !== 'string' || !target) continue;
        if (!(await adb.isOnline(target))) {
          results.push({ serial: target, error: 'device offline' });
          continue;
        }
        try {
          const run = await chat.run(message, lang, config, target);
          results.push({ serial: target, reply: run.reply, steps: run.steps });
        } catch (err) {
          results.push({
            serial: target,
            error: err instanceof Error && err.message ? err.message : 'chat request failed',
          });
        }
      }
      sendJson(res, 200, { results });
      return;
    }
    const serial = await resolveTargetSerial(res, body?.serial);
    if (!serial) return;
    if (!(await adb.isOnline(serial))) {
      sendJson(res, 503, { error: 'device offline' });
      return;
    }
    // Model/tool failures carry readable messages (model-client, agent
    // timeout): surface them as 502 so the frontend can show them in a
    // bubble. The config loaded for the gate is handed to the agent so
    // the store is read exactly once per request (no TOCTOU re-load).
    let result;
    try {
      result = await chat.run(message, lang, config, serial);
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : 'chat request failed';
      sendJson(res, 502, { error: detail });
      return;
    }
    sendJson(res, 200, { reply: result.reply, steps: result.steps });
  }
  async function handleChatScreen(req, res) {
    const body = await readJsonBody(req, res);
    if (bodyError(res, body)) return;
    const action = body?.action;
    if (action !== 'wake' && action !== 'restore') {
      sendJson(res, 400, { error: 'invalid action' });
      return;
    }
    const serial = await requireSelected(res);
    if (!serial) return;
    if (!(await adb.isOnline(serial))) {
      sendJson(res, 503, { error: 'device offline' });
      return;
    }
    try {
      if (action === 'wake') {
        if (savedScreenTimeout === null) {
          const current = await adb.getScreenTimeout(serial);
          if (current !== null) savedScreenTimeout = current;
        }
        await adb.wakeScreen(serial);
        await adb.setScreenTimeout(60 * 60 * 1000, serial); // keep awake for 1h while chatting
      } else {
        if (savedScreenTimeout !== null) {
          await adb.setScreenTimeout(savedScreenTimeout, serial);
          savedScreenTimeout = null;
        }
      }
      sendJson(res, 200, { ok: true });
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : 'screen control failed';
      sendJson(res, 502, { error: detail });
    }
  }
  async function handleChatCommand(req, res) {
    const body = await readJsonBody(req, res);
    if (bodyError(res, body)) return;
    if (body === null || typeof body !== 'object' || typeof body.command !== 'string') {
      sendJson(res, 400, { error: 'command required' });
      return;
    }
    const lang = typeof body.lang === 'string' ? body.lang : undefined;
    if (!chat?.runCommand) {
      sendJson(res, 503, { error: 'chat unavailable' });
      return;
    }
    if (!(await requireSelected(res))) return;
    try {
      const result = await chat.runCommand(body.command, lang);
      sendJson(res, 200, { reply: result.reply, ok: result.ok, steps: result.steps });
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : 'command failed';
      sendJson(res, 502, { error: detail });
    }
  }
  async function handleChatConfig(req, res) {
    if (!chatConfig) {
      sendJson(res, 503, { error: 'chat config unavailable' });
      return;
    }
    if (req.method === 'GET') {
      sendJson(res, 200, chatConfig.publicConfig());
      return;
    }
    const body = await readJsonBody(req, res);
    if (bodyError(res, body)) return;
    sendJson(res, 200, chatConfig.save(body));
  }
  async function handleModelTest(req, res) {
    if (!chatPreflight) {
      sendJson(res, 503, { error: 'chat preflight unavailable' });
      return;
    }
    const body = await readJsonBody(req, res);
    if (bodyError(res, body)) return;
    const candidate = {};
    for (const key of ['baseUrl', 'model', 'apiKey']) {
      if (body !== null && typeof body[key] === 'string') candidate[key] = body[key];
    }
    sendJson(res, 200, await chatPreflight.testModel(candidate));
  }
  async function handlePreflight(req, res) {
    if (!chatPreflight) {
      sendJson(res, 503, { error: 'chat preflight unavailable' });
      return;
    }
    const [ghost, model] = await Promise.all([
      chatPreflight.checkGhost(),
      chatPreflight.checkModel(),
    ]);
    sendJson(res, 200, { ghost, model });
  }
  async function handleGhostInstall(req, res) {
    if (!chatPreflight) {
      sendJson(res, 503, { error: 'chat preflight unavailable' });
      return;
    }
    sendJson(res, 200, await chatPreflight.installGhost());
  }
  async function handleImportSources(req, res) {
    if (typeof adb.shell !== 'function') {
      sendJson(res, 503, { error: 'config import unavailable' });
      return;
    }
    const sources = await discoverTermuxSources({
      adb,
      serial: (await resolveSerial()) ?? activeSerial() ?? DEFAULT_USB_SERIAL,
    });
    sendJson(res, 200, { sources });
  }
  async function handleModelImport(req, res) {
    if (!chatConfig || typeof adb.shell !== 'function') {
      sendJson(res, 503, { error: 'config import unavailable' });
      return;
    }
    const body = await readJsonBody(req, res);
    if (bodyError(res, body)) return;
    const serial = await requireSelected(res);
    if (!serial) return;
    const result = await importTermuxConfig({
      adb,
      serial,
      sourceId: typeof body?.sourceId === 'string' ? body.sourceId : 'codex',
      chatConfig,
    });
    sendJson(res, result.ok ? 200 : 502, result);
  }

  const ROUTES = new Map([
    ['GET /health', handleHealth],
    ['GET /api/devices', handleDevices],
    ['POST /api/devices/select', handleDeviceSelect],
    ['GET /api/wireless', handleWireless],
    ['POST /api/wireless/auto', handleWirelessAuto],
    ['POST /api/wireless/pair', handleWirelessPair],
    ['POST /api/wireless/legacy', handleWirelessLegacy],
    ['POST /api/wireless/usb', handleWirelessUsb],
    ['POST /keyevent', handleKeyevent],
    ['POST /api/screenshot', handleScreenshot],
    ['POST /chat/stream', handleChatStream],
    ['POST /chat', handleChat],
    ['POST /api/chat-screen', handleChatScreen],
    ['POST /api/chat-command', handleChatCommand],
    ['GET /api/chat-config', handleChatConfig],
    ['POST /api/chat-config', handleChatConfig],
    ['POST /api/chat-preflight/model/test', handleModelTest],
    ['GET /api/chat-preflight', handlePreflight],
    ['POST /api/chat-preflight/ghost/install', handleGhostInstall],
    ['GET /api/chat-preflight/import-sources', handleImportSources],
    ['POST /api/chat-preflight/model/import', handleModelImport],
  ]);

  async function handleRequest(req, res) {
    try {
      const { pathname } = new URL(req.url, 'http://localhost');

      const origin = req.headers.origin;
      if (ALLOWED_ORIGINS.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
      }

      // CORS only gates response reading: a hostile page can still send a
      // preflight-free "simple request" (e.g. content-type:text/plain) that
      // mutates state. Every POST must therefore carry either no Origin
      // (curl and other non-browser clients) or an allowlisted one.
      if (req.method === 'POST' && origin !== undefined && !ALLOWED_ORIGINS.has(origin)) {
        sendJson(res, 403, { error: 'origin not allowed' });
        return;
      }

      if (req.method === 'OPTIONS' && Object.hasOwn(PREFLIGHT_METHODS, pathname)) {
        res.writeHead(204, {
          'access-control-allow-methods': PREFLIGHT_METHODS[pathname],
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '600',
        });
        res.end();
        return;
      }

      const handler = ROUTES.get(`${req.method} ${pathname}`);
      if (handler) {
        await handler(req, res);
        return;
      }

      sendJson(res, 404, { error: 'not found' });
    } catch {
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      else res.end();
    }
  }

  function start() {
    return new Promise((resolve, reject) => {
      if (server) {
        reject(new Error('bridge already started'));
        return;
      }
      const instance = http.createServer(handleRequest);
      instance.once('error', reject);
      instance.listen(port ?? 0, bindHost, () => {
        instance.removeListener('error', reject);
        server = instance;
        const { port: boundPort } = instance.address();
        boundAddress = `http://${bindHost}:${boundPort}`;
        resolve({ address: boundAddress });
      });
    });
  }

  function stop() {
    return new Promise((resolve, reject) => {
      if (!server) {
        resolve();
        return;
      }
      const instance = server;
      server = undefined;
      boundAddress = undefined;
      instance.close((err) => (err ? reject(err) : resolve()));
    });
  }

  function address() {
    return boundAddress;
  }

  return { start, stop, address };
}
