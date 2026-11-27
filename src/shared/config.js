export const CONFIG_STORAGE_KEY = 'bwkk_config';

export const DEFAULT_CONFIG = {
  apiKey: '',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  systemPrompt: '',
  maxToolSteps: 10,
  maxResultChars: 12000,
  invokeTimeoutMs: 20000,
  autoFallbackPageText: true,
  allowPageUiActions: true,
  autoSaveSessions: true,
  requireConfirmDestructive: true,
  floatingButtonEnabled: true,
};

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeBaseUrl(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const base = (trimmed || DEFAULT_CONFIG.baseUrl).replace(/\/+$/, '');
  return base.replace(/\/chat\/completions$/i, '');
}

export function sanitizeConfig(raw = {}) {
  const merged = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) };
  return {
    apiKey: typeof merged.apiKey === 'string' ? merged.apiKey.trim() : '',
    baseUrl: normalizeBaseUrl(merged.baseUrl),
    model: typeof merged.model === 'string' && merged.model.trim() ? merged.model.trim() : DEFAULT_CONFIG.model,
    systemPrompt: typeof merged.systemPrompt === 'string' ? merged.systemPrompt : '',
    maxToolSteps: clampInt(merged.maxToolSteps, 1, 20, DEFAULT_CONFIG.maxToolSteps),
    maxResultChars: clampInt(merged.maxResultChars, 1000, 100000, DEFAULT_CONFIG.maxResultChars),
    invokeTimeoutMs: clampInt(merged.invokeTimeoutMs, 1000, 60000, DEFAULT_CONFIG.invokeTimeoutMs),
    autoFallbackPageText: merged.autoFallbackPageText !== false,
    allowPageUiActions: merged.allowPageUiActions !== false,
    autoSaveSessions: merged.autoSaveSessions !== false,
    requireConfirmDestructive: merged.requireConfirmDestructive !== false,
    floatingButtonEnabled: merged.floatingButtonEnabled !== false,
  };
}

export async function loadConfig() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return sanitizeConfig({});
  }
  const data = await chrome.storage.local.get(CONFIG_STORAGE_KEY);
  return sanitizeConfig(data?.[CONFIG_STORAGE_KEY]);
}

export async function saveConfig(patch) {
  const current = await loadConfig();
  const next = sanitizeConfig({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [CONFIG_STORAGE_KEY]: next });
  }
  return next;
}
