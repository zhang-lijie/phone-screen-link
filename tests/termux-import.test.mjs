import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatConfigStore } from '../server/chat-config.mjs';
import {
  TERMUX_SOURCES,
  discoverTermuxSources,
  importTermuxConfig,
  parseCodexConfig,
} from '../server/termux-import.mjs';

const CODEX_TOML = `# MiniMax config
model = "MiniMax-M3.1-Flash"
model_provider = "minimax"

[model_providers.minimax]
name = "MiniMax (China)"
base_url = "https://api.minimax.cn/v1"
experimental_bearer_token = "sk-real-key"
wire_api = "responses"
`;

function tempChatConfig(t) {
  const dir = mkdtempSync(join(tmpdir(), 'termux-import-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return createChatConfigStore({ file: join(dir, 'chat.json') });
}

function fakeAdb(files) {
  return {
    async shell(args, serial) {
      assert.equal(serial, 'TEST-SERIAL');
      assert.deepEqual(args.slice(0, 3), ['run-as', 'com.termux', 'cat']);
      const path = args[3];
      if (!Object.hasOwn(files, path)) {
        const err = new Error('No such file or directory');
        err.code = 'ENOENT';
        throw err;
      }
      return files[path];
    },
  };
}

test('termux import: parses codex provider base url, model and token', () => {
  assert.deepEqual(parseCodexConfig(CODEX_TOML), {
    model: 'MiniMax-M3.1-Flash',
    baseUrl: 'https://api.minimax.cn/v1',
    apiKey: 'sk-real-key',
    warning: null,
  });
});

test('termux import: placeholder token is reported as unusable', () => {
  const toml = CODEX_TOML.replace('sk-real-key', '<MINIMAX_API_KEY>');
  const parsed = parseCodexConfig(toml);
  assert.equal(parsed.apiKey, '');
  assert.match(parsed.warning, /占位符/);
});

test('termux import: discovery lists only configured sources that exist on the phone', async () => {
  const codexPath = TERMUX_SOURCES.find((s) => s.id === 'codex').path;
  const found = await discoverTermuxSources({
    adb: fakeAdb({ [codexPath]: CODEX_TOML }),
    serial: 'TEST-SERIAL',
  });
  assert.deepEqual(found.map((s) => [s.id, s.found]), [['codex', true]]);
});

test('termux import: selected source is saved into chat config without echoing the key', async (t) => {
  const codexPath = TERMUX_SOURCES.find((s) => s.id === 'codex').path;
  const chatConfig = tempChatConfig(t);
  const result = await importTermuxConfig({
    adb: fakeAdb({ [codexPath]: CODEX_TOML }),
    serial: 'TEST-SERIAL',
    sourceId: 'codex',
    chatConfig,
  });

  assert.equal(result.ok, true);
  assert.equal(result.sourceId, 'codex');
  assert.deepEqual(result.patch, {
    enabled: true,
    baseUrl: 'https://api.minimax.cn/v1',
    model: 'MiniMax-M3.1-Flash',
  });
  assert.equal(JSON.stringify(result).includes('sk-real-key'), false);
  assert.equal(chatConfig.load().apiKey, 'sk-real-key');
  assert.equal(chatConfig.publicConfig().hasApiKey, true);
});

test('termux import: missing source reports failure without changing config', async (t) => {
  const chatConfig = tempChatConfig(t);
  const result = await importTermuxConfig({
    adb: fakeAdb({}),
    serial: 'TEST-SERIAL',
    sourceId: 'codex',
    chatConfig,
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /run-as|读取|失败/);
  assert.equal(chatConfig.load().enabled, false);
});
