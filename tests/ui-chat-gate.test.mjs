import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHAT_FONT_SCALE_KEY, CHAT_SIZE_KEY } from '../shared/keys.mjs';
import { response, loadWirelessApp } from './ui-app-harness.mjs';

const GHOST_OFF = { available: false, uvAvailable: true, needsUvInstall: false, reason: 'ghost 尚未安装' };
const GHOST_ON = { available: true, uvAvailable: true, needsUvInstall: false, reason: null };
const MODEL_OFF = { available: false, reason: '未配置 API Key' };
const MODEL_ON = { available: true, reason: null };

function baseFetch(ghost, model) {
  return async (url) => {
    if (url.endsWith('/api/chat-config')) return response(200, { enabled: false });
    if (url.endsWith('/api/wireless')) {
      return response(200, { mode: 'usb', serial: 'USB123456', online: true });
    }
    if (url.endsWith('/api/chat-preflight')) return response(200, { ghost, model });
    if (url.endsWith('/api/chat-preflight/ghost/install')) return response(200, { ok: true });
    return response(200, {});
  };
}

async function loadApp({ ghost = GHOST_ON, model = MODEL_ON, extraFetch = null } = {}) {
  const requests = [];
  const base = baseFetch(ghost, model);
  const app = await loadWirelessApp({
    fetchImpl: async (url, options = {}) => {
      requests.push({ url, options });
      if (extraFetch) {
        const custom = extraFetch(url, options);
        if (custom) return custom;
      }
      return base(url, options);
    },
  });
  return { ...app, requests };
}

test('chat resize handle changes panel size and saves it', async () => {
  const { document, storage } = await loadApp();
  const panel = document.getElementById('chat-panel');
  const handle = document.getElementById('chat-resize');
  const pointer = (type, x, y) => ({
    type, button: 0, pointerId: 7, clientX: x, clientY: y, preventDefault() {},
  });

  await handle.dispatch('pointerdown', pointer('pointerdown', 100, 100));
  await handle.dispatch('pointermove', pointer('pointermove', 150, 130));
  await handle.dispatch('pointerup', pointer('pointerup', 150, 130));

  assert.equal(panel.style.width, '430px');
  assert.equal(panel.style.height, '600px');
  assert.deepEqual(JSON.parse(storage.getItem(CHAT_SIZE_KEY)), { width: 430, height: 600 });
});

test('streamed events append to the transcript in arrival order', async () => {
  const { document, api, ready } = await loadApp({
    extraFetch: (url, options) => {
      if (url.endsWith('/api/chat-config') && !options.method) {
        return response(200, { enabled: true, baseUrl: 'https://x/v1', model: 'm', hasApiKey: true });
      }
      if (url.endsWith('/chat/stream')) {
        return sseResponse([
          { type: 'reasoning', delta: '先想' },
          { type: 'tool', name: 'get_phone_state', args: {} },
          { type: 'content', delta: '前半句' },
          { type: 'tool_result', name: 'get_phone_state', ok: true, summary: '状态已获取' },
          { type: 'content', delta: '最后一句' },
          { type: 'done' },
        ]);
      }
      return null;
    },
  });
  api.setLanguage('zh');
  document.getElementById('chat-input').value = 'hi';
  await document.getElementById('chat-form').dispatch('submit', { preventDefault() {} });
  await ready();
  await ready();

  const messages = document.getElementById('chat-messages');
  const assistant = messages.children.find((child) => child.className.includes('chat-msg--assistant'));
  const transcript = assistant.children.find((child) => child.className.includes('chat-transcript'));
  assert.ok(transcript, 'single chronological transcript exists');
  const kinds = transcript.children.map((child) => child.className.match(/chat-line--(\w+)/)?.[1]);
  assert.deepEqual(kinds, ['reasoning', 'tool', 'reply', 'tool', 'reply']);
  assert.match(textOf(transcript.children.at(-1)), /最后一句/);
});

