/**
 * Host-side dsh-webmcp strategy helpers (ES module).
 * Ports well-known probing, surface merging, destructive confirmation guard,
 * structured-preserving result truncation, readiness scoring, manifest drift,
 * and private-hostname detection from T-Markus-Liang/dsh-webmcp.
 */

const PRIVATE_HOST_RE =
  /^(localhost|127\.|0\.0\.0\.0$|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\]$|\[fc[0-9a-f]{2}:|\[fd[0-9a-f]{2}:)/i;
const PRIVATE_SUFFIX_RE = /\.(local|internal)$/i;

const HUMAN_FIELDS = [
  'text',
  'description',
  'message',
  'content',
  'body',
  'html',
  'markdown',
  'summary',
];

export function isPrivateHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  if (!h) return true;
  return PRIVATE_HOST_RE.test(h) || PRIVATE_SUFFIX_RE.test(h);
}

export async function probeWellKnown(rawUrl, fetchImpl = fetch, timeoutMs = 5000) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return [];
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return [];
  }

  const origin = parsed.origin;
  const out = [];
  const seen = new Set();

  for (const path of ['/.well-known/webmcp', '/.well-known/mcp.json']) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(origin + path, {
        signal: ctrl.signal,
        headers: { accept: 'application/json' },
      });
      if (!res || !res.ok) continue;
      const data = await res.json();
      const list = Array.isArray(data)
        ? data
        : Array.isArray(data?.tools)
          ? data.tools
          : data?.webmcp && Array.isArray(data.webmcp.tools)
            ? data.webmcp.tools
            : null;
      if (!list) continue;
      for (const t of list) {
        if (!t || typeof t.name !== 'string' || !t.name || seen.has(t.name)) continue;
        seen.add(t.name);
        out.push({
          name: t.name,
          description: typeof t.description === 'string' ? t.description : '',
          inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : null,
          outputSchema: t.outputSchema && typeof t.outputSchema === 'object' ? t.outputSchema : null,
          annotations: t.annotations && typeof t.annotations === 'object' ? t.annotations : null,
          surface: 'well-known',
        });
      }
    } catch {
      // Silently ignore unavailable or invalid well-known endpoints.
    } finally {
      clearTimeout(timer);
    }
  }
  return out;
}

export function mergeDiscoveredTools(domTools = [], wellKnownTools = []) {
  const merged = [];
  const seen = new Set();
  for (const t of domTools) {
    if (!t || typeof t.name !== 'string' || !t.name || seen.has(t.name)) continue;
    seen.add(t.name);
    merged.push(t);
  }
  for (const t of wellKnownTools) {
    if (!t || typeof t.name !== 'string' || !t.name || seen.has(t.name)) continue;
    seen.add(t.name);
    merged.push(t);
  }
  return merged;
}

export function requiresDestructiveConfirmation(toolMeta, confirm = false, enforce = true) {
  if (!enforce) return null;
  const ann = toolMeta?.annotations;
  if (ann && ann.destructiveHint === true && !confirm) {
    const name = toolMeta?.name || '(unknown)';
    return {
      ok: false,
      error: 'confirm-required',
      tool: name,
      annotations: ann,
      message: `tool "${name}" is annotated destructiveHint:true; re-invoke with confirm:true to proceed`,
    };
  }
  return null;
}

export function truncateToolResult(result, maxResultChars = 12000) {
  if (result === undefined) {
    return { result: undefined, truncated: false, truncatedHumanFields: false };
  }
  const budget = Math.max(200, Number(maxResultChars) || 12000);
  let serialized;
  try {
    serialized = JSON.stringify(result);
  } catch {
    const text = String(result);
    if (text.length <= budget) {
      return { result: text, truncated: false, truncatedHumanFields: false };
    }
    return {
      result: {
        truncated: true,
        totalBytes: text.length,
        preview: text.slice(0, budget),
        hint: 'Result exceeded maxResultChars; refine tool args for smaller output.',
      },
      truncated: true,
      truncatedHumanFields: false,
    };
  }

  if (serialized.length <= budget) {
    return { result, truncated: false, truncatedHumanFields: false };
  }

  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const clone = JSON.parse(serialized);
    const fieldCap = Math.floor(budget * 0.5);
    let trimmedHuman = false;
    for (const k of HUMAN_FIELDS) {
      if (typeof clone[k] === 'string' && clone[k].length > fieldCap) {
        clone[k] = clone[k].slice(0, fieldCap) + '…';
        trimmedHuman = true;
      }
    }
    const after = JSON.stringify(clone);
    if (after.length <= budget) {
      return { result: clone, truncated: false, truncatedHumanFields: trimmedHuman };
    }
  }

  return {
    result: {
      truncated: true,
      totalBytes: serialized.length,
      preview: serialized.slice(0, budget),
      hint: 'Result exceeded maxResultChars; refine tool args for smaller output.',
    },
    truncated: true,
    truncatedHumanFields: false,
  };
}

export function computeReadiness(tools = []) {
  const list = Array.isArray(tools) ? tools : [];
  const total = list.length;
  if (total === 0) {
    return { total: 0, withSchema: 0, withAnnotations: 0, readOnly: 0, destructive: 0, score: 0 };
  }
  let withSchema = 0;
  let withAnnotations = 0;
  let readOnly = 0;
  let destructive = 0;

  for (const t of list) {
    if (t?.inputSchema && typeof t.inputSchema === 'object' && Object.keys(t.inputSchema).length > 0) {
      withSchema += 1;
    }
    const ann = t?.annotations;
    if (ann && typeof ann === 'object' && Object.keys(ann).length > 0) {
      withAnnotations += 1;
      if (ann.readOnlyHint === true) readOnly += 1;
      if (ann.destructiveHint === true) destructive += 1;
    }
  }

  const schemaRatio = withSchema / total;
  const annotationRatio = withAnnotations / total;
  const score = Math.round(100 * (0.6 * schemaRatio + 0.4 * annotationRatio));
  return { total, withSchema, withAnnotations, readOnly, destructive, score };
}

export function diffManifests(prevNames = [], nextNames = []) {
  const prevSet = new Set(prevNames);
  const nextSet = new Set(nextNames);
  const added = nextNames.filter((n) => !prevSet.has(n));
  const removed = prevNames.filter((n) => !nextSet.has(n));
  if (added.length === 0 && removed.length === 0) return null;
  return { added, removed };
}

const SENSITIVE_UI_RE =
  /(删除|清空|移除|注销|销毁|卸载|支付|付款|下单|立即购买|确认购买|转账|解绑|永久|delete|remove|destroy|drop|erase|purge|pay now|checkout|purchase|unsubscribe|deactivate)/i;

export function isSensitiveUiTarget(text = '') {
  const raw = String(text || '').trim();
  if (!raw) return false;
  return SENSITIVE_UI_RE.test(raw);
}
