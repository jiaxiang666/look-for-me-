import { normalizeBaseUrl } from '../shared/config.js';

export function buildChatUrl(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  return `${base}/chat/completions`;
}

export function prepareMessagesForRequest(history = [], { keepReasoningInCurrentTurn = true } = {}) {
  let lastUserIdx = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  return history.map((msg, idx) => {
    if (!msg || typeof msg !== 'object') return msg;
    if (msg.role !== 'assistant') return msg;
    const inCurrentTurn = keepReasoningInCurrentTurn && idx > lastUserIdx;
    if (inCurrentTurn && msg.reasoning_content) {
      return msg;
    }
    const { reasoning_content: _dropped, ...rest } = msg;
    return rest;
  });
}

function mergeToolCallDelta(acc, tcDelta) {
  const idx = Number.isInteger(tcDelta?.index) ? tcDelta.index : 0;
  if (!acc[idx]) {
    acc[idx] = {
      id: tcDelta?.id || `call_${idx}`,
      type: tcDelta?.type || 'function',
      function: {
        name: '',
        arguments: '',
      },
    };
  }
  const entry = acc[idx];
  if (tcDelta?.id) entry.id = tcDelta.id;
  if (tcDelta?.type) entry.type = tcDelta.type;
  if (tcDelta?.function?.name) entry.function.name += tcDelta.function.name;
  if (typeof tcDelta?.function?.arguments === 'string') {
    entry.function.arguments += tcDelta.function.arguments;
  }
}

export async function streamChatCompletion({
  config,
  messages,
  tools,
  signal,
  onDelta,
  fetchImpl = fetch,
}) {
  if (!config?.apiKey) {
    const err = new Error('Missing DeepSeek API Key');
    err.code = 'no-api-key';
    throw err;
  }

  const url = buildChatUrl(config.baseUrl);
  const body = {
    model: config.model || 'deepseek-chat',
    messages,
    stream: true,
  };
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    let detail = '';
    try {
      const text = await res.text();
      try {
        const parsed = JSON.parse(text);
        detail = parsed?.error?.message || parsed?.message || text;
      } catch {
        detail = text;
      }
    } catch {
      detail = res.statusText || '';
    }
    const err = new Error(`HTTP ${res.status}: ${detail.slice(0, 400)}`);
    err.status = res.status;
    throw err;
  }

  if (!res.body) {
    throw new Error('Response body is empty');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  let reasoningContent = '';
  let finishReason = null;
  let usage = null;
  const toolCallsMap = [];

  const handleDataLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) return;
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;

    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }

    if (parsed.usage) usage = parsed.usage;
    const choice = parsed.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;

    const delta = choice.delta || {};
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      reasoningContent += delta.reasoning_content;
      onDelta?.({ type: 'reasoning', text: delta.reasoning_content });
    }
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      onDelta?.({ type: 'content', text: delta.content });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tcDelta of delta.tool_calls) {
        mergeToolCallDelta(toolCallsMap, tcDelta);
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIdx = buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      handleDataLine(line);
      newlineIdx = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const line of buffer.split('\n')) {
      handleDataLine(line);
    }
  }

  const toolCalls = toolCallsMap.filter(Boolean);
  const message = {
    role: 'assistant',
    content: content || '',
  };
  if (reasoningContent) {
    message.reasoning_content = reasoningContent;
  }
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  return {
    message,
    finishReason,
    usage,
  };
}

export async function testConnection(config, fetchImpl = fetch) {
  if (!config?.apiKey?.trim()) {
    return { ok: false, message: '请填写 API Key' };
  }
  const url = buildChatUrl(config.baseUrl);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey.trim()}`,
      },
      body: JSON.stringify({
        model: config.model || 'deepseek-chat',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1,
        stream: false,
      }),
    });
    if (!res.ok) {
      const text = await res.text();
      let detail = text;
      try {
        const parsed = JSON.parse(text);
        detail = parsed?.error?.message || text;
      } catch {}
      return { ok: false, message: `HTTP ${res.status}: ${detail.slice(0, 240)}` };
    }
    const data = await res.json();
    const model = data?.model || config.model;
    return { ok: true, model, message: `连接成功 (${model})` };
  } catch (err) {
    return { ok: false, message: String(err?.message || err) };
  }
}
