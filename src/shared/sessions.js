export const SESSIONS_STORAGE_KEY = 'bwkk_sessions_v1';
export const MAX_SESSIONS = 30;

function getDefaultStorage() {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    return chrome.storage.local;
  }
  return null;
}

export function normalizePageUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    return `${u.origin}${u.pathname}${u.search}`;
  } catch {
    return s;
  }
}

export function compactLlmHistory(history = []) {
  if (!Array.isArray(history)) return [];
  return history.map((msg) => {
    if (!msg || typeof msg !== 'object') return msg;
    const copy = { ...msg };
    if (copy.role === 'assistant' && 'reasoning_content' in copy) {
      delete copy.reasoning_content;
    }
    if (copy.role === 'user' && Array.isArray(copy.content)) {
      const textParts = [];
      let imgCount = 0;
      for (const part of copy.content) {
        if (part?.type === 'text' && part.text) {
          textParts.push(part.text);
        } else if (part?.type === 'image_url') {
          imgCount += 1;
        }
      }
      const suffix = imgCount > 0 ? `\n[历史消息附带 ${imgCount} 张图片]` : '';
      copy.content = (textParts.join('\n') + suffix).trim() || '[图片消息]';
    }
    return copy;
  });
}

function compactTraces(traces = []) {
  if (!Array.isArray(traces)) return [];
  return traces.slice(0, 12).map((tr) => {
    const item = {
      callId: tr?.callId,
      name: tr?.name,
      status: tr?.status || 'done',
      surface: tr?.surface || '',
      durationMs: tr?.durationMs,
      summary: tr?.summary || '',
      truncated: Boolean(tr?.truncated),
    };
    if (tr?.result !== undefined) {
      try {
        const s = JSON.stringify(tr.result);
        item.result = s.length > 1500 ? { preview: s.slice(0, 1500) + '…', truncated: true } : tr.result;
      } catch {
        item.result = String(tr.result).slice(0, 1500);
      }
    }
    return item;
  });
}

export function compactTurns(turns = []) {
  if (!Array.isArray(turns)) return [];
  return turns.slice(-40).map((turn) => {
    if (!turn || typeof turn !== 'object') return turn;
    if (turn.role === 'user') {
      const out = {
        role: 'user',
        text: String(turn.text || '').slice(0, 12000),
      };
      if (Array.isArray(turn.thumbs) && turn.thumbs.length > 0) {
        out.thumbs = turn.thumbs
          .filter((u) => typeof u === 'string' && u.length <= 35000)
          .slice(0, 4);
      }
      return out;
    }
    const out = {
      role: 'assistant',
      text: String(turn.text || '').slice(0, 24000),
      reasoning: String(turn.reasoning || '').slice(0, 4000),
      traces: compactTraces(turn.traces),
      confirm: null,
      error: turn.error ? String(turn.error).slice(0, 1000) : null,
      streaming: false,
    };
    if (turn.usage) out.usage = turn.usage;
    return out;
  });
}

async function readRawSessions(storage = getDefaultStorage()) {
  if (!storage) return [];
  const data = await storage.get(SESSIONS_STORAGE_KEY);
  const arr = data?.[SESSIONS_STORAGE_KEY];
  return Array.isArray(arr) ? arr : [];
}

async function writeRawSessions(sessions, storage = getDefaultStorage()) {
  if (!storage) return;
  await storage.set({ [SESSIONS_STORAGE_KEY]: sessions });
}

function toSummary(s) {
  const firstUser = (s.turns || []).find((t) => t?.role === 'user');
  const preview = String(firstUser?.text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return {
    id: s.id,
    url: s.url,
    normalizedUrl: s.normalizedUrl,
    title: s.title || s.url || '未命名页面',
    updatedAt: s.updatedAt || 0,
    turnCount: Array.isArray(s.turns) ? s.turns.length : 0,
    preview,
  };
}

export async function upsertSession(session, storage = getDefaultStorage()) {
  if (!session || !session.id) return [];
  const list = await readRawSessions(storage);
  const normUrl = normalizePageUrl(session.url);
  const nextItem = {
    id: String(session.id),
    url: String(session.url || ''),
    normalizedUrl: normUrl,
    title: String(session.title || '').slice(0, 200),
    updatedAt: Number(session.updatedAt) || Date.now(),
    turns: compactTurns(session.turns),
    llmHistory: compactLlmHistory(session.llmHistory),
  };

  const filtered = list.filter((x) => x && x.id !== nextItem.id);
  filtered.push(nextItem);
  filtered.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const capped = filtered.slice(0, MAX_SESSIONS);
  await writeRawSessions(capped, storage);
  return capped.map(toSummary);
}

export async function listSessions(storage = getDefaultStorage()) {
  const list = await readRawSessions(storage);
  return list
    .slice()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .map(toSummary);
}

export async function getSession(id, storage = getDefaultStorage()) {
  if (!id) return null;
  const list = await readRawSessions(storage);
  return list.find((s) => s && s.id === id) || null;
}

export async function findLatestSessionByUrl(rawUrl, storage = getDefaultStorage()) {
  const norm = normalizePageUrl(rawUrl);
  if (!norm) return null;
  const list = await readRawSessions(storage);
  const matches = list
    .filter((s) => s && (s.normalizedUrl === norm || normalizePageUrl(s.url) === norm))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return matches[0] || null;
}

export async function deleteSession(id, storage = getDefaultStorage()) {
  const list = await readRawSessions(storage);
  const next = list.filter((s) => s && s.id !== id);
  await writeRawSessions(next, storage);
  return next.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map(toSummary);
}

export async function clearSessions(storage = getDefaultStorage()) {
  await writeRawSessions([], storage);
  return [];
}
