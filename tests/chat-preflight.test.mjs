import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatConfigStore } from '../server/chat-config.mjs';
import { createChatPreflight, defaultRunCommand } from '../server/chat-preflight.mjs';

function tempConfig(t) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return createChatConfigStore({ file: join(dir, 'chat.json') });
}

function runner(results) {
  return async (command, args) => {
    const key = [command, ...args].join(' ');
    if (!Object.hasOwn(results, key)) throw new Error(`unexpected command: ${key}`);
    const value = results[key];
    if (value instanceof Error) throw value;
    return { stdout: value, stderr: '' };
  };
}

const GHOST_HELP = 'uvx --from ghost-in-the-droid android-agent-mcp --help';

test('default command runner is async and keeps the event loop responsive', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-runner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'holder.mjs');
  writeFileSync(script, `import { spawn } from 'node:child_process';\nspawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'inherit' }).unref();\n`);

  // A synchronous runner (spawnSync) would freeze the loop: the ticker below
  // could not fire until the command returned. Async must let it tick.
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 50);
  try {
    await defaultRunCommand(process.execPath, [script], 1500);
  } finally {
    clearInterval(ticker);
  }
  assert.ok(ticks > 1, `event loop must stay responsive during the command (ticks=${ticks})`);
});

test('preflight: reports uv missing when uvx cannot run', async (t) => {
  const preflight = createChatPreflight({
    chatConfig: tempConfig(t),
    runCommand: async () => { throw new Error('uvx not found'); },
  });
  const result = await preflight.checkGhost();
  assert.equal(result.available, false);
  assert.equal(result.uvAvailable, false);
  assert.equal(result.needsUvInstall, true);
  assert.match(result.reason, /uv/);
});

test('preflight: reports ghost missing when uvx is present but the package is not', async (t) => {
  const preflight = createChatPreflight({
    chatConfig: tempConfig(t),
    runCommand: runner({
      'uvx --version': 'uvx 0.8.0',
      [GHOST_HELP]: new Error('No package named ghost-in-the-droid'),
    }),
  });
  const result = await preflight.checkGhost();
  assert.equal(result.available, false);
  assert.equal(result.uvAvailable, true);
  assert.equal(result.needsUvInstall, false);
  assert.match(result.reason, /ghost/i);
});

test('preflight: uses the live MCP session when one is available', async (t) => {
  const preflight = createChatPreflight({
    chatConfig: tempConfig(t),
    chatRuntime: { isAvailable: () => true, ensure: async () => {} },
    runCommand: async () => { throw new Error('must not run'); },
  });
  const result = await preflight.checkGhost();
  assert.equal(result.available, true);
  assert.equal(result.uvAvailable, true);
});

test('preflight: installGhost installs ghost then reconnects the MCP runtime', async (t) => {
  const calls = [];
  const preflight = createChatPreflight({
    chatConfig: tempConfig(t),
    chatRuntime: {
      isAvailable: () => false,
      ensure: async () => { calls.push('reconnect'); },
    },
    runCommand: async (command, args) => {
      calls.push([command, ...args].join(' '));
      return { stdout: 'usage', stderr: '' };
    },
  });
  const result = await preflight.installGhost();
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(calls, [GHOST_HELP, 'reconnect']);
});

test('preflight: installGhost reports failure when the download fails', async (t) => {
  const preflight = createChatPreflight({
    chatConfig: tempConfig(t),
    runCommand: async () => { throw new Error('network down'); },
  });
  const result = await preflight.installGhost();
  assert.equal(result.ok, false);
  assert.match(result.error, /network down/);
});

test('preflight: model check rejects an incomplete config without probing', async (t) => {
  const preflight = createChatPreflight({
    chatConfig: tempConfig(t),
    runCommand: async () => ({ stdout: '', stderr: '' }),
  });
  const result = await preflight.checkModel();
  assert.equal(result.available, false);
  assert.match(result.reason, /启用|配置|Key/);
});

test('preflight: model check sends one tiny request with the stored key', async (t) => {
  const chatConfig = tempConfig(t);
  chatConfig.save({
    enabled: true,
    baseUrl: 'https://api.example.test/v1',
    model: 'demo-model',
    apiKey: 'sk-secret',
  });
  let seen;
  const preflight = createChatPreflight({
    chatConfig,
    runCommand: async () => ({ stdout: '', stderr: '' }),
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: 'pong' } }] }),
      };
    },
  });
  const result = await preflight.checkModel();
  assert.equal(result.available, true);
  assert.equal(seen.url, 'https://api.example.test/v1/chat/completions');
  assert.equal(seen.init.headers.authorization, 'Bearer sk-secret');
  assert.equal(JSON.parse(seen.init.body).max_tokens, 1);
});