test('stop button aborts the stream and keeps the partial reply', async () => {
  let streamSignal;
  const { document, api, ready } = await loadApp({
    extraFetch: (url, options) => {
      if (url.endsWith('/api/chat-config') && !options.method) {
        return response(200, { enabled: true, baseUrl: 'https://x/v1', model: 'm', hasApiKey: true });
      }
      if (url.endsWith('/chat/stream')) {
        streamSignal = options.signal;
        return {
          ok: true,
          status: 200,
          body: {
            getReader: () => ({
              read: async () => {
                if (streamSignal.aborted) return { done: true };
                return new Promise((resolve) => {
                  streamSignal.addEventListener('abort', () => resolve({ done: true }), { once: true });
                });
              },
            }),
          },
        };
      }
      return null;
    },
  });
  api.setLanguage('zh');
  const stop = document.getElementById('chat-stop');
  const send = document.getElementById('chat-send');
  assert.equal(stop.disabled, true);

  document.getElementById('chat-input').value = 'hi';
  await document.getElementById('chat-form').dispatch('submit', { preventDefault() {} });
  await ready();
  assert.equal(stop.disabled, false);
  assert.equal(send.disabled, true);

  await stop.click();
  await ready();

  assert.equal(streamSignal.aborted, true);
  assert.equal(send.disabled, false);
  assert.equal(stop.disabled, true);
  assert.equal(document.getElementById('chat-panel').classList.contains('chat-working'), false);
  const messages = document.getElementById('chat-messages');
  assert.ok(messages.children.some((child) => child.className.includes('chat-msg--assistant')));
});

test('chat panel glows while the model is thinking', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reads = 0;
  const { document, api, ready } = await loadApp({
    extraFetch: (url, options) => {
      if (url.endsWith('/api/chat-config') && !options.method) {
        return response(200, { enabled: true, baseUrl: 'https://x/v1', model: 'm', hasApiKey: true });
      }
      if (url.endsWith('/chat/stream')) {
        return {
          ok: true,
          status: 200,
          body: {
            getReader: () => ({
              read: async () => {
                reads += 1;
                if (reads === 1) {
                  return {
                    done: false,
                    value: new TextEncoder().encode(
                      'event: reasoning\ndata: {"type":"reasoning","delta":"想"}\n\n',
                    ),
                  };
                }
                if (reads === 2) {
                  await gate;
                  return {
                    done: false,
                    value: new TextEncoder().encode('event: done\ndata: {"type":"done"}\n\n'),
                  };
                }
                return { done: true };
              },
            }),
          },
        };
      }
      return null;
    },
  });
  api.setLanguage('zh');
  const panel = document.getElementById('chat-panel');
  document.getElementById('chat-input').value = 'hi';
  await document.getElementById('chat-form').dispatch('submit', { preventDefault() {} });
  await ready();
  assert.equal(panel.classList.contains('chat-working'), true);

  release();
  await ready();
  assert.equal(panel.classList.contains('chat-working'), false);
});

test('chat header font buttons scale message text and remember the choice', async () => {
  const { document, storage } = await loadApp();
  const messages = document.getElementById('chat-messages');
  const increase = document.getElementById('chat-font-increase');
  const decrease = document.getElementById('chat-font-decrease');

  await increase.click();
  assert.equal(messages.style.values.get('--chat-message-scale'), '1.1');
  await decrease.click();
  assert.equal(messages.style.values.get('--chat-message-scale'), '1');

  for (let i = 0; i < 10; i += 1) await decrease.click();
  assert.equal(messages.style.values.get('--chat-message-scale'), '0.8');
  assert.equal(decrease.disabled, true);
  assert.equal(storage.getItem(CHAT_FONT_SCALE_KEY), '0.8');

  for (let i = 0; i < 20; i += 1) await increase.click();
  assert.equal(messages.style.values.get('--chat-message-scale'), '1.6');
  assert.equal(increase.disabled, true);
});

test('stop and clear icons are doubled while their buttons keep the normal footprint', () => {
  const css = readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');
  const buttonRule = /#chat-stop,\s*\n?#chat-clear\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.doesNotMatch(buttonRule, /width:\s*\d/, 'button width must stay automatic');
  assert.doesNotMatch(buttonRule, /height:\s*\d/, 'button height must stay automatic');
  assert.match(buttonRule, /padding:\s*0 6px/);
  const svgRule = /#chat-stop svg,\s*\n?#chat-clear svg\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(svgRule, /width:\s*24px/);
  assert.match(svgRule, /height:\s*24px/);
});

