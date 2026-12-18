// The shared module is copied into the engine's public dir as keys.js: the
// engine's static server has no .mjs MIME type and sends nosniff, so a .mjs
// import would be refused by the browser.
import {
  DEFAULT_SETTINGS,
  DEFAULT_WIRELESS_MODE,
  DEFAULT_WIRELESS_PAIRING,
  ENGINE_TEXT_KEYS,
  CHAT_INPUT_MODE_IDS,
  CHAT_FONT_SCALE_MIN,
  CHAT_FONT_SCALE_MAX,
  CHAT_FONT_SCALE_STEP,
  clampChatFontScale,
  clampChatSize,
  readChatFontScale,
  readChatSize,
  writeChatFontScale,
  writeChatSize,
  WIRELESS_PAIRING_FIELDS,
  canDock,
  chatInputModeTargets,
  clampDockStreamWidth,
  clampPanelPosition,
  clearWirelessPairingResult,
  createWirelessRequestGuard,
  isLegacyConnectSuccess,
  loadWirelessMode,
  loadWirelessPairing,
  readChatDock,
  readChatPosition,
  readChatSplitRatio,
  saveWirelessMode,
  saveWirelessPairing,
  shouldCenterDock,
  writeChatDock,
  writeChatPosition,
  writeChatSplitRatio,
  buildStreamOptions,
  effectiveLanguage,
  isDegradedStream,
  isUsableContext,
  isWirelessPairingSuccess,
  loadSettings,
  lockHint,
  normalizeSettings,
  parseWirelessAutoResult,
  saveSettings,
  sizeLadder,
  translate,
  translateStatLine,
  wirelessAutoWarningKey,
} from './keys.js';
import { PRESET_COMMANDS, findCommands } from './chat-commands.js';
import { canStartStream, fitCanvasSize, restoreSerial } from './device-ui.js';

// The bridge owns the active serial; this page follows it. A second phone or
// a replug can change it without a page reload.
let DEVICE_ID = null;
const BRIDGE_BASE = 'http://127.0.0.1:8100';
const DEVICES_URL = `${BRIDGE_BASE}/api/devices`;
const DEVICE_SELECT_URL = `${DEVICES_URL}/select`;
const DEVICE_POLL_MS = 2000;
const REMEMBERED_DEVICE_KEY = 'phoneLinkDevice';
const BRIDGE_URL = `${BRIDGE_BASE}/keyevent`;
const CHAT_CONFIG_URL = `${BRIDGE_BASE}/api/chat-config`;
const CHAT_PREFLIGHT_URL = `${BRIDGE_BASE}/api/chat-preflight`;
const CHAT_GHOST_INSTALL_URL = `${BRIDGE_BASE}/api/chat-preflight/ghost/install`;
const CHAT_IMPORT_SOURCES_URL = `${BRIDGE_BASE}/api/chat-preflight/import-sources`;
const CHAT_MODEL_IMPORT_URL = `${BRIDGE_BASE}/api/chat-preflight/model/import`;
const CHAT_MODEL_TEST_URL = `${BRIDGE_BASE}/api/chat-preflight/model/test`;
const CHAT_URL = `${BRIDGE_BASE}/chat`;
const CHAT_STREAM_URL = `${BRIDGE_BASE}/chat/stream`;
const CHAT_COMMAND_URL = `${BRIDGE_BASE}/api/chat-command`;
const CHAT_SCREEN_URL = `${BRIDGE_BASE}/api/chat-screen`;
const WIRELESS_STATUS_URL = `${BRIDGE_BASE}/api/wireless`;
const WIRELESS_AUTO_URL = `${BRIDGE_BASE}/api/wireless/auto`;
const WIRELESS_PAIR_URL = `${BRIDGE_BASE}/api/wireless/pair`;
const WIRELESS_LEGACY_URL = `${BRIDGE_BASE}/api/wireless/legacy`;
const WIRELESS_USB_URL = `${BRIDGE_BASE}/api/wireless/usb`;
const SCREEN_STATE_POLL_MS = 3000;

const streamEl = document.getElementById('stream');
const statusEl = document.getElementById('status');
const deviceButton = document.getElementById('device-button');
const deviceOverlay = document.getElementById('device-overlay');
const deviceListEl = document.getElementById('device-list');

// The browser menu must never pop up over the mirrored phone: the engine uses
// right-click as the phone's Back button, and a native menu would swallow the
// click and cover the picture. Keep the mousedown control, drop only the menu.
document.addEventListener('contextmenu', (event) => event.preventDefault());

// Wheel-scroll amplitude: a single wheel tick maps to `wheelSteps` times the
// engine's default scroll distance. The engine reads window.__wheelScrollScale
// (patched in via scripts/setup.mjs), so changing the setting takes effect
// immediately without re-dispatching N events or restarting the stream.
function applyWheelScale() {
  window.__wheelScrollScale = Math.max(1, Number(settings.wheelSteps) || 1);
}

// The engine builds its own toolbox (screenshot, clipboard, stats, input
// modes). Its icons carry an English tooltip but no visible text, so the
// labels are mapped here to translation keys and rendered via data-label.
const TOOLBOX_LABELS = new Map([
  ['Power', 'engine.power'],
  ['Volume up', 'engine.volumeUp'],
  ['Volume down', 'engine.volumeDown'],
  ['Back', 'engine.back'],
  ['Home', 'engine.home'],
  ['Overview', 'engine.overview'],
  ['Take screenshot', 'tool.shot'],
  ['Capture keyboard', 'tool.keys'],
  ['UHID Input (keyboard + mouse)', 'tool.mouse'],
  ['Display quality stats', 'tool.stats'],
  ['D-pad mode (click for Touch mode)', 'tool.dpad'],
  ['Touch mode (click for D-pad mode)', 'tool.dpad'],
  ['Refresh stream', 'tool.reload'],
  ['copy device selection to host clipboard', 'tool.copy'],
  ['push host clipboard to device', 'tool.paste'],
]);

// Settings come from localStorage and are validated before they reach the
// engine — a stale/tampered value must not break the stream or the UI.
let settings = loadSettings(localStorage);
applyWheelScale();
let ladder = sizeLadder(settings);
let lang = effectiveLanguage(settings, navigator.language);
let screenState = {};
let deviceList = [];
let switching = false;
// True while the bridge reports no selectable device. refreshBridgeHealth
// must not restart a stream for the fallback serial in /health in that case.
let deviceSelectionRequired = false;
let restoreAttempted = null;
let reconnectTimer;
let startTimer;
let lockMessage = '';
let statusKey = 'status.connecting';
let statusVars = {};

function t(key, vars) {
  return translate(lang, key, vars);
}

const GEAR_SVG = '<svg viewBox="0 0 24 24" width="48" height="48" aria-hidden="true">' +
  '<path d="M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.07-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.61-.22l-2.39.96a7.03 7.03 0 0 0-1.62-.94l-.36-2.54a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.54c-.59.24-1.13.56-1.62.94l-2.39-.96a.5.5 0 0 0-.61.22L2.15 8.84a.5.5 0 0 0 .12.64l2.03 1.58c-.05.31-.08.63-.08.94s.03.63.08.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.39.31.61.22l2.39-.96c.49.38 1.03.7 1.62.94l.36 2.54c.05.24.25.42.5.42h3.84c.25 0 .45-.18.5-.42l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.09.48 0 .61-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.04-1.58zM12 15.6a3.6 3.6 0 1 1 0-7.2 3.6 3.6 0 0 1 0 7.2z"/>' +
  '</svg>';

const WIRELESS_SVG = '<svg viewBox="0 0 24 24" width="48" height="48" aria-hidden="true">' +
  '<path d="M12 18.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM5.6 10.1l1.8 1.8a6 6 0 0 1 9.2 0l1.8-1.8a9 9 0 0 0-12.8 0zM2.4 6.9l1.8 1.8a10.5 10.5 0 0 1 15.6 0l1.8-1.8a13.5 13.5 0 0 0-19.2 0z"/>' +
  '</svg>';

const overlay = document.getElementById('settings-overlay');
const SETTINGS_TAB_KEY = 'phoneLinkSettingsTab';
const settingsTabButtons = [...document.querySelectorAll('#settings-overlay .settings-tabs [role="tab"]')];
const settingsTabPanes = [...document.querySelectorAll('#settings-overlay .settings-pane')];

function rememberedSettingsTab() {
  try {
    const saved = localStorage.getItem(SETTINGS_TAB_KEY);
    if (saved && settingsTabPanes.some((pane) => pane.dataset.pane === saved)) return saved;
  } catch {
    // Storage may be disabled; fall back to the first tab.
  }
  return 'stream';
}

function selectSettingsTab(name, { persist = true } = {}) {
  const target = settingsTabPanes.some((pane) => pane.dataset.pane === name) ? name : 'stream';
  for (const button of settingsTabButtons) {
    button.setAttribute('aria-selected', String(button.dataset.pane === target));
    button.tabIndex = button.dataset.pane === target ? 0 : -1;
  }
  for (const pane of settingsTabPanes) pane.hidden = pane.dataset.pane !== target;
  if (persist) {
    try { localStorage.setItem(SETTINGS_TAB_KEY, target); } catch { /* ignore */ }
  }
}

for (const button of settingsTabButtons) {
  button.addEventListener('click', () => selectSettingsTab(button.dataset.pane));
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const index = settingsTabButtons.indexOf(button);
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const next = settingsTabButtons[(index + delta + settingsTabButtons.length) % settingsTabButtons.length];
    selectSettingsTab(next.dataset.pane);
    next.focus();
  });
}
const formFields = {
  resolution: document.getElementById('set-resolution'),
  maxFps: document.getElementById('set-fps'),
  bitrate: document.getElementById('set-bitrate'),
  audio: document.getElementById('set-audio'),
  language: document.getElementById('set-language'),
  uiFontSize: document.getElementById('set-ui-font-size'),
  uiFontColor: document.getElementById('set-ui-font-color'),
  statsFontSize: document.getElementById('set-stats-font-size'),
  statsFontColor: document.getElementById('set-stats-font-color'),
  railScale: document.getElementById('set-rail-scale'),
  statusScale: document.getElementById('set-status-scale'),
  navButtonMode: document.getElementById('set-nav-button-mode'),
  wheelSteps: document.getElementById('set-wheel-steps'),
  volume: document.getElementById('set-volume'),
  autoResizeWindow: document.getElementById('set-auto-resize-window'),
};

function fillSettingsForm(values = settings) {
  formFields.resolution.value = values.resolution;
  formFields.maxFps.value = String(values.maxFps);
  formFields.bitrate.value = String(values.bitrate);
  formFields.audio.checked = values.audio;
  formFields.volume.value = String(values.volume ?? 100);
  formFields.autoResizeWindow.checked = values.autoResizeWindow ?? true;
  formFields.language.value = values.language;
  formFields.uiFontSize.value = String(values.uiFontSize);
  formFields.uiFontColor.value = values.uiFontColor;
  formFields.statsFontSize.value = String(values.statsFontSize);
  formFields.statsFontColor.value = values.statsFontColor;
  formFields.railScale.value = String(values.railScale);
  formFields.statusScale.value = String(values.statusScale);
  formFields.navButtonMode.value = values.navButtonMode;
  formFields.wheelSteps.value = String(values.wheelSteps);
}

function openSettings() {
  fillSettingsForm();
  fillChatForm();
  overlay.hidden = false;
  document.body.classList.add('settings-open');
  selectSettingsTab(rememberedSettingsTab(), { persist: false });
  // Only focus the resolution field when its tab is the visible one.
  if (!formFields.resolution.closest?.('.settings-pane[hidden]')) formFields.resolution.focus();
}

function closeSettings() {
  overlay.hidden = true;
  document.body.classList.remove('settings-open');
}

// Windowed/letterboxed fullscreen for the phone picture only: the tool rail
// is hidden so nothing sits beside the mirrored screen.
const fullscreenToggle = document.getElementById('fullscreen-toggle');

function setFullscreen(active) {
  document.body.classList.toggle('screen-fullscreen', active);
  const label = t(active ? 'fullscreen.exit' : 'fullscreen.enter');
  fullscreenToggle.title = label;
  fullscreenToggle.setAttribute('aria-label', label);
  applyFullscreenTarget();
}

fullscreenToggle.addEventListener('click', () => {
  setFullscreen(!document.body.classList.contains('screen-fullscreen'));
});

// Real browser fullscreen via the Fullscreen API (F11-style), distinct from the
// CSS pseudo-fullscreen above. Fullscreen the whole page (not just #stream) so
// the chat panel stays visible in both floating and docked modes.
const browserFullscreenToggle = document.getElementById('browser-fullscreen-toggle');
let fullscreenWarned = false;

function updateBrowserFullscreenLabel() {
  const active = !!document.fullscreenElement;
  const label = t(active ? 'fullscreen.browserExit' : 'fullscreen.browserEnter');
  browserFullscreenToggle.title = label;
  browserFullscreenToggle.setAttribute('aria-label', label);
}

browserFullscreenToggle.addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
  } catch {
    setStatus('status.fullscreenFailed');
  }
});
document.addEventListener('fullscreenchange', () => {
  document.body.classList.toggle('browser-fullscreen', Boolean(document.fullscreenElement));
  updateBrowserFullscreenLabel();
  applyFullscreenTarget();
});

// Resize the browser window to match the stream's orientation. Only works in
// environments that allow scripted window resizing (app mode / script-opened
// windows); ordinary tabs ignore resizeTo, so we detect that and hint once.
let lastOrientation = null;

function orientationOf(info) {
  if (!info) return null;
  let w; let h;
  if (typeof info.width === 'number' && typeof info.height === 'number') {
    ({ width: w, height: h } = info);
  } else {
    const match = /^(\d+)\s*x\s*(\d+)$/.exec(info.resolution ?? '');
    if (!match) return null;
    w = Number(match[1]);
    h = Number(match[2]);
  }
  return { w, h, landscape: w >= h };
}

function autoResizeWindow(w, h, landscape) {
  const availW = screen.availWidth || screen.width;
  const availH = screen.availHeight || screen.height;
  // Fill 90% of the screen on the limiting axis, then derive the other axis
  // from the encoded aspect ratio, and add space for the tool rail/status bar.
  const railExtra = Math.round(60 * (Number(settings.railScale) || 1));
  const chromeExtra = 44;
  let targetW;
  let targetH;
  if (landscape) {
    targetW = Math.round(availW * 0.9);
    targetH = Math.round(targetW * (h / w)) + chromeExtra;
  } else {
    targetH = Math.round(availH * 0.9);
    targetW = Math.round(targetH * (w / h)) + railExtra;
  }
  targetW = Math.min(Math.max(targetW, 320), availW);
  targetH = Math.min(Math.max(targetH, 240), availH);

  const beforeW = innerWidth;
  window.resizeTo(targetW, targetH);
  setTimeout(() => {
    if (innerWidth === beforeW && !fullscreenWarned) {
      fullscreenWarned = true;
      setStatus('status.windowResizeUnsupported');
    }
  }, 120);
}

