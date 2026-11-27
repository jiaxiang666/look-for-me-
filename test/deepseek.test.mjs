import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildChatUrl,
  prepareMessagesForRequest,
  isTextOnlyDeepSeekModel,
  buildUserMessageContent,
  streamChatCompletion,
} from '../src/llm/deepseek.js';

test('isTextOnlyDeepSeekModel and buildUserMessageContent handle vision vs text models', () => {
  assert.equal(
    isTextOnlyDeepSeekModel({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' }),
    true
  );
  assert.equal(
    isTextOnlyDeepSeekModel({ baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner' }),
    true
  );
  assert.equal(
    isTextOnlyDeepSeekModel({ baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o' }),
    false
  );

  assert.equal(buildUserMessageContent('纯文本问题', []), '纯文本问题');
  const multi = buildUserMessageContent('看图', [{ dataUrl: 'data:image/jpeg;base64,AAA' }]);
  assert.equal(Array.isArray(multi), true);
  assert.equal(multi[0].type, 'text');
  assert.equal(multi[1].type, 'image_url');
  assert.equal(multi[1].image_url.url, 'data:image/jpeg;base64,AAA');
});

test('buildChatUrl handles trailing slashes and /v1 cleanly', () => {
  assert.equal(buildChatUrl('https://api.deepseek.com'), 'https://api.deepseek.com/chat/completions');
  assert.equal(buildChatUrl('https://api.deepseek.com/'), 'https://api.deepseek.com/chat/completions');
  assert.equal(buildChatUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(
    buildChatUrl('https://api.deepseek.com/chat/completions'),
    'https://api.deepseek.com/chat/completions'
  );
});

test('prepareMessagesForRequest retains reasoning_content only in current turn', () => {
  const history = [
    { role: 'user', content: 'turn1' },
    { role: 'assistant', content: 'ans1', reasoning_content: 'old think' },
    { role: 'user', content: 'turn2' },
    {
      role: 'assistant',
      content: '',
      reasoning_content: 'active tool think',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
  ];

  const withinTurn = prepareMessagesForRequest(history, { keepReasoningInCurrentTurn: true });
  assert.equal('reasoning_content' in withinTurn[1], false);
  assert.equal(withinTurn[3].reasoning_content, 'active tool think');

  const finalized = prepareMessagesForRequest(history, { keepReasoningInCurrentTurn: false });
  assert.equal('reasoning_content' in finalized[1], false);
  assert.equal('reasoning_content' in finalized[3], false);
});

test('streamChatCompletion parses split SSE chunks for reasoning, content, and tool_calls', async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"reasoning_content":"思"}}]}\n',
    'data: {"choices":[{"delta":{"reasoning_content":"考中"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"webmcp_","arguments":"{\\"tool\\":"}}]}}]}\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"invoke","arguments":"\\"search\\"}"}}]},"finish_reason":"tool_calls"}]}\n',
    'data: {"choices":[{"delta":{"content":"完成"}}],"usage":{"total_tokens":42}}\n',
    'data: [DONE]\n',
  ];

  const enc = new TextEncoder();
  // Split arbitrarily across byte boundaries to test buffering
  const full = chunks.join('');
  const part1 = enc.encode(full.slice(0, 75));
  const part2 = enc.encode(full.slice(75, 190));
  const part3 = enc.encode(full.slice(190));

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(part1);
      controller.enqueue(part2);
      controller.enqueue(part3);
      controller.close();
    },
  });

  const deltas = [];
  const res = await streamChatCompletion({
    config: { apiKey: 'sk-test', baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner' },
    messages: [{ role: 'user', content: 'hi' }],
    onDelta: (d) => deltas.push(d),
    fetchImpl: async () => new Response(stream, { status: 200 }),
  });

  assert.equal(res.message.reasoning_content, '思考中');
  assert.equal(res.message.content, '完成');
  assert.equal(res.finishReason, 'tool_calls');
  assert.equal(res.usage.total_tokens, 42);
  assert.equal(res.message.tool_calls.length, 1);
  assert.equal(res.message.tool_calls[0].id, 'call_1');
  assert.equal(res.message.tool_calls[0].function.name, 'webmcp_invoke');
  assert.equal(res.message.tool_calls[0].function.arguments, '{"tool":"search"}');
  assert.equal(deltas.length, 3);
});