test('clear button sits after stop in the form and all chat buttons have tooltips', async () => {
  const { document, api } = await loadApp();
  api.setLanguage('zh');

  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(
    html.indexOf('id="chat-stop"') < html.indexOf('id="chat-clear"')
      && html.indexOf('id="chat-clear"') < html.indexOf('</form>'),
  );
  const clear = document.getElementById('chat-clear');
  assert.equal(clear.textContent.trim(), '');

  const labels = {
    'chat-font-decrease': '缩小消息文字',
    'chat-font-increase': '放大消息文字',
    'chat-dock': '与画面并排显示',
    'chat-close': '关闭聊天',
    'chat-send': '发送',
    'chat-stop': '停止生成',
    'chat-clear': '清空对话',
  };
  for (const [id, label] of Object.entries(labels)) {
    const button = document.getElementById(id);
    assert.equal(button.title, label, `${id} has a localized tooltip`);
    assert.equal(button.getAttribute('aria-label'), label, `${id} has an aria label`);
  }

  const messages = document.getElementById('chat-messages');
  const bubble = document.createElement('div');
  bubble.className = 'chat-msg';
  messages.appendChild(bubble);
  await clear.click();
  assert.equal(messages.children.length, 0);
});

test('chat icon stays visible even when chat is disabled', async () => {
  const { document } = await loadApp({ model: MODEL_OFF });
  assert.equal(document.getElementById('chat-fab').hidden, false);
});

test('clicking chat with ghost unavailable opens the preflight prompt', async () => {
  const { document, requests } = await loadApp({ ghost: GHOST_OFF });
  await document.getElementById('chat-fab').click();

  assert.equal(document.getElementById('chat-gate-overlay').hidden, false);
  assert.equal(document.getElementById('chat-panel').hidden, true);
  assert.equal(document.getElementById('chat-gate-install').hidden, false);
  assert.ok(requests.some((request) => request.url.endsWith('/api/chat-preflight')));
});

test('installing ghost retries the preflight and opens chat when both checks pass', async () => {
  let ghost = GHOST_OFF;
  const requests = [];
  const { document } = await loadWirelessApp({
    fetchImpl: async (url, options = {}) => {
      requests.push({ url, options });
      return baseFetch(ghost, MODEL_ON)(url, options);
    },
  });
  await document.getElementById('chat-fab').click();
  assert.equal(document.getElementById('chat-gate-overlay').hidden, false);

  // Simulate a successful install: the next preflight now sees ghost working.
  ghost = GHOST_ON;
  await document.getElementById('chat-gate-install').click();

  assert.equal(document.getElementById('chat-gate-overlay').hidden, true);
  assert.equal(document.getElementById('chat-panel').hidden, false);
  assert.ok(requests.some((request) => request.url.endsWith('/api/chat-preflight/ghost/install')));
});

test('the settings button closes the prompt and opens the settings panel', async () => {
  const { document } = await loadApp({ model: MODEL_OFF });
  await document.getElementById('chat-fab').click();
  assert.equal(document.getElementById('chat-gate-overlay').hidden, false);

  await document.getElementById('chat-gate-settings').click();

  assert.equal(document.getElementById('chat-gate-overlay').hidden, true);
  assert.equal(document.getElementById('settings-overlay').hidden, false);
  assert.equal(document.getElementById('chat-panel').hidden, true);
});

function sseResponse(events) {
  const encoder = new TextEncoder();
  const chunks = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  let index = 0;
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        async read() {
          if (index >= chunks.length) return { done: true };
          return { done: false, value: encoder.encode(chunks[index++]) };
        },
      }),
    },
  };
}

function textOf(element) {
  const own = typeof element.textContent === 'string' ? element.textContent : '';
  return own + (element.children ?? []).map(textOf).join('');
}