function handleStreamOrientation(info) {
  const o = orientationOf(info?.resolution);
  if (!o) return;
  if (lastOrientation === null) {
    lastOrientation = o.landscape; // first connection: keep the user's window
    return;
  }
  if (o.landscape === lastOrientation) return;
  lastOrientation = o.landscape;
  if (settings.autoResizeWindow && !document.fullscreenElement) {
    autoResizeWindow(o.w, o.h, o.landscape);
  }
}

// Phone audio plays in the browser via the engine's AudioPlayer; its volume is
// a browser-local setting (0..100) applied immediately, no stream restart.
// Only the FOCUS pane is audible: every stream keeps its audio track and
// non-focus panes are muted by volume, so switching focus never restarts a
// stream. routePaneAudio is installed once the multi-display section (which
// knows the panes and the focus) has initialized.
let routePaneAudio = null;
function applyAudioVolume() {
  if (routePaneAudio) {
    routePaneAudio();
    return;
  }
  const v = Math.max(0, Math.min(1, Number(settings.volume ?? 100) / 100));
  window.phoneLinkHandle?.setAudioVolume?.(settings.audio ? v : 0);
}
document.getElementById('set-volume').addEventListener('input', (event) => {
  const v = Number(event.target.value) / 100;
  if (routePaneAudio) routePaneAudio(v);
  else window.phoneLinkHandle?.setAudioVolume?.(v);
});

function readSettingsForm() {
  return normalizeSettings({
    resolution: formFields.resolution.value,
    maxFps: Number(formFields.maxFps.value),
    bitrate: Number(formFields.bitrate.value),
    audio: formFields.audio.checked,
    language: formFields.language.value,
    uiFontSize: Number(formFields.uiFontSize.value),
    uiFontColor: formFields.uiFontColor.value,
    statsFontSize: Number(formFields.statsFontSize.value),
    statsFontColor: formFields.statsFontColor.value,
    railScale: Number(formFields.railScale.value),
    statusScale: Number(formFields.statusScale.value),
    navButtonMode: formFields.navButtonMode.value,
    wheelSteps: Number(formFields.wheelSteps.value),
    volume: Number(formFields.volume.value),
    autoResizeWindow: formFields.autoResizeWindow.checked,
  });
}

document.getElementById('settings-close').addEventListener('click', closeSettings);
overlay.addEventListener('click', (event) => {
  if (event.target === overlay) closeSettings();
});
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!wirelessOverlay.hidden) closeWireless();
  else if (!overlay.hidden) closeSettings();
  else if (!chatPanel.hidden) closeChat();
  else if (document.body.classList.contains('screen-fullscreen')) setFullscreen(false);
});
document.getElementById('settings-reset').addEventListener('click', () => {
  fillSettingsForm(DEFAULT_SETTINGS);
});
document.getElementById('settings-apply').addEventListener('click', applySettings);

function applyTypography() {
  applyWheelScale();
  const root = document.documentElement;
  root.style.setProperty('--ui-font-scale', String(settings.uiFontSize));
  root.style.setProperty('--ui-text-color', settings.uiFontColor);
  root.style.setProperty('--rail-scale', String(settings.railScale));
  root.style.setProperty('--status-scale', String(settings.statusScale));
  document.body.classList.toggle('nav-icon-only', settings.navButtonMode === 'icon');
  document.body.classList.toggle('nav-text-only', settings.navButtonMode === 'text');
  statsFontScale = settings.statsFontSize;
  statsFontColor = settings.statsFontColor;
}

// Apply the active language to every static element, then rebuild the dynamic
// strings (status line, lock hint and toolbox labels) that depend on it.
function applyLanguage() {
  lang = effectiveLanguage(settings, navigator.language);
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  applyTypography();
  for (const el of document.querySelectorAll('[data-i18n]')) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of document.querySelectorAll('[data-i18n-aria]')) {
    const label = t(el.dataset.i18nAria);
    el.setAttribute('aria-label', label);
    el.title = label;
  }
  for (const el of document.querySelectorAll('[data-i18n-title]')) {
    el.title = t(el.dataset.i18nTitle);
  }
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
    el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder));
  }
  lockMessage = lockHint(screenState, lang);
  renderDeviceButton();
  renderDevicePicker();
  renderStatus();
  setFullscreen(document.body.classList.contains('screen-fullscreen'));
  updateBrowserFullscreenLabel();
  labelToolbox();
  localizeEngineDom();
  updateChatLabels();
  renderChatStatus();
  renderChatSaveStatus();
  renderWirelessStatus();
  renderWirelessAutoButton();
  // Re-derive the dynamic wireless strings after the data-i18n pass above:
  // the legacy auto label comes from wirelessLegacyBusy (a language switch
  // mid-request must not reset it), and the badge follows the active method.
  renderWirelessLegacyButtons();
  renderWirelessLegacyWarning();
  renderWirelessFeedback();
  renderWirelessStorage();
}

// Every status update funnels through here as a key + variables, so a language
// switch re-renders the same message instead of a stale English string.
function renderStatus() {
  const text = t(statusKey, statusVars);
  statusEl.textContent = lockMessage ? `${lockMessage} — ${text}` : text;
}

function setStatus(key, vars) {
  statusKey = key;
  statusVars = vars ?? {};
  renderStatus();
}

// ------------------------------------------------------------------ devices

function shortSerial(serial) {
  return typeof serial === 'string' ? serial.slice(-4) : '';
}

function deviceLabel(device) {
  const name = device.model || device.product || 'Phone';
  return `${name} · ${shortSerial(device.serial)}`;
}

function deviceStateText(device) {
  if (device.serial === DEVICE_ID) return t('device.selected');
  if (device.state === 'unauthorized') return t('device.unauthorized');
  if (device.state !== 'device') return t('device.offline');
  return '';
}

function renderDeviceButton() {
  if (!deviceButton) return;
  const online = connectedSerials();
  const focus = effectiveFocus();
  const idx = focus ? paneIndex(focus) : null;
  const dev = focus ? deviceList.find((d) => d.serial === focus) : null;
  if (idx) {
    deviceButton.textContent = `手机${idx}${dev && dev.model ? ` · ${dev.model}` : ''} · ${online.length}台`;
    deviceButton.title = t('device.title');
  } else if (online.length) {
    deviceButton.textContent = t('device.multiple', { count: online.length });
    deviceButton.title = t('device.title');
  } else {
    deviceButton.textContent = t('device.none');
    deviceButton.title = t('device.title');
  }
  deviceButton.hidden = online.length === 0;
}

function renderDevicePicker() {
  if (!deviceListEl) return;
  deviceListEl.replaceChildren();
  if (!deviceList.length) {
    const empty = document.createElement('li');
    empty.className = 'device-empty';
    empty.textContent = t('device.none');
    deviceListEl.append(empty);
    return;
  }
  for (const device of deviceList) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'device-item';
    button.dataset.serial = device.serial;
    button.disabled = !device.selectable;
    const idx = paneIndex(device.serial);
    const name = document.createElement('span');
    name.textContent = idx
      ? `手机${idx}${device.model ? ` · ${device.model}` : ''}`
      : deviceLabel(device);
    button.append(name);
    const state = deviceStateText(device);
    if (state) {
      const detail = document.createElement('small');
      detail.textContent = state;
      button.append(detail);
    }
    // The picker now chooses the control focus (nav bar + chat), not the display.
    button.addEventListener('click', () => setFocus(device.serial));
    item.append(button);
    deviceListEl.append(item);
  }
}

function openDevicePicker() {
  if (chatRunning) {
    setStatus('device.busy');
    return;
  }
  renderDevicePicker();
  deviceOverlay.hidden = false;
}

function closeDevicePicker() {
  deviceOverlay.hidden = true;
}

function rememberedDevice() {
  try {
    const value = localStorage.getItem(REMEMBERED_DEVICE_KEY);
    return typeof value === 'string' && value ? value : null;
  } catch {
    return null;
  }
}

// One pending stream start at a time. A second click or a settings apply
// within the 250ms stop window must not leave two starts (the engine refuses
// a second stream on the same container).
function scheduleStart(delayMs = 250) {
  clearTimeout(startTimer);
  const serial = DEVICE_ID;
  // stopCurrentStream() has already advanced generation before this runs.
  // Capture it as-is: the guard compares against the still-current value,
  // then startStream() bumps it when it actually starts.
  const gen = generation;
  const timer = setTimeout(() => {
    if (startTimer !== timer) return;
    startTimer = undefined;
    if (canStartStream({ serial, gen, currentSerial: DEVICE_ID, currentGen: generation })) {
      startStream();
    }
  }, delayMs);
  startTimer = timer;
}

function stopCurrentStream() {
  clearTimeout(startTimer);
  startTimer = undefined;
  clearTimeout(reconnectTimer);
  generation += 1;
  try {
    window.phoneLinkHandle?.stop();
  } catch {
    // The session may already be gone; the next stream is what matters.
  }
  window.phoneLinkHandle = null;
}

function switchDevice(serial) {
  if (serial === DEVICE_ID && window.phoneLinkHandle) return;
  stopCurrentStream();
  DEVICE_ID = serial || null;
  window.__PHONE_SERIAL = DEVICE_ID;
  attempts = 0;
  renderDeviceButton();
  renderDevicePicker();
  if (!deviceList.length) {
    // /health fallback for an older bridge: no picker data, trust the serial.
    if (DEVICE_ID) {
      try { localStorage.setItem(REMEMBERED_DEVICE_KEY, DEVICE_ID); } catch {}
      setStatus('status.connectPhone');
      scheduleStart();
    }
    return;
  }
  if (!DEVICE_ID) {
    setStatus(deviceList.length > 1 ? 'device.multiple' : 'device.none', { count: deviceList.length });
    return;
  }
  try { localStorage.setItem(REMEMBERED_DEVICE_KEY, DEVICE_ID); } catch {}
  if (!isUsableContext(location.protocol, location.hostname) || !window.WsScrcpy) {
    setStatus('status.engineDown');
    return;
  }
  setStatus('status.connectPhone');
  // The engine releases its "active stream" flag asynchronously on stop.
  scheduleStart();
}

async function selectDevice(serial) {
  if (chatRunning) {
    closeDevicePicker();
    setStatus('device.busy');
    return;
  }
  switching = true;
  renderDevicePicker();
  try {
    const res = await fetch(DEVICE_SELECT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serial }),
    });
    if (!res.ok) {
      setStatus('device.selectFailed');
      await refreshDevices();
      return;
    }
    const info = await res.json().catch(() => ({}));
    closeDevicePicker();
    switchDevice(info.selected);
  } catch (err) {
    setStatus('status.bridgeDown', { error: messageOf(err) });
  } finally {
    switching = false;
    renderDevicePicker();
  }
}

