// Preflight checks for the chat entry point. Kept independent of the bridge
// transport so every branch (uv missing, ghost missing, model unreachable) is
// testable with injected commands and fetch.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const GHOST_COMMAND = 'uvx';
export const GHOST_ARGS = Object.freeze(['--from', 'ghost-in-the-droid', 'android-agent-mcp']);
const PROBE_TIMEOUT_MS = 12_000;
const INSTALL_TIMEOUT_MS = 180_000;

const execFileAsync = promisify(execFile);

function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    // Credentials in a URL would leak into logs and make the host ambiguous.
    if (url.username || url.password) return null;
    return value.trim().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

// execFile waits for piped stdout/stderr to close, which a lingering child
// process can hold open long after `uvx --help` has finished. We only need the
// exit status here, so ignore stdio entirely. Async so a slow `uvx` (first-run
// download, 180s install) never blocks the bridge's event loop.
export async function defaultRunCommand(command, args, timeoutMs) {
  try {
    await execFileAsync(command, args, { timeout: timeoutMs, stdio: 'ignore' });
    return { stdout: '', stderr: '' };
  } catch (err) {
    if (err?.code === 'ENOENT') throw err;
    throw new Error(`Command failed: ${command} ${args.join(' ')}`);
  }
}

export function createChatPreflight({
  chatConfig,
  chatRuntime = null,
  runCommand = defaultRunCommand,
  fetchImpl = fetch,
  versionTimeoutMs = PROBE_TIMEOUT_MS,
  installTimeoutMs = INSTALL_TIMEOUT_MS,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
} = {}) {
  async function checkGhost() {
    if (chatRuntime?.isAvailable?.() === true) {
      return { available: true, uvAvailable: true, needsUvInstall: false, reason: null };
    }
    let uvAvailable = true;
    try {
      await runCommand(GHOST_COMMAND, ['--version'], versionTimeoutMs);
    } catch {
      uvAvailable = false;
      return {
        available: false,
        uvAvailable,
        needsUvInstall: true,
        reason: '未找到 uvx，请先安装 uv',
      };
    }
    try {
      await runCommand(GHOST_COMMAND, [...GHOST_ARGS, '--help'], versionTimeoutMs);
    } catch {
      return {
        available: false,
        uvAvailable,
        needsUvInstall: false,
        reason: 'ghost 尚未安装或无法启动',
      };
    }
    return { available: true, uvAvailable, needsUvInstall: false, reason: null };
  }

  async function installGhost() {
    try {
      // uvx resolves and caches the package on first use; this is the install
      // step for ghost, which is otherwise an ephemeral uv tool.
      await runCommand(GHOST_COMMAND, [...GHOST_ARGS, '--help'], installTimeoutMs);
      if (chatRuntime?.ensure) await chatRuntime.ensure();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function probeModel(config) {
    if (typeof config.baseUrl !== 'string' || config.baseUrl.trim() === ''
      || typeof config.model !== 'string' || config.model.trim() === '') {
      return { ok: false, reason: '模型地址或名称未配置' };
    }
    const url = normalizeBaseUrl(config.baseUrl);
    if (!url) {
      return { ok: false, reason: '模型地址必须是有效的 http/https URL' };
    }
    const headers = { 'content-type': 'application/json' };
    // API key is optional: many LAN model servers run without auth. Only send
    // the header when a key is configured, and never require one to probe.
    if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
    try {
      const res = await fetchImpl(`${url}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(probeTimeoutMs),
      });
      if (!res.ok) {
        const body = await res.text();
        return {
          ok: false,
          reason: `模型接口返回 ${res.status}${body ? `: ${body.slice(0, 160)}` : ''}`,
        };
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        reason: `无法连接模型接口: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async function checkModel() {
    const config = chatConfig.load();
    if (config.enabled !== true) {
      return { available: false, reason: '聊天未启用，请先在设置中启用' };
    }
    const result = await probeModel(config);
    return result.ok ? { available: true } : { available: false, reason: result.reason };
  }

  // Used when saving settings: probe the values on screen, keeping the stored
  // API key when the password field was left blank.
  async function testModel(candidate = {}) {
    const stored = chatConfig.load();
    const config = { ...stored, ...candidate };
    if (!config.apiKey && stored.apiKey
      && normalizeBaseUrl(config.baseUrl) === normalizeBaseUrl(stored.baseUrl)) {
    config.apiKey = stored.apiKey;
  }
    return probeModel(config);
  }

  return { checkGhost, installGhost, checkModel, testModel };
}
