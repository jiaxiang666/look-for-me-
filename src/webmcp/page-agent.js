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

  root.__dshDiscoverRun = dshDiscoverRun;
  root.__dshWebMCPInvoke = dshWebMCPInvoke;
  root.__dshExtractPageContext = dshExtractPageContext;
  root.__dshWebMCPInstalled = true;
})(typeof globalThis !== 'undefined' ? globalThis : window);
