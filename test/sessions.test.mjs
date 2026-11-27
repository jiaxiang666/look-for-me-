import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SESSIONS,
  normalizePageUrl,
  compactLlmHistory,
  compactTurns,
  upsertSession,
  listSessions,
  getSession,
  findLatestSessionByUrl,
  deleteSession,
  clearSessions,
} from '../src/shared/sessions.js';

function createMemoryStorage() {
  const store = {};
  return {
    async get(key) {
      return { [key]: store[key] };
    },
    async set(obj) {
      Object.assign(store, obj);
    },
  };
}

test('normalizePageUrl strips hash while keeping origin, path, and query', () => {
  assert.equal(
    normalizePageUrl('https://example.com/problem/1?tab=desc#top'),
    'https://example.com/problem/1?tab=desc'
  );
  assert.equal(normalizePageUrl('not-a-url'), 'not-a-url');
});

test('compactLlmHistory strips reasoning_content and base64 image payloads', () => {
  const compacted = compactLlmHistory([
    {
      role: 'user',
      content: [
        { type: 'text', text: '看看这张图' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } },
      ],
    },
    { role: 'assistant', content: 'ok', reasoning_content: 'long chain of thought' },
  ]);
  assert.equal(typeof compacted[0].content, 'string');
  assert.match(compacted[0].content, /看看这张图/);
  assert.match(compacted[0].content, /1 张图片/);
  assert.equal('reasoning_content' in compacted[1], false);
});

test('upsertSession persists, restores by URL, enforces LRU cap, and deletes cleanly', async () => {
  const storage = createMemoryStorage();
  await upsertSession(
    {
      id: 'ses_1',
      url: 'https://oj.test/p/1#section',
      title: '题目 1',
      updatedAt: 1000,
      turns: compactTurns([
        { role: 'user', text: '帮我看看这题', thumbs: ['data:image/jpeg;base64,abc'] },
        { role: 'assistant', text: '思路如下', streaming: true, confirm: { id: 1 } },
      ]),
      llmHistory: [{ role: 'user', content: '帮我看看这题' }],
    },
    storage
  );

  const restored = await findLatestSessionByUrl('https://oj.test/p/1#other', storage);
  assert.ok(restored);
  assert.equal(restored.id, 'ses_1');
  assert.equal(restored.turns[1].streaming, false);
  assert.equal(restored.turns[1].confirm, null);

  for (let i = 2; i <= MAX_SESSIONS + 5; i++) {
    await upsertSession(
      {
        id: `ses_${i}`,
        url: `https://oj.test/p/${i}`,
        title: `题目 ${i}`,
        updatedAt: 1000 + i,
        turns: [{ role: 'user', text: `q${i}` }],
        llmHistory: [],
      },
      storage
    );
  }

  const all = await listSessions(storage);
  assert.equal(all.length, MAX_SESSIONS);
  assert.equal(await getSession('ses_1', storage), null);

  const afterDel = await deleteSession(`ses_${MAX_SESSIONS + 5}`, storage);
  assert.equal(afterDel.length, MAX_SESSIONS - 1);

  const empty = await clearSessions(storage);
  assert.deepEqual(empty, []);
});
