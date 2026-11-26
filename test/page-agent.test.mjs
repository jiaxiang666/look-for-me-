import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const pageAgentSrc = readFileSync(join(rootDir, 'src/webmcp/page-agent.js'), 'utf8');

function createMockEnv() {
  const formInput = { name: 'topic', type: 'text', required: true, value: '' };
  const formEl = {
    getAttribute(attr) {
      if (attr === 'data-webmcp-tool') return 'submit_feedback';
      if (attr === 'data-webmcp-description') return 'submit form';
      return null;
    },
    querySelectorAll() {
      return [formInput];
    },
    elements: {
      namedItem(name) {
        return name === 'topic' ? formInput : null;
      },
    },
    dispatchEvent() {
      return true;
    },
    requestSubmit() {
      resultNode.textContent = 'submitted:' + formInput.value;
    },
  };
  const resultNode = { textContent: '' };

  const mainEl = {
    innerText: 'Main section text '.repeat(40),
    cloneNode() {
      return {
        querySelectorAll() {
          return [];
        },
        innerText: 'Main section text '.repeat(40),
      };
    },
  };

  const sandbox = {
    location: { href: 'https://example.test/app' },
    navigator: {
      modelContext: {
        tools: [
          {
            name: 'dup_tool',
            description: 'from navigator',
            inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
            annotations: { readOnlyHint: true },
            execute: async (args) => ({ q: args.q, ok: true }),
          },
          {
            name: 'boom_tool',
            description: 'throws',
            execute: async () => {
              throw new Error('kaboom');
            },
          },
        ],
      },
    },
    document: {
      title: 'Mock Page',
      documentElement: { lang: 'zh-CN' },
      body: { innerText: 'Fallback body' },
      modelContext: {
        tools: new Map([
          ['dup_tool', { name: 'dup_tool', description: 'should lose precedence' }],
          ['doc_tool', { name: 'doc_tool', description: 'from document' }],
        ]),
        executeToolByName: async (name, args) => ({ via: 'executeToolByName', name, args }),
      },
      querySelectorAll(sel) {
        if (sel === 'form[data-webmcp-tool]') return [formEl];
        if (sel === 'h1, h2, h3') return [{ tagName: 'H1', textContent: 'Heading One' }];
        return [];
      },
      querySelector(sel) {
        if (sel.startsWith('form[data-webmcp-tool=')) return formEl;
        if (sel === '[data-webmcp-result]') return resultNode;
        if (sel === 'main, article, [role="main"]') return mainEl;
        if (sel.includes('meta[name="description"]')) {
          return { getAttribute: () => 'Mock description' };
        }
        return null;
      },
    },
    webmcp: {
      callTool: async (name, args) => ({ via: 'callTool', name, args }),
      tools: [{ name: 'w_tool', description: 'via window.webmcp' }],
    },
    getSelection: () => 'selected phrase',
    CSS: { escape: (s) => s },
    Event: class MockEvent {
      constructor(type, opts) {
        this.type = type;
        this.opts = opts;
      }
    },
    Map,
    Set,
    Promise,
    JSON,
    Object,
    Array,
    String,
    Number,
    Error,
    setTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(pageAgentSrc, sandbox);
  return sandbox;
}

test('page-agent discovers tools across all surfaces with precedence dedup', async () => {
  const env = createMockEnv();
  const disc = await env.__dshDiscoverRun();
  assert.equal(disc.title, 'Mock Page');
  assert.equal(disc.url, 'https://example.test/app');
  const names = Array.from(disc.tools, (t) => t.name);
  assert.deepEqual(names, ['dup_tool', 'boom_tool', 'doc_tool', 'w_tool', 'submit_feedback']);
  assert.equal(disc.tools[0].surface, 'navigator.modelContext');
  assert.equal(disc.tools[2].surface, 'document.modelContext');
  assert.equal(disc.tools[3].surface, 'window.webmcp');
  assert.equal(disc.tools[4].surface, 'html-form');
});

test('page-agent invokes tools, surfaces argsWarning and tool-threw', async () => {
  const env = createMockEnv();

  const okRes = await env.__dshWebMCPInvoke('dup_tool', { q: 'hello' });
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.result, { q: 'hello', ok: true });

  const warnRes = await env.__dshWebMCPInvoke('dup_tool', {});
  assert.equal(warnRes.ok, true);
  assert.match(warnRes.argsWarning, /q/);

  const docRes = await env.__dshWebMCPInvoke('doc_tool', { a: 1 });
  assert.equal(docRes.ok, true);
  assert.equal(docRes.surface, 'document.modelContext#executeToolByName');
  assert.equal(docRes.result.via, 'executeToolByName');

  const errRes = await env.__dshWebMCPInvoke('boom_tool', {});
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error, 'tool-threw');
  assert.equal(errRes.message, 'kaboom');
});

test('page-agent extracts page context fallback cleanly', () => {
  const env = createMockEnv();
  const ctx = env.__dshExtractPageContext(500);
  assert.equal(ctx.title, 'Mock Page');
  assert.equal(ctx.selection, 'selected phrase');
  assert.equal(ctx.metaDescription, 'Mock description');
  assert.deepEqual(Array.from(ctx.headings), ['h1: Heading One']);
  assert.equal(ctx.truncated, true);
  assert.ok(ctx.text.endsWith('…'));
});