async function refreshDevices() {
  let payload;
  try {
    const res = await fetch(DEVICES_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    payload = await res.json();
  } catch {
    // Older bridges only have /health. Keep the page usable in that case.
    try {
      const res = await fetch(`${BRIDGE_BASE}/health`);
      if (!res.ok) return;
      const health = await res.json();
      if (typeof health.serial === 'string' && health.serial) switchDevice(health.serial);
    } catch {
      // Bridge not up yet; the next poll will try again.
    }
    return;
  }
  deviceList = Array.isArray(payload.devices) ? payload.devices : [];
  const selected = typeof payload.selected === 'string' && payload.selected ? payload.selected : null;
  deviceSelectionRequired = !selected;

  // Restore the browser's last choice once that phone actually appears.
  // An empty first poll must not consume the attempt: adb may still be
  // downloading, or the phone may be plugged in a second later.
  const restore = restoreSerial({
    remembered: rememberedDevice(),
    devices: deviceList,
    selected,
    attempted: restoreAttempted,
  });
  if (restore) {
    restoreAttempted = restore;
    selectDevice(restore);
    return;
  }

  renderDeviceButton();
  renderDevicePicker();
  if (selected && selected !== DEVICE_ID) {
    switchDevice(selected);
  } else if (!selected && DEVICE_ID) {
    // The chosen phone was unplugged. switchDevice(null) stops the old stream
    // so keys can no longer reach a device that is no longer selected.
    switchDevice(null);
  } else if (!DEVICE_ID) {
    setStatus(deviceList.length > 1 ? 'device.multiple' : 'device.none', { count: deviceList.length });
  }
}

// The toolbox is created by the engine once the player attaches, so it can
// appear after our first paint — and again after a stream restart. Label every
// copy as soon as it shows up, for as long as the page lives.
// The engine only shrinks canvas layers via max-width/max-height; on a large
// window the picture stays at its negotiated resolution and leaves black
// borders. Size both stacked layers to the available cell, preserving aspect
// so pointer/touch mapping still matches the visible image.
function fitStreamCanvas(info, containerEl = streamEl) {
  const root = containerEl || streamEl;
  const canvas = root.querySelector('canvas.video-layer');
  const touch = root.querySelector('canvas.touch-layer');
  const video = root.querySelector('.video');
  if (!canvas || !video) return;
  let width = canvas.width;
  let height = canvas.height;
  // onConnect fires before the first config frame sets the canvas resolution.
  // Prefer metadata so the portrait/landscape aspect is right from frame one.
  const match = typeof info?.resolution === 'string'
    && /^(\d+)\s*x\s*(\d+)$/.exec(info.resolution);
  if (match) {
    width = Number(match[1]);
    height = Number(match[2]);
  } else if (Number.isFinite(info?.width) && Number.isFinite(info?.height)
    && info.width > 0 && info.height > 0) {
    width = info.width;
    height = info.height;
  } else if (width === 300 && height === 150) {
    // Engine placeholder, not a real video size. A MutationObserver below
    // refits when the config frame replaces it with the real dimensions.
    return;
  }
  const rect = video.getBoundingClientRect();
  const fitted = fitCanvasSize({
    width,
    height,
    availableWidth: rect.width,
    availableHeight: rect.height - 4, // two 2px breathing margins
  });
  if (!fitted) return;
  for (const layer of [canvas, touch].filter(Boolean)) {
    layer.style.width = `${fitted.width}px`;
    layer.style.height = `${fitted.height}px`;
  }
  // The flowing-light overlay follows the picture exactly. It is a separate
  // pointer-events:none layer, so the animated glow never sits on the canvas
  // or the touch layer and cannot interfere with input.
  let glow = video.querySelector(':scope > .video-glow');
  if (!glow) {
    glow = document.createElement('div');
    glow.className = 'video-glow';
    video.append(glow);
  }
  glow.style.width = `${fitted.width}px`;
  glow.style.height = `${fitted.height}px`;
}

// The engine swaps in a fresh canvas and sets width/height when the codec
// config arrives. Refit whenever those attributes change so the early
// onConnect fit is corrected without waiting for a window event.
new MutationObserver(() => fitStreamCanvas()).observe(streamEl, {
  attributes: true,
  attributeFilter: ['width', 'height'],
  subtree: true,
});

function labelToolbox() {
  const list = streamEl.querySelector('.control-buttons-list');
  if (!list) return;
  for (const el of list.querySelectorAll('.control-button')) {
    if (isAppToolbarButton(el)) continue;
    // The engine's title is translated in place, so remember its original
    // English value before looking up our label key.
    const title = el.dataset.sourceTitle ?? el.getAttribute('title');
    const labelKey = TOOLBOX_LABELS.get(title);
    if (labelKey) el.setAttribute('data-label', t(labelKey));
  }
  swapStatsAndDpad(list);
  addSyncButton(list);
  addSettingsButton(list);
  addWirelessButton(list);
  // After wireless: the pair sits below the WIFI button.
  addFullscreenButtons(list);
}

// The engine emits the stats toggle before the touch/D-pad toggle. Put touch
// first, moving each label together with its hidden checkbox. Mark the list so
// the MutationObserver does not repeat (or fight with) this rearrangement.
function swapStatsAndDpad(list) {
  if (list.dataset.swapped === '1') return;
  const find = (key) => [...list.querySelectorAll('label.control-button')].find((el) => {
    const title = el.dataset.sourceTitle ?? el.getAttribute('title');
    return TOOLBOX_LABELS.get(title) === key;
  });
  const statsLabel = find('tool.stats');
  const dpadLabel = find('tool.dpad');
  if (!statsLabel || !dpadLabel) return;
  const statsInput = statsLabel.previousElementSibling;
  const dpadInput = dpadLabel.previousElementSibling;
  if (!statsInput || statsInput.tagName !== 'INPUT' || !dpadInput || dpadInput.tagName !== 'INPUT') return;

  list.insertBefore(dpadLabel, statsInput);
  list.insertBefore(dpadInput, dpadLabel);
  list.dataset.swapped = '1';
}

function isAppToolbarButton(el) {
  return el.classList.contains('settings-button') || el.classList.contains('wireless-button');
}

// The engine also puts English text in tooltips, the lock notice and the
// clipboard prompt. Translate those in place, keeping the original source so
// a later language switch can restore it. Only childList mutations are
// observed, so writing a text node here cannot retrigger the observer.
const engineTextSources = new WeakMap();
const engineAttrSources = new WeakMap();

function localizeEngineDom() {
  for (const el of streamEl.querySelectorAll('[title], [aria-label]')) {
    if (isAppToolbarButton(el)) continue;
    let sources = engineAttrSources.get(el);
    if (!sources) {
      sources = new Map();
      engineAttrSources.set(el, sources);
    }
    for (const attr of ['title', 'aria-label']) {
      const value = el.getAttribute(attr);
      if (!value) continue;
      if (!sources.has(attr)) {
        if (!ENGINE_TEXT_KEYS[value]) continue;
        sources.set(attr, value);
        if (attr === 'title') el.dataset.sourceTitle = value;
      }
      const key = ENGINE_TEXT_KEYS[sources.get(attr)];
      if (key) el.setAttribute(attr, t(key));
    }
  }

  const walker = document.createTreeWalker(streamEl, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    let source = engineTextSources.get(node);
    if (source === undefined) {
      const value = node.nodeValue.trim();
      if (!ENGINE_TEXT_KEYS[value]) continue;
      source = value;
      engineTextSources.set(node, source);
    }
    const key = ENGINE_TEXT_KEYS[source];
    if (key) node.nodeValue = node.nodeValue.replace(source, t(key));
  }

  localizeStatsCanvas();
}

// Quality stats are painted with fillText on the touch canvas, not in the DOM.
// Wrap that canvas's context so the engine keeps drawing its numbers but the
// labels come out in the active language. The closure reads `lang` at draw
// time, so a language switch needs no re-patching.
const patchedStatsCanvases = new WeakSet();
let statsFontScale = 1;
let statsFontColor = '';

// The engine sets ctx.font/fillStyle before drawing each stats line. Wrap the
// drawing calls so our size/color win for those lines only; the engine's own
// values are restored immediately afterwards.
function withStatsFont(ctx, draw) {
  const font = ctx.font;
  if (statsFontScale !== 1) {
    const match = /(\d+(?:\.\d+)?)px/.exec(font);
    if (match) {
      const size = (Number(match[1]) * statsFontScale).toFixed(1);
      ctx.font = font.replace(match[0], `${size}px`);
    }
  }
  try {
    return draw();
  } finally {
    ctx.font = font;
  }
}

function localizeStatsCanvas() {
  const canvas = streamEl.querySelector('canvas.touch-layer');
  if (!canvas || patchedStatsCanvases.has(canvas)) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const originalFillText = ctx.fillText.bind(ctx);
  const originalMeasureText = ctx.measureText.bind(ctx);
  ctx.measureText = (text) => withStatsFont(ctx, () => originalMeasureText(translateStatLine(text, lang)));
  ctx.fillText = (text, x, y, ...rest) => {
    const color = ctx.fillStyle;
    if (statsFontColor) ctx.fillStyle = statsFontColor;
    try {
      return withStatsFont(ctx, () => originalFillText(translateStatLine(text, lang), x, y, ...rest));
    } finally {
      ctx.fillStyle = color;
    }
  };
  patchedStatsCanvases.add(canvas);
}

// The engine owns the rail, so our entry is injected into its DOM. It is a
// plain toolbox button (same class/label rules), just with our own handler.
const SYNC_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">' +
  '<path d="M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.97-.7 2.8l1.46 1.46C19.54 15.03 20 13.57 20 12c0-4.42-3.58-8-8-8zm0 14c-3.31 0-6-2.69-6-6 0-1.01.25-1.97.7-2.8L5.24 7.74C4.46 8.97 4 10.43 4 12c0 4.42 3.58 8 8 8v3l4-4-4-4v3z"/>' +
  '</svg>';

// Sync-all toggle at the very top of the tool rail.
function addSyncButton(list) {
  let button = list.querySelector('.sync-button');
  if (!button) {
    button = document.createElement('button');
    button.type = 'button';
    button.className = 'control-button sync-button';
    button.innerHTML = SYNC_SVG;
    button.addEventListener('click', () => setSyncAll(!syncAllEnabled()));
    list.prepend(button);
  }
  const on = syncAllEnabled();
  button.title = t('sync.title');
  button.dataset.label = t('sync.label');
  button.setAttribute('aria-label', t('sync.title'));
  button.setAttribute('aria-pressed', on ? 'true' : 'false');
  button.classList.toggle('sync-on', on);
}

// The window/browser fullscreen toggles belong in the rail (now on the left),
// right below the wireless button. They keep their ids and listeners.
function addFullscreenButtons(list) {
  const wireless = list.querySelector('.wireless-button');
  let anchor = wireless;
  for (const id of ['fullscreen-toggle', 'browser-fullscreen-toggle']) {
    const button = document.getElementById(id);
    if (!button) continue;
    button.classList.add('rail-fullscreen');
    if (!list.contains(button)) list.insertBefore(button, anchor ? anchor.nextSibling : list.firstChild);
    button.hidden = false;
    anchor = button;
  }
}

function addSettingsButton(list) {
  let button = list.querySelector('.settings-button');
  if (!button) {
    button = document.createElement('button');
    button.type = 'button';
    button.className = 'control-button settings-button';
    button.innerHTML = GEAR_SVG;
    button.addEventListener('click', openSettings);
    list.appendChild(button);
  }
  button.title = t('settings.title');
  button.dataset.label = t('tool.settings');
  button.setAttribute('aria-label', t('settings.title'));
}

function addWirelessButton(list) {
  let button = list.querySelector('.wireless-button');
  if (!button) {
    button = document.createElement('button');
    button.type = 'button';
    button.className = 'control-button wireless-button';
    button.innerHTML = WIRELESS_SVG;
    button.addEventListener('click', openWireless);
    list.appendChild(button);
  }
  button.title = t('wireless.title');
  button.dataset.label = t('tool.wireless');
  button.setAttribute('aria-label', t('wireless.title'));
}

// Wireless pairing owns a separate modal and browser-only form persistence.
// The code is intentionally retained across reloads at the user's request;
// the warning and clear control make that tradeoff explicit.
const wirelessOverlay = document.getElementById('wireless-overlay');
const wirelessPanel = wirelessOverlay.querySelector('.wireless-panel');
const wirelessForm = document.getElementById('wireless-form');
const wirelessFields = {
  pairHost: document.getElementById('wireless-pair-host'),
  pairPort: document.getElementById('wireless-pair-port'),
  pairCode: document.getElementById('wireless-pair-code'),
  connectHost: document.getElementById('wireless-connect-host'),
  connectPort: document.getElementById('wireless-connect-port'),
};
const wirelessStatusEl = document.getElementById('wireless-status');
const wirelessMethodBadge = document.getElementById('wireless-method-badge');
const wirelessFeedbackEl = document.getElementById('wireless-feedback');
const wirelessStorageEl = document.getElementById('wireless-storage');
const wirelessWarning = document.getElementById('wireless-warning');
const wirelessSubmit = document.getElementById('wireless-submit');
const wirelessAuto = document.getElementById('wireless-auto');
const wirelessUsb = document.getElementById('wireless-usb');
const wirelessClear = document.getElementById('wireless-clear');
const wirelessMode = document.getElementById('wireless-mode');
const wirelessPairSection = document.getElementById('wireless-pair-section');
const wirelessLegacySection = document.getElementById('wireless-legacy-section');
const wirelessLegacyWarning = document.getElementById('wireless-legacy-warning');
const wirelessLegacyHost = document.getElementById('wireless-legacy-host');
const wirelessLegacyPort = document.getElementById('wireless-legacy-port');
const wirelessLegacyAuto = document.getElementById('wireless-legacy-auto');
const wirelessLegacyConnect = document.getElementById('wireless-legacy-connect');
let wirelessTrigger = null;
let wirelessBusy = false;
let wirelessAutoBusy = false;
let wirelessLegacyBusy = '';
let wirelessRefreshTimer = null;
let wirelessState = { mode: 'unknown', serial: '—', online: false, usbOnline: false, method: 'pair' };
// The selector is a user preference from localStorage; the backend method is
// the truth about the active connection. Adopt a legacy backend method once
// per modal opening (that is the safety-critical direction) but never discard
// a user's own mode choice just because the backend is still on pair.
let wirelessLegacyReconciled = false;
let wirelessStorageSaved = false;
let wirelessFeedbackKey = '';
let wirelessFeedbackVars = {};
let wirelessFeedbackIsError = false;
let wirelessFeedbackIsWarning = false;
let wirelessStorageKey = '';
const wirelessRequests = createWirelessRequestGuard();

function fillWirelessForm(values = DEFAULT_WIRELESS_PAIRING) {
  for (const field of WIRELESS_PAIRING_FIELDS) {
    wirelessFields[field].value = values[field] ?? '';
  }
}

function readWirelessForm() {
  const values = {};
  for (const field of WIRELESS_PAIRING_FIELDS) {
    values[field] = wirelessFields[field].value;
  }
  return values;
}

function saveWirelessFormFromDom() {
  const result = saveWirelessPairing(() => localStorage, readWirelessForm());
  wirelessStorageSaved = result.saved;
  renderWirelessPlaintextWarning();
  if (!result.saved) {
    setWirelessStorageFeedback('wireless.error.save');
  } else {
    setWirelessStorageFeedback('');
  }
  return result;
}

function currentWirelessMethod() {
  return wirelessMode.value === 'legacy' ? 'legacy' : 'pair';
}

// The unencrypted/no-auth warning and its status badge follow the ACTIVE
// backend method, not just the selector. A user can browse the pair form while
// a legacy connection is still live, so tying these cues to the selector alone
// would hide a real security warning.
function renderWirelessLegacyWarning() {
  const activeLegacy = wirelessState.method === 'legacy' || currentWirelessMethod() === 'legacy';
  wirelessLegacyWarning.hidden = !activeLegacy;
  wirelessMethodBadge.hidden = wirelessState.method !== 'legacy';
  wirelessMethodBadge.textContent = t('wireless.activeMethod.legacy');
}

// The pairing code is only stored for pair mode. Keep the plaintext-storage
// warning out of legacy mode so it does not describe a credential that is not
// in use, but restore it as soon as pair mode becomes active again.
function renderWirelessPlaintextWarning() {
  wirelessWarning.hidden = !wirelessStorageSaved || wirelessState.method === 'legacy';
}

function renderWirelessMode() {
  const legacy = currentWirelessMethod() === 'legacy';
  wirelessPairSection.hidden = legacy;
  wirelessLegacySection.hidden = !legacy;
  renderWirelessLegacyWarning();
  renderWirelessPlaintextWarning();
  // `hidden` alone does not remove a control from constraint validation: a
  // fresh pair-mode submit would be blocked by the hidden legacy `required`
  // inputs. Disable the inactive form's inputs as well.
  for (const field of Object.values(wirelessFields)) field.disabled = legacy;
  wirelessLegacyHost.disabled = !legacy;
  wirelessLegacyPort.disabled = !legacy;
  renderWirelessLegacyButtons();
}

function saveWirelessModeFromDom() {
  const result = saveWirelessMode(() => localStorage, {
    method: currentWirelessMethod(),
    legacyHost: wirelessLegacyHost.value,
    legacyPort: wirelessLegacyPort.value,
  });
  if (!result.saved) setWirelessStorageFeedback('wireless.error.save');
  return result;
}

function renderWirelessLegacyButtons() {
  wirelessLegacyAuto.disabled = wirelessBusy || Boolean(wirelessLegacyBusy) || wirelessState.usbOnline !== true;
  wirelessLegacyAuto.textContent = t(wirelessLegacyBusy === 'auto' ? 'wireless.legacyAuto.loading' : 'wireless.legacyAuto');
  wirelessLegacyAuto.classList.toggle('is-loading', wirelessLegacyBusy === 'auto');
  wirelessLegacyAuto.setAttribute('aria-busy', String(wirelessLegacyBusy === 'auto'));
  wirelessLegacyConnect.disabled = wirelessBusy;
}

function setWirelessFeedback(key, vars = {}, isError = false, isWarning = false) {
  wirelessFeedbackKey = key;
  wirelessFeedbackVars = vars;
  wirelessFeedbackIsError = isError;
  wirelessFeedbackIsWarning = isWarning;
  renderWirelessFeedback();
}

function renderWirelessFeedback() {
  wirelessFeedbackEl.textContent = wirelessFeedbackKey
    ? t(wirelessFeedbackKey, wirelessFeedbackVars)
    : '';
  wirelessFeedbackEl.classList.toggle('is-error', wirelessFeedbackIsError);
  wirelessFeedbackEl.classList.toggle('is-warning', wirelessFeedbackIsWarning);
  wirelessFeedbackEl.classList.toggle('is-success', Boolean(wirelessFeedbackKey && !wirelessFeedbackIsError && !wirelessFeedbackIsWarning));
}

function setWirelessStorageFeedback(key) {
  wirelessStorageKey = key;
  renderWirelessStorage();
}

function renderWirelessStorage() {
  wirelessStorageEl.textContent = wirelessStorageKey ? t(wirelessStorageKey) : '';
  wirelessStorageEl.hidden = !wirelessStorageKey;
}

function renderWirelessStatus() {
  const mode = ['usb', 'wifi'].includes(wirelessState.mode) ? wirelessState.mode : 'unknown';
  wirelessStatusEl.textContent = t('wireless.current', {
    mode: t(`wireless.mode.${mode}`),
    address: wirelessState.serial || '—',
    online: t(wirelessState.online ? 'wireless.online.online' : 'wireless.online.offline'),
  });
  wirelessStatusEl.dataset.mode = mode;
  wirelessStatusEl.dataset.online = String(wirelessState.online);
  wirelessStatusEl.dataset.method = wirelessState.method;
}

function renderWirelessAutoButton() {
  wirelessAuto.disabled = wirelessBusy || wirelessAutoBusy || wirelessState.usbOnline !== true;
  wirelessAuto.textContent = t(wirelessAutoBusy ? 'wireless.auto.loading' : 'wireless.auto');
  wirelessAuto.classList.toggle('is-loading', wirelessAutoBusy);
  wirelessAuto.setAttribute('aria-busy', String(wirelessAutoBusy));
  renderWirelessLegacyButtons();
}

function applyWirelessStatus(payload) {
  if (!payload || typeof payload !== 'object'
      || !['usb', 'wifi'].includes(payload.mode)
      || typeof payload.serial !== 'string'
      || typeof payload.online !== 'boolean') {
    return false;
  }
  // A status response without a method (older bridge) must not invent one or
  // clobber a legacy state we already learned from an earlier response.
  const validMethod = payload.method === 'legacy' || payload.method === 'pair';
  const method = validMethod ? payload.method : wirelessState.method;
  wirelessState = {
    mode: payload.mode,
    serial: payload.serial,
    online: payload.online,
    usbOnline: payload.usbOnline === true,
    method,
  };
  if (method === 'legacy' && !wirelessLegacyReconciled) {
    wirelessLegacyReconciled = true;
    if (wirelessMode.value !== 'legacy') {
      wirelessMode.value = 'legacy';
      saveWirelessModeFromDom();
    }
    renderWirelessMode();
  }
  renderWirelessStatus();
  renderWirelessAutoButton();
  renderWirelessLegacyWarning();
  renderWirelessPlaintextWarning();
  return true;
}

function setWirelessBusy(busy) {
  wirelessBusy = busy;
  wirelessMode.disabled = busy;
  wirelessSubmit.disabled = busy;
  wirelessUsb.disabled = busy;
  wirelessClear.disabled = busy;
  wirelessPanel.setAttribute('aria-busy', String(busy));
  renderWirelessAutoButton();
}

function wirelessRequestError(res, payload) {
  return {
    status: res.status,
    error: typeof payload?.error === 'string' ? payload.error : (res.statusText || ''),
  };
}

async function refreshWirelessStatus() {
  const result = await wirelessRequests.refresh(async () => {
    const res = await fetch(WIRELESS_STATUS_URL);
    const payload = await res.json().catch(() => ({}));
    return { res, payload };
  });
  if (result.stale) return;
  if (result.error) {
    setWirelessFeedback('wireless.error.network', { error: messageOf(result.error) }, true);
    return;
  }
  const { res, payload } = result.value;
  if (!res.ok) {
    setWirelessFeedback('wireless.error.request', wirelessRequestError(res, payload), true);
    return;
  }
  if (!applyWirelessStatus(payload)) {
    setWirelessFeedback('wireless.error.invalidResponse', {}, true);
  }
}

async function autoFetchWireless() {
  if (wirelessBusy || wirelessAutoBusy || wirelessState.usbOnline !== true) return;
  wirelessAutoBusy = true;
  setWirelessBusy(true);
  setWirelessFeedback('wireless.auto.loading');
  try {
    // Discovery is read-only, but it uses the mutation lane so an up-to-8-second
    // mDNS poll cannot be invalidated by the modal's status refresh timer.
    const result = await wirelessRequests.mutate(async () => {
      const res = await fetch(WIRELESS_AUTO_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const payload = await res.json().catch(() => ({}));
      return { res, payload };
    });
    if (result.stale) return;
    if (result.error) {
      setWirelessFeedback('wireless.error.network', { error: messageOf(result.error) }, true);
      return;
    }
    const { res, payload } = result.value;
    if (res.status === 409) {
      wirelessState.usbOnline = false;
      renderWirelessAutoButton();
      setWirelessFeedback('wireless.error.usbOffline', {}, true);
      return;
    }
    if (!res.ok) {
      setWirelessFeedback('wireless.error.request', wirelessRequestError(res, payload), true);
      return;
    }
    const parsed = parseWirelessAutoResult(payload);
    if (!parsed) {
      setWirelessFeedback('wireless.error.invalidResponse', {}, true);
      return;
    }
    fillWirelessForm({ ...readWirelessForm(), ...parsed.updates });
    saveWirelessFormFromDom();
    if (!parsed.complete || parsed.warnings.length > 0) {
      const warningText = parsed.warnings
        .map((code) => t(wirelessAutoWarningKey(code)))
        .join(' ');
      const warnings = warningText ? ` ${warningText}` : '';
      setWirelessFeedback('wireless.auto.partial', { warnings }, false, true);
    } else {
      setWirelessFeedback('wireless.auto.fetched');
    }
    wirelessFields.pairCode.focus();
  } finally {
    wirelessAutoBusy = false;
    setWirelessBusy(false);
  }
}

function trapWirelessFocus(event) {
  if (event.key !== 'Tab' || wirelessOverlay.hidden) return;
  const focusable = [...wirelessPanel.querySelectorAll(
    'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
  )].filter((el) => el.getClientRects().length > 0);
  if (focusable.length === 0) {
    event.preventDefault();
    wirelessPanel.focus();
    return;
  }
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!wirelessPanel.contains(document.activeElement)) {
    event.preventDefault();
    first.focus();
  } else if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function openWireless() {
  if (!wirelessOverlay.hidden) return;
  wirelessTrigger = document.activeElement;
  fillWirelessForm(loadWirelessPairing(() => localStorage));
  const savedMode = loadWirelessMode(() => localStorage);
  wirelessMode.value = savedMode.method;
  wirelessLegacyHost.value = savedMode.legacyHost;
  wirelessLegacyPort.value = savedMode.legacyPort;
  saveWirelessFormFromDom();
  setWirelessFeedback('');
  wirelessOverlay.hidden = false;
  document.body.classList.add('wireless-open');
  wirelessLegacyReconciled = false;
  renderWirelessMode();
  if (currentWirelessMethod() === 'legacy') wirelessLegacyHost.focus();
  else wirelessFields.pairHost.focus();
  refreshWirelessStatus();
  wirelessRefreshTimer = setInterval(refreshWirelessStatus, SCREEN_STATE_POLL_MS);
}

function closeWireless() {
  wirelessOverlay.hidden = true;
  document.body.classList.remove('wireless-open');
  if (wirelessRefreshTimer !== null) {
    clearInterval(wirelessRefreshTimer);
    wirelessRefreshTimer = null;
  }
  if (wirelessTrigger instanceof HTMLElement && wirelessTrigger.isConnected) wirelessTrigger.focus();
}

function activateDevice(serial) {
  if (typeof serial !== 'string' || !serial) return false;
  DEVICE_ID = serial;
  window.__PHONE_SERIAL = serial;
  return true;
}

let healthPollInFlight = false;

// The bridge owns the active serial. Polling it lets a stream error recover
// after the backend's USB supervision adopts a replacement phone; without
// this, DEVICE_ID stayed pinned to the unplugged phone forever.
async function refreshBridgeHealth({ restartOnChange = true } = {}) {
  if (healthPollInFlight) return;
  healthPollInFlight = true;
  try {
    const res = await fetch(`${BRIDGE_BASE}/health`);
    if (!res.ok) return;
    const info = await res.json();
    if (deviceSelectionRequired && wirelessState.mode === 'usb') return;
    if (typeof info.serial !== 'string' || !info.serial || info.serial === DEVICE_ID) return;
    activateDevice(info.serial);
    const streamMatches = window.phoneLinkHandle?.deviceId === info.serial;
    if (restartOnChange && info.online === true && !streamMatches) {
      setStatus('status.connectPhone');
      restartStream('status.connectPhone');
    }
  } catch {
    // Bridge unavailable: keep the current stream and its last status.
  } finally {
    healthPollInFlight = false;
  }
}

async function pairWireless() {
  if (wirelessBusy) return;
  const values = readWirelessForm();
  saveWirelessFormFromDom();
  const body = {
    pairHost: values.pairHost.trim(),
    pairPort: Number(values.pairPort),
    pairCode: values.pairCode.trim(),
    connectHost: values.connectHost.trim(),
    connectPort: Number(values.connectPort),
  };
  setWirelessBusy(true);
  setWirelessFeedback('wireless.pairing');
  try {
    const result = await wirelessRequests.mutate(async () => {
      const res = await fetch(WIRELESS_PAIR_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = await res.json().catch(() => ({}));
      return { res, payload };
    });
    if (result.stale) return;
    if (result.error) {
      setWirelessFeedback('wireless.error.network', { error: messageOf(result.error) }, true);
      return;
    }
    const { res, payload } = result.value;
    if (!res.ok) {
      setWirelessFeedback('wireless.error.request', wirelessRequestError(res, payload), true);
      return;
    }
    if (!applyWirelessStatus(payload)) {
      setWirelessFeedback('wireless.error.invalidResponse', {}, true);
      return;
    }
    if (!isWirelessPairingSuccess(payload)) {
      setWirelessFeedback('wireless.error.offline', {}, true);
      return;
    }
    if (!activateDevice(payload.serial)) {
      setWirelessFeedback('wireless.error.invalidResponse', {}, true);
      return;
    }
    setWirelessFeedback('wireless.connected');
    restartStream('status.applying');
  } finally {
    setWirelessBusy(false);
  }
}

async function connectLegacyWireless(enableTcpip) {
  if (wirelessBusy || currentWirelessMethod() !== 'legacy') return;
  saveWirelessFormFromDom();
  saveWirelessModeFromDom();
  let host = wirelessLegacyHost.value.trim();
  let port = Number(wirelessLegacyPort.value);
  // The backend only runs `adb tcpip` when the user explicitly asks for it and
  // USB is online. Manual connect never touches the phone's adbd.
  if (enableTcpip && wirelessState.usbOnline !== true) {
    wirelessState.usbOnline = false;
    renderWirelessLegacyButtons();
    setWirelessFeedback('wireless.error.legacyUsbOffline', {}, true);
    return;
  }
  wirelessLegacyBusy = enableTcpip ? 'auto' : 'connect';
  setWirelessBusy(true);
  setWirelessFeedback(enableTcpip ? 'wireless.legacyAuto.loading' : 'wireless.legacy.connecting');
  try {
    if (enableTcpip) {
      // Auto mode really reads the phone IP over USB first; reuse the existing
      // read-only discovery endpoint instead of connecting to a stale host.
      const autoResult = await wirelessRequests.mutate(async () => {
        const res = await fetch(WIRELESS_AUTO_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        const payload = await res.json().catch(() => ({}));
        return { res, payload };
      });
      if (autoResult.stale) return;
      if (autoResult.error) {
        setWirelessFeedback('wireless.error.network', { error: messageOf(autoResult.error) }, true);
        return;
      }
      const { res: autoRes, payload: autoPayload } = autoResult.value;
      if (autoRes.status === 409) {
        wirelessState.usbOnline = false;
        renderWirelessLegacyButtons();
        setWirelessFeedback('wireless.error.usbOffline', {}, true);
        return;
      }
      if (!autoRes.ok) {
        setWirelessFeedback('wireless.error.request', wirelessRequestError(autoRes, autoPayload), true);
        return;
      }
      const parsed = parseWirelessAutoResult(autoPayload);
      if (!parsed) {
        setWirelessFeedback('wireless.error.invalidResponse', {}, true);
        return;
      }
      const fetchedHost = parsed.updates.connectHost || parsed.updates.pairHost;
      if (!fetchedHost) {
        setWirelessFeedback('wireless.error.legacyAutoNoIp', {}, true);
        return;
      }
      host = fetchedHost;
      if (parsed.updates.connectPort) port = Number(parsed.updates.connectPort);
      wirelessLegacyHost.value = host;
      wirelessLegacyPort.value = String(port);
      saveWirelessModeFromDom();
    }
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      setWirelessFeedback('wireless.error.invalidResponse', {}, true);
      return;
    }
    // enableTcpip is a real boolean from the two call sites; the bridge rejects
    // the string "true" with 400, so never stringify it here.
    const body = { host, port, enableTcpip };
    const result = await wirelessRequests.mutate(async () => {
      const res = await fetch(WIRELESS_LEGACY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = await res.json().catch(() => ({}));
      return { res, payload };
    });
    if (result.stale) return;
    if (result.error) {
      setWirelessFeedback('wireless.error.network', { error: messageOf(result.error) }, true);
      return;
    }
    const { res, payload } = result.value;
    if (res.status === 409 && enableTcpip) {
      wirelessState.usbOnline = false;
      renderWirelessLegacyButtons();
      setWirelessFeedback('wireless.error.legacyUsbOffline', {}, true);
      return;
    }
    if (!res.ok) {
      setWirelessFeedback('wireless.error.request', wirelessRequestError(res, payload), true);
      return;
    }
    if (!applyWirelessStatus(payload)) {
      setWirelessFeedback('wireless.error.invalidResponse', {}, true);
      return;
    }
    if (!isLegacyConnectSuccess(payload)) {
      setWirelessFeedback('wireless.error.offline', {}, true);
      return;
    }
    if (!activateDevice(payload.serial)) {
      setWirelessFeedback('wireless.error.invalidResponse', {}, true);
      return;
    }
    setWirelessFeedback('wireless.legacy.connected');
    restartStream('status.applying');
  } finally {
    wirelessLegacyBusy = '';
    setWirelessBusy(false);
  }
}

async function switchToUsb() {
  if (wirelessBusy) return;
  setWirelessBusy(true);
  setWirelessFeedback('wireless.switchingUsb');
  try {
    const result = await wirelessRequests.mutate(async () => {
      const res = await fetch(WIRELESS_USB_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const payload = await res.json().catch(() => ({}));
      return { res, payload };
    });
    if (result.stale) return;
    if (result.error) {
      setWirelessFeedback('wireless.error.network', { error: messageOf(result.error) }, true);
      return;
    }
    const { res, payload } = result.value;
    if (!res.ok) {
      setWirelessFeedback('wireless.error.request', wirelessRequestError(res, payload), true);
      return;
    }
    if (!applyWirelessStatus(payload)) {
      setWirelessFeedback('wireless.error.invalidResponse', {}, true);
      return;
    }
    // The backend now scans USB devices as part of the switch. Only a real
    // scan result may start a stream; a stale configured serial would leave
    // the page waiting on a phone that is not connected.
    if (typeof payload.selected === 'string' && payload.selected) {
      if (!activateDevice(payload.selected)) {
        setWirelessFeedback('wireless.error.invalidResponse', {}, true);
        return;
      }
      setWirelessFeedback('wireless.usbConnected');
      restartStream('status.applying');
      return;
    }
    const count = Array.isArray(payload.devices) ? payload.devices.length : 0;
    setWirelessFeedback(count ? 'device.multiple' : 'device.none', { count });
    await refreshDevices();
    openDevicePicker();
  } finally {
    setWirelessBusy(false);
  }
}

wirelessForm.addEventListener('input', saveWirelessFormFromDom);
wirelessForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (currentWirelessMethod() === 'legacy') connectLegacyWireless(false);
  else pairWireless();
});
wirelessUsb.addEventListener('click', switchToUsb);
wirelessAuto.addEventListener('click', autoFetchWireless);
wirelessMode.addEventListener('change', () => {
  saveWirelessModeFromDom();
  renderWirelessMode();
  setWirelessFeedback('');
  if (currentWirelessMethod() === 'legacy') wirelessLegacyHost.focus();
  else wirelessFields.pairHost.focus();
});
wirelessLegacyHost.addEventListener('input', saveWirelessModeFromDom);
wirelessLegacyPort.addEventListener('input', saveWirelessModeFromDom);
wirelessLegacyAuto.addEventListener('click', () => connectLegacyWireless(true));
wirelessLegacyConnect.addEventListener('click', () => connectLegacyWireless(false));
wirelessClear.addEventListener('click', () => {
  const result = clearWirelessPairingResult(() => localStorage);
  if (!result.cleared) {
    setWirelessFeedback(result.feedbackKey, {}, result.isError);
    return;
  }
  fillWirelessForm(DEFAULT_WIRELESS_PAIRING);
  wirelessMode.value = DEFAULT_WIRELESS_MODE.method;
  wirelessLegacyHost.value = DEFAULT_WIRELESS_MODE.legacyHost;
  wirelessLegacyPort.value = DEFAULT_WIRELESS_MODE.legacyPort;
  renderWirelessMode();
  wirelessStorageSaved = false;
  renderWirelessPlaintextWarning();
  setWirelessStorageFeedback('');
  setWirelessFeedback(result.feedbackKey, {}, result.isError);
  wirelessFields.pairHost.focus();
});
document.getElementById('wireless-close').addEventListener('click', closeWireless);
wirelessOverlay.addEventListener('keydown', trapWirelessFocus);
wirelessOverlay.addEventListener('click', (event) => {
  if (event.target === wirelessOverlay) closeWireless();
});
fillWirelessForm(loadWirelessPairing(() => localStorage));
const initialWirelessMode = loadWirelessMode(() => localStorage);
wirelessMode.value = initialWirelessMode.method;
wirelessLegacyHost.value = initialWirelessMode.legacyHost;
wirelessLegacyPort.value = initialWirelessMode.legacyPort;
renderWirelessMode();
renderWirelessAutoButton();

const toolboxObserver = new MutationObserver(() => {
  labelToolbox();
  localizeEngineDom();
});
toolboxObserver.observe(streamEl, { childList: true, subtree: true });

async function pollScreenState() {
  if (!DEVICE_ID) return;
  const requestedDevice = DEVICE_ID;
  try {
    // Same origin as the page (port 8000), so no CORS or bridge is involved.
    const res = await fetch(`/api/devices/screen-state?udid=${encodeURIComponent(requestedDevice)}`);
    if (!res.ok) return;
    if (requestedDevice !== DEVICE_ID) return;
    const nextState = await res.json();
    if (requestedDevice !== DEVICE_ID) return;
    screenState = nextState;
    const hint = lockHint(screenState, lang);
    if (hint !== lockMessage) {
      lockMessage = hint;
      renderStatus();
    }
  } catch {
    // Endpoint not reachable yet; keep the last known hint.
  }
}

// One timer for both 3s polls. Skipping work while the tab is hidden avoids
// waking adb (and the model gate) for a page nobody is looking at.
async function pollAll() {
  if (document.hidden) return;
  await Promise.all([pollScreenState(), refreshBridgeHealth()]);
}

pollScreenState();

function messageOf(value) {
  return value instanceof Error ? value.message : String(value ?? '');
}

async function sendKeyTo(serial, key) {
  const keyName = t(`key.${key}`);
  try {
    const res = await fetch(BRIDGE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, serial }),
    });
    if (res.status === 503) {
      setStatus('status.offline');
      return;
    }
    if (res.status === 409) {
      setStatus(deviceList.length > 1 ? 'device.multiple' : 'device.none', { count: deviceList.length });
      return;
    }
    if (!res.ok) {
      const detail = await res.json().catch(() => ({}));
      setStatus('status.keyFailed', {
        key: keyName,
        code: res.status,
        detail: detail.error ? ` — ${detail.error}` : '',
      });
      return;
    }
    setStatus('status.keySent', { key: keyName });
  } catch (err) {
    setStatus('status.bridgeDown', { error: messageOf(err) });
  }
}

