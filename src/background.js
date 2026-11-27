import { loadConfig, saveConfig, sanitizeConfig } from './shared/config.js';
import {
  probeWellKnown,
  mergeDiscoveredTools,
  requiresDestructiveConfirmation,
  truncateToolResult,
  computeReadiness,
  diffManifests,
  isSensitiveUiTarget,
} from './webmcp/strategy.js';
import {
  streamChatCompletion,
  prepareMessagesForRequest,
  buildUserMessageContent,
  testConnection,
} from './llm/deepseek.js';
import {
  compactLlmHistory,
  upsertSession,
  listSessions,
  getSession,
  findLatestSessionByUrl,
  deleteSession,
  clearSessions,
} from './shared/sessions.js';

const manifestCache = new Map();

function manifestKey(tabId, url) {
  return `${tabId}:${url}`;
}

async function ensurePageAgent(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    files: ['src/webmcp/page-agent.js'],
  });
}

async function runInMain(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func,
    args,
  });
  return results?.[0]?.result;
}

async function discoverOnTab(tabId, tabUrl) {
  await ensurePageAgent(tabId);
  const pageData = await runInMain(tabId, () => window.__dshDiscoverRun());
  const domTools = Array.isArray(pageData?.tools) ? pageData.tools : [];
  const effectiveUrl = pageData?.url || tabUrl || '';
  const wellKnownTools = await probeWellKnown(effectiveUrl);
  const tools = mergeDiscoveredTools(domTools, wellKnownTools);
  const readiness = computeReadiness(tools);

  const key = manifestKey(tabId, effectiveUrl);
  const prev = manifestCache.get(key);
  const nextNames = tools.map((t) => t.name);
  const drift = prev ? diffManifests(prev.names, nextNames) : null;
  manifestCache.set(key, {
    names: nextNames,
    byName: new Map(tools.map((t) => [t.name, t])),
    discoveredAt: Date.now(),
  });

  return {
    ok: true,
    url: effectiveUrl,
    title: pageData?.title || '',
    count: tools.length,
    tools,
    readiness,
    drift,
  };
}

async function extractContextOnTab(tabId, maxChars) {
  await ensurePageAgent(tabId);
  return runInMain(tabId, (limit) => window.__dshExtractPageContext(limit), [maxChars]);
}

async function runUiActionOnTab(tabId, fnName, opts = {}) {
  await ensurePageAgent(tabId);
  return runInMain(
    tabId,
    (fn, payload) => {
      const targetFn = window[fn];
      if (typeof targetFn !== 'function') {
        return { ok: false, error: 'agent-missing', message: `页内函数 ${fn} 未注入` };
      }
      return targetFn(payload);
    },
    [fnName, opts]
  );
}

async function invokeOnTab(tabId, tabUrl, toolName, args, { confirm = false, config }) {
  let key = manifestKey(tabId, tabUrl);
  let cached = manifestCache.get(key);
  if (!cached) {
    const disc = await discoverOnTab(tabId, tabUrl);
    key = manifestKey(tabId, disc.url || tabUrl);
    cached = manifestCache.get(key);
  }

  const toolMeta = cached?.byName?.get(toolName) || { name: toolName, annotations: null };
  const blocked = requiresDestructiveConfirmation(
    toolMeta,
    confirm,
    config.requireConfirmDestructive
  );
  if (blocked) {
    return blocked;
  }

  await ensurePageAgent(tabId);
  const timeoutMs = config.invokeTimeoutMs || 20000;
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(`webmcp_invoke timed out after ${timeoutMs}ms`);
      e.code = 'timeout';
      reject(e);
    }, timeoutMs);
  });

  let payload;
  try {
    payload = await Promise.race([
      runInMain(tabId, (n, a) => window.__dshWebMCPInvoke(n, a), [toolName, args || {}]),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(timer);
  }

  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: 'invoke-empty', message: '页面未返回工具执行结果' };
  }

  const out = {
    url: tabUrl,
    tool: toolName,
    ...payload,
  };
  if (payload.ok && payload.result !== undefined) {
    const trimmed = truncateToolResult(payload.result, config.maxResultChars);
    out.result = trimmed.result;
    out.truncated = trimmed.truncated;
    out.truncatedHumanFields = trimmed.truncatedHumanFields;
  }
  return out;
}

