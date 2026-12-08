// Import a model configuration from an agent running inside Termux on the
// connected phone. Codex is the first supported source; SOURCES is a registry
// so more agents can be added without changing the bridge or the UI.
//
// Files under /data/data/com.termux are only reachable through `run-as`, which
// works when Termux is debuggable (the common Termux/F-Droid build). Failures
// are reported, never logged with file contents.

export const TERMUX_HOME = '/data/data/com.termux/files/home';

export const TERMUX_SOURCES = Object.freeze([
  Object.freeze({ id: 'codex', label: 'Codex', path: `${TERMUX_HOME}/.codex/config.toml` }),
]);

function stripComment(line) {
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"' && line[i - 1] !== '\\') quoted = !quoted;
    if (ch === '#' && !quoted) return line.slice(0, i);
  }
  return line;
}

function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed[0] === '"' && trimmed.at(-1) === '"') {
    return trimmed.slice(1, -1).replace(/\\"/g, '"');
  }
  return trimmed;
}

function parseToml(text) {
  const root = {};
  let current = root;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      const parts = section[1].trim().split('.');
      current = root;
      for (const part of parts) {
        current[part] = current[part] ?? {};
        current = current[part];
      }
      continue;
    }
    const eq = line.indexOf('=');
    if (eq > 0) current[line.slice(0, eq).trim()] = unquote(line.slice(eq + 1));
  }
  return root;
}

function isPlaceholder(key) {
  return !key || /^<[^>]+>$/.test(key) || /your[_-]?key/i.test(key);
}

export function parseCodexConfig(text) {
  const toml = parseToml(text);
  const providerName = toml.model_provider;
  const provider = providerName && typeof toml.model_providers === 'object'
    ? toml.model_providers[providerName]
    : null;
  const candidate = provider?.experimental_bearer_token ?? provider?.api_key ?? '';
  const apiKey = isPlaceholder(candidate) ? '' : candidate;
  return {
    model: typeof toml.model === 'string' ? toml.model : '',
    baseUrl: typeof provider?.base_url === 'string' ? provider.base_url : '',
    apiKey,
    warning: !apiKey ? '配置文件中的 API Key 缺失或为占位符，请补填真实密钥' : null,
  };
}

async function readSource({ adb, serial, source }) {
  const text = await adb.shell(['run-as', 'com.termux', 'cat', source.path], serial);
  return String(text);
}

export async function discoverTermuxSources({ adb, serial, sources = TERMUX_SOURCES } = {}) {
  const results = [];
  for (const source of sources) {
    let found = false;
    try {
      found = Boolean((await readSource({ adb, serial, source })).trim());
    } catch {
      found = false;
    }
    results.push({ ...source, found });
  }
  return results;
}

export async function importTermuxConfig({
  adb,
  serial,
  sourceId = 'codex',
  chatConfig,
  sources = TERMUX_SOURCES,
} = {}) {
  const source = sources.find((item) => item.id === sourceId);
  if (!source) return { ok: false, error: `未知的配置来源: ${sourceId}` };
  let text;
  try {
    text = await readSource({ adb, serial, source });
  } catch (err) {
    return { ok: false, sourceId, error: `读取手机配置失败（run-as ${source.path}）: ${err.message}` };
  }
  const parsed = parseCodexConfig(text);
  if (!parsed.baseUrl || !parsed.model) {
    return { ok: false, sourceId, error: '配置中缺少 base_url 或模型名称' };
  }
  const patch = {
    enabled: Boolean(parsed.apiKey),
    baseUrl: parsed.baseUrl,
    model: parsed.model,
  };
  chatConfig.save({ ...patch, apiKey: parsed.apiKey });
  return {
    ok: true,
    sourceId,
    label: source.label,
    patch,
    warnings: parsed.warning ? [parsed.warning] : [],
  };
}