// Sync on -> broadcast the key to every online phone; off -> focus phone only.
async function sendSystemKey(key) {
  if (syncAllEnabled()) {
    for (const serial of connectedSerials()) {
      await sendKeyTo(serial, key);
    }
    return;
  }
  await sendKeyTo(effectiveFocus(), key);
}

// Capture the FOCUS phone (or every phone while syncing) instead of letting the
// engine's built-in screenshot grab pane A only.
async function takeFocusScreenshot() {
  const targets = syncAllEnabled() ? connectedSerials() : [effectiveFocus()].filter(Boolean);
  if (!targets.length) {
    setStatus(deviceList.length > 1 ? 'device.multiple' : 'device.none', { count: deviceList.length });
    return;
  }
  for (const serial of targets) {
    try {
      const res = await fetch(`${BRIDGE_BASE}/api/screenshot`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ serial }),
      });
      if (res.status === 503) {
        setStatus('status.offline');
        return;
      }
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        setStatus('status.shotFailed', { code: res.status, detail: detail.error ? ` — ${detail.error}` : '' });
        return;
      }
      const blob = await res.blob();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `screenshot-${String(serial).slice(-4)}-${stamp}.png`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setStatus('status.shotSaved');
    } catch (err) {
      setStatus('status.bridgeDown', { error: messageOf(err) });
      return;
    }
  }
}

