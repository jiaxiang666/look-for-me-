/**
 * In-page W3C WebMCP agent (world: 'MAIN', classic script, zero imports, idempotent).
 * Faithfully ported from T-Markus-Liang/dsh-webmcp lib/page-agent.js + page context fallback.
 *
 * Surfaces scanned in precedence order:
 *   1a. navigator.modelContext
 *   1b. document.modelContext
 *   2.  window.webmcp
 *   3.  form[data-webmcp-tool]
 */
(function initDshWebMcpPageAgent(root) {
  'use strict';

  function dshCollectHosts() {
    const hosts = [];
    try {
      if (typeof navigator !== 'undefined' && navigator && navigator.modelContext) {
        hosts.push({ mc: navigator.modelContext, surface: 'navigator.modelContext' });
      }
    } catch (_) {}
    try {
      if (typeof document !== 'undefined' && document && document.modelContext) {
        hosts.push({ mc: document.modelContext, surface: 'document.modelContext' });
      }
    } catch (_) {}
    return hosts;
  }

  async function dshToolsFromMc(mc) {
    if (!mc) return null;
    if (Array.isArray(mc.tools)) return mc.tools;
    if (typeof Map !== 'undefined' && mc.tools instanceof Map) {
      return Array.from(mc.tools.values());
    }
    if (typeof mc.tools === 'function') {
      try {
        const l = mc.tools();
        return Array.isArray(l) ? l : null;
      } catch (_) {
        return null;
      }
    }
    if (typeof mc.getTools === 'function') {
      try {
        const l = await mc.getTools();
        return Array.isArray(l) ? l : null;
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  function safeClone(val) {
    if (!val || typeof val !== 'object') return null;
    try {
      return JSON.parse(JSON.stringify(val));
    } catch (_) {
      return null;
    }
  }

  async function dshDiscoverRun() {
    const out = [];
    const seen = new Set();
    const push = (t, surface) => {
      try {
        if (!t || typeof t.name !== 'string' || !t.name) return;
        if (seen.has(t.name)) return;
        seen.add(t.name);
        const raw = t.inputSchema || t.parameters || t.schema;
        out.push({
          name: t.name,
          description: typeof t.description === 'string' ? t.description : '',
          inputSchema: safeClone(raw),
          outputSchema: safeClone(t.outputSchema),
          annotations: safeClone(t.annotations),
          surface,
        });
      } catch (_) {}
    };

    for (const { mc, surface } of dshCollectHosts()) {
      const list = await dshToolsFromMc(mc);
      if (Array.isArray(list)) {
        for (const t of list) {
          push(t && t.descriptor ? t.descriptor : t, surface);
        }
      }
    }

    try {
      const w = root.webmcp;
      if (w) {
        let list = null;
        if (Array.isArray(w)) list = w;
        else if (Array.isArray(w.tools)) list = w.tools;
        else if (typeof Map !== 'undefined' && w.registry instanceof Map) {
          list = Array.from(w.registry.values());
        } else if (typeof w.listTools === 'function') {
          list = w.listTools();
        }
        if (Array.isArray(list)) {
          for (const t of list) {
            if (!t) continue;
            if (typeof t === 'function' && t.webmcpMeta) {
              push(t.webmcpMeta, 'window.webmcp');
              continue;
            }
            if (typeof t.toJSON === 'function' && typeof t.execute !== 'function') {
              push(t.toJSON(), 'window.webmcp');
              continue;
            }
            push(t, 'window.webmcp');
          }
        }
      }
    } catch (_) {}

    try {
      document.querySelectorAll('form[data-webmcp-tool]').forEach((f) => {
        const properties = {};
        const required = [];
        f.querySelectorAll('input,select,textarea').forEach((el) => {
          if (!el.name) return;
          properties[el.name] = { type: el.type || 'string' };
          if (el.required === true) required.push(el.name);
        });
        const inputSchema = Object.keys(properties).length
          ? (required.length
              ? { type: 'object', properties, required }
              : { type: 'object', properties })
          : null;
        push(
          {
            name: f.getAttribute('data-webmcp-tool'),
            description: f.getAttribute('data-webmcp-description') || '',
            inputSchema,
          },
          'html-form'
        );
      });
    } catch (_) {}

    return {
      title: typeof document !== 'undefined' ? document.title : '',
      url: typeof location !== 'undefined' ? location.href : '',
      tools: out,
    };
  }

  function escapeSelectorAttr(value) {
    if (typeof root.CSS !== 'undefined' && root.CSS && typeof root.CSS.escape === 'function') {
      return root.CSS.escape(value);
    }
    return String(value).replace(/(["\\])/g, '\\$1');
  }

  async function dshWebMCPInvoke(toolName, args) {
    const findTool = async () => {
      try {
        for (const { mc, surface } of dshCollectHosts()) {
          const list = await dshToolsFromMc(mc);
          if (!Array.isArray(list)) continue;
          const hit = list.find((t) => {
            const d = t && t.descriptor ? t.descriptor : t;
            return d && d.name === toolName;
          });
          if (hit) {
            const desc = hit.descriptor ? hit.descriptor : hit;
            const schema = desc.inputSchema || desc.parameters || desc.schema || null;
            const annotations = desc.annotations || null;
            if (typeof hit.execute === 'function') {
              return { fn: hit.execute.bind(hit), surface, schema, annotations };
            }
            if (typeof hit === 'function') {
              return { fn: hit, surface, schema, annotations };
            }
            if (typeof mc.executeToolByName === 'function') {
              return {
                dispatch: async (n, a) => mc.executeToolByName(n, a),
                surface: surface + '#executeToolByName',
                schema,
                annotations,
              };
            }
          }
        }
      } catch (_) {}

      try {
        const w = root.webmcp;
        if (w) {
          if (typeof w.callTool === 'function') {
            return { dispatch: (n, a) => w.callTool(n, a), surface: 'window.webmcp#callTool' };
          }
          const list = Array.isArray(w)
            ? w
            : Array.isArray(w.tools)
              ? w.tools
              : typeof Map !== 'undefined' && w.registry instanceof Map
                ? Array.from(w.registry.values())
                : typeof w.listTools === 'function'
                  ? w.listTools()
                  : null;
          if (Array.isArray(list)) {
            const hit = list.find(
              (t) =>
                t &&
                ((typeof t === 'function' && t.webmcpMeta && t.webmcpMeta.name === toolName) ||
                  t.name === toolName)
            );
            if (hit) {
              const meta = typeof hit === 'function' && hit.webmcpMeta ? hit.webmcpMeta : hit;
              const schema = meta.inputSchema || meta.parameters || meta.schema || null;
              const annotations = meta.annotations || null;
              if (typeof hit === 'function') return { fn: hit, surface: 'window.webmcp', schema, annotations };
              if (typeof hit.execute === 'function') {
                return { fn: hit.execute.bind(hit), surface: 'window.webmcp', schema, annotations };
              }
              if (typeof hit.handler === 'function') {
                return { fn: hit.handler, surface: 'window.webmcp', schema, annotations };
              }
              if (typeof hit.fn === 'function') {
                return { fn: hit.fn, surface: 'window.webmcp', schema, annotations };
              }
            }
          }
        }
      } catch (_) {}

      try {
        const f = document.querySelector(
          'form[data-webmcp-tool="' + escapeSelectorAttr(toolName) + '"]'
        );
        if (f) {
          const required = [];
          f.querySelectorAll('input,select,textarea').forEach((el) => {
            if (el.name && el.required === true) required.push(el.name);
          });
          return {
            form: f,
            surface: 'html-form',
            schema: required.length ? { required } : null,
          };
        }
      } catch (_) {}

      return null;
    };

    const found = await findTool();
    if (!found) {
      return {
        ok: false,
        error: 'unknown-tool',
        message: 'no WebMCP tool named "' + toolName + '" on this page',
      };
    }

    let argsWarning = null;
    try {
      const req = found.schema && Array.isArray(found.schema.required) ? found.schema.required : [];
      const missing = req.filter(
        (k) => !(args && args[k] !== undefined && args[k] !== null && args[k] !== '')
      );
      if (missing.length) argsWarning = 'missing required args: ' + missing.join(', ');
    } catch (_) {}

    const safeArgs = args == null ? {} : args;
    try {
      if (found.dispatch) {
        const ret = {
          ok: true,
          result: await found.dispatch(toolName, safeArgs),
          surface: found.surface,
        };
        if (argsWarning) ret.argsWarning = argsWarning;
        return ret;
      }
      if (found.form) {
        for (const k of Object.keys(safeArgs)) {
          const el = found.form.elements && found.form.elements.namedItem
            ? found.form.elements.namedItem(k)
            : null;
          if (el) el.value = String(safeArgs[k]);
        }
        const ev = new Event('submit', { bubbles: true, cancelable: true });
        const notPrevented = found.form.dispatchEvent(ev);
        if (notPrevented && typeof found.form.requestSubmit === 'function') {
          found.form.requestSubmit();
        }
        await new Promise((r) => setTimeout(r, 300));
        const out = document.querySelector('[data-webmcp-result]');
        const ret = {
          ok: true,
          result: out ? (out.value != null ? out.value : out.textContent) : '(form submitted)',
          surface: found.surface,
        };
        if (argsWarning) ret.argsWarning = argsWarning;
        return ret;
      }
      if (found.fn) {
        const ret = {
          ok: true,
          result: await found.fn(safeArgs),
          surface: found.surface,
        };
        if (argsWarning) ret.argsWarning = argsWarning;
        return ret;
      }
      return {
        ok: false,
        error: 'not-callable',
        message: 'tool "' + toolName + '" has no callable implementation on this page',
      };
    } catch (err) {
      return {
        ok: false,
        error: 'tool-threw',
        message: String((err && err.message) || err),
        stack: String((err && err.stack) || '').slice(0, 2000),
      };
    }
  }

  function extractVisibleText(el) {
    if (!el) return '';
    try {
      if (typeof el.cloneNode === 'function') {
        const clone = el.cloneNode(true);
        if (typeof clone.querySelectorAll === 'function') {
          clone
            .querySelectorAll('#bwkk-root, script, style, noscript, template, svg')
            .forEach((n) => n.remove());
        }
        return String(clone.innerText || clone.textContent || '');
      }
    } catch (_) {}
    return String(el.innerText || el.textContent || '');
  }

  function dshExtractPageContext(maxChars = 12000) {
    const budget = Math.max(500, Math.min(100000, Number(maxChars) || 12000));
    let selection = '';
    try {
      selection = typeof root.getSelection === 'function'
        ? String(root.getSelection() || '').trim().slice(0, 2000)
        : '';
    } catch (_) {}

    let metaDescription = '';
    try {
      const meta = document.querySelector('meta[name="description"], meta[property="og:description"]');
      metaDescription = meta ? String(meta.getAttribute('content') || '').trim().slice(0, 600) : '';
    } catch (_) {}

    const headings = [];
    try {
      document.querySelectorAll('h1, h2, h3').forEach((h) => {
        if (headings.length >= 25) return;
        const txt = String(h.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt) headings.push(h.tagName.toLowerCase() + ': ' + txt.slice(0, 180));
      });
    } catch (_) {}

    let rawText = '';
    try {
      const mainEl = document.querySelector('main, article, [role="main"]');
      const mainText = mainEl ? extractVisibleText(mainEl).replace(/\s+/g, ' ').trim() : '';
      if (mainText.length >= 200) {
        rawText = mainText;
      } else if (document.body) {
        rawText = extractVisibleText(document.body).replace(/\s+/g, ' ').trim();
      }
    } catch (_) {}

    const truncated = rawText.length > budget;
    const text = truncated ? rawText.slice(0, budget) + '…' : rawText;

    return {
      url: typeof location !== 'undefined' ? location.href : '',
      title: typeof document !== 'undefined' ? document.title : '',
      lang: document && document.documentElement ? document.documentElement.lang || '' : '',
      metaDescription,
      selection,
      headings,
      text,
      truncated,
      totalChars: rawText.length,
    };
  }

  const UI_SELECTOR =
    'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [contenteditable="true"], .cm-content, .monaco-editor';

  if (!(root.__bwkkUiRefs instanceof Map)) {
    root.__bwkkUiRefs = new Map();
  }

  function isExtensionNode(el) {
    try {
      return Boolean(el && typeof el.closest === 'function' && el.closest('#bwkk-root'));
    } catch (_) {
      return false;
    }
  }

  function isElementVisible(el) {
    if (!el || isExtensionNode(el)) return false;
    try {
      if (el.hidden === true) return false;
      if (typeof root.getComputedStyle === 'function') {
        const st = root.getComputedStyle(el);
        if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) {
          return false;
        }
      }
      if (typeof el.getBoundingClientRect === 'function') {
        const r = el.getBoundingClientRect();
        if (r && r.width <= 0 && r.height <= 0) return false;
      }
    } catch (_) {}
    return true;
  }

  function cleanText(raw, maxLen = 80) {
    const s = String(raw || '').replace(/\s+/g, ' ').trim();
    return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
  }

  function getElementLabel(el) {
    if (!el) return '';
    try {
      const aria = el.getAttribute && el.getAttribute('aria-label');
      if (aria) return cleanText(aria);
      if (el.id && typeof document !== 'undefined' && document.querySelector) {
        try {
          const lbl = document.querySelector('label[for="' + escapeSelectorAttr(el.id) + '"]');
          if (lbl && (lbl.innerText || lbl.textContent)) {
            return cleanText(lbl.innerText || lbl.textContent);
          }
        } catch (_) {}
      }
      const placeholder = el.getAttribute && el.getAttribute('placeholder');
      if (placeholder) return cleanText(placeholder);
      const title = el.getAttribute && el.getAttribute('title');
      if (title) return cleanText(title);
      const alt = el.getAttribute && el.getAttribute('alt');
      if (alt) return cleanText(alt);
      if (typeof el.closest === 'function') {
        const wrapLabel = el.closest('label');
        if (wrapLabel && (wrapLabel.innerText || wrapLabel.textContent)) {
          return cleanText(wrapLabel.innerText || wrapLabel.textContent);
        }
      }
      const txt = cleanText(el.innerText || el.textContent || el.value || '');
      return txt;
    } catch (_) {
      return '';
    }
  }

  function flashHighlight(el) {
    try {
      if (typeof document === 'undefined' || !document.createElement || !el || typeof el.getBoundingClientRect !== 'function') {
        return;
      }
      const rect = el.getBoundingClientRect();
      if (!rect || (rect.width <= 0 && rect.height <= 0)) return;
      const box = document.createElement('div');
      box.setAttribute('data-bwkk-highlight', '1');
      box.style.cssText = [
        'position:fixed',
        'pointer-events:none',
        'z-index:2147483646',
        'left:' + Math.max(0, rect.left - 2) + 'px',
        'top:' + Math.max(0, rect.top - 2) + 'px',
        'width:' + Math.max(8, rect.width + 4) + 'px',
        'height:' + Math.max(8, rect.height + 4) + 'px',
        'border:2px solid #4f46e5',
        'border-radius:6px',
        'box-shadow:0 0 0 4px rgba(79,70,229,0.22)',
        'transition:opacity 0.25s ease',
      ].join(';');
      (document.body || document.documentElement).appendChild(box);
      setTimeout(() => {
        try { box.remove(); } catch (_) {}
      }, 900);
    } catch (_) {}
  }

  function resolveUiTarget(opts = {}) {
    const ref = typeof opts.ref === 'string' ? opts.ref.trim() : '';
    const selector = typeof opts.selector === 'string' ? opts.selector.trim() : '';
    const text = typeof opts.text === 'string' ? opts.text.trim() : '';

    if (ref && root.__bwkkUiRefs instanceof Map) {
      const hit = root.__bwkkUiRefs.get(ref);
      if (hit && hit.isConnected !== false && !isExtensionNode(hit)) {
        return hit;
      }
    }

    if (selector && typeof document !== 'undefined' && document.querySelector) {
      try {
        const hit = document.querySelector(selector);
        if (hit && !isExtensionNode(hit)) return hit;
      } catch (_) {}
    }

    if (text && typeof document !== 'undefined' && document.querySelectorAll) {
      const needle = text.toLowerCase();
      let partial = null;
      const nodes = document.querySelectorAll(UI_SELECTOR);
      for (const node of nodes) {
        if (!isElementVisible(node)) continue;
        const candidate = [
          getElementLabel(node),
          cleanText(node.innerText || node.textContent || ''),
          node.getAttribute ? node.getAttribute('placeholder') || '' : '',
          node.getAttribute ? node.getAttribute('name') || '' : '',
        ]
          .join(' ')
          .toLowerCase();
        if (!candidate) continue;
        const exactLabel = getElementLabel(node).toLowerCase();
        if (exactLabel === needle) return node;
        if (!partial && candidate.includes(needle)) partial = node;
      }
      if (partial) return partial;
    }

    return null;
  }

  function bwkkInspectUI(opts = {}) {
    const query = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
    const limit = Math.max(1, Math.min(150, Number(opts.limit) || 80));
    const refs = new Map();
    const elements = [];
    let totalMatched = 0;
    let counter = 0;

    try {
      const nodes = document.querySelectorAll(UI_SELECTOR);
      for (const el of nodes) {
        if (!isElementVisible(el)) continue;
        const tag = String(el.tagName || '').toLowerCase();
        const role = (el.getAttribute && el.getAttribute('role')) || '';
        const type = (el.getAttribute && el.getAttribute('type')) || (el.type || '');
        const label = getElementLabel(el);
        const text = cleanText(el.innerText || el.textContent || '', 80);
        const placeholder = (el.getAttribute && el.getAttribute('placeholder')) || '';
        const nameAttr = (el.getAttribute && el.getAttribute('name')) || '';
        const href = tag === 'a' && el.getAttribute ? (el.getAttribute('href') || '').slice(0, 120) : '';
        const haystack = [tag, role, type, label, text, placeholder, nameAttr, href].join(' ').toLowerCase();
        if (query && !haystack.includes(query)) continue;

        totalMatched += 1;
        if (elements.length >= limit) continue;

        counter += 1;
        const ref = 'el_' + counter;
        refs.set(ref, el);

        let value = '';
        if (String(type).toLowerCase() === 'password') {
          value = el.value ? '(password)' : '';
        } else if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          value = cleanText(el.value || '', 80);
        }

        const item = {
          ref,
          tag,
          label,
        };
        if (role) item.role = role;
        if (type) item.type = type;
        if (text && text !== label) item.text = text;
        if (value) item.value = value;
        if (placeholder && placeholder !== label) item.placeholder = cleanText(placeholder, 60);
        if (nameAttr) item.name = nameAttr;
        if (el.id) item.id = el.id;
        if (href) item.href = href;
        if (el.disabled === true || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')) {
          item.disabled = true;
        }
        if (tag === 'select' && el.options) {
          item.options = Array.from(el.options).slice(0, 20).map((o) => ({
            value: o.value,
            text: cleanText(o.textContent || o.label || '', 50),
            selected: Boolean(o.selected),
          }));
        }
        elements.push(item);
      }
    } catch (_) {}

    root.__bwkkUiRefs = refs;

    return {
      ok: true,
      url: typeof location !== 'undefined' ? location.href : '',
      title: typeof document !== 'undefined' ? document.title : '',
      viewport: {
        width: typeof root.innerWidth === 'number' ? root.innerWidth : 0,
        height: typeof root.innerHeight === 'number' ? root.innerHeight : 0,
        scrollY: typeof root.scrollY === 'number' ? root.scrollY : 0,
        scrollHeight:
          typeof document !== 'undefined' && document.documentElement
            ? document.documentElement.scrollHeight || 0
            : 0,
      },
      totalMatched,
      elements,
    };
  }

  function bwkkDescribeTarget(opts = {}) {
    const el = resolveUiTarget(opts);
    if (!el) return { found: false };
    return {
      found: true,
      tag: String(el.tagName || '').toLowerCase(),
      role: (el.getAttribute && el.getAttribute('role')) || '',
      type: (el.getAttribute && el.getAttribute('type')) || (el.type || ''),
      label: getElementLabel(el),
      text: cleanText(el.innerText || el.textContent || '', 80),
      disabled: Boolean(
        el.disabled === true || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')
      ),
    };
  }

  async function bwkkClick(opts = {}) {
    const el = resolveUiTarget(opts);
    if (!el) {
      return {
        ok: false,
        error: 'element-not-found',
        message: '未找到匹配的页面元素，请先调用 page_inspect_ui 获取最新 ref 或换用 text/selector。',
      };
    }
    if (el.disabled === true || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')) {
      return {
        ok: false,
        error: 'element-disabled',
        message: '目标元素当前处于禁用状态，无法点击。',
      };
    }

    try {
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      }
    } catch (_) {}
    flashHighlight(el);
    try { if (typeof el.focus === 'function') el.focus(); } catch (_) {}

    const evtInit = { bubbles: true, cancelable: true, view: root };
    try {
      if (typeof el.dispatchEvent === 'function') {
        if (typeof root.PointerEvent === 'function') {
          el.dispatchEvent(new root.PointerEvent('pointerdown', evtInit));
        }
        if (typeof root.MouseEvent === 'function') {
          el.dispatchEvent(new root.MouseEvent('mousedown', evtInit));
        }
        if (typeof root.PointerEvent === 'function') {
          el.dispatchEvent(new root.PointerEvent('pointerup', evtInit));
        }
        if (typeof root.MouseEvent === 'function') {
          el.dispatchEvent(new root.MouseEvent('mouseup', evtInit));
        }
      }
      if (typeof el.click === 'function') {
        el.click();
      } else if (typeof el.dispatchEvent === 'function' && typeof root.MouseEvent === 'function') {
        el.dispatchEvent(new root.MouseEvent('click', evtInit));
      }
    } catch (err) {
      return { ok: false, error: 'click-failed', message: String((err && err.message) || err) };
    }

    const waitMs = Math.max(0, Math.min(2000, Number(opts.waitMs ?? 250) || 0));
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));

    return {
      ok: true,
      surface: 'dom-ui',
      tag: String(el.tagName || '').toLowerCase(),
      text: getElementLabel(el) || cleanText(el.innerText || el.textContent || ''),
      urlAfter: typeof location !== 'undefined' ? location.href : '',
      titleAfter: typeof document !== 'undefined' ? document.title : '',
    };
  }

  function setNativeInputValue(el, value) {
    const tag = String(el.tagName || '').toLowerCase();
    const proto =
      tag === 'textarea'
        ? root.HTMLTextAreaElement && root.HTMLTextAreaElement.prototype
        : root.HTMLInputElement && root.HTMLInputElement.prototype;
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  function findMonacoEditor(el) {
    try {
      const m = root.monaco;
      if (!m || !m.editor || typeof m.editor.getEditors !== 'function') return null;
      const editors = m.editor.getEditors();
      if (!Array.isArray(editors) || !editors.length) return null;
      const container = el && typeof el.closest === 'function' ? el.closest('.monaco-editor') : el;
      for (const ed of editors) {
        const dom = ed && typeof ed.getDomNode === 'function' ? ed.getDomNode() : null;
        if (dom && (dom === el || dom === container || (typeof dom.contains === 'function' && dom.contains(el)))) {
          return ed;
        }
      }
      if (container || (el && el.classList && el.classList.contains('monaco-editor'))) {
        return editors[0];
      }
    } catch (_) {}
    return null;
  }

  async function bwkkFill(opts = {}) {
    const el = resolveUiTarget(opts);
    if (!el) {
      return {
        ok: false,
        error: 'element-not-found',
        message: '未找到匹配的输入元素，请先调用 page_inspect_ui 获取最新 ref。',
      };
    }

    const str = opts.value == null ? '' : String(opts.value);
    const clear = opts.clear !== false;

    try {
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      }
    } catch (_) {}
    flashHighlight(el);
    try { if (typeof el.focus === 'function') el.focus(); } catch (_) {}

    let mode = 'native-input';
    try {
      const monacoEd = findMonacoEditor(el);
      const cm5 = el.CodeMirror || (typeof el.closest === 'function' && el.closest('.CodeMirror') && el.closest('.CodeMirror').CodeMirror);

      if (monacoEd && typeof monacoEd.setValue === 'function') {
        const nextVal = clear ? str : (typeof monacoEd.getValue === 'function' ? monacoEd.getValue() : '') + str;
        monacoEd.setValue(nextVal);
        mode = 'monaco';
      } else if (cm5 && typeof cm5.setValue === 'function') {
        const nextVal = clear ? str : (typeof cm5.getValue === 'function' ? cm5.getValue() : '') + str;
        cm5.setValue(nextVal);
        mode = 'codemirror5';
      } else if (el.isContentEditable || (el.getAttribute && el.getAttribute('contenteditable') === 'true')) {
        mode = 'contenteditable';
        let usedExec = false;
        if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
          try {
            if (clear) document.execCommand('selectAll', false, null);
            usedExec = document.execCommand('insertText', false, str);
          } catch (_) {
            usedExec = false;
          }
        }
        if (!usedExec) {
          el.textContent = clear ? str : (el.textContent || '') + str;
          if (typeof el.dispatchEvent === 'function' && typeof Event === 'function') {
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
        }
      } else {
        const nextVal = clear ? str : String(el.value || '') + str;
        setNativeInputValue(el, nextVal);
        if (typeof el.dispatchEvent === 'function' && typeof Event === 'function') {
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }

      if (opts.pressEnter) {
        if (typeof el.dispatchEvent === 'function' && typeof root.KeyboardEvent === 'function') {
          const ke = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
          el.dispatchEvent(new root.KeyboardEvent('keydown', ke));
          el.dispatchEvent(new root.KeyboardEvent('keyup', ke));
        }
        if (el.form && typeof el.form.requestSubmit === 'function') {
          el.form.requestSubmit();
        }
      }
    } catch (err) {
      return { ok: false, error: 'fill-failed', message: String((err && err.message) || err) };
    }

    return {
      ok: true,
      surface: 'dom-ui',
      tag: String(el.tagName || '').toLowerCase(),
      mode,
      length: str.length,
    };
  }

  function bwkkSelect(opts = {}) {
    const el = resolveUiTarget(opts);
    if (!el || String(el.tagName || '').toLowerCase() !== 'select') {
      return {
        ok: false,
        error: 'select-not-found',
        message: '未找到对应的 <select> 下拉框。',
      };
    }

    const options = Array.from(el.options || []);
    const targetVal = opts.value != null ? String(opts.value) : null;
    const targetLbl = opts.label != null ? String(opts.label).trim().toLowerCase() : null;

    let hit = null;
    if (targetVal != null) {
      hit = options.find((o) => o.value === targetVal);
    }
    if (!hit && targetLbl != null) {
      hit = options.find((o) => String(o.textContent || o.label || '').trim().toLowerCase() === targetLbl) ||
        options.find((o) => String(o.textContent || o.label || '').trim().toLowerCase().includes(targetLbl));
    }

    if (!hit) {
      return { ok: false, error: 'option-not-found', message: '未找到匹配的下拉选项。' };
    }

    flashHighlight(el);
    el.value = hit.value;
    hit.selected = true;
    if (typeof el.dispatchEvent === 'function' && typeof Event === 'function') {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    return {
      ok: true,
      surface: 'dom-ui',
      selectedValue: hit.value,
      selectedText: cleanText(hit.textContent || hit.label || '', 60),
    };
  }

  function bwkkScroll(opts = {}) {
    const direction = String(opts.direction || 'down').toLowerCase();
    const amount = Math.max(50, Math.min(5000, Number(opts.amount) || 600));

    if (opts.ref || opts.selector || opts.text) {
      const el = resolveUiTarget(opts);
      if (!el) return { ok: false, error: 'element-not-found', message: '未找到要滚动到的元素。' };
      try {
        if (typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        }
      } catch (_) {}
      flashHighlight(el);
    } else if (typeof root.scrollTo === 'function' && typeof root.scrollBy === 'function') {
      if (direction === 'top') root.scrollTo(0, 0);
      else if (direction === 'bottom') {
        const h = document && document.documentElement ? document.documentElement.scrollHeight : 99999;
        root.scrollTo(0, h);
      } else if (direction === 'up') root.scrollBy(0, -amount);
      else root.scrollBy(0, amount);
    }

    return {
      ok: true,
      surface: 'dom-ui',
      scrollY: typeof root.scrollY === 'number' ? root.scrollY : 0,
      scrollHeight:
        typeof document !== 'undefined' && document.documentElement
          ? document.documentElement.scrollHeight || 0
          : 0,
      innerHeight: typeof root.innerHeight === 'number' ? root.innerHeight : 0,
    };
  }

  function bwkkPressKey(opts = {}) {
    const key = String(opts.key || 'Enter');
    const target = (opts.ref || opts.selector || opts.text)
      ? resolveUiTarget(opts)
      : (typeof document !== 'undefined' ? document.activeElement || document.body : null);

    if (!target) {
      return { ok: false, error: 'element-not-found', message: '未找到按键目标元素。' };
    }
    try { if (typeof target.focus === 'function') target.focus(); } catch (_) {}
    if (typeof target.dispatchEvent === 'function' && typeof root.KeyboardEvent === 'function') {
      const init = { key, code: key, bubbles: true, cancelable: true };
      target.dispatchEvent(new root.KeyboardEvent('keydown', init));
      target.dispatchEvent(new root.KeyboardEvent('keyup', init));
    }

    return {
      ok: true,
      surface: 'dom-ui',
      key,
      targetTag: String(target.tagName || '').toLowerCase(),
    };
  }

  root.__dshDiscoverRun = dshDiscoverRun;
  root.__dshWebMCPInvoke = dshWebMCPInvoke;
  root.__dshExtractPageContext = dshExtractPageContext;
  root.__bwkkInspectUI = bwkkInspectUI;
  root.__bwkkDescribeTarget = bwkkDescribeTarget;
  root.__bwkkClick = bwkkClick;
  root.__bwkkFill = bwkkFill;
  root.__bwkkSelect = bwkkSelect;
  root.__bwkkScroll = bwkkScroll;
  root.__bwkkPressKey = bwkkPressKey;
  root.__dshWebMCPInstalled = true;
})(typeof globalThis !== 'undefined' ? globalThis : window);
