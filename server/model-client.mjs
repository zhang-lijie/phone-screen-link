// Thin client for an OpenAI-compatible /v1/chat/completions endpoint.
// fetch is injected so callers (and tests) control the transport.

export const DEFAULT_BASE_URL = 'http://192.168.3.123:8080/v1';

// OpenAI-compatible streaming: each SSE `data:` payload contributes one token
// chunk. Tool calls arrive fragmented across chunks and are keyed by `index`,
// so they are assembled here before the caller acts on them.
export async function chatCompletionStream({
  baseUrl = DEFAULT_BASE_URL,
  model,
  apiKey = '',
  messages = [],
  tools = [],
  fetchImpl = fetch,
  signal,
  onEvent = () => {},
} = {}) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', stream: true }),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    const raw = await response.text();
    throw new Error(`Model API error ${response.status}: ${raw.slice(0, 500)}`);
  }

  const calls = new Map();
  let finished = false;
  const emitDone = () => {
    if (finished) return;
    finished = true;
    onEvent({
      type: 'done',
      toolCalls: [...calls.values()].map((call) => ({
        id: call.id,
        name: call.name,
        arguments: parseArguments(call.arguments, call.name),
      })),
    });
  };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        emitDone();
        return;
      }
      let payload;
      try {
        payload = JSON.parse(data);
      } catch {
        continue;
      }
      const delta = payload?.choices?.[0]?.delta ?? {};
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
        onEvent({ type: 'reasoning', delta: delta.reasoning_content });
      }
      if (typeof delta.content === 'string' && delta.content !== '') {
        onEvent({ type: 'content', delta: delta.content });
      }
      for (const part of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        const index = part?.index ?? 0;
        const call = calls.get(index) ?? { id: '', name: '', arguments: '' };
        if (typeof part?.id === 'string' && part.id) call.id = part.id;
        if (typeof part?.function?.name === 'string') call.name += part.function.name;
        if (typeof part?.function?.arguments === 'string') call.arguments += part.function.arguments;
        calls.set(index, call);
      }
    }
  }
  emitDone();
}

function parseArguments(raw, name) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    console.warn(`[model-client] Invalid arguments for tool ${name}: expected an object`);
    return {};
  } catch {
    console.warn(`[model-client] Invalid arguments JSON for tool ${name}: ${String(raw).slice(0, 200)}`);
    return {};
  }
}

export async function chatCompletion({
  baseUrl = DEFAULT_BASE_URL,
  model,
  apiKey = '',
  messages = [],
  tools = [],
  fetchImpl = fetch,
  signal,
} = {}) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model, messages, tools, tool_choice: 'auto' }),
    ...(signal ? { signal } : {}),
  });

  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`Model API error ${response.status}: ${raw.slice(0, 500)}`);
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error(`Model API returned invalid JSON: ${raw.slice(0, 500)}`);
  }

  const message = payload?.choices?.[0]?.message ?? {};
  const content = typeof message.content === 'string' ? message.content : null;

  const toolCalls = [];
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const fn = call?.function ?? {};
    toolCalls.push({
      id: call?.id ?? '',
      name: fn.name ?? '',
      arguments: parseArguments(fn.arguments, fn.name),
    });
  }

  return { content, toolCalls };
}