for (const button of document.querySelectorAll('[data-key]')) {
  button.addEventListener('click', () => sendSystemKey(button.dataset.key));
}

// The engine's built-in rail drives pane A's stream by default. Re-route its six
// system keys (fixed order: power, vol+, vol-, back, home, overview) and its
// screenshot button through the bridge so they follow the control focus
// instead of always hitting pane A.
const RAIL_SYSTEM_KEYS = ['power', 'volume_up', 'volume_down', 'back', 'home', 'overview'];
function railAction(event) {
  const list = event.target.closest?.('.control-buttons-list');
  if (!list) return null;
  const button = event.target.closest('button');
  if (!button || !list.contains(button)) return null;
  const label = button.getAttribute('data-label');
  const title = button.getAttribute('title');
  if (label === t('tool.shot') || title === 'Take screenshot' || title === '截屏') {
    return { type: 'shot' };
  }
  const engineButtons = [...list.querySelectorAll('button')].filter((b) =>
    !b.classList.contains('sync-button') && !b.classList.contains('rail-fullscreen'));
  const index = engineButtons.indexOf(button);
  const key = RAIL_SYSTEM_KEYS[index];
  return key ? { type: 'key', key } : null;
}
// The engine's rail buttons dispatch on their own (pointer/mouse/click).
// Swallow all three for the routed buttons so a press is dispatched exactly
// once -- through the bridge. Without this a press fires twice (e.g. power
// toggles sleep+wake = no-op).
for (const type of ['pointerdown', 'mousedown']) {
  document.addEventListener(type, (event) => {
    if (!railAction(event)) return;
    event.stopPropagation();
    event.preventDefault();
  }, true);
}
document.addEventListener('click', (event) => {
  const action = railAction(event);
  if (!action) return;
  event.stopPropagation();
  event.preventDefault();
  if (action.type === 'shot') takeFocusScreenshot();
  else sendSystemKey(action.key);
}, true);

// ---------------------------------------------------------------------------
// Chat. The configuration lives on the backend (/api/chat-config); this page
// only mirrors it. Chat is a separate entry point: every call here is guarded
// and reports into the chat panel only, so a broken chat can never take the
// stream, the toolbox or the key buttons down.
// ---------------------------------------------------------------------------
const CHAT_MAX_BUBBLES = 100;

const chatFab = document.getElementById('chat-fab');
const chatPanel = document.getElementById('chat-panel');
const chatMessagesEl = document.getElementById('chat-messages');
const chatFontDecrease = document.getElementById('chat-font-decrease');
const chatFontIncrease = document.getElementById('chat-font-increase');
const chatResizeHandle = document.getElementById('chat-resize');
const chatEmptyEl = document.getElementById('chat-empty');
const chatStatusEl = document.getElementById('chat-status');
const chatInput = document.getElementById('chat-input');
const chatSendButton = document.getElementById('chat-send');
const chatStopButton = document.getElementById('chat-stop');
const chatSaveStatusEl = document.getElementById('chat-settings-status');
const chatFormFields = {
  enabled: document.getElementById('set-chat-enabled'),
  baseUrl: document.getElementById('set-chat-base-url'),
  model: document.getElementById('set-chat-model'),
  apiKey: document.getElementById('set-chat-api-key'),
  screenshot: document.getElementById('set-chat-screenshot'),
  maxSteps: document.getElementById('set-chat-max-steps'),
};

// Last publicConfig from the backend ({enabled, baseUrl, model, maxSteps,
// screenshot, hasApiKey}); null until the first GET succeeds. History is
// display-only and lives until reload, per the design doc.
let chatConfig = null;
let chatRunning = false;
let chatStopped = false;
let activeStreamController = null;
let chatSaveStatus = { key: '', vars: {} };
let chatFontScale = readChatFontScale(localStorage);

function applyChatFontScale() {
  chatMessagesEl.style.setProperty('--chat-message-scale', String(chatFontScale));
  chatFontDecrease.disabled = chatFontScale <= CHAT_FONT_SCALE_MIN;
  chatFontIncrease.disabled = chatFontScale >= CHAT_FONT_SCALE_MAX;
}

function applyChatSize() {
  const size = readChatSize(localStorage);
  if (!size) return;
  chatPanel.style.width = `${size.width}px`;
  chatPanel.style.height = `${size.height}px`;
}

function changeChatFontScale(delta) {
  const next = Math.round((chatFontScale + delta) * 10) / 10;
  chatFontScale = writeChatFontScale(localStorage, clampChatFontScale(next));
  applyChatFontScale();
}

chatFontDecrease.addEventListener('click', () => changeChatFontScale(-CHAT_FONT_SCALE_STEP));
chatFontIncrease.addEventListener('click', () => changeChatFontScale(CHAT_FONT_SCALE_STEP));
applyChatFontScale();
applyChatSize();

const chatGate = document.getElementById('chat-gate-overlay');
const chatGateMessage = document.getElementById('chat-gate-message');
const chatGateInstall = document.getElementById('chat-gate-install');
const chatGateSettings = document.getElementById('chat-gate-settings');
const chatGateRetry = document.getElementById('chat-gate-retry');
const chatImportSourcesEl = document.getElementById('chat-settings-import-sources');
const chatImportStatusEl = document.getElementById('chat-settings-import-status');
const chatImportButton = document.getElementById('chat-settings-import');
const chatImportConfirm = document.getElementById('chat-settings-import-confirm');
let importSources = [];
let selectedImportSource = null;

function showChatGate(message, { install = false, settings = false } = {}) {
  chatGateMessage.textContent = message;
  chatGateInstall.hidden = !install;
  chatGateSettings.hidden = !settings;
  chatGateRetry.hidden = false;
  chatGate.hidden = false;
}

function closeChatGate() {
  chatGate.hidden = true;
}

async function openChatPanel() {
  if (!chatPanel.hidden) return;
  chatPanel.hidden = false;
  syncChatOpenClass();
  setChatScreen('wake');
  if (chatDocked) exitChatDock();
  writeChatDock(localStorage, false);
  const saved = readChatPosition(localStorage);
  if (saved) applyChatPosition(saved);
  setChatInputModes(chatInputModeTargets(true));
  chatInput.focus();
}

async function runChatPreflight() {
  showChatGate(t('chat.gate.checking'));
  try {
    const res = await fetch(CHAT_PREFLIGHT_URL);
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error ?? String(res.status));
    if (!payload.ghost?.available) {
      const message = payload.ghost?.needsUvInstall
        ? t('chat.gate.ghostUv')
        : `${t('chat.gate.ghostMissing')} ${payload.ghost?.reason ?? ''}`.trim();
      showChatGate(message, { install: payload.ghost?.uvAvailable === true });
      return;
    }
    if (!payload.model?.available) {
      showChatGate(`${t('chat.gate.modelMissing')} ${payload.model?.reason ?? ''}`.trim(), { settings: true });
      return;
    }
    closeChatGate();
    await openChatPanel();
  } catch (err) {
    showChatGate(t('chat.gate.checkFailed', { error: messageOf(err) }));
  }
}

async function installGhostAndContinue() {
  showChatGate(t('chat.gate.installing'));
  try {
    const res = await fetch(CHAT_GHOST_INSTALL_URL, { method: 'POST' });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.ok !== true) throw new Error(payload.error ?? String(res.status));
    await runChatPreflight();
  } catch (err) {
    showChatGate(t('chat.gate.installFailed', { error: messageOf(err) }), { install: true });
  }
}