test('chat replies stream reasoning, tool details and the answer into a collapsible block', async () => {
  const { document, api, ready } = await loadApp({
    extraFetch: (url, options) => {
      if (url.endsWith('/api/chat-config') && !options.method) {
        return response(200, { enabled: true, baseUrl: 'https://x/v1', model: 'm', hasApiKey: true });
      }
      if (url.endsWith('/chat/stream')) {
        return sseResponse([
          { type: 'reasoning', delta: '先点击屏幕' },
          { type: 'tool', name: 'tap', args: { x: 1, y: 2 } },
          { type: 'tool_result', name: 'tap', ok: true, summary: 'tapped ok' },
          { type: 'content', delta: '点好了' },
          { type: 'done' },
        ]);
      }
      return null;
    },
  });
  api.setLanguage('zh');
  document.getElementById('chat-input').value = '帮我点一下';
  await document.getElementById('chat-send').click();
  // The form submit listener triggers on the form, not the button in the harness.
  await document.getElementById('chat-form').dispatch('submit', { preventDefault() {} });
  await ready();

  const messages = document.getElementById('chat-messages');
  const assistant = messages.children.find((child) => child.className.includes('chat-msg--assistant'));
  assert.ok(assistant, 'assistant bubble exists');
  const transcript = assistant.children.find((child) => child.className.includes('chat-transcript'));
  assert.ok(transcript, 'transcript exists');
  assert.ok(textOf(transcript).includes('先点击屏幕'));
  assert.ok(textOf(transcript).includes('tap'));
  assert.ok(textOf(transcript).includes('tapped ok'));
  assert.ok(textOf(transcript).includes('点好了'));

  const toggle = assistant.children.find((child) => child.className.includes('chat-thinking-toggle'));
  assert.equal(assistant.classList.contains('chat-collapsed'), false);
  await toggle.click();
  assert.equal(assistant.classList.contains('chat-collapsed'), true);
});

test('saving chat settings tests the model first and enables chat only when it passes', async () => {
  let saved = null;
  const { document, requests, api } = await loadApp({
    extraFetch: (url, options) => {
      if (url.endsWith('/api/chat-preflight/model/test')) return response(200, { ok: true });
      if (url.endsWith('/api/chat-config') && options.method === 'POST') {
        saved = JSON.parse(options.body);
        return response(200, { enabled: true, baseUrl: saved.baseUrl, model: saved.model, hasApiKey: true });
      }
      return null;
    },
  });
  api.setLanguage('zh');
  document.getElementById('set-chat-base-url').value = 'https://api.minimax.cn/v1';
  document.getElementById('set-chat-model').value = 'MiniMax-M3.1-Flash';

  await document.getElementById('chat-settings-save').click();

  assert.equal(saved.enabled, true);
  assert.ok(requests.some((request) => request.url.endsWith('/api/chat-preflight/model/test')));
  assert.match(document.getElementById('chat-settings-status').textContent, /测试通过/);
});

test('saving chat settings keeps chat disabled when the model test fails', async () => {
  let saved = null;
  const { document, api } = await loadApp({
    extraFetch: (url, options) => {
      if (url.endsWith('/api/chat-preflight/model/test')) {
        return response(200, { ok: false, reason: '模型接口返回 401' });
      }
      if (url.endsWith('/api/chat-config') && options.method === 'POST') {
        saved = JSON.parse(options.body);
        return response(200, { enabled: false, baseUrl: saved.baseUrl, model: saved.model, hasApiKey: true });
      }
      return null;
    },
  });

  api.setLanguage('zh');
  await document.getElementById('chat-settings-save').click();

  assert.equal(saved.enabled, false);
  assert.match(document.getElementById('chat-settings-status').textContent, /测试失败|401/);
});

test('the settings import button fetches the sources then imports the selected one', async () => {
  let imported = null;
  const { document, requests } = await loadApp({
    extraFetch: (url, options) => {
      if (url.endsWith('/api/chat-preflight/import-sources')) {
        return response(200, { sources: [{ id: 'codex', label: 'Codex', found: true }] });
      }
      if (url.endsWith('/api/chat-preflight/model/import')) {
        imported = JSON.parse(options.body);
        return response(200, {
          ok: true, sourceId: 'codex', label: 'Codex',
          patch: { enabled: true, baseUrl: 'https://example.test/v1', model: 'demo' },
          warnings: [],
        });
      }
      return null;
    },
  });

  await document.getElementById('chat-settings-import').click();
  await document.getElementById('chat-settings-import-confirm').click();

  assert.deepEqual(imported, { sourceId: 'codex' });
  assert.match(document.getElementById('chat-settings-import-status').textContent, /Codex/);
  assert.ok(requests.some((request) => request.url.endsWith('/api/chat-preflight/import-sources')));
});