function buildAgentTools(discovery, config) {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'webmcp_discover',
        description:
          '重新扫描当前网页通过 W3C WebMCP 协议（navigator.modelContext / document.modelContext / window.webmcp / html-form / .well-known）暴露的站点工具清单。',
        parameters: {
          type: 'object',
          properties: {},
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'webmcp_invoke',
        description:
          '调用当前网页暴露的 WebMCP 站点工具（先参考已发现工具的名称和 inputSchema）。destructiveHint=true 的工具会由扩展弹窗请用户人工确认。',
        parameters: {
          type: 'object',
          properties: {
            tool: { type: 'string', description: '要调用的 WebMCP 工具名' },
            args: { type: 'object', description: '工具入参对象，需符合对应 inputSchema' },
          },
          required: ['tool'],
        },
      },
    },
  ];

  if (config.autoFallbackPageText || discovery.count === 0) {
    tools.push({
      type: 'function',
      function: {
        name: 'page_read_context',
        description:
          '读取当前网页的可视正文、标题层级和用户选区内容（用于了解当前页面文字内容）。',
        parameters: {
          type: 'object',
          properties: {
            maxChars: { type: 'number', description: '最多返回的字符数，默认 12000' },
          },
        },
      },
    });
  }

  if (config.allowPageUiActions !== false) {
    tools.push(
      {
        type: 'function',
        function: {
          name: 'page_inspect_ui',
          description:
            '扫描当前网页上的可交互界面元素（按钮、链接、输入框、代码编辑器、下拉框、复选框等），返回 ref（如 el_1）、标签文字、类型和当前值。操作页面前先调用它定位元素。',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '可选：按关键词过滤元素（如"提交"、"搜索"、"代码"）' },
              limit: { type: 'number', description: '最多返回元素数，默认 80，上限 150' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'page_click',
          description:
            '直接点击网页上的按钮、链接、选项卡或复选框（无需站点支持 WebMCP）。优先传 page_inspect_ui 返回的 ref，也可传 text 或 selector。',
          parameters: {
            type: 'object',
            properties: {
              ref: { type: 'string', description: 'page_inspect_ui 返回的元素编号，如 el_3' },
              text: { type: 'string', description: '元素上的文字/aria-label 匹配（如"运行测试"）' },
              selector: { type: 'string', description: '可选 CSS 选择器' },
              waitMs: { type: 'number', description: '点击后等待页面响应的毫秒数，默认 250' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'page_fill',
          description:
            '在网页输入框、文本框、富文本或代码编辑器（支持 React/Vue 表单、Monaco、CodeMirror、contenteditable）中填入内容。',
          parameters: {
            type: 'object',
            properties: {
              ref: { type: 'string', description: 'page_inspect_ui 返回的元素编号' },
              text: { type: 'string', description: '输入框标签/placeholder 匹配' },
              selector: { type: 'string', description: '可选 CSS 选择器' },
              value: { type: 'string', description: '要填入的文本或代码内容' },
              clear: { type: 'boolean', description: '填入前是否清空原内容，默认 true' },
              pressEnter: { type: 'boolean', description: '填入后是否按回车提交，默认 false' },
            },
            required: ['value'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'page_select',
          description: '在网页 <select> 下拉框中选择指定选项（按 value 或显示文字 label 匹配）。',
          parameters: {
            type: 'object',
            properties: {
              ref: { type: 'string', description: '下拉框 ref' },
              text: { type: 'string', description: '下拉框标签匹配' },
              selector: { type: 'string', description: '可选 CSS 选择器' },
              value: { type: 'string', description: '选项 value' },
              label: { type: 'string', description: '选项显示文本' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'page_scroll',
          description: '滚动当前网页或把某个元素滚动到可视区域中央。',
          parameters: {
            type: 'object',
            properties: {
              direction: { type: 'string', enum: ['down', 'up', 'top', 'bottom'], description: '滚动方向，默认 down' },
              amount: { type: 'number', description: '滚动像素数，默认 600' },
              ref: { type: 'string', description: '可选：滚动到指定元素 ref' },
              selector: { type: 'string', description: '可选：滚动到指定 CSS 选择器' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'page_press_key',
          description: '向焦点元素或指定元素发送键盘按键事件（如 Enter、Escape、Tab）。',
          parameters: {
            type: 'object',
            properties: {
              key: { type: 'string', description: '按键名，如 Enter / Escape / Tab' },
              ref: { type: 'string', description: '可选目标元素 ref' },
              selector: { type: 'string', description: '可选 CSS 选择器' },
            },
            required: ['key'],
          },
        },
      }
    );
  }

  return tools;
}

function buildSystemPrompt(discovery, fallbackContext, config) {
  const lines = [
    '你是「帮我看看」，一个既兼容 W3C WebMCP 协议、又能直接操作任意网页界面的浏览器智能助手。',
    '核心工作策略：',
    '1. 若当前页面暴露了 W3C WebMCP 站点工具，优先使用 `webmcp_invoke` 调用合适工具。',
    config.allowPageUiActions !== false
      ? '2. 即使当前页面没有暴露任何 WebMCP 工具，你也可以直接操作网页界面！当用户要求点击按钮、填表、填代码、下拉选择或翻页时，先用 `page_inspect_ui` 扫描页面可交互元素拿到 `ref`，再用 `page_click` / `page_fill` / `page_select` / `page_scroll` / `page_press_key` 直接完成操作；切勿说“网站不支持 WebMCP 所以无法操作”。'
      : '2. 当前已关闭直接操作页面界面功能，请仅基于 WebMCP 工具或网页正文作答。',
    '3. 执行关键页面操作后，如有需要请再次调用 `page_inspect_ui` 或 `page_read_context` 验证界面结果。',
    '4. 若破坏性或敏感操作（如 `destructiveHint: true` 或涉及删除/付款按钮）被用户拒绝，尊重用户选择并告知已取消。',
    '5. 默认使用简洁清晰的中文回答，善用小标题、列表或表格突出重点。',
    '',
    `当前页面标题: ${discovery.title || '(无标题)'}`,
    `当前页面 URL: ${discovery.url || '(未知)'}`,
    `WebMCP 工具数: ${discovery.count}（Agent 就绪度: ${discovery.readiness?.score ?? 0}/100）`,
  ];

  if (discovery.tools.length > 0) {
    lines.push('已发现的 WebMCP 工具清单：');
    lines.push(
      JSON.stringify(
        discovery.tools.map((t) => ({
          name: t.name,
          description: t.description,
          surface: t.surface,
          inputSchema: t.inputSchema,
          annotations: t.annotations,
        })),
        null,
        2
      )
    );
  } else {
    lines.push('当前页面未检测到任何 WebMCP 站点工具。');
  }

  if (fallbackContext) {
    lines.push('');
    lines.push('已自动提取的网页上下文（正文降级模式）：');
    if (fallbackContext.metaDescription) {
      lines.push(`页面摘要: ${fallbackContext.metaDescription}`);
    }
    if (fallbackContext.headings?.length) {
      lines.push(`页面标题结构:\n${fallbackContext.headings.join('\n')}`);
    }
    if (fallbackContext.selection) {
      lines.push(`用户当前选中文字:\n${fallbackContext.selection}`);
    }
    if (fallbackContext.text) {
      lines.push(`页面主要正文:\n${fallbackContext.text}`);
    }
  }

  if (config.systemPrompt?.trim()) {
    lines.push('');
    lines.push('用户附加系统指令：');
    lines.push(config.systemPrompt.trim());
  }

  return lines.join('\n');
}

function safeJsonParse(raw) {
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function summarizeToolResult(res) {
  if (!res || typeof res !== 'object') return String(res ?? '');
  if (!res.ok) return res.message || res.error || '执行失败';
  if (res.truncated) return `结果超长已截断 (${res.result?.totalBytes || '?'} bytes)`;
  if (res.truncatedHumanFields) return '已精简长文本字段';
  return '执行成功';
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'bwkk-chat') return;

  const state = {
    history: [],
    sessionId: null,
    lastUrl: null,
    lastDiscovery: null,
    abortController: null,
    pendingConfirms: new Map(),
    disconnected: false,
  };

  const safePost = (msg) => {
    if (state.disconnected) return;
    try {
      port.postMessage(msg);
    } catch {}
  };

  const abortCurrent = () => {
    if (state.abortController) {
      state.abortController.abort();
      state.abortController = null;
    }
    for (const [, rejecter] of state.pendingConfirms) {
      rejecter(new Error('aborted'));
    }
    state.pendingConfirms.clear();
  };

  port.onDisconnect.addListener(() => {
    state.disconnected = true;
    abortCurrent();
  });

  const requestUserConfirmation = (tool, args, annotations, signal) => {
    const confirmId = `cfm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        state.pendingConfirms.delete(confirmId);
        reject(new Error('aborted'));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });

      state.pendingConfirms.set(confirmId, (approved) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(Boolean(approved));
      });

      safePost({
        type: 'confirm_request',
        confirmId,
        tool,
        args,
        annotations,
      });
    });
  };

  const handleAsk = async ({
    prompt,
    selection,
    images,
    allowPageUiActions,
    resetHistory,
    sessionId,
  }) => {
    abortCurrent();
    const ctrl = new AbortController();
    state.abortController = ctrl;

    let config = await loadConfig();
    if (typeof allowPageUiActions === 'boolean' && allowPageUiActions !== config.allowPageUiActions) {
      config = await saveConfig({ allowPageUiActions });
    } else if (typeof allowPageUiActions === 'boolean') {
      config = { ...config, allowPageUiActions };
    }
    if (!config.apiKey) {
      safePost({
        type: 'error',
        code: 'no-api-key',
        message: '尚未配置 DeepSeek API Key，请点击右上角齿轮图标完成配置。',
      });
      return;
    }

    const tabId = port.sender?.tab?.id;
    const tabUrl = port.sender?.tab?.url || '';
    if (!tabId) {
      safePost({ type: 'error', code: 'no-tab', message: '无法定位当前标签页' });
      return;
    }

    if (resetHistory || (state.lastUrl && state.lastUrl !== tabUrl)) {
      state.history = [];
      state.lastDiscovery = null;
    }
    if (sessionId) state.sessionId = sessionId;

    let discovery;
    try {
      discovery = await discoverOnTab(tabId, tabUrl);
      state.lastUrl = discovery.url || tabUrl;
      state.lastDiscovery = discovery;
      safePost({ type: 'discovery', discovery });
    } catch (err) {
      safePost({
        type: 'error',
        code: 'discover-failed',
        message: `页面探测失败（可能受浏览器受限页面限制）：${err?.message || err}`,
      });
      return;
    }

    let fallbackContext = null;
    if (
      state.history.length === 0 &&
      discovery.count === 0 &&
      config.autoFallbackPageText
    ) {
      try {
        fallbackContext = await extractContextOnTab(tabId, config.maxResultChars);
      } catch {}
    }

    const userText = selection
      ? `${prompt}\n\n[用户选中的页面文本]\n${selection}`
      : prompt;
    const userMessageContent = buildUserMessageContent(userText, images);
    state.history.push({ role: 'user', content: userMessageContent });

    const systemPrompt = buildSystemPrompt(discovery, fallbackContext, config);
    const agentTools = buildAgentTools(discovery, config);
    let workingHistory = [...state.history];

    try {
      for (let step = 0; step < config.maxToolSteps; step++) {
        if (ctrl.signal.aborted) break;

        const reqMessages = [
          { role: 'system', content: systemPrompt },
          ...prepareMessagesForRequest(workingHistory, { keepReasoningInCurrentTurn: true }),
        ];

        const result = await streamChatCompletion({
          config,
          messages: reqMessages,
          tools: agentTools,
          signal: ctrl.signal,
          onDelta: (delta) => {
            safePost({ type: 'delta', channel: delta.type, text: delta.text });
          },
        });

        const assistantMsg = result.message;
        workingHistory.push(assistantMsg);

        if (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0) {
          state.history = compactLlmHistory(
            prepareMessagesForRequest(workingHistory, { keepReasoningInCurrentTurn: false })
          );
          safePost({ type: 'done', usage: result.usage || null });
          return;
        }

        for (const tc of assistantMsg.tool_calls) {
          if (ctrl.signal.aborted) break;
          const toolName = tc.function?.name || '';
          const parsedArgs = safeJsonParse(tc.function?.arguments);
          const startedAt = Date.now();

          safePost({
            type: 'tool_start',
            callId: tc.id,
            name: toolName,
            args: parsedArgs,
          });

          let toolResult;
          try {
            if (toolName === 'webmcp_discover') {
              discovery = await discoverOnTab(tabId, state.lastUrl || tabUrl);
              state.lastDiscovery = discovery;
              safePost({ type: 'discovery', discovery });
              toolResult = discovery;
            } else if (toolName === 'webmcp_invoke') {
              const targetTool = parsedArgs.tool || '';
              const targetArgs = parsedArgs.args && typeof parsedArgs.args === 'object' ? parsedArgs.args : {};
              toolResult = await invokeOnTab(tabId, state.lastUrl || tabUrl, targetTool, targetArgs, {
                confirm: false,
                config,
              });
              if (toolResult?.error === 'confirm-required') {
                const approved = await requestUserConfirmation(
                  targetTool,
                  targetArgs,
                  toolResult.annotations,
                  ctrl.signal
                );
                if (approved) {
                  toolResult = await invokeOnTab(
                    tabId,
                    state.lastUrl || tabUrl,
                    targetTool,
                    targetArgs,
                    { confirm: true, config }
                  );
                } else {
                  toolResult = {
                    ok: false,
                    error: 'user-denied',
                    tool: targetTool,
                    message: '用户拒绝执行该破坏性 WebMCP 工具',
                  };
                }
              }
            } else if (toolName === 'page_read_context') {
              const limit = Number(parsedArgs.maxChars) || config.maxResultChars;
              toolResult = {
                ok: true,
                ...(await extractContextOnTab(tabId, limit)),
              };
            } else if (toolName === 'page_inspect_ui') {
              if (config.allowPageUiActions === false) {
                toolResult = { ok: false, error: 'ui-disabled', message: '已在设置中关闭直接操作网页界面' };
              } else {
                const rawUi = await runUiActionOnTab(tabId, '__bwkkInspectUI', parsedArgs);
                if (rawUi?.ok && rawUi.elements) {
                  const trimmed = truncateToolResult(rawUi, config.maxResultChars);
                  toolResult = typeof trimmed.result === 'object' ? { ...trimmed.result, ok: true } : trimmed.result;
                  if (trimmed.truncated || trimmed.truncatedHumanFields) {
                    toolResult.truncated = true;
                  }
                } else {
                  toolResult = rawUi;
                }
              }
            } else if (toolName === 'page_click') {
              if (config.allowPageUiActions === false) {
                toolResult = { ok: false, error: 'ui-disabled', message: '已在设置中关闭直接操作网页界面' };
              } else {
                let approved = true;
                if (config.requireConfirmDestructive) {
                  const desc = await runUiActionOnTab(tabId, '__bwkkDescribeTarget', parsedArgs);
                  const labelText = [desc?.label, desc?.text].filter(Boolean).join(' ');
                  if (desc?.found && isSensitiveUiTarget(labelText)) {
                    approved = await requestUserConfirmation(
                      'page_click',
                      { ...parsedArgs, targetLabel: desc.label || desc.text },
                      { destructiveHint: true, reason: `即将点击敏感按钮「${desc.label || desc.text}」` },
                      ctrl.signal
                    );
                  }
                }
                if (!approved) {
                  toolResult = { ok: false, error: 'user-denied', message: '用户取消了该敏感点击操作' };
                } else {
                  toolResult = await runUiActionOnTab(tabId, '__bwkkClick', parsedArgs);
                }
              }
            } else if (toolName === 'page_fill') {
              toolResult = config.allowPageUiActions === false
                ? { ok: false, error: 'ui-disabled', message: '已在设置中关闭直接操作网页界面' }
                : await runUiActionOnTab(tabId, '__bwkkFill', parsedArgs);
            } else if (toolName === 'page_select') {
              toolResult = config.allowPageUiActions === false
                ? { ok: false, error: 'ui-disabled', message: '已在设置中关闭直接操作网页界面' }
                : await runUiActionOnTab(tabId, '__bwkkSelect', parsedArgs);
            } else if (toolName === 'page_scroll') {
              toolResult = config.allowPageUiActions === false
                ? { ok: false, error: 'ui-disabled', message: '已在设置中关闭直接操作网页界面' }
                : await runUiActionOnTab(tabId, '__bwkkScroll', parsedArgs);
            } else if (toolName === 'page_press_key') {
              toolResult = config.allowPageUiActions === false
                ? { ok: false, error: 'ui-disabled', message: '已在设置中关闭直接操作网页界面' }
                : await runUiActionOnTab(tabId, '__bwkkPressKey', parsedArgs);
            } else {
              toolResult = {
                ok: false,
                error: 'unknown-agent-tool',
                message: `未知工具: ${toolName}`,
              };
            }
          } catch (err) {
            if (err?.message === 'aborted' || ctrl.signal.aborted) {
              return;
            }
            toolResult = {
              ok: false,
              error: err?.code || 'tool-error',
              message: String(err?.message || err),
            };
          }

          const surfaceTag =
            toolResult?.surface ||
            (toolName === 'page_read_context'
              ? 'dom-fallback'
              : toolName.startsWith('page_')
                ? 'dom-ui'
                : 'webmcp');

          safePost({
            type: 'tool_end',
            callId: tc.id,
            name: toolName,
            ok: toolResult?.ok !== false,
            surface: surfaceTag,
            durationMs: Date.now() - startedAt,
            summary: summarizeToolResult(toolResult),
            truncated: Boolean(toolResult?.truncated || toolResult?.truncatedHumanFields),
            result: toolResult,
          });

          workingHistory.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify(toolResult),
          });
        }
      }

      // Max tool steps reached; ask model for final synthesis without tools
      if (!ctrl.signal.aborted) {
        const finalRes = await streamChatCompletion({
          config,
          messages: [
            { role: 'system', content: systemPrompt },
            ...prepareMessagesForRequest(workingHistory, { keepReasoningInCurrentTurn: true }),
          ],
          tools: [],
          signal: ctrl.signal,
          onDelta: (delta) => safePost({ type: 'delta', channel: delta.type, text: delta.text }),
        });
        workingHistory.push(finalRes.message);
        state.history = compactLlmHistory(
          prepareMessagesForRequest(workingHistory, { keepReasoningInCurrentTurn: false })
        );
        safePost({ type: 'done', usage: finalRes.usage || null });
      }
    } catch (err) {
      if (err?.name === 'AbortError' || err?.message === 'aborted' || ctrl.signal.aborted) {
        safePost({ type: 'stopped' });
        return;
      }
      safePost({
        type: 'error',
        code: err?.code || 'llm-error',
        message: String(err?.message || err),
      });
    } finally {
      if (state.abortController === ctrl) {
        state.abortController = null;
      }
    }
  };

  port.onMessage.addListener(async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ask') {
      await handleAsk(msg);
    } else if (msg.type === 'confirm_response') {
      const resolver = state.pendingConfirms.get(msg.confirmId);
      if (resolver) {
        state.pendingConfirms.delete(msg.confirmId);
        resolver(Boolean(msg.approved));
      }
    } else if (msg.type === 'stop') {
      abortCurrent();
      safePost({ type: 'stopped' });
    } else if (msg.type === 'clear') {
      abortCurrent();
      state.history = [];
      safePost({ type: 'cleared' });
    } else if (msg.type === 'discover_only') {
      try {
        const tabId = port.sender?.tab?.id;
        const tabUrl = port.sender?.tab?.url || '';
        if (tabId) {
          const discovery = await discoverOnTab(tabId, tabUrl);
          state.lastUrl = discovery.url || tabUrl;
          state.lastDiscovery = discovery;
          safePost({ type: 'discovery', discovery });
        }
      } catch (err) {
        safePost({ type: 'error', code: 'discover-failed', message: String(err?.message || err) });
      }
    } else if (msg.type === 'get_config') {
      const config = await loadConfig();
      safePost({ type: 'config', config });
    } else if (msg.type === 'save_config') {
      const config = await saveConfig(msg.patch);
      safePost({ type: 'config_saved', config });
    } else if (msg.type === 'test_connection') {
      const cfg = sanitizeConfig(msg.config);
      const res = await testConnection(cfg);
      safePost({ type: 'connection_result', ...res });
    } else if (msg.type === 'capture_tab') {
      try {
        const winId = port.sender?.tab?.windowId;
        const dataUrl = await chrome.tabs.captureVisibleTab(winId, { format: 'jpeg', quality: 82 });
        safePost({ type: 'captured_image', dataUrl });
      } catch (err) {
        safePost({
          type: 'capture_error',
          message: `页面截图失败：${err?.message || err}`,
        });
      }
    } else if (msg.type === 'restore_for_url') {
      const tabUrl = msg.url || port.sender?.tab?.url || '';
      const session = await findLatestSessionByUrl(tabUrl);
      if (session) {
        state.sessionId = session.id;
        state.history = Array.isArray(session.llmHistory) ? session.llmHistory : [];
        state.lastUrl = session.url || tabUrl;
      }
      safePost({ type: 'session_restored', session: session || null });
    } else if (msg.type === 'save_session') {
      if (msg.sessionId && Array.isArray(msg.turns) && msg.turns.length > 0) {
        state.sessionId = msg.sessionId;
        const sessions = await upsertSession({
          id: msg.sessionId,
          url: msg.url || port.sender?.tab?.url || '',
          title: msg.title || '',
          updatedAt: Date.now(),
          turns: msg.turns,
          llmHistory: state.history,
        });
        safePost({ type: 'session_saved', sessionId: msg.sessionId, sessions });
      }
    } else if (msg.type === 'list_sessions') {
      const sessions = await listSessions();
      safePost({ type: 'sessions_list', sessions });
    } else if (msg.type === 'load_session') {
      const session = await getSession(msg.sessionId);
      if (session) {
        state.sessionId = session.id;
        state.history = Array.isArray(session.llmHistory) ? session.llmHistory : [];
        state.lastUrl = session.url || port.sender?.tab?.url || '';
      }
      safePost({ type: 'session_loaded', session: session || null });
    } else if (msg.type === 'delete_session') {
      const sessions = await deleteSession(msg.sessionId);
      if (state.sessionId === msg.sessionId) {
        state.sessionId = null;
        state.history = [];
      }
      safePost({ type: 'sessions_list', sessions });
    } else if (msg.type === 'clear_sessions') {
      const sessions = await clearSessions();
      state.sessionId = null;
      state.history = [];
      safePost({ type: 'sessions_list', sessions });
    }
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type === 'test_connection') {
    testConnection(sanitizeConfig(msg.config)).then(sendResponse);
    return true;
  }
  if (msg.type === 'open_demo') {
    chrome.tabs.create({ url: chrome.runtime.getURL('demo/webmcp-demo.html') }).then(() => {
      sendResponse({ ok: true });
    });
    return true;
  }
  return false;
});
