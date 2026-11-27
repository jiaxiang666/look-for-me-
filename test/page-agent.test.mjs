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

test('page-agent inspects UI, masks passwords, excludes #bwkk-root, and executes UI actions', async () => {
  const eventsLog = [];
  let scrolledTo = null;
  let monacoValue = '';

  class MockEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  }

  function makeEl(props = {}) {
    const el = {
      tagName: 'DIV',
      isConnected: true,
      disabled: false,
      attrs: {},
      events: [],
      getAttribute(k) {
        return this.attrs[k] ?? null;
      },
      closest(sel) {
        return sel === '#bwkk-root' && this.inExtension ? {} : null;
      },
      focus() {
        this.focused = true;
      },
      scrollIntoView() {
        this.scrolled = true;
      },
      dispatchEvent(ev) {
        this.events.push(ev.type);
        eventsLog.push(`${this.id || this.tagName}:${ev.type}:${ev.key || ''}`);
        return true;
      },
      ...props,
    };
    return el;
  }

  const extBtn = makeEl({ tagName: 'BUTTON', id: 'ext-btn', innerText: '帮我看看内部按钮', inExtension: true });
  const pwdInput = makeEl({
    tagName: 'INPUT',
    id: 'pwd',
    type: 'password',
    value: 'secret123',
    attrs: { type: 'password', placeholder: '密码' },
  });
  const queryInput = makeEl({
    tagName: 'INPUT',
    id: 'search-box',
    type: 'text',
    value: '',
    attrs: { type: 'text', placeholder: '输入关键词', name: 'q' },
    form: { requestSubmit() { eventsLog.push('form:requestSubmit'); } },
  });
  const submitBtn = makeEl({
    tagName: 'BUTTON',
    id: 'run-btn',
    innerText: '提交答案',
    click() {
      this.clicked = true;
      eventsLog.push('run-btn:click');
    },
  });
  const optA = { value: 'c', textContent: 'C (gcc)', label: 'C (gcc)', selected: false };
  const optB = { value: 'py', textContent: 'Python 3', label: 'Python 3', selected: false };
  const langSelect = makeEl({
    tagName: 'SELECT',
    id: 'lang-sel',
    attrs: { 'aria-label': '编程语言' },
    value: 'c',
    options: [optA, optB],
  });
  const ceBox = makeEl({
    tagName: 'DIV',
    id: 'ce-editor',
    isContentEditable: true,
    textContent: 'old',
    attrs: { contenteditable: 'true', 'aria-label': '富文本编辑区' },
  });
  const monacoDom = makeEl({
    tagName: 'DIV',
    id: 'monaco-box',
    attrs: { 'aria-label': '代码编辑器' },
    classList: { contains: (c) => c === 'monaco-editor' },
    contains: () => false,
  });

  const uiNodes = [extBtn, pwdInput, queryInput, submitBtn, langSelect, ceBox, monacoDom];

  const sandbox = {
    location: { href: 'https://oj.example.test/problem/1' },
    innerWidth: 1280,
    innerHeight: 800,
    scrollY: 0,
    scrollTo(x, y) {
      this.scrollY = y;
      scrolledTo = { x, y };
    },
    scrollBy(dx, dy) {
      this.scrollY += dy;
      scrolledTo = { dx, dy };
    },
    Event: MockEvent,
    KeyboardEvent: MockEvent,
    MouseEvent: MockEvent,
    PointerEvent: MockEvent,
    HTMLInputElement: { prototype: {} },
    HTMLTextAreaElement: { prototype: {} },
    monaco: {
      editor: {
        getEditors: () => [
          {
            getDomNode: () => monacoDom,
            getValue: () => monacoValue,
            setValue: (v) => {
              monacoValue = v;
            },
          },
        ],
      },
    },
    document: {
      title: 'OJ 测试页',
      documentElement: { scrollHeight: 2400 },
      body: makeEl({ tagName: 'BODY' }),
      activeElement: queryInput,
      querySelectorAll(sel) {
        if (sel.includes('a[href]')) return uiNodes;
        return [];
      },
      querySelector(sel) {
        if (sel === '#run-btn') return submitBtn;
        return null;
      },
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

  const inspected = sandbox.__bwkkInspectUI();
  assert.equal(inspected.ok, true);
  assert.equal(inspected.elements.length, 6); // extBtn excluded
  const pwdItem = inspected.elements.find((e) => e.id === 'pwd');
  assert.equal(pwdItem.value, '(password)');
  const selItem = inspected.elements.find((e) => e.id === 'lang-sel');
  assert.equal(selItem.options.length, 2);

  const searchRef = inspected.elements.find((e) => e.id === 'search-box').ref;
  const fillRes = await sandbox.__bwkkFill({ ref: searchRef, value: 'hello', pressEnter: true });
  assert.equal(fillRes.ok, true);
  assert.equal(queryInput.value, 'hello');
  assert.ok(eventsLog.includes('form:requestSubmit'));

  const monacoRef = inspected.elements.find((e) => e.id === 'monaco-box').ref;
  const monacoRes = await sandbox.__bwkkFill({ ref: monacoRef, value: 'int main() { return 0; }' });
  assert.equal(monacoRes.ok, true);
  assert.equal(monacoRes.mode, 'monaco');
  assert.equal(monacoValue, 'int main() { return 0; }');

  const ceRef = inspected.elements.find((e) => e.id === 'ce-editor').ref;
  const ceRes = await sandbox.__bwkkFill({ ref: ceRef, value: 'updated text' });
  assert.equal(ceRes.ok, true);
  assert.equal(ceRes.mode, 'contenteditable');
  assert.equal(ceBox.textContent, 'updated text');

  const selectRes = sandbox.__bwkkSelect({ ref: selItem.ref, label: 'Python 3' });
  assert.equal(selectRes.ok, true);
  assert.equal(selectRes.selectedValue, 'py');
  assert.equal(langSelect.value, 'py');

  const clickRes = await sandbox.__bwkkClick({ text: '提交答案', waitMs: 0 });
  assert.equal(clickRes.ok, true);
  assert.equal(submitBtn.clicked, true);

  const scrollRes = sandbox.__bwkkScroll({ direction: 'down', amount: 400 });
  assert.equal(scrollRes.ok, true);
  assert.equal(scrollRes.scrollY, 400);
  assert.deepEqual(scrolledTo, { dx: 0, dy: 400 });

  const keyRes = sandbox.__bwkkPressKey({ key: 'Escape' });
  assert.equal(keyRes.ok, true);
  assert.ok(eventsLog.includes('search-box:keydown:Escape'));
});