async function fetchImportSources() {
  chatImportStatusEl.textContent = t('chat.settings.importing');
  chatImportSourcesEl.replaceChildren();
  chatImportConfirm.hidden = true;
  importSources = [];
  selectedImportSource = null;
  try {
    const res = await fetch(CHAT_IMPORT_SOURCES_URL);
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error ?? String(res.status));
    importSources = (payload.sources ?? []).filter((source) => source.found);
    if (!importSources.length) {
      chatImportStatusEl.textContent = t('chat.settings.noSources');
      return;
    }
    for (const source of importSources) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = source.label ?? source.id;
      button.addEventListener('click', () => {
        selectedImportSource = source.id;
        chatImportConfirm.hidden = false;
        chatImportStatusEl.textContent = source.label ?? source.id;
      });
      chatImportSourcesEl.appendChild(button);
    }
    selectedImportSource = importSources[0].id;
    chatImportConfirm.hidden = false;
    chatImportStatusEl.textContent = importSources[0].label ?? importSources[0].id;
  } catch (err) {
    chatImportStatusEl.textContent = t('chat.settings.importFailed', { error: messageOf(err) });
  }
}

async function confirmChatImport() {
  if (!selectedImportSource) return;
  chatImportStatusEl.textContent = t('chat.settings.importing');
  try {
    const res = await fetch(CHAT_MODEL_IMPORT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceId: selectedImportSource }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.ok !== true) throw new Error(payload.error ?? String(res.status));
    const configRes = await fetch(CHAT_CONFIG_URL);
    if (configRes.ok) chatConfig = await configRes.json();
    fillChatForm();
    applyChatVisibility();
    const warning = payload.warnings?.length ? `（${payload.warnings.join('；')}）` : '';
    chatImportStatusEl.textContent = t('chat.settings.imported', {
      label: payload.label ?? payload.sourceId,
      model: payload.patch?.model ?? '',
      baseUrl: payload.patch?.baseUrl ?? '',
      warning,
    });
  } catch (err) {
    chatImportStatusEl.textContent = t('chat.settings.importFailed', { error: messageOf(err) });
  }
}

function applyChatVisibility() {
  // The entry point is always visible. Preflight happens on click, so an
  // unconfigured chat still has a path to settings.
  chatFab.hidden = false;
  syncChatOpenClass();
}

function updateChatLabels() {
  const label = t('chat.button');
  chatFab.title = label;
  chatFab.setAttribute('aria-label', label);
  setChatDockButton();
  // The backend never echoes the key back, only whether one is stored.
  chatFormFields.apiKey.placeholder = chatConfig?.hasApiKey
    ? t('chat.settings.apiKeySet')
    : t('chat.settings.apiKeyHint');
}

function renderChatStatus() {
  chatStatusEl.textContent = chatRunning ? t('chat.running') : (chatStopped ? t('chat.stopped') : '');
  chatSendButton.disabled = chatRunning;
  chatStopButton.disabled = !chatRunning;
  chatInput.disabled = chatRunning;
}

function renderChatSaveStatus() {
  chatSaveStatusEl.textContent = chatSaveStatus.key ? t(chatSaveStatus.key, chatSaveStatus.vars) : '';
}

function syncChatEmpty() {
  chatEmptyEl.hidden = Boolean(chatMessagesEl.querySelector('.chat-msg'));
}

const CHAT_FOLD_LIMIT = 500;

function addChatBubble(kind, text, steps) {
  const bubble = document.createElement('div');
  bubble.className = `chat-msg chat-msg--${kind}`;
  const body = document.createElement('p');
  body.textContent = text;
  bubble.appendChild(body);
  // Long messages are folded; double-click the bubble to expand/collapse.
  if (typeof text === 'string' && text.length > CHAT_FOLD_LIMIT) {
    bubble.classList.add('chat-msg--foldable');
    const hint = document.createElement('div');
    hint.className = 'chat-fold-hint';
    hint.textContent = t('chat.expand');
    bubble.appendChild(hint);
    bubble.addEventListener('dblclick', () => {
      const expanded = bubble.classList.toggle('expanded');
      hint.textContent = t(expanded ? 'chat.collapse' : 'chat.expand');
      chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
    });
  }
  if (Array.isArray(steps) && steps.length > 0) {
    const line = document.createElement('div');
    line.className = 'chat-steps';
    for (const step of steps) {
      const chip = document.createElement('span');
      chip.className = step.ok ? 'chat-step' : 'chat-step chat-step--fail';
      chip.textContent = `${step.tool ?? '?'} ${step.ok ? '✓' : '✗'}`;
      line.appendChild(chip);
    }
    bubble.appendChild(line);
  }
  chatMessagesEl.appendChild(bubble);
  // A long session only ever keeps the tail on screen.
  let count = chatMessagesEl.querySelectorAll('.chat-msg').length;
  while (count-- > CHAT_MAX_BUBBLES) {
    chatMessagesEl.querySelector('.chat-msg').remove();
  }
  chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
  syncChatEmpty();
}

function chatErrorText(res, payload) {
  const error = typeof payload?.error === 'string' ? payload.error : '';
  if (error === 'chat disabled') return t('chat.error.disabled');
  if (error === 'chat unavailable') return t('chat.error.unavailable');
  return t('chat.error.request', { status: res.status, error });
}

function appendTranscriptLine(transcript, kind, text = '') {
  const line = document.createElement('div');
  line.className = `chat-line chat-line--${kind}`;
  line.textContent = text;
  transcript.appendChild(line);
  return line;
}

function appendTranscriptDelta(transcript, kind, delta) {
  const lines = transcript.children;
  const last = lines[lines.length - 1];
  const line = last && last.className.includes(`chat-line--${kind}`)
    ? last
    : appendTranscriptLine(transcript, kind);
  line.textContent += delta;
  return line;
}

// Streaming emits many tiny deltas per second. Reading scrollHeight and writing
// scrollTop on every one forces a synchronous layout; coalesce into one frame.
let chatScrollRaf = 0;
function scheduleChatScroll() {
  if (chatScrollRaf) return;
  chatScrollRaf = requestAnimationFrame(() => {
    chatScrollRaf = 0;
    chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
  });
}

function makeStreamingBubble() {
  const bubble = document.createElement('div');
  bubble.className = 'chat-msg chat-msg--assistant';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'chat-thinking-toggle';
  toggle.textContent = t('chat.thinking', { count: 0 });
  toggle.addEventListener('click', () => {
    bubble.classList.toggle('chat-collapsed');
  });

  const transcript = document.createElement('div');
  transcript.className = 'chat-transcript';

  bubble.append(toggle, transcript);
  return { bubble, transcript, toggle };
}

async function readEventStream(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end).replace(/\r/g, '');
      buffer = buffer.slice(end + 2);
      let type = 'message';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) type = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!data) continue;
      let payload;
      try {
        payload = JSON.parse(data);
      } catch {
        continue;
      }
      onEvent({ ...payload, type: payload.type ?? type });
    }
  }
}

async function sendChatMessage() {
  const message = chatInput.value.trim();
  if (!message || chatRunning) return;
  chatInput.value = '';
  hideSuggestions();
  addChatBubble('user', message);
  const stream = makeStreamingBubble();
  chatMessagesEl.appendChild(stream.bubble);
  syncChatEmpty();
  chatRunning = true;
  chatStopped = false;
  activeStreamController = new AbortController();
  renderChatStatus();
  let reasoningLength = 0;
  let hasDetail = false;
  try {
    // Sync-all on: broadcast the message to every online phone (non-streaming)
    // and show each phone's outcome as its own labelled section.
    if (syncAllEnabled()) {
      const res = await fetch(CHAT_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message, lang, serials: connectedSerials() }),
        signal: activeStreamController.signal,
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        appendTranscriptLine(stream.transcript, 'reply', chatErrorText(res, payload));
        return;
      }
      for (const item of Array.isArray(payload.results) ? payload.results : []) {
        const idx = paneIndex(item.serial);
        const label = idx ? `手机${idx}` : (item.serial || '');
        appendTranscriptLine(stream.transcript, 'reply', `【${label}】${item.reply ?? item.error ?? ''}`);
        for (const step of Array.isArray(item.steps) ? item.steps : []) {
          const name = step?.name ?? step?.tool ?? '';
          if (name) appendTranscriptLine(stream.transcript, 'tool', name);
        }
      }
      return;
    }
    // lang carries the UI language so the backend answers in kind.
    const res = await fetch(CHAT_STREAM_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message, lang, serial: effectiveFocus() }),
      signal: activeStreamController.signal,
    });
    if (!res.ok || !res.body) {
      const payload = await res.json().catch(() => ({}));
      appendTranscriptLine(stream.transcript, 'reply', chatErrorText(res, payload));
      return;
    }
    await readEventStream(res, (event) => {
      if (event.type === 'reasoning' && typeof event.delta === 'string') {
        chatPanel.classList.add('chat-working');
        reasoningLength += event.delta.length;
        appendTranscriptDelta(stream.transcript, 'reasoning', event.delta);
        stream.toggle.textContent = t('chat.thinking', { count: reasoningLength });
        hasDetail = true;
      } else if (event.type === 'tool') {
        appendTranscriptLine(stream.transcript, 'tool', t('chat.toolCalled', {
          name: event.name,
          args: JSON.stringify(event.args ?? {}),
        }));
        hasDetail = true;
      } else if (event.type === 'tool_result') {
        appendTranscriptLine(stream.transcript, 'tool', t('chat.toolResult', {
          name: event.name,
          summary: event.summary ?? '',
        }));
        hasDetail = true;
      } else if (event.type === 'content' && typeof event.delta === 'string') {
        appendTranscriptDelta(stream.transcript, 'reply', event.delta);
      } else if (event.type === 'done') {
        chatPanel.classList.remove('chat-working');
      } else if (event.type === 'error') {
        chatPanel.classList.remove('chat-working');
        appendTranscriptLine(stream.transcript, 'reply', t('chat.error.request', {
          status: '',
          error: event.message ?? '',
        }));
      }
      scheduleChatScroll();
    });
    if (!hasDetail) stream.toggle.hidden = true;
  } catch (err) {
    if (!activeStreamController.signal.aborted) {
      appendTranscriptLine(stream.transcript, 'reply', t('chat.error.network', { error: messageOf(err) }));
    }
  } finally {
    chatPanel.classList.remove('chat-working');
    chatRunning = false;
    activeStreamController = null;
    renderChatStatus();
    chatInput.focus();
  }
}

chatStopButton.addEventListener('click', () => {
  if (!chatRunning || !activeStreamController) return;
  chatStopped = true;
  activeStreamController.abort();
});

// Quick commands: typing "/" shows preset commands with hints; picking one
// calls the backend command endpoint (tool runs directly, no model call).
const chatSuggestions = document.getElementById('chat-suggestions');
let suggestionItems = [];
let suggestionIndex = -1;

function hideSuggestions() {
  chatSuggestions.hidden = true;
  chatSuggestions.replaceChildren();
  suggestionItems = [];
  suggestionIndex = -1;
}

function showSuggestions() {
  const value = chatInput.value;
  if (!value.startsWith('/')) {
    hideSuggestions();
    return;
  }
  const matches = findCommands(value);
  if (!matches.length) {
    hideSuggestions();
    return;
  }
  suggestionItems = matches;
  suggestionIndex = 0;
  chatSuggestions.replaceChildren();
  matches.forEach((cmd, i) => {
    const row = document.createElement('div');
    row.className = 'chat-suggestion' + (i === 0 ? ' selected' : '');
    const name = document.createElement('span');
    name.className = 'cmd';
    name.textContent = `/${cmd.id}`;
    const note = document.createElement('span');
    note.className = 'note';
    note.textContent = cmd.note[lang] ?? cmd.note.en;
    row.append(name, note);
    row.addEventListener('mousedown', (event) => {
      event.preventDefault();
      runQuickCommand(cmd.id);
    });
    chatSuggestions.append(row);
  });
  chatSuggestions.hidden = false;
}

function moveSuggestion(delta) {
  if (chatSuggestions.hidden || suggestionItems.length === 0) return false;
  const rows = chatSuggestions.querySelectorAll('.chat-suggestion');
  if (suggestionIndex >= 0) rows[suggestionIndex]?.classList.remove('selected');
  suggestionIndex = (suggestionIndex + delta + suggestionItems.length) % suggestionItems.length;
  rows[suggestionIndex]?.classList.add('selected');
  rows[suggestionIndex]?.scrollIntoView({ block: 'nearest' });
  return true;
}

async function runQuickCommand(commandId) {
  hideSuggestions();
  chatInput.value = '';
  const cmd = PRESET_COMMANDS.find((c) => c.id === commandId);
  addChatBubble('user', `/${commandId}`);
  if (chatRunning) return;
  chatRunning = true;
  renderChatStatus();
  try {
    const res = await fetch(CHAT_COMMAND_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: commandId, lang }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.ok === false) {
      addChatBubble('error', t('chat.cmdFailed', { error: payload.error || payload.reply || res.status }));
    } else {
      addChatBubble('assistant', payload.reply || t('chat.cmdDone', { name: `/${commandId}` }), payload.steps);
    }
  } catch (err) {
    addChatBubble('error', t('chat.cmdFailed', { error: messageOf(err) }));
  } finally {
    chatRunning = false;
    renderChatStatus();
    chatInput.focus();
  }
}

chatInput.addEventListener('input', showSuggestions);
chatInput.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowDown' && moveSuggestion(1)) event.preventDefault();
  else if (event.key === 'ArrowUp' && moveSuggestion(-1)) event.preventDefault();
  else if (event.key === 'Escape' && !chatSuggestions.hidden) { hideSuggestions(); event.preventDefault(); }
  else if (event.key === 'Enter' && !chatSuggestions.hidden && suggestionIndex >= 0) {
    event.preventDefault();
    runQuickCommand(suggestionItems[suggestionIndex].id);
  }
});

document.getElementById('chat-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!chatSuggestions.hidden && suggestionIndex >= 0) {
    runQuickCommand(suggestionItems[suggestionIndex].id);
  } else {
    sendChatMessage();
  }
});
// The chat head is the drag handle; buttons inside it stay clickable. Pointer
// events cover mouse, touch and pen with one code path. Docked mode turns the
// panel into a layout column, so dragging is disabled there.
const chatHead = chatPanel.querySelector('.chat-head');
const chatDockButton = document.getElementById('chat-dock');
const dockSplitter = document.getElementById('dock-splitter');
let chatDocked = false;

