import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWirelessApp, response } from './ui-app-harness.mjs';

const fetchImpl = async (url) => {
  if (url.endsWith('/api/chat-config')) return response(200, { enabled: false });
  return response(200, {});
};

test('stream scroll writes are rAF-batched into one frame', async () => {
  const ui = await loadWirelessApp({ fetchImpl });
  const messages = ui.document.getElementById('chat-messages');
  messages.scrollHeight = 4321;
  messages.scrollTop = 0;
  ui.api.flushFrames(); // drop frames queued during boot

  ui.api.scheduleChatScroll();
  ui.api.scheduleChatScroll();
  ui.api.scheduleChatScroll();
  assert.equal(ui.api.pendingFrames(), 1, 'three deltas must queue a single frame');
  assert.equal(messages.scrollTop, 0, 'no synchronous layout read before the frame');

  const flushed = ui.api.flushFrames();
  assert.equal(flushed, 1);
  assert.equal(messages.scrollTop, 4321);
  assert.equal(ui.api.pendingFrames(), 0);
});

test('a new scroll can be scheduled after the previous frame ran', async () => {
  const ui = await loadWirelessApp({ fetchImpl });
  const messages = ui.document.getElementById('chat-messages');
  ui.api.flushFrames();

  ui.api.scheduleChatScroll();
  ui.api.flushFrames();
  messages.scrollHeight = 999;
  ui.api.scheduleChatScroll();
  assert.equal(ui.api.pendingFrames(), 1);
  ui.api.flushFrames();
  assert.equal(messages.scrollTop, 999);
});
