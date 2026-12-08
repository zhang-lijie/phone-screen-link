import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWirelessApp, response } from './ui-app-harness.mjs';

const requests = [];
const fetchImpl = async (url) => {
  requests.push(url);
  if (url.endsWith('/api/devices')) return response(200, { devices: [], selected: null });
  if (url.endsWith('/health')) return response(200, { ok: true, serial: '', online: false });
  return response(200, {});
};

test('periodic polls pause while the tab is hidden', async () => {
  const ui = await loadWirelessApp({ fetchImpl });
  await ui.ready();
  requests.length = 0;

  ui.document.hidden = true;
  await ui.api.pollAll();
  assert.equal(ui.requests.length, 0, 'no bridge requests while the tab is hidden');

  ui.document.hidden = false;
  await ui.api.pollAll();
  assert.equal(requests.some((url) => url.endsWith('/health')), true);
});

test('device polling pauses while the tab is hidden', async () => {
  const ui = await loadWirelessApp({ fetchImpl });
  await ui.ready();
  requests.length = 0;

  ui.document.hidden = true;
  await ui.api.pollDevices();
  assert.equal(requests.length, 0);

  ui.document.hidden = false;
  // The harness strips the shared device-selection import, so refreshDevices
  // throws after the fetch; we only assert that the request was made.
  await ui.api.pollDevices().catch(() => {});
  assert.equal(requests.some((url) => url.endsWith('/api/devices')), true);
});