// Space the two docked columns share: stage width minus the splitter and the
// two flex gaps. Reading the live rects keeps this correct across font scaling.
function dockAvailableWidth() {
  const stage = streamEl.parentElement;
  const gap = Number.parseFloat(getComputedStyle(stage).columnGap) || 0;
  return stage.getBoundingClientRect().width - dockSplitter.offsetWidth - gap * 2;
}

function applyDockWidth(requested) {
  const available = dockAvailableWidth();
  const width = clampDockStreamWidth(requested, available);
  document.body.style.setProperty('--dock-stream-width', `${width}px`);
  updateDockCentering();
  fitStreamCanvas();
  return width;
}

function setChatDockButton() {
  const label = t(chatDocked ? 'chat.undock' : 'chat.dock');
  chatDockButton.title = label;
  chatDockButton.setAttribute('aria-label', label);
  chatDockButton.setAttribute('aria-pressed', String(chatDocked));
  chatDockButton.disabled = !canDock(window.innerWidth);
  const hint = t('chat.splitter');
  dockSplitter.title = hint;
  dockSplitter.setAttribute('aria-label', hint);
}

function updateDockCentering() {
  if (!chatDocked) return;
  const streamWidth = streamEl.getBoundingClientRect().width;
  const chatWidth = chatPanel.getBoundingClientRect().width;
  document.body.classList.toggle('chat-centered', shouldCenterDock(streamWidth, chatWidth));
}

function enterChatDock() {
  if (chatDocked || !canDock(window.innerWidth)) {
    if (!canDock(window.innerWidth)) setStatus('chat.dockNarrow');
    return;
  }
  // Drag offsets are meaningless in a layout column; clear them for the dock.
  chatPanel.style.left = '';
  chatPanel.style.top = '';
  chatPanel.style.right = '';
  chatPanel.style.bottom = '';
  chatDocked = true;
  document.body.classList.add('chat-docked');
  dockSplitter.hidden = false;
  // On first dock, keep the current picture size; afterwards honour the saved
  // split ratio. Both are clamped so stream >= 400px and chat >= 240px.
  const canvas = streamEl.querySelector('canvas.video-layer');
  const rail = streamEl.querySelector('.control-buttons-list');
  const canvasWidth = canvas ? canvas.getBoundingClientRect().width : 0;
  const railWidth = rail ? rail.getBoundingClientRect().width : 0;
  const lockedWidth = Math.round(canvasWidth + railWidth);
  const ratio = readChatSplitRatio(localStorage);
  const requested = ratio === null ? lockedWidth : ratio * dockAvailableWidth();
  applyDockWidth(requested);
  writeChatDock(localStorage, true);
  setChatDockButton();
}

function exitChatDock() {
  if (!chatDocked) return;
  chatDocked = false;
  document.body.classList.remove('chat-docked', 'chat-centered');
  dockSplitter.hidden = true;
  dockSplitter.classList.remove('dragging');
  document.body.style.removeProperty('--dock-stream-width');
  writeChatDock(localStorage, false);
  // Restore the user's previous floating position, if any.
  const saved = readChatPosition(localStorage);
  if (saved) applyChatPosition(saved);
  else {
    chatPanel.style.left = '';
    chatPanel.style.top = '';
    chatPanel.style.right = '';
    chatPanel.style.bottom = '';
  }
  setChatDockButton();
  fitStreamCanvas();
}

// While chat is open, uncheck the engine's three input-mode checkboxes so
// key/mouse/touch input stops reaching the phone. A programmatic click toggles
// both the icon state and the engine's internal listener (no engine change).
// Checked state only when it differs, so an already-correct box is not flipped.
function setChatInputModes(targets) {
  const list = streamEl.querySelector('.control-buttons-list');
  if (!list) return;
  for (const [name, prefix] of Object.entries(CHAT_INPUT_MODE_IDS)) {
    const input = [...list.querySelectorAll('input[type=checkbox]')]
      .find((el) => el.id?.startsWith(prefix));
    if (!input || input.checked === targets[name]) continue;
    input.click();
  }
}

function syncChatOpenClass() {
  document.body.classList.toggle('chat-open', !chatPanel.hidden);
}

// Keep the phone screen awake while chat is open (best-effort; a failure here
// must never break the chat UI).
function setChatScreen(action) {
  fetch(CHAT_SCREEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action }),
  }).catch(() => {});
}

function closeChat() {
  exitChatDock();
  chatPanel.hidden = true;
  syncChatOpenClass();
  setChatInputModes(chatInputModeTargets(false));
  setChatScreen('restore');
}

chatDockButton.addEventListener('click', () => {
  if (chatDocked) exitChatDock();
  else enterChatDock();
});

function applyChatPosition(position) {
  const rect = chatPanel.getBoundingClientRect();
  const bounded = clampPanelPosition(
    position.x, position.y, rect.width, rect.height,
    window.innerWidth, window.innerHeight,
  );
  chatPanel.style.left = `${bounded.x}px`;
  chatPanel.style.top = `${bounded.y}px`;
  chatPanel.style.right = 'auto';
  chatPanel.style.bottom = 'auto';
}

let chatDrag = null;

chatHead.addEventListener('pointerdown', (event) => {
  if (chatDocked || event.button !== 0 || event.target.closest('button')) return;
  const rect = chatPanel.getBoundingClientRect();
  // Switch from the docked right/bottom anchor to explicit left/top.
  chatPanel.style.left = `${rect.left}px`;
  chatPanel.style.top = `${rect.top}px`;
  chatPanel.style.right = 'auto';
  chatPanel.style.bottom = 'auto';
  chatDrag = {
    id: event.pointerId,
    pointerX: event.clientX,
    pointerY: event.clientY,
    panelX: rect.left,
    panelY: rect.top,
    width: rect.width,
    height: rect.height,
  };
  chatHead.setPointerCapture(event.pointerId);
  chatHead.classList.add('dragging');
  event.preventDefault();
});

chatHead.addEventListener('pointermove', (event) => {
  if (!chatDrag || event.pointerId !== chatDrag.id) return;
  const next = clampPanelPosition(
    chatDrag.panelX + event.clientX - chatDrag.pointerX,
    chatDrag.panelY + event.clientY - chatDrag.pointerY,
    chatDrag.width, chatDrag.height,
    window.innerWidth, window.innerHeight,
  );
  chatPanel.style.left = `${next.x}px`;
  chatPanel.style.top = `${next.y}px`;
});

function endChatDrag(event) {
  if (!chatDrag || event.pointerId !== chatDrag.id) return;
  chatDrag = null;
  chatHead.classList.remove('dragging');
  writeChatPosition(localStorage, {
    x: Number.parseFloat(chatPanel.style.left) || 0,
    y: Number.parseFloat(chatPanel.style.top) || 0,
  });
}

chatHead.addEventListener('pointerup', endChatDrag);
chatHead.addEventListener('pointercancel', endChatDrag);

let chatResizeDrag = null;

chatResizeHandle.addEventListener('pointerdown', (event) => {
  if (chatDocked || event.button !== 0) return;
  const rect = chatPanel.getBoundingClientRect();
  chatPanel.style.left = `${rect.left}px`;
  chatPanel.style.top = `${rect.top}px`;
  chatPanel.style.right = 'auto';
  chatPanel.style.bottom = 'auto';
  chatResizeDrag = {
    id: event.pointerId,
    pointerX: event.clientX,
    pointerY: event.clientY,
    width: rect.width,
    height: rect.height,
  };
  chatResizeHandle.setPointerCapture(event.pointerId);
  event.preventDefault();
});

chatResizeHandle.addEventListener('pointermove', (event) => {
  if (!chatResizeDrag || event.pointerId !== chatResizeDrag.id) return;
  const size = clampChatSize(
    chatResizeDrag.width + event.clientX - chatResizeDrag.pointerX,
    chatResizeDrag.height + event.clientY - chatResizeDrag.pointerY,
  );
  chatPanel.style.width = `${size.width}px`;
  chatPanel.style.height = `${size.height}px`;
});

function endChatResize(event) {
  if (!chatResizeDrag || event.pointerId !== chatResizeDrag.id) return;
  chatResizeDrag = null;
  writeChatSize(localStorage, {
    width: Number.parseFloat(chatPanel.style.width),
    height: Number.parseFloat(chatPanel.style.height),
  });
}

chatResizeHandle.addEventListener('pointerup', endChatResize);
chatResizeHandle.addEventListener('pointercancel', endChatResize);

// Splitter drag: moving it changes the stream column width; the chat column
// takes the rest. The ratio is saved on release so it survives reloads.
let splitDrag = null;
dockSplitter.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  splitDrag = { id: event.pointerId, startX: event.clientX, startWidth: streamEl.getBoundingClientRect().width };
  dockSplitter.setPointerCapture(event.pointerId);
  dockSplitter.classList.add('dragging');
  event.preventDefault();
});
dockSplitter.addEventListener('pointermove', (event) => {
  if (!splitDrag || event.pointerId !== splitDrag.id) return;
  applyDockWidth(splitDrag.startWidth + (event.clientX - splitDrag.startX));
});
function endSplitDrag(event) {
  if (!splitDrag || event.pointerId !== splitDrag.id) return;
  splitDrag = null;
  dockSplitter.classList.remove('dragging');
  const available = dockAvailableWidth();
  if (available > 0) {
    writeChatSplitRatio(localStorage, streamEl.getBoundingClientRect().width / available);
  }
}
dockSplitter.addEventListener('pointerup', endSplitDrag);
dockSplitter.addEventListener('pointercancel', endSplitDrag);

window.addEventListener('resize', () => {
  setChatDockButton();
  fitStreamCanvas();
  if (chatDocked) {
    if (!canDock(window.innerWidth)) {
      exitChatDock();
      setStatus('chat.dockNarrow');
    } else {
      const ratio = readChatSplitRatio(localStorage);
      if (ratio !== null) applyDockWidth(ratio * dockAvailableWidth());
      else updateDockCentering();
    }
    return;
  }
  const saved = readChatPosition(localStorage);
  if (saved && !chatPanel.hidden) applyChatPosition(saved);
});

chatFab.addEventListener('click', async () => {
  if (!chatPanel.hidden) {
    closeChat();
    return;
  }
  await runChatPreflight();
});
document.getElementById('chat-gate-close').addEventListener('click', closeChatGate);
chatGateRetry.addEventListener('click', () => runChatPreflight());
chatGateInstall.addEventListener('click', () => installGhostAndContinue());
chatGateSettings.addEventListener('click', () => {
  closeChatGate();
  openSettings();
});
chatImportButton.addEventListener('click', () => fetchImportSources());
chatImportConfirm.addEventListener('click', () => confirmChatImport());
document.getElementById('chat-close').addEventListener('click', closeChat);
document.getElementById('chat-clear').addEventListener('click', () => {
  for (const el of chatMessagesEl.querySelectorAll('.chat-msg')) el.remove();
  syncChatEmpty();
  chatInput.focus();
});

async function refreshChatConfig() {
  try {
    const res = await fetch(CHAT_CONFIG_URL);
    chatConfig = res.ok ? await res.json() : null;
  } catch {
    // Bridge down: no chat icon, everything else unaffected.
    chatConfig = null;
  }
  applyChatVisibility();
  updateChatLabels();
}

function fillChatForm() {
  chatFormFields.enabled.checked = Boolean(chatConfig?.enabled);
  chatFormFields.baseUrl.value = chatConfig?.baseUrl ?? '';
  chatFormFields.model.value = chatConfig?.model ?? '';
  chatFormFields.apiKey.value = '';
  chatFormFields.screenshot.checked = chatConfig?.screenshot ?? true;
  chatFormFields.maxSteps.value = String(chatConfig?.maxSteps ?? 8);
  updateChatLabels();
}

async function saveChatSettings() {
  const patch = {
    baseUrl: chatFormFields.baseUrl.value.trim(),
    model: chatFormFields.model.value.trim(),
    screenshot: chatFormFields.screenshot.checked,
  };
  // Mirror the backend maxSteps policy: integers clamped to 1..100 (the
  // input's min/max), garbage dropped rather than posted. The key is sent
  // only when the user typed one, so the stored value survives every other
  // edit untouched.
  const maxSteps = Number.parseInt(chatFormFields.maxSteps.value, 10);
  if (Number.isFinite(maxSteps)) patch.maxSteps = Math.min(100, Math.max(1, maxSteps));
  if (chatFormFields.apiKey.value !== '') patch.apiKey = chatFormFields.apiKey.value;

  chatSaveStatus = { key: 'chat.settings.testing', vars: {} };
  renderChatSaveStatus();
  let testResult;
  try {
    const res = await fetch(CHAT_MODEL_TEST_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: patch.baseUrl,
        model: patch.model,
        apiKey: chatFormFields.apiKey.value,
      }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error ?? String(res.status));
    testResult = payload;
  } catch (err) {
    chatSaveStatus = { key: 'chat.settings.testFailed', vars: { reason: messageOf(err) } };
    renderChatSaveStatus();
    return;
  }

  // Only a passing live probe may enable chat. A failed probe keeps it off,
  // even when the checkbox was ticked.
  patch.enabled = testResult.ok === true;
  try {
    const res = await fetch(CHAT_CONFIG_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      const detail = await res.json().catch(() => ({}));
      throw new Error(detail.error ? `${res.status} — ${detail.error}` : String(res.status));
    }
    chatConfig = await res.json();
    applyChatVisibility();
    fillChatForm();
    chatSaveStatus = testResult.ok === true
      ? { key: 'chat.settings.tested', vars: {} }
      : { key: 'chat.settings.testFailed', vars: { reason: testResult.reason ?? '' } };
  } catch (err) {
    chatSaveStatus = { key: 'chat.settings.saveFailed', vars: { error: messageOf(err) } };
  }
  renderChatSaveStatus();
}

document.getElementById('chat-settings-save').addEventListener('click', saveChatSettings);

refreshChatConfig();

const RETRY_DELAY_MS = 1200;

// Each attempt gets a generation. Stopping a stream fires its disconnect
// callback asynchronously, so a retry bumps the generation first and the stale
// callback is ignored instead of overwriting the new status.
let generation = 0;
let attempts = 0;

