(function initBwkkContent() {
  'use strict';

  if (globalThis.__BWKK_CONTENT_LOADED) return;
  globalThis.__BWKK_CONTENT_LOADED = true;

  const UI_STORAGE_KEY = 'bwkk_ui_state';
  const CONFIG_STORAGE_KEY = 'bwkk_config';
  const ONE_CLICK_PROMPT =
    '请帮我看看当前页面：优先利用页面提供的 WebMCP 工具（如有）或页面正文，概括核心内容、关键信息与可执行操作。';

  const SIZE_PRESETS = [
    { label: '紧凑', width: 380, height: 480 },
    { label: '标准', width: 460, height: 580 },
    { label: '宽屏', width: 680, height: 680 },
  ];

  const state = {
    mode: 'fab', // 'fab' | 'popover' | 'dialog'
    settingsOpen: false,
    settingsReturnMode: 'dialog',
    toolsOpen: false,
    historyOpen: false,
    busy: false,
    presetIdx: 1,
    fabPos: { right: 20, bottom: 28 },
    dlgRect: { width: 460, height: 580, left: null, top: null },
    config: null,
    discovery: null,
    selectionText: '',
    pendingImages: [], // { id, dataUrl, thumbUrl, name }
    sessionId: `ses_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    sessions: [],
    turns: [], // { role: 'user'|'assistant', text, thumbs, reasoning, traces, confirm, error, streaming }
    port: null,
    restoredOnce: false,
  };

  let shadow = null;
  let rootHost = null;
  let layerEl = null;
  let pendingRenderHandle = null;
  let pendingRenderKind = null;

  function cancelScheduledActiveTurnRender() {
    if (pendingRenderHandle == null) return;
    if (pendingRenderKind === 'raf' && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingRenderHandle);
    } else {
      clearTimeout(pendingRenderHandle);
    }
    pendingRenderHandle = null;
    pendingRenderKind = null;
  }

  function scheduleActiveTurnRender() {
    if (pendingRenderHandle != null) return;
    const flush = () => {
      pendingRenderHandle = null;
      pendingRenderKind = null;
      renderActiveAssistantTurn();
    };
    if (typeof requestAnimationFrame === 'function') {
      pendingRenderKind = 'raf';
      pendingRenderHandle = requestAnimationFrame(flush);
    } else {
      pendingRenderKind = 'timeout';
      pendingRenderHandle = setTimeout(flush, 40);
    }
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function escapeHtml(s) {
    return globalThis.__BWKK_MD
      ? globalThis.__BWKK_MD.escapeHtml(s)
      : String(s ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
  }

  function renderMd(s) {
    return globalThis.__BWKK_MD ? globalThis.__BWKK_MD.renderMarkdown(s) : escapeHtml(s);
  }

  function loadUiState() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([UI_STORAGE_KEY, CONFIG_STORAGE_KEY], (data) => {
          const ui = data?.[UI_STORAGE_KEY];
          if (ui?.fabPos) state.fabPos = ui.fabPos;
          if (ui?.dlgRect) state.dlgRect = { ...state.dlgRect, ...ui.dlgRect };
          if (data?.[CONFIG_STORAGE_KEY]) state.config = data[CONFIG_STORAGE_KEY];
          resolve();
        });
      } catch {
        resolve();
      }
    });
  }

  function persistUiState() {
    try {
      chrome.storage.local.set({
        [UI_STORAGE_KEY]: {
          fabPos: state.fabPos,
          dlgRect: {
            width: state.dlgRect.width,
            height: state.dlgRect.height,
          },
        },
      });
    } catch {}
  }

  function ensurePort() {
    if (state.port) return state.port;
    const port = chrome.runtime.connect({ name: 'bwkk-chat' });
    state.port = port;

    port.onDisconnect.addListener(() => {
      state.port = null;
      if (state.busy) {
        state.busy = false;
        const last = getActiveAssistantTurn();
        if (last) {
          last.streaming = false;
          if (!last.text && !last.error) {
            last.error = '后台连接已断开，请重试。';
          }
        }
        render();
      }
    });

    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object') return;
      const active = getActiveAssistantTurn();

      if (msg.type === 'discovery') {
        state.discovery = msg.discovery;
        renderHeaderStatus();
      } else if (msg.type === 'delta' && active) {
        if (msg.channel === 'reasoning') {
          active.reasoning += msg.text || '';
        } else {
          active.text += msg.text || '';
        }
        scheduleActiveTurnRender();
      } else if (msg.type === 'tool_start' && active) {
        active.traces.push({
          callId: msg.callId,
          name: msg.name,
          args: msg.args,
          status: 'running',
        });
        cancelScheduledActiveTurnRender();
        renderActiveAssistantTurn();
      } else if (msg.type === 'tool_end' && active) {
        const hit = active.traces.find((t) => t.callId === msg.callId);
        if (hit) {
          hit.status = msg.ok ? 'done' : 'failed';
          hit.surface = msg.surface;
          hit.durationMs = msg.durationMs;
          hit.summary = msg.summary;
          hit.truncated = msg.truncated;
          hit.result = msg.result;
        }
        active.confirm = null;
        cancelScheduledActiveTurnRender();
        renderActiveAssistantTurn();
      } else if (msg.type === 'confirm_request' && active) {
        active.confirm = {
          confirmId: msg.confirmId,
          tool: msg.tool,
          args: msg.args,
          annotations: msg.annotations,
        };
        cancelScheduledActiveTurnRender();
        renderActiveAssistantTurn();
      } else if (msg.type === 'done' && active) {
        cancelScheduledActiveTurnRender();
        active.streaming = false;
        active.usage = msg.usage || null;
        state.busy = false;
        persistCurrentSession();
        render();
      } else if (msg.type === 'stopped') {
        cancelScheduledActiveTurnRender();
        if (active) active.streaming = false;
        state.busy = false;
        persistCurrentSession();
        render();
      } else if (msg.type === 'error') {
        cancelScheduledActiveTurnRender();
        state.busy = false;
        if (active) {
          active.streaming = false;
          active.error = msg.message || '请求失败';
        }
        if (msg.code === 'no-api-key') {
          state.settingsOpen = true;
        }
        persistCurrentSession();
        render();
      } else if (msg.type === 'cleared') {
        cancelScheduledActiveTurnRender();
        state.turns = [];
        state.busy = false;
        render();
      } else if (msg.type === 'config' || msg.type === 'config_saved') {
        state.config = msg.config;
        if (msg.type === 'config_saved') {
          const el = shadow?.querySelector('.bwkk-settings-status');
          if (el) el.textContent = '配置已保存';
        }
        renderSettingsInputs();
        syncUiActionToggles();
        syncVisionWarnings();
        renderHeaderStatus();
        updateFabVisibility();
      } else if (msg.type === 'connection_result') {
        const el = shadow?.querySelector('.bwkk-settings-status');
        if (el) {
          el.textContent = msg.message || (msg.ok ? '连接成功' : '连接失败');
          el.style.color = msg.ok ? 'var(--ok)' : 'var(--danger)';
        }
      } else if (msg.type === 'captured_image' && msg.dataUrl) {
        compressImageSource(msg.dataUrl).then((imgObj) => {
          if (imgObj) addPendingImage(imgObj);
        });
      } else if (msg.type === 'capture_error') {
        const activeTurn = getActiveAssistantTurn();
        if (state.mode === 'dialog' && activeTurn) {
          activeTurn.error = msg.message || '截图失败';
          render();
        }
      } else if (msg.type === 'session_restored') {
        if (msg.session && state.turns.length === 0 && Array.isArray(msg.session.turns) && msg.session.turns.length > 0) {
          state.sessionId = msg.session.id;
          state.turns = msg.session.turns;
          render();
        }
      } else if (msg.type === 'session_loaded' && msg.session) {
        state.sessionId = msg.session.id;
        state.turns = Array.isArray(msg.session.turns) ? msg.session.turns : [];
        state.historyOpen = false;
        state.settingsOpen = false;
        state.mode = 'dialog';
        render();
      } else if (msg.type === 'sessions_list' || msg.type === 'session_saved') {
        if (Array.isArray(msg.sessions)) {
          state.sessions = msg.sessions;
          renderHistoryDrawer();
        }
      }
    });

    return port;
  }

  function newSessionId() {
    return `ses_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function persistCurrentSession() {
    if (state.config?.autoSaveSessions === false) return;
    if (!state.turns.length) return;
    try {
      ensurePort().postMessage({
        type: 'save_session',
        sessionId: state.sessionId,
        url: location.href,
        title: document.title || location.href,
        turns: state.turns,
      });
    } catch {}
  }

  function isTextOnlyDeepSeekConfig(cfg) {
    const base = String(cfg?.baseUrl || 'https://api.deepseek.com').toLowerCase();
    const model = String(cfg?.model || 'deepseek-chat').trim().toLowerCase();
    return base.includes('api.deepseek.com') && /^deepseek-(chat|reasoner|coder)/.test(model);
  }

  function compressImageSource(src) {
    return new Promise((resolve) => {
      try {
        const img = new Image();
        img.onload = () => {
          const encode = (maxEdge, quality) => {
            let w = img.naturalWidth || img.width || 1;
            let h = img.naturalHeight || img.height || 1;
            if (w > maxEdge || h > maxEdge) {
              const ratio = Math.min(maxEdge / w, maxEdge / h);
              w = Math.max(1, Math.round(w * ratio));
              h = Math.max(1, Math.round(h * ratio));
            }
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            ctx.drawImage(img, 0, 0, w, h);
            return canvas.toDataURL('image/jpeg', quality);
          };
          const dataUrl = encode(1600, 0.82);
          const thumbUrl = encode(160, 0.7);
          if (!dataUrl) return resolve(null);
          resolve({
            id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            dataUrl,
            thumbUrl: thumbUrl || dataUrl,
          });
        };
        img.onerror = () => resolve(null);
        img.src = src;
      } catch {
        resolve(null);
      }
    });
  }

  function handleImageFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f && f.type && f.type.startsWith('image/'));
    for (const file of files.slice(0, 4)) {
      const reader = new FileReader();
      reader.onload = async () => {
        if (typeof reader.result === 'string') {
          const compressed = await compressImageSource(reader.result);
          if (compressed) addPendingImage(compressed);
        }
      };
      reader.readAsDataURL(file);
    }
  }

  function addPendingImage(imgObj) {
    if (!imgObj || state.pendingImages.length >= 4) return;
    state.pendingImages.push(imgObj);
    renderPendingImages();
    syncPopoverButtons();
    syncVisionWarnings();
  }

  function removePendingImage(id) {
    state.pendingImages = state.pendingImages.filter((x) => x.id !== id);
    renderPendingImages();
    syncPopoverButtons();
    syncVisionWarnings();
  }

  function renderPendingImages() {
    if (!shadow) return;
    const html = state.pendingImages
      .map(
        (img) => `
          <div class="bwkk-img-thumb">
            <img src="${escapeHtml(img.thumbUrl || img.dataUrl)}" alt="附带图片">
            <button type="button" class="bwkk-img-del" data-del-img="${escapeHtml(img.id)}" title="移除图片">×</button>
          </div>`
      )
      .join('');
    shadow.querySelectorAll('.bwkk-img-strip').forEach((el) => {
      el.innerHTML = html;
      el.classList.toggle('bwkk-hidden', state.pendingImages.length === 0);
    });
  }

  function syncVisionWarnings() {
    if (!shadow) return;
    const showWarn = state.pendingImages.length > 0 && isTextOnlyDeepSeekConfig(state.config);
    shadow.querySelectorAll('.bwkk-vision-warn').forEach((el) => {
      el.classList.toggle('bwkk-hidden', !showWarn);
    });
  }

  function syncUiActionToggles() {
    if (!shadow) return;
    const checked = state.config ? state.config.allowPageUiActions !== false : true;
    shadow.querySelectorAll('[data-ui-toggle]').forEach((cb) => {
      cb.checked = checked;
    });
  }

  function syncPopoverButtons() {
    if (!shadow) return;
    const pop = shadow.querySelector('.bwkk-popover');
    const popTa = pop?.querySelector('.bwkk-pop-textarea');
    const oneClickBtn = pop?.querySelector('[data-action="one-click"]');
    const sendPopBtn = pop?.querySelector('[data-action="send-pop"]');
    if (!popTa || !oneClickBtn || !sendPopBtn) return;

    const hasInput = Boolean(popTa.value.trim() || state.pendingImages.length > 0);
    oneClickBtn.classList.toggle('bwkk-hidden', hasInput);
    sendPopBtn.disabled = !hasInput;
    sendPopBtn.classList.toggle('bwkk-btn-primary', hasInput);
    sendPopBtn.classList.toggle('bwkk-btn-grow', hasInput);
    sendPopBtn.classList.toggle('bwkk-btn-lg', hasInput);
  }

  function getActiveAssistantTurn() {
    for (let i = state.turns.length - 1; i >= 0; i--) {
      if (state.turns[i].role === 'assistant') return state.turns[i];
    }
    return null;
  }

  function submitQuestion(rawPrompt, { resetHistory = false } = {}) {
    const images = state.pendingImages.slice();
    const prompt = String(rawPrompt || '').trim() || (images.length > 0 ? '请帮我看看这张图片。' : '');
    if (!prompt || state.busy) return;

    const selection = state.selectionText || '';
    state.selectionText = '';
    state.pendingImages = [];
    state.mode = 'dialog';
    state.settingsOpen = false;
    state.historyOpen = false;
    state.busy = true;

    if (resetHistory) {
      state.turns = [];
      state.sessionId = newSessionId();
    }

    const thumbs = images.map((img) => img.thumbUrl || img.dataUrl);
    state.turns.push({ role: 'user', text: prompt, thumbs });
    state.turns.push({
      role: 'assistant',
      text: '',
      reasoning: '',
      traces: [],
      confirm: null,
      error: null,
      streaming: true,
    });

    render();
    persistCurrentSession();

    const uiToggle = shadow?.querySelector('[data-ui-toggle]');
    const allowPageUiActions = uiToggle
      ? Boolean(uiToggle.checked)
      : state.config?.allowPageUiActions !== false;

    const port = ensurePort();
    port.postMessage({
      type: 'ask',
      prompt,
      selection,
      images: images.map((i) => ({ dataUrl: i.dataUrl })),
      allowPageUiActions,
      resetHistory,
      sessionId: state.sessionId,
    });
  }

  function currentSelectedText() {
    try {
      return String(window.getSelection?.() || '').trim().slice(0, 2000);
    } catch {
      return '';
    }
  }

  function openPopover() {
    state.selectionText = currentSelectedText();
    state.mode = 'popover';
    state.settingsOpen = false;
    ensurePort().postMessage({ type: 'get_config' });
    render();
    const ta = shadow?.querySelector('.bwkk-pop-textarea');
    if (ta) ta.focus();
  }

  function openDialog() {
    state.mode = 'dialog';
    state.settingsOpen = false;
    render();
    const ta = shadow?.querySelector('.bwkk-foot-input');
    if (ta) ta.focus();
  }

  function closeSettingsToPrevious() {
    state.settingsOpen = false;
    if (state.turns.length > 0) {
      state.mode = 'dialog';
    } else if (state.settingsReturnMode === 'popover') {
      state.mode = 'popover';
    } else {
      state.mode = 'dialog';
    }
    render();
    if (state.mode === 'dialog') {
      shadow?.querySelector('.bwkk-foot-input')?.focus();
    } else if (state.mode === 'popover') {
      shadow?.querySelector('.bwkk-pop-textarea')?.focus();
    }
  }

  function updateFabVisibility() {
    if (!layerEl) return;
    const fab = shadow?.querySelector('.bwkk-fab');
    if (!fab) return;
    const enabled = state.config ? state.config.floatingButtonEnabled !== false : true;
    fab.classList.toggle('bwkk-hidden', !enabled || state.mode !== 'fab');
  }

  function applyFabPosition(fab) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const right = clamp(state.fabPos.right ?? 20, 8, Math.max(8, vw - 120));
    const bottom = clamp(state.fabPos.bottom ?? 28, 8, Math.max(8, vh - 48));
    fab.style.right = `${right}px`;
    fab.style.bottom = `${bottom}px`;
    fab.style.left = 'auto';
    fab.style.top = 'auto';
  }

  function applyPopoverPosition(pop) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = 340;
    const h = 250;
    const right = clamp(state.fabPos.right ?? 20, 10, Math.max(10, vw - w - 10));
    const bottom = clamp((state.fabPos.bottom ?? 28) + 46, 10, Math.max(10, vh - h - 10));
    pop.style.right = `${right}px`;
    pop.style.bottom = `${bottom}px`;
  }

  function applyDialogGeometry(dlg) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxW = Math.floor(vw * 0.92);
    const maxH = Math.floor(vh * 0.88);
    const width = clamp(state.dlgRect.width || 460, 340, maxW);
    const height = clamp(state.dlgRect.height || 580, 360, maxH);
    state.dlgRect.width = width;
    state.dlgRect.height = height;

    if (state.dlgRect.left == null || state.dlgRect.top == null) {
      state.dlgRect.left = clamp(vw - width - 22, 8, Math.max(8, vw - width - 8));
      state.dlgRect.top = clamp(vh - height - 24, 8, Math.max(8, vh - height - 8));
    } else {
      state.dlgRect.left = clamp(state.dlgRect.left, 8, Math.max(8, vw - width - 8));
      state.dlgRect.top = clamp(state.dlgRect.top, 8, Math.max(8, vh - height - 8));
    }

    dlg.style.width = `${width}px`;
    dlg.style.height = `${height}px`;
    dlg.style.left = `${state.dlgRect.left}px`;
    dlg.style.top = `${state.dlgRect.top}px`;
  }

  function renderHeaderStatus() {
    const pill = shadow?.querySelector('.bwkk-status-pill');
    const drawer = shadow?.querySelector('.bwkk-tools-drawer');
    if (!pill) return;

    const disc = state.discovery;
    const uiEnabled = state.config ? state.config.allowPageUiActions !== false : true;
    if (!disc) {
      pill.className = 'bwkk-status-pill';
      pill.textContent = '页面探测中…';
    } else if (disc.count > 0) {
      pill.className = 'bwkk-status-pill is-webmcp';
      pill.textContent = `WebMCP · ${disc.count} 工具${uiEnabled ? ' · 可直操界面' : ''}`;
    } else if (uiEnabled) {
      pill.className = 'bwkk-status-pill is-webmcp';
      pill.textContent = '直接操作界面模式';
    } else {
      pill.className = 'bwkk-status-pill';
      pill.textContent = '正文只读模式 (0 工具)';
    }

    if (drawer) {
      drawer.classList.toggle('bwkk-hidden', !state.toolsOpen);
      if (state.toolsOpen) {
        if (!disc || disc.count === 0) {
          drawer.innerHTML = uiEnabled
            ? '<div style="color:var(--text-muted)">当前页面未声明 WebMCP 站点工具，已自动启用<strong>通用界面直操（点击 / 输入 / 下拉 / 滚动）</strong>与正文读取。</div>'
            : '<div style="color:var(--text-muted)">当前页面未检测到 W3C WebMCP 站点工具，已启用正文只读模式。</div>';
        } else {
          drawer.innerHTML = disc.tools
            .map((t) => {
              const destructive = t.annotations?.destructiveHint === true;
              const readOnly = t.annotations?.readOnlyHint === true;
              return `
                <div class="bwkk-tool-item">
                  <div class="bwkk-tool-item-head">
                    <span>${escapeHtml(t.name)}</span>
                    <span>
                      <span class="bwkk-badge">${escapeHtml(t.surface)}</span>
                      ${destructive ? '<span class="bwkk-badge warn">破坏性</span>' : ''}
                      ${readOnly ? '<span class="bwkk-badge">只读</span>' : ''}
                    </span>
                  </div>
                  <div style="color:var(--text-muted);margin-top:2px">${escapeHtml(t.description || '无描述')}</div>
                </div>
              `;
            })
            .join('');
        }
      }
    }
  }

  function buildAssistantHtml(turn, idx) {
    const reasoningHtml = turn.reasoning
      ? `<details class="bwkk-reasoning" ${turn.streaming && !turn.text ? 'open' : ''}>
           <summary>思考过程 ${turn.streaming && !turn.text ? '(推理中…)' : ''}</summary>
           <div class="bwkk-reasoning-body">${escapeHtml(turn.reasoning)}</div>
         </details>`
      : '';

    const tracesHtml = turn.traces?.length
      ? `<div class="bwkk-trace-list">
           ${turn.traces
             .map(
               (tr) => `
               <div class="bwkk-trace-card">
                 <div class="bwkk-trace-head">
                   <span>工具: ${escapeHtml(tr.name)}</span>
                   <span class="bwkk-badge">${
                     tr.status === 'running'
                       ? '执行中…'
                       : tr.status === 'done'
                         ? `成功${tr.durationMs != null ? ` · ${tr.durationMs}ms` : ''}`
                         : '失败'
                   }</span>
                 </div>
                 <div class="bwkk-trace-meta">
                   来源: ${escapeHtml(tr.surface || 'webmcp')}${tr.summary ? ' · ' + escapeHtml(tr.summary) : ''}
                 </div>
                 ${
                   tr.result !== undefined
                     ? `<details style="margin-top:4px"><summary style="cursor:pointer;color:var(--accent)">查看返回 JSON</summary><pre class="bwkk-trace-json">${escapeHtml(
                         JSON.stringify(tr.result, null, 2)
                       )}</pre></details>`
                     : ''
                 }
               </div>`
             )
             .join('')}
         </div>`
      : '';

    const confirmHtml = turn.confirm
      ? `<div class="bwkk-confirm-card">
           <div><strong>确认执行破坏性或敏感操作</strong></div>
           <div>${
             turn.confirm.annotations?.reason
               ? escapeHtml(turn.confirm.annotations.reason)
               : `工具 <code>${escapeHtml(turn.confirm.tool)}</code> 声明了 <code>destructiveHint: true</code>。`
           }</div>
           <pre class="bwkk-trace-json">${escapeHtml(JSON.stringify(turn.confirm.args || {}, null, 2))}</pre>
           <div class="bwkk-confirm-actions">
             <button type="button" class="bwkk-btn bwkk-btn-danger" data-confirm-id="${escapeHtml(
               turn.confirm.confirmId
             )}" data-approved="1">允许执行</button>
             <button type="button" class="bwkk-btn" data-confirm-id="${escapeHtml(
               turn.confirm.confirmId
             )}" data-approved="0">拒绝</button>
           </div>
         </div>`
      : '';

    const thinkingHtml =
      turn.streaming && !turn.text && !turn.confirm
        ? `<div class="bwkk-thinking"><span class="bwkk-spinner"></span><span>正在分析与生成回答…</span></div>`
        : '';

    const contentHtml = turn.text ? `<div class="bwkk-md">${renderMd(turn.text)}</div>` : '';
    const errorHtml = turn.error ? `<div class="bwkk-error-box">${escapeHtml(turn.error)}</div>` : '';

    const footHtml =
      !turn.streaming && turn.text
        ? `<div class="bwkk-msg-foot">
             <span>${turn.usage?.total_tokens ? `Tokens: ${turn.usage.total_tokens}` : ''}</span>
             <button type="button" class="bwkk-link-btn" data-copy-msg="${idx}">复制回答</button>
           </div>`
        : '';

    return `${reasoningHtml}${tracesHtml}${confirmHtml}${thinkingHtml}${contentHtml}${errorHtml}${footHtml}`;
  }

  function renderTurns() {
    const feed = shadow?.querySelector('.bwkk-dlg-body');
    if (!feed) return;
    if (state.turns.length === 0) {
      feed.innerHTML = `<div style="color:var(--text-muted);text-align:center;margin:auto 0;padding:20px;">
        点击下方「发送」或输入问题，我将结合当前页面的 WebMCP 工具或正文为您解答。
      </div>`;
      return;
    }

    feed.innerHTML = state.turns
      .map((turn, idx) => {
        if (turn.role === 'user') {
          const imgsHtml = Array.isArray(turn.thumbs) && turn.thumbs.length
            ? `<div class="bwkk-msg-imgs">${turn.thumbs
                .map((u) => `<img src="${escapeHtml(u)}" alt="附带图片">`)
                .join('')}</div>`
            : '';
          return `<div class="bwkk-msg-user">${imgsHtml}<div>${escapeHtml(turn.text)}</div></div>`;
        }
        return `<div class="bwkk-msg-assistant" data-turn-idx="${idx}">${buildAssistantHtml(turn, idx)}</div>`;
      })
      .join('');

    feed.scrollTop = feed.scrollHeight;
  }

  function formatTime(ts) {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(
        d.getHours()
      ).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    } catch {
      return '';
    }
  }

  function renderHistoryDrawer() {
    const drawer = shadow?.querySelector('.bwkk-history-drawer');
    if (!drawer) return;
    drawer.classList.toggle('bwkk-hidden', !state.historyOpen);
    if (!state.historyOpen) return;

    const list = state.sessions || [];
    if (list.length === 0) {
      drawer.innerHTML = `
        <div class="bwkk-history-head"><span>自动保存的对话记录</span></div>
        <div style="color:var(--text-muted)">暂无已保存对话。每次提问与回答会自动保存在本地扩展存储中。</div>
      `;
      return;
    }

    drawer.innerHTML = `
      <div class="bwkk-history-head">
        <span>已保存对话（${list.length} 条）</span>
        <button type="button" class="bwkk-link-btn" data-action="clear-history">清空全部</button>
      </div>
      ${list
        .map(
          (s) => `
          <div class="bwkk-history-item ${s.id === state.sessionId ? 'is-active' : ''}" data-load-session="${escapeHtml(
            s.id
          )}">
            <div class="bwkk-history-meta">
              <div class="bwkk-history-title">${escapeHtml(s.title || s.url || '未命名页面')}</div>
              <div class="bwkk-history-sub">${escapeHtml(formatTime(s.updatedAt))} · ${escapeHtml(
            s.preview || ''
          )}</div>
            </div>
            <button type="button" class="bwkk-icon-btn" data-del-session="${escapeHtml(s.id)}" title="删除此记录">×</button>
          </div>`
        )
        .join('')}
    `;
  }

  function renderActiveAssistantTurn() {
    const feed = shadow?.querySelector('.bwkk-dlg-body');
    if (!feed) return;
    const idx = state.turns.length - 1;
    const turn = state.turns[idx];
    if (!turn || turn.role !== 'assistant') return;
    const node = feed.querySelector(`[data-turn-idx="${idx}"]`);
    if (node) {
      node.innerHTML = buildAssistantHtml(turn, idx);
      feed.scrollTop = feed.scrollHeight;
    } else {
      renderTurns();
    }
  }

  function renderSettingsInputs() {
    if (!state.settingsOpen || !shadow) return;
    const cfg = state.config || {};
    const setVal = (sel, v) => {
      const el = shadow.querySelector(sel);
      if (el) el.value = v ?? '';
    };
    const setChk = (sel, v) => {
      const el = shadow.querySelector(sel);
      if (el) el.checked = v !== false;
    };
    setVal('[data-cfg="apiKey"]', cfg.apiKey || '');
    setVal('[data-cfg="baseUrl"]', cfg.baseUrl || 'https://api.deepseek.com');
    setVal('[data-cfg="model"]', cfg.model || 'deepseek-chat');
    setVal('[data-cfg="systemPrompt"]', cfg.systemPrompt || '');
    setChk('[data-cfg="autoFallbackPageText"]', cfg.autoFallbackPageText);
    setChk('[data-cfg="allowPageUiActions"]', cfg.allowPageUiActions);
    setChk('[data-cfg="autoSaveSessions"]', cfg.autoSaveSessions);
    setChk('[data-cfg="requireConfirmDestructive"]', cfg.requireConfirmDestructive);
  }

  function readSettingsForm() {
    const getVal = (sel) => shadow.querySelector(sel)?.value ?? '';
    const getChk = (sel) => Boolean(shadow.querySelector(sel)?.checked);
    return {
      apiKey: getVal('[data-cfg="apiKey"]').trim(),
      baseUrl: getVal('[data-cfg="baseUrl"]').trim(),
      model: getVal('[data-cfg="model"]').trim() || 'deepseek-chat',
      systemPrompt: getVal('[data-cfg="systemPrompt"]'),
      autoFallbackPageText: getChk('[data-cfg="autoFallbackPageText"]'),
      allowPageUiActions: getChk('[data-cfg="allowPageUiActions"]'),
      autoSaveSessions: getChk('[data-cfg="autoSaveSessions"]'),
      requireConfirmDestructive: getChk('[data-cfg="requireConfirmDestructive"]'),
    };
  }

  function render() {
    cancelScheduledActiveTurnRender();
    if (!shadow) return;
    const fab = shadow.querySelector('.bwkk-fab');
    const pop = shadow.querySelector('.bwkk-popover');
    const dlg = shadow.querySelector('.bwkk-dialog');

    updateFabVisibility();
    pop.classList.toggle('bwkk-hidden', state.mode !== 'popover');
    dlg.classList.toggle('bwkk-hidden', state.mode !== 'dialog');
    syncUiActionToggles();
    renderPendingImages();
    syncVisionWarnings();

    if (state.mode === 'fab') {
      applyFabPosition(fab);
    } else if (state.mode === 'popover') {
      applyPopoverPosition(pop);
      const chip = pop.querySelector('.bwkk-chip-wrap');
      chip.innerHTML = state.selectionText
        ? `<div class="bwkk-chip"><span>已选中页面文字 (${state.selectionText.length} 字)</span><button type="button" data-clear-sel="1">×</button></div>`
        : '';
      const noKeyBanner = pop.querySelector('.bwkk-pop-nokey');
      noKeyBanner.classList.toggle('bwkk-hidden', Boolean(state.config?.apiKey));
      syncPopoverButtons();
    } else if (state.mode === 'dialog') {
      applyDialogGeometry(dlg);
      renderHeaderStatus();
      renderHistoryDrawer();

      const body = dlg.querySelector('.bwkk-dlg-body');
      const settingsPanel = dlg.querySelector('.bwkk-settings');
      const foot = dlg.querySelector('.bwkk-dlg-foot');
      body.classList.toggle('bwkk-hidden', state.settingsOpen);
      foot.classList.toggle('bwkk-hidden', state.settingsOpen);
      settingsPanel.classList.toggle('bwkk-hidden', !state.settingsOpen);

      if (state.settingsOpen) {
        renderSettingsInputs();
      } else {
        renderTurns();
      }

      const sendBtn = dlg.querySelector('.bwkk-send-btn');
      const stopBtn = dlg.querySelector('.bwkk-stop-btn');
      sendBtn.classList.toggle('bwkk-hidden', state.busy);
      stopBtn.classList.toggle('bwkk-hidden', !state.busy);

      const settingsBtn = dlg.querySelector('[data-action="toggle-settings"]');
      if (settingsBtn) {
        settingsBtn.classList.toggle('is-active', state.settingsOpen);
        settingsBtn.title = state.settingsOpen ? '返回当前对话' : 'DeepSeek API 设置';
      }
      const historyBtn = dlg.querySelector('[data-action="toggle-history"]');
      if (historyBtn) {
        historyBtn.classList.toggle('is-active', state.historyOpen);
      }
    }
  }

  function setupFabDrag(fab) {
    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let origRight = 20;
    let origBottom = 28;

    fab.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      dragging = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      origRight = state.fabPos.right ?? 20;
      origBottom = state.fabPos.bottom ?? 28;
      fab.setPointerCapture(e.pointerId);
    });

    fab.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.hypot(dx, dy) >= 5) moved = true;
      if (!moved) return;
      state.fabPos.right = clamp(origRight - dx, 8, Math.max(8, window.innerWidth - 120));
      state.fabPos.bottom = clamp(origBottom - dy, 8, Math.max(8, window.innerHeight - 48));
      applyFabPosition(fab);
    });

    fab.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      try {
        fab.releasePointerCapture(e.pointerId);
      } catch {}
      if (moved) {
        persistUiState();
      } else {
        if (state.turns.length > 0) {
          openDialog();
        } else {
          openPopover();
        }
      }
    });
  }

  function setupDialogDragAndResize(dlg) {
    const head = dlg.querySelector('.bwkk-dlg-head');
    let dragMode = null;
    let startX = 0;
    let startY = 0;
    let startRect = null;

    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('button')) return;
      dragMode = 'move';
      startX = e.clientX;
      startY = e.clientY;
      startRect = { ...state.dlgRect };
      head.setPointerCapture(e.pointerId);
    });

    dlg.querySelectorAll('[data-resize]').forEach((handle) => {
      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        dragMode = handle.getAttribute('data-resize');
        startX = e.clientX;
        startY = e.clientY;
        startRect = { ...state.dlgRect };
        handle.setPointerCapture(e.pointerId);
      });
    });

    const onMove = (e) => {
      if (!dragMode || !startRect) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const maxW = Math.floor(vw * 0.92);
      const maxH = Math.floor(vh * 0.88);

      if (dragMode === 'move') {
        state.dlgRect.left = clamp(startRect.left + dx, 8, Math.max(8, vw - startRect.width - 8));
        state.dlgRect.top = clamp(startRect.top + dy, 8, Math.max(8, vh - startRect.height - 8));
      } else {
        if (dragMode.includes('r')) {
          state.dlgRect.width = clamp(startRect.width + dx, 340, maxW);
        }
        if (dragMode.includes('l')) {
          const nextW = clamp(startRect.width - dx, 340, maxW);
          const actualDx = startRect.width - nextW;
          state.dlgRect.width = nextW;
          state.dlgRect.left = clamp(startRect.left + actualDx, 8, vw - nextW - 8);
        }
        if (dragMode.includes('b')) {
          state.dlgRect.height = clamp(startRect.height + dy, 360, maxH);
        }
      }
      applyDialogGeometry(dlg);
    };

    const onUp = () => {
      if (!dragMode) return;
      dragMode = null;
      startRect = null;
      persistUiState();
    };

    dlg.addEventListener('pointermove', onMove);
    dlg.addEventListener('pointerup', onUp);
  }

  async function mount() {
    if (document.getElementById('bwkk-root')) return;
    await loadUiState();

    rootHost = document.createElement('div');
    rootHost.id = 'bwkk-root';
    shadow = rootHost.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    try {
      const cssRes = await fetch(chrome.runtime.getURL('src/content.css'));
      styleEl.textContent = await cssRes.text();
    } catch {}
    shadow.appendChild(styleEl);

    layerEl = document.createElement('div');
    layerEl.className = 'bwkk-layer';
    layerEl.innerHTML = `
      <button type="button" class="bwkk-fab" title="点击帮我看看（可拖拽移动）">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/>
          <circle cx="12" cy="12" r="3"/>
        </svg>
        <span>帮我看看</span>
        <span class="bwkk-fab-dot"></span>
      </button>

      <div class="bwkk-popover bwkk-hidden">
        <div class="bwkk-pop-head">
          <div class="bwkk-pop-title">帮我看看 · jiaxiang666</div>
          <div>
            <button type="button" class="bwkk-icon-btn" data-action="open-history" title="查看已保存对话">🕒</button>
            <button type="button" class="bwkk-icon-btn" data-action="open-settings" title="DeepSeek API 设置">⚙</button>
            <button type="button" class="bwkk-icon-btn" data-action="close-popover" title="关闭">×</button>
          </div>
        </div>
        <div class="bwkk-banner-warn bwkk-pop-nokey bwkk-hidden">
          <span>未配置 DeepSeek API Key</span>
          <button type="button" class="bwkk-link-btn" data-action="open-settings">去配置</button>
        </div>
        <div class="bwkk-chip-wrap"></div>
        <textarea class="bwkk-textarea bwkk-pop-textarea" placeholder="输入问题（可 Ctrl+V 粘贴或拖入图片，Enter 发送）…"></textarea>
        <div class="bwkk-img-strip bwkk-hidden"></div>
        <div class="bwkk-vision-warn bwkk-hidden">
          注意：DeepSeek 官方 <code>deepseek-chat</code> / <code>deepseek-reasoner</code> 暂为纯文本模型，发送图片需在设置中切换支持视觉的 OpenAI 兼容模型与 Base URL。
        </div>
        <div class="bwkk-inline-bar">
          <label class="bwkk-inline-toggle" title="关闭后仅读取正文或调用 WebMCP，不点击/输入页面元素">
            <input type="checkbox" data-ui-toggle="1" checked>
            <span>允许直接操作界面</span>
          </label>
          <div class="bwkk-media-btns">
            <button type="button" class="bwkk-mini-btn" data-action="pick-image" title="选择图片文件">🖼️ 图片</button>
            <button type="button" class="bwkk-mini-btn" data-action="capture-tab" title="截取当前网页画面">📷 截屏</button>
          </div>
        </div>
        <div class="bwkk-pop-actions">
          <button type="button" class="bwkk-btn bwkk-btn-primary bwkk-btn-grow" data-action="one-click">✨ 一键帮我看看</button>
          <button type="button" class="bwkk-btn" data-action="send-pop" disabled>发送问题</button>
        </div>
      </div>

      <div class="bwkk-dialog bwkk-hidden">
        <div class="bwkk-dlg-head">
          <div class="bwkk-dlg-left">
            <span class="bwkk-brand">帮我看看 · jiaxiang666</span>
            <button type="button" class="bwkk-status-pill" data-action="toggle-tools" title="查看已发现的 WebMCP 工具">WebMCP</button>
          </div>
          <div class="bwkk-dlg-actions">
            <button type="button" class="bwkk-icon-btn" data-action="toggle-history" title="已保存对话历史">🕒</button>
            <button type="button" class="bwkk-icon-btn" data-action="cycle-size" title="切换窗口尺寸">⤢</button>
            <button type="button" class="bwkk-icon-btn" data-action="toggle-settings" title="DeepSeek API 设置">⚙</button>
            <button type="button" class="bwkk-icon-btn" data-action="new-chat" title="新对话 / 回到提问栏">＋</button>
            <button type="button" class="bwkk-icon-btn" data-action="minimize" title="最小化到悬浮按钮">—</button>
            <button type="button" class="bwkk-icon-btn" data-action="close-dialog" title="关闭并清空">×</button>
          </div>
        </div>

        <div class="bwkk-tools-drawer bwkk-hidden"></div>
        <div class="bwkk-history-drawer bwkk-hidden"></div>

        <div class="bwkk-dlg-body"></div>

        <div class="bwkk-settings bwkk-hidden">
          <div class="bwkk-settings-head">
            <button type="button" class="bwkk-btn" data-action="close-settings">← 返回当前对话</button>
            <span>API 与策略设置</span>
          </div>
          <div class="bwkk-field">
            <label>DeepSeek API Key</label>
            <input type="password" class="bwkk-input" data-cfg="apiKey" placeholder="sk-..." autocomplete="off">
          </div>
          <div class="bwkk-field">
            <label>API Base URL</label>
            <input type="text" class="bwkk-input" data-cfg="baseUrl" placeholder="https://api.deepseek.com">
          </div>
          <div class="bwkk-field">
            <label>模型名称（支持 deepseek-chat / deepseek-reasoner 或自定义视觉模型）</label>
            <input type="text" class="bwkk-input" data-cfg="model" list="bwkk-model-list" placeholder="deepseek-chat">
            <datalist id="bwkk-model-list">
              <option value="deepseek-chat"></option>
              <option value="deepseek-reasoner"></option>
            </datalist>
          </div>
          <div class="bwkk-field">
            <label>附加系统提示词（可选）</label>
            <textarea class="bwkk-textarea" data-cfg="systemPrompt" placeholder="例如：请优先用条目列表回答…"></textarea>
          </div>
          <label class="bwkk-check">
            <input type="checkbox" data-cfg="autoFallbackPageText" checked>
            <span>无 WebMCP 工具时自动降级读取页面正文</span>
          </label>
          <label class="bwkk-check">
            <input type="checkbox" data-cfg="allowPageUiActions" checked>
            <span>允许直接操作网页界面（点击/填写/滚动，无需 WebMCP）</span>
          </label>
          <label class="bwkk-check">
            <input type="checkbox" data-cfg="autoSaveSessions" checked>
            <span>自动保存对话历史（chrome.storage.local，刷新自动恢复）</span>
          </label>
          <label class="bwkk-check">
            <input type="checkbox" data-cfg="requireConfirmDestructive" checked>
            <span>执行破坏性或敏感操作（删除/支付等）前人工确认</span>
          </label>
          <div class="bwkk-pop-actions">
            <button type="button" class="bwkk-btn bwkk-btn-primary" data-action="save-settings">保存设置</button>
            <button type="button" class="bwkk-btn" data-action="test-settings">测试连接</button>
            <button type="button" class="bwkk-btn" data-action="close-settings">返回当前对话</button>
          </div>
          <div class="bwkk-settings-status"></div>
        </div>

        <div class="bwkk-dlg-foot">
          <div class="bwkk-img-strip bwkk-hidden"></div>
          <div class="bwkk-vision-warn bwkk-hidden">
            注意：DeepSeek 官方文本模型不支持图片，请切换支持视觉的模型/接口后再发送图片。
          </div>
          <div class="bwkk-inline-bar">
            <label class="bwkk-inline-toggle">
              <input type="checkbox" data-ui-toggle="1" checked>
              <span>允许直接操作界面</span>
            </label>
            <div class="bwkk-media-btns">
              <button type="button" class="bwkk-mini-btn" data-action="pick-image" title="选择图片文件">🖼️ 图片</button>
              <button type="button" class="bwkk-mini-btn" data-action="capture-tab" title="截取当前网页画面">📷 截屏</button>
            </div>
          </div>
          <div class="bwkk-foot-row">
            <textarea class="bwkk-foot-input" rows="1" placeholder="继续追问…（支持粘贴/拖入图片，Enter 发送）"></textarea>
            <button type="button" class="bwkk-btn bwkk-btn-primary bwkk-send-btn">发送</button>
            <button type="button" class="bwkk-btn bwkk-btn-danger bwkk-stop-btn bwkk-hidden">停止</button>
          </div>
        </div>

        <input type="file" accept="image/*" multiple class="bwkk-file-input bwkk-hidden">

        <div class="bwkk-resize-r" data-resize="r"></div>
        <div class="bwkk-resize-l" data-resize="l"></div>
        <div class="bwkk-resize-b" data-resize="b"></div>
        <div class="bwkk-resize-br" data-resize="br"></div>
        <div class="bwkk-resize-bl" data-resize="bl"></div>
      </div>
    `;

    shadow.appendChild(layerEl);
    (document.documentElement || document.body).appendChild(rootHost);

    const fab = shadow.querySelector('.bwkk-fab');
    const pop = shadow.querySelector('.bwkk-popover');
    const dlg = shadow.querySelector('.bwkk-dialog');
    const popTa = pop.querySelector('.bwkk-pop-textarea');
    const footInput = dlg.querySelector('.bwkk-foot-input');
    const fileInput = shadow.querySelector('.bwkk-file-input');

    setupFabDrag(fab);
    setupDialogDragAndResize(dlg);

    popTa.addEventListener('input', () => {
      syncPopoverButtons();
    });
    popTa.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (popTa.value.trim() || state.pendingImages.length > 0) {
          const q = popTa.value;
          popTa.value = '';
          syncPopoverButtons();
          submitQuestion(q, { resetHistory: true });
        }
      }
    });

    footInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if ((footInput.value.trim() || state.pendingImages.length > 0) && !state.busy) {
          const q = footInput.value;
          footInput.value = '';
          submitQuestion(q, { resetHistory: false });
        }
      }
    });

    const handlePaste = (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files = [];
      for (const item of items) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        handleImageFiles(files);
      }
    };
    popTa.addEventListener('paste', handlePaste);
    footInput.addEventListener('paste', handlePaste);

    for (const dropZone of [pop, dlg]) {
      dropZone.addEventListener('dragover', (e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          dropZone.classList.add('bwkk-drop-active');
        }
      });
      dropZone.addEventListener('dragleave', () => {
        dropZone.classList.remove('bwkk-drop-active');
      });
      dropZone.addEventListener('drop', (e) => {
        dropZone.classList.remove('bwkk-drop-active');
        if (e.dataTransfer?.files?.length) {
          const hasImg = Array.from(e.dataTransfer.files).some((f) => f.type.startsWith('image/'));
          if (hasImg) {
            e.preventDefault();
            handleImageFiles(e.dataTransfer.files);
          }
        }
      });
    }

    fileInput.addEventListener('change', () => {
      if (fileInput.files?.length) {
        handleImageFiles(fileInput.files);
        fileInput.value = '';
      }
    });

    shadow.addEventListener('change', (e) => {
      const target = e.target;
      if (target && target.hasAttribute('data-ui-toggle')) {
        const allowPageUiActions = Boolean(target.checked);
        state.config = { ...(state.config || {}), allowPageUiActions };
        syncUiActionToggles();
        renderHeaderStatus();
        ensurePort().postMessage({ type: 'save_config', patch: { allowPageUiActions } });
      }
    });

    shadow.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.settingsOpen) {
        e.preventDefault();
        closeSettingsToPrevious();
      }
    });

    shadow.addEventListener('click', async (e) => {
      const historyRow = e.target.closest('.bwkk-history-item');
      if (historyRow && !e.target.closest('[data-del-session]')) {
        const sid = historyRow.getAttribute('data-load-session');
        if (sid) ensurePort().postMessage({ type: 'load_session', sessionId: sid });
        return;
      }

      const btn = e.target.closest('button');
      if (!btn) return;

      if (btn.hasAttribute('data-del-img')) {
        removePendingImage(btn.getAttribute('data-del-img'));
        return;
      }

      if (btn.hasAttribute('data-del-session')) {
        e.stopPropagation();
        ensurePort().postMessage({
          type: 'delete_session',
          sessionId: btn.getAttribute('data-del-session'),
        });
        return;
      }

      if (btn.hasAttribute('data-clear-sel')) {
        state.selectionText = '';
        render();
        return;
      }

      if (btn.hasAttribute('data-confirm-id')) {
        const confirmId = btn.getAttribute('data-confirm-id');
        const approved = btn.getAttribute('data-approved') === '1';
        ensurePort().postMessage({ type: 'confirm_response', confirmId, approved });
        return;
      }

      if (btn.hasAttribute('data-bwkk-copy')) {
        const idx = btn.getAttribute('data-bwkk-copy');
        const codeEl = shadow.querySelector(`[data-bwkk-code-idx="${idx}"]`);
        if (codeEl) {
          try {
            await navigator.clipboard.writeText(codeEl.textContent || '');
            btn.textContent = '已复制';
            setTimeout(() => (btn.textContent = '复制'), 1500);
          } catch {}
        }
        return;
      }

      if (btn.hasAttribute('data-copy-msg')) {
        const idx = Number(btn.getAttribute('data-copy-msg'));
        const turn = state.turns[idx];
        if (turn?.text) {
          try {
            await navigator.clipboard.writeText(turn.text);
            btn.textContent = '已复制';
            setTimeout(() => (btn.textContent = '复制回答'), 1500);
          } catch {}
        }
        return;
      }

      if (btn.classList.contains('bwkk-send-btn')) {
        if ((footInput.value.trim() || state.pendingImages.length > 0) && !state.busy) {
          const q = footInput.value;
          footInput.value = '';
          submitQuestion(q, { resetHistory: false });
        }
        return;
      }

      if (btn.classList.contains('bwkk-stop-btn')) {
        ensurePort().postMessage({ type: 'stop' });
        return;
      }

      const action = btn.getAttribute('data-action');
      if (!action) return;

      if (action === 'close-popover') {
        state.mode = 'fab';
        render();
      } else if (action === 'pick-image') {
        fileInput.click();
      } else if (action === 'capture-tab') {
        ensurePort().postMessage({ type: 'capture_tab' });
      } else if (action === 'one-click') {
        popTa.value = '';
        syncPopoverButtons();
        submitQuestion(ONE_CLICK_PROMPT, { resetHistory: true });
      } else if (action === 'send-pop') {
        if (popTa.value.trim() || state.pendingImages.length > 0) {
          const q = popTa.value;
          popTa.value = '';
          syncPopoverButtons();
          submitQuestion(q, { resetHistory: true });
        }
      } else if (action === 'open-history') {
        state.mode = 'dialog';
        state.historyOpen = true;
        state.toolsOpen = false;
        state.settingsOpen = false;
        ensurePort().postMessage({ type: 'list_sessions' });
        render();
      } else if (action === 'toggle-history') {
        state.settingsOpen = false;
        state.historyOpen = !state.historyOpen;
        if (state.historyOpen) {
          state.toolsOpen = false;
          ensurePort().postMessage({ type: 'list_sessions' });
        }
        render();
      } else if (action === 'clear-history') {
        ensurePort().postMessage({ type: 'clear_sessions' });
      } else if (action === 'open-settings') {
        state.settingsReturnMode = state.turns.length > 0 ? 'dialog' : 'popover';
        state.mode = 'dialog';
        state.settingsOpen = true;
        state.historyOpen = false;
        state.toolsOpen = false;
        ensurePort().postMessage({ type: 'get_config' });
        render();
      } else if (action === 'toggle-settings') {
        if (state.settingsOpen) {
          closeSettingsToPrevious();
        } else {
          state.settingsReturnMode = 'dialog';
          state.settingsOpen = true;
          state.historyOpen = false;
          state.toolsOpen = false;
          ensurePort().postMessage({ type: 'get_config' });
          render();
        }
      } else if (action === 'close-settings') {
        closeSettingsToPrevious();
      } else if (action === 'toggle-tools') {
        state.settingsOpen = false;
        state.toolsOpen = !state.toolsOpen;
        if (state.toolsOpen) {
          state.historyOpen = false;
          if (!state.discovery) {
            ensurePort().postMessage({ type: 'discover_only' });
          }
        }
        render();
      } else if (action === 'cycle-size') {
        state.presetIdx = (state.presetIdx + 1) % SIZE_PRESETS.length;
        const p = SIZE_PRESETS[state.presetIdx];
        state.dlgRect.width = p.width;
        state.dlgRect.height = p.height;
        state.dlgRect.left = null;
        state.dlgRect.top = null;
        persistUiState();
        render();
      } else if (action === 'new-chat') {
        ensurePort().postMessage({ type: 'clear' });
        state.turns = [];
        state.sessionId = newSessionId();
        state.historyOpen = false;
        state.settingsOpen = false;
        openPopover();
      } else if (action === 'minimize') {
        state.mode = 'fab';
        render();
      } else if (action === 'close-dialog') {
        if (state.settingsOpen) {
          closeSettingsToPrevious();
          return;
        }
        ensurePort().postMessage({ type: 'clear' });
        state.turns = [];
        state.sessionId = newSessionId();
        state.historyOpen = false;
        state.mode = 'fab';
        render();
      } else if (action === 'save-settings') {
        const patch = readSettingsForm();
        const statusEl = shadow.querySelector('.bwkk-settings-status');
        if (statusEl) {
          statusEl.textContent = '保存中…';
          statusEl.style.color = 'var(--text-muted)';
        }
        ensurePort().postMessage({ type: 'save_config', patch });
      } else if (action === 'test-settings') {
        const cfg = { ...(state.config || {}), ...readSettingsForm() };
        const statusEl = shadow.querySelector('.bwkk-settings-status');
        if (statusEl) {
          statusEl.textContent = '正在测试连接…';
          statusEl.style.color = 'var(--text-muted)';
        }
        ensurePort().postMessage({ type: 'test_connection', config: cfg });
      }
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[CONFIG_STORAGE_KEY]) {
        state.config = changes[CONFIG_STORAGE_KEY].newValue;
        syncUiActionToggles();
        syncVisionWarnings();
        renderHeaderStatus();
        updateFabVisibility();
      }
    });

    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'bwkk_toggle') {
        if (state.mode === 'fab') {
          if (state.turns.length > 0) openDialog();
          else openPopover();
        } else {
          state.mode = 'fab';
          render();
        }
      }
    });

    window.addEventListener('resize', () => render());
    render();
    if (!state.restoredOnce && state.config?.autoSaveSessions !== false) {
      state.restoredOnce = true;
      ensurePort().postMessage({ type: 'restore_for_url', url: location.href });
    }
  }

  mount();
})();