test('preflight: testModel probes the submitted values instead of the saved ones', async (t) => {
  const chatConfig = tempConfig(t);
  chatConfig.save({
    enabled: false,
    baseUrl: 'https://saved.example.test/v1',
    model: 'saved-model',
    apiKey: 'sk-saved',
  });
  let seen;
  const preflight = createChatPreflight({
    chatConfig,
    runCommand: async () => ({ stdout: '', stderr: '' }),
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });

  const result = await preflight.testModel({
    baseUrl: 'https://candidate.example.test/v1/',
    model: 'candidate-model',
    apiKey: 'sk-candidate',
  });

  assert.deepEqual(result, { ok: true });
  assert.equal(seen.url, 'https://candidate.example.test/v1/chat/completions');
  assert.equal(JSON.parse(seen.init.body).model, 'candidate-model');
  assert.equal(seen.init.headers.authorization, 'Bearer sk-candidate');
});

test('preflight: testModel keeps the stored key when the form leaves it blank', async (t) => {
  const chatConfig = tempConfig(t);
  chatConfig.save({
    enabled: false,
    baseUrl: 'https://saved.example.test/v1',
    model: 'saved-model',
    apiKey: 'sk-saved',
  });
  const seen = [];
  const preflight = createChatPreflight({
    chatConfig,
    runCommand: async () => ({ stdout: '', stderr: '' }),
    fetchImpl: async (url, init) => {
      seen.push(init.headers.authorization);
      return { ok: false, status: 401, text: async () => 'unauthorized' };
    },
  });

  const result = await preflight.testModel({
    baseUrl: 'https://saved.example.test/v1',
    model: 'saved-model',
    apiKey: '',
  });

  assert.equal(result.ok, false);
  assert.match(result.reason, /401/);
  assert.deepEqual(seen, ['Bearer sk-saved']);
});

test('preflight: model check succeeds without an API key (LAN servers need no auth)', async (t) => {
  const chatConfig = tempConfig(t);
  chatConfig.save({
    enabled: true,
    baseUrl: 'http://192.168.3.123:8080/v1',
    model: 'local',
    apiKey: '',
  });
  let seen;
  const preflight = createChatPreflight({
    chatConfig,
    runCommand: async () => ({ stdout: '', stderr: '' }),
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });
  const result = await preflight.checkModel();
  assert.equal(result.available, true);
  assert.equal(seen.url, 'http://192.168.3.123:8080/v1/chat/completions');
  assert.equal(seen.init.headers.authorization, undefined);
});

test('preflight: testModel probes without a key when none is stored or typed', async (t) => {
  const chatConfig = tempConfig(t);
  let seen;
  const preflight = createChatPreflight({
    chatConfig,
    runCommand: async () => ({ stdout: '', stderr: '' }),
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });
  const result = await preflight.testModel({
    baseUrl: 'http://192.168.3.123:8080/v1',
    model: 'local',
    apiKey: '',
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(seen.init.headers.authorization, undefined);
});

test('preflight: testModel never sends the stored key to a different baseUrl', async (t) => {
  const chatConfig = tempConfig(t);
  chatConfig.save({
    enabled: true,
    baseUrl: 'https://saved.example.test/v1',
    model: 'saved-model',
    apiKey: 'sk-saved',
  });
  const seen = [];
  const preflight = createChatPreflight({
    chatConfig,
    runCommand: async () => ({ stdout: '', stderr: '' }),
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization });
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });

  await preflight.testModel({
    baseUrl: 'https://attacker.example.test/v1',
    model: 'candidate-model',
    apiKey: '',
  });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://attacker.example.test/v1/chat/completions');
  assert.equal(seen[0].authorization, undefined, 'stored key must not leave the configured host');
});

test('preflight: testModel rejects a non-http baseUrl without probing', async (t) => {
  const chatConfig = tempConfig(t);
  let fetched = false;
  const preflight = createChatPreflight({
    chatConfig,
    runCommand: async () => ({ stdout: '', stderr: '' }),
    fetchImpl: async () => { fetched = true; return { ok: true, status: 200, text: async () => '{}' }; },
  });
  const result = await preflight.testModel({
    baseUrl: 'file:///etc/passwd',
    model: 'demo',
    apiKey: 'sk-typed',
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /http/);
  assert.equal(fetched, false);
});

test('preflight: a failing model endpoint is reported with its status', async (t) => {
  const chatConfig = tempConfig(t);
  chatConfig.save({
    enabled: true,
    baseUrl: 'https://api.example.test/v1',
    model: 'demo-model',
    apiKey: 'sk-secret',
  });
  const preflight = createChatPreflight({
    chatConfig,
    runCommand: async () => ({ stdout: '', stderr: '' }),
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'unauthorized' }),
  });
  const result = await preflight.checkModel();
  assert.equal(result.available, false);
  assert.match(result.reason, /401/);
});