function startStream() {
  if (!DEVICE_ID) return;
  const serial = DEVICE_ID;
  const gen = ++generation;
  const size = ladder[Math.min(attempts, ladder.length - 1)];
  attempts += 1;

  // maxSize is the only per-attempt override; fps/bitrate/audio come from the
  // saved settings so changing one does not reset the others.
  const options = buildStreamOptions(settings, size);

  options.onConnect = (info) => {
    if (gen !== generation) return;
    applyAudioVolume();
    labelToolbox();
    fitStreamCanvas();
    const degraded = isDegradedStream(info?.resolution, size);
    const canRetry = attempts < ladder.length;
    if (degraded && canRetry) {
      setStatus('status.retrying', { resolution: info.resolution });
      stopCurrentStream();
      scheduleStart(RETRY_DELAY_MS);
      return;
    }
    const resolution = info?.resolution ? ` — ${info.resolution}` : '';
    setStatus('status.connected', {
      resolution: `${resolution}${degraded ? t('status.lowRes') : ''}`,
    });
    handleStreamOrientation(info);
  };
  options.onDisconnect = (reason) => {
    if (gen !== generation) return;
    setStatus('status.disconnected', { reason: reason ? ` — ${reason}` : '' });
    // A replug of the same phone (or an auto-switch to the only remaining
    // one) should reconnect without a manual page reload. The generation guard
    // makes this a no-op if the bridge poll below has already restarted us.
    if (!DEVICE_ID) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      if (gen === generation && DEVICE_ID) scheduleStart(0);
    }, Math.min(attempts, 3) * 1000);
    // The bridge may have adopted a replacement phone; follow it instead of
    // blindly reconnecting to a serial that is no longer active.
    refreshBridgeHealth();
  };
  options.onError = (err) => {
    if (gen !== generation) return;
    setStatus('status.error', { error: messageOf(err) });
    refreshBridgeHealth();
  };
  options.onResize = (info) => {
    if (gen !== generation) return;
    handleStreamOrientation(info);
    requestAnimationFrame(() => fitStreamCanvas(info));
  };

  try {
    window.phoneLinkHandle = window.WsScrcpy.startStream(streamEl, serial, options);
  } catch (err) {
    // e.g. the engine still holds the previous stream's active flag.
    setStatus('status.engineDownError', { error: messageOf(err) });
  }
}

function restartStream(statusKey = 'status.applying') {
  // A device-switch start may still be pending; it carries an older
  // generation and would be ignored anyway, so drop it explicitly.
  clearTimeout(startTimer);
  startTimer = undefined;
  generation += 1; // ignore the old stream's late callbacks
  attempts = 0;
  try {
    window.phoneLinkHandle?.stop();
  } catch {
    // It may already be gone; the new session is what matters.
  }
  if (!isUsableContext(location.protocol, location.hostname) || !window.WsScrcpy) {
    setStatus('status.engineDown');
    return;
  }
  setStatus(statusKey);
  setTimeout(startStream, 250);
}

// ---------------------------------------------------------------------------
// Multi-display: pane A (#stream, leftmost) mirrors the bridge's active serial;
// every OTHER selectable phone gets its own pane to the right (dynamic, no cap).
// Each extra pane is an independent stream (own container / handle / generation /
// reconnect). One "control focus" decides which phone the nav bar and chat act
// on; the focus is shown with a light/shadow cue (glow vs dim), never a hard ring.
// ---------------------------------------------------------------------------
const FOCUS_KEY = 'phoneLinkFocus';
const streamRowEl = document.getElementById('stream-row');
const extraPanes = new Map(); // serial -> pane record
let focusSerial = null;
try {
  const saved = localStorage.getItem(FOCUS_KEY);
  if (typeof saved === 'string' && saved) focusSerial = saved;
} catch {
  focusSerial = null;
}

function connectedSerials() {
  return (deviceList || []).filter((d) => d && d.selectable).map((d) => d.serial);
}

// Left-to-right positional name: pane A (#stream, leftmost) is 手机1, then each
// extra pane in DOM order is 手机2, 手机3, ... (position, not device-list order).
function paneIndex(serial) {
  if (!serial) return null;
  if (serial === DEVICE_ID) return 1;
  const extras = [...streamRowEl.querySelectorAll(':scope > .pane-extra')];
  const i = extras.findIndex((el) => el.dataset.serial === serial);
  return i >= 0 ? i + 2 : null;
}

function effectiveFocus() {
  const online = connectedSerials();
  if (focusSerial && online.includes(focusSerial)) return focusSerial;
  return DEVICE_ID || online[0] || null;
}

function setFocus(serial, { persist = true } = {}) {
  focusSerial = serial || null;
  if (persist && focusSerial) {
    try { localStorage.setItem(FOCUS_KEY, focusSerial); } catch { /* ignore */ }
  }
  applyFocusClasses();
  applyDowngrade();
  renderDeviceButton();
  applyPaneAudioVolumes();
  applyFullscreenTarget();
}

// Only the focus phone is audible. Every pane keeps its audio track (see
// paneOptions); the others are muted by volume so focus changes are instant.
// `overrideLevel` previews a new browser volume before settings are applied.
function applyPaneAudioVolumes(overrideLevel) {
  const v = Math.max(0, Math.min(1, Number(settings.volume ?? 100) / 100));
  const level = overrideLevel ?? (settings.audio ? v : 0);
  const focus = effectiveFocus();
  const route = (handle, serial) => {
    try {
      handle?.setAudioVolume?.(serial && serial === focus ? level : 0);
    } catch {
      // The stream may already be gone.
    }
  };
  route(window.phoneLinkHandle, DEVICE_ID);
  for (const pane of extraPanes.values()) route(pane.handle, pane.serial);
}
routePaneAudio = applyPaneAudioVolumes;

// Both fullscreen modes follow the control focus: the focused phone's pane
// fills the viewport (the others stay behind its opaque background) and the
// tool rail is kept fixed on the left so fullscreen can always be exited.
function applyFullscreenTarget() {
  const active = document.body.classList.contains('screen-fullscreen')
    || document.body.classList.contains('browser-fullscreen');
  const focus = effectiveFocus();
  const panes = [streamEl, ...[...extraPanes.values()].map((p) => p.el)];
  let matched = false;
  for (const el of panes) {
    const serial = el.dataset.serial || null;
    const target = active && serial !== null && serial === focus;
    el.classList.toggle('pane-fullscreen', target);
    if (target) {
      matched = true;
      // The viewport-sized container changes the picture's available area;
      // refit the canvas (and the glow overlay) once layout settles.
      requestAnimationFrame(() => fitStreamCanvas(null, el));
    }
  }
  // No focus yet (or a serial without a pane): fall back to the main pane.
  if (active && !matched) streamEl.classList.add('pane-fullscreen');
}

// Sync-all toggle: when on, every screen is "active" (flowing light + receives
// broadcast control); when off, only the focus screen is active.
const SYNC_ALL_KEY = 'phoneLinkSyncAll';
function syncAllEnabled() {
  try { return localStorage.getItem(SYNC_ALL_KEY) === '1'; } catch { return false; }
}
function setSyncAll(on) {
  try { localStorage.setItem(SYNC_ALL_KEY, on ? '1' : '0'); } catch { /* ignore */ }
  renderSyncState();
  applyFocusClasses();
}
function renderSyncState() {
  const on = syncAllEnabled();
  for (const button of document.querySelectorAll('.sync-button')) {
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
    button.classList.toggle('sync-on', on);
  }
  const badge = document.getElementById('sync-badge');
  if (badge) {
    badge.hidden = !on;
    badge.textContent = t('sync.badge');
  }
}

// Flowing-light cue: active panes get the sweep; inactive sit in shadow.
function applyFocusClasses() {
  const focus = effectiveFocus();
  const all = syncAllEnabled();
  const panes = [streamEl, ...[...extraPanes.values()].map((p) => p.el)];
  for (const el of panes) {
    const serial = el.dataset.serial || null;
    const active = all || (serial !== null && serial === focus);
    el.classList.toggle('pane-active', active);
    el.classList.toggle('pane-dimmed', !all && focus !== null && !active);
  }
}

function ensurePaneLabel(el) {
  let label = el.querySelector(':scope > .pane-label');
  if (!label) {
    label = document.createElement('div');
    label.className = 'pane-label';
    el.append(label);
  }
  return label;
}

function paintPaneLabel(el, serial) {
  const label = ensurePaneLabel(el);
  const idx = serial ? paneIndex(serial) : null;
  const dev = serial ? deviceList.find((d) => d.serial === serial) : null;
  label.textContent = idx === null ? '' : `手机${idx}${dev && dev.model ? ` · ${dev.model}` : ''}`;
  label.hidden = idx === null;
}

// Non-focused panes drop to the lowest settings once more than two are shown.
function downgradeActive(pane) {
  return connectedSerials().length > 2 && pane.serial !== effectiveFocus();
}

function paneOptions(pane) {
  const size = ladder[Math.min(pane.attempts, ladder.length - 1)];
  const options = buildStreamOptions(settings, size);
  if (downgradeActive(pane)) {
    options.maxFps = Math.min(options.maxFps ?? 30, 15);
    options.bitrate = Math.min(options.bitrate ?? 8000000, 2000000);
    options.maxSize = ladder[ladder.length - 1];
  }
  return { options, size };
}

function startPane(pane) {
  if (!pane.serial || !window.WsScrcpy) return;
  const gen = ++pane.generation;
  const { options, size } = paneOptions(pane);
  pane.attempts += 1;
  options.onConnect = (info) => {
    if (gen !== pane.generation) return;
    fitStreamCanvas(info, pane.el);
    applyPaneAudioVolumes();
    if (isDegradedStream(info?.resolution, size) && pane.attempts < ladder.length) {
      stopPane(pane);
      pane.startTimer = setTimeout(() => startPane(pane), RETRY_DELAY_MS);
    }
  };
  options.onDisconnect = () => {
    if (gen !== pane.generation) return;
    clearTimeout(pane.reconnectTimer);
    pane.reconnectTimer = setTimeout(() => {
      if (gen === pane.generation && extraPanes.get(pane.serial) === pane) startPane(pane);
    }, Math.min(pane.attempts, 3) * 1000);
  };
  options.onResize = (info) => {
    if (gen !== pane.generation) return;
    requestAnimationFrame(() => fitStreamCanvas(info, pane.el));
  };
  try {
    pane.handle = window.WsScrcpy.startStream(pane.el, pane.serial, options);
    applyPaneAudioVolumes();
  } catch {
    // Container still flagged active or the engine is busy; sync retries.
  }
}

function stopPane(pane) {
  pane.generation += 1;
  clearTimeout(pane.startTimer);
  pane.startTimer = null;
  clearTimeout(pane.reconnectTimer);
  pane.reconnectTimer = null;
  try {
    pane.handle?.stop();
  } catch {
    // The session may already be gone.
  }
  pane.handle = null;
}

// Restart extra panes whose downgrade eligibility changed (focus / count moved).
function applyDowngrade() {
  for (const pane of extraPanes.values()) {
    const now = downgradeActive(pane);
    if (pane.downgraded !== now) {
      pane.downgraded = now;
      stopPane(pane);
      pane.attempts = 0;
      startPane(pane);
    }
  }
}

// Keep the pane set in step with the device list: one pane per selectable phone
// besides pane A, added/removed live, renumbered left-to-right.
function syncExtraPanes() {
  const others = connectedSerials().filter((s) => s !== DEVICE_ID);
  for (const [serial, pane] of [...extraPanes]) {
    if (!others.includes(serial)) {
      stopPane(pane);
      pane.el.remove();
      extraPanes.delete(serial);
    }
  }
  for (const serial of others) {
    if (extraPanes.has(serial)) continue;
    const el = document.createElement('div');
    el.className = 'pane-extra';
    el.dataset.serial = serial;
    streamRowEl.append(el);
    el.addEventListener('pointerdown', (event) => {
      if (isControlChrome(event.target)) return;
      setFocus(serial, { persist: false });
    });
    const pane = {
      el, serial, handle: null, generation: 0, attempts: 0,
      reconnectTimer: null, startTimer: null, downgraded: false,
    };
    extraPanes.set(serial, pane);
    new MutationObserver(() => fitStreamCanvas(null, pane.el)).observe(el, {
      attributes: true,
      attributeFilter: ['width', 'height'],
    });
    startPane(pane);
  }
  relabelPanes();
  applyFocusClasses();
  applyDowngrade();
  applyPaneAudioVolumes();
  applyFullscreenTarget();
  renderDeviceButton();
}

function relabelPanes() {
  streamEl.dataset.serial = DEVICE_ID || '';
  paintPaneLabel(streamEl, DEVICE_ID);
  for (const pane of extraPanes.values()) paintPaneLabel(pane.el, pane.serial);
}

// Clicking UI chrome (the engine rail, buttons, labels) must not steal the
// control focus -- only touching the actual picture should.
function isControlChrome(target) {
  return !!(target && target.closest && target.closest(
    '.control-buttons-list, button, input, select, textarea, a, .pane-label',
  ));
}

streamEl.addEventListener('pointerdown', (event) => {
  if (isControlChrome(event.target)) return;
  setFocus(DEVICE_ID, { persist: false });
});

function applySettings() {
  settings = saveSettings(localStorage, readSettingsForm());
  applyAudioVolume();
  ladder = sizeLadder(settings);
  applyLanguage();
  closeSettings();
  restartStream();
  // Extra panes always rebuild their stream options from the new settings.
  for (const pane of extraPanes.values()) {
    pane.downgraded = false;
    stopPane(pane);
    pane.attempts = 0;
    startPane(pane);
  }
}

deviceButton?.addEventListener('click', openDevicePicker);
document.getElementById('device-close')?.addEventListener('click', closeDevicePicker);
deviceOverlay?.addEventListener('click', (event) => {
  if (event.target === deviceOverlay) closeDevicePicker();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) fitStreamCanvas();
});

applyLanguage();

async function pollDevices() {
  if (document.hidden) return;
  await refreshDevices();
}

async function boot() {
  if (!isUsableContext(location.protocol, location.hostname)) {
    setStatus('status.insecure');
    return;
  }
  if (!window.WsScrcpy || typeof window.WsScrcpy.startStream !== 'function') {
    setStatus('status.engineDown');
    return;
  }
  // Ask the bridge which device is active first (upstream health poll), then
  // let the device picker's selection policy decide the USB target. Both
  // polls share DEVICE_ID, so only one of them can restart the stream.
  await refreshBridgeHealth({ restartOnChange: false });
  await refreshDevices();
  syncExtraPanes();
  renderSyncState();
  setInterval(pollDevices, DEVICE_POLL_MS);
  setInterval(syncExtraPanes, DEVICE_POLL_MS);
  // refreshDevices schedules its own guarded start when it picks a device.
  // Fall back to a direct start only when no start was scheduled.
  if (!startTimer && DEVICE_ID) {
    setStatus('status.connectPhone');
    try {
      startStream();
    } catch (err) {
      setStatus('status.engineDownError', { error: messageOf(err) });
    }
  }
}

setInterval(pollAll, SCREEN_STATE_POLL_MS);

// If the tab closes while chat is open, restore the phone's screen timeout.
window.addEventListener('pagehide', () => {
  if (!chatPanel.hidden) {
    fetch(CHAT_SCREEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'restore' }),
      keepalive: true,
    }).catch(() => {});
  }
});

boot();
