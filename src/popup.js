import { loadConfig, saveConfig } from './shared/config.js';

const $ = (id) => document.getElementById(id);

function setStatus(text, kind = '') {
  const el = $('status');
  el.textContent = text;
  el.className = `status ${kind}`.trim();
}

function readForm() {
  return {
    apiKey: $('apiKey').value.trim(),
    baseUrl: $('baseUrl').value.trim(),
    model: $('model').value.trim() || 'deepseek-chat',
    systemPrompt: $('systemPrompt').value,
    maxToolSteps: Number($('maxToolSteps').value) || 10,
    maxResultChars: Number($('maxResultChars').value) || 12000,
    autoFallbackPageText: $('autoFallbackPageText').checked,
    allowPageUiActions: $('allowPageUiActions').checked,
    autoSaveSessions: $('autoSaveSessions').checked,
    requireConfirmDestructive: $('requireConfirmDestructive').checked,
    floatingButtonEnabled: $('floatingButtonEnabled').checked,
  };
}

function fillForm(cfg) {
  $('apiKey').value = cfg.apiKey || '';
  $('baseUrl').value = cfg.baseUrl || 'https://api.deepseek.com';
  $('model').value = cfg.model || 'deepseek-chat';
  $('systemPrompt').value = cfg.systemPrompt || '';
  $('maxToolSteps').value = cfg.maxToolSteps;
  $('maxResultChars').value = cfg.maxResultChars;
  $('autoFallbackPageText').checked = cfg.autoFallbackPageText !== false;
  $('allowPageUiActions').checked = cfg.allowPageUiActions !== false;
  $('autoSaveSessions').checked = cfg.autoSaveSessions !== false;
  $('requireConfirmDestructive').checked = cfg.requireConfirmDestructive !== false;
  $('floatingButtonEnabled').checked = cfg.floatingButtonEnabled !== false;
}

async function init() {
  const cfg = await loadConfig();
  fillForm(cfg);

  $('cfgForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const saved = await saveConfig(readForm());
    fillForm(saved);
    setStatus('配置已保存', 'ok');
  });

  $('testBtn').addEventListener('click', async () => {
    setStatus('正在测试 DeepSeek API 连接…');
    const saved = await saveConfig(readForm());
    const res = await chrome.runtime.sendMessage({ type: 'test_connection', config: saved });
    setStatus(res?.message || (res?.ok ? '连接成功' : '连接失败'), res?.ok ? 'ok' : 'err');
  });

  $('demoBtn').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'open_demo' });
    window.close();
  });

  $('openWidgetBtn').addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      try {
        await chrome.tabs.sendMessage(tab.id, { type: 'bwkk_toggle' });
        window.close();
      } catch {
        setStatus('当前页面不支持注入悬浮窗（如浏览器内置页）', 'err');
      }
    }
  });
}

init();
