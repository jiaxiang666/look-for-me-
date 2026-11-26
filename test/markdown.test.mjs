import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const mdSrc = readFileSync(join(rootDir, 'src/shared/markdown.js'), 'utf8');

function loadMd() {
  const sandbox = { URL, String, Number, Array };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(mdSrc, sandbox);
  return sandbox.__BWKK_MD;
}

test('renderMarkdown formats headings, code blocks, lists, tables, and safe links', () => {
  const { renderMarkdown } = loadMd();
  const html = renderMarkdown(
    [
      '# 标题一',
      '',
      '- 条目 A with **加粗** and `inline()`',
      '- [安全链接](https://example.com/docs?a=1)',
      '',
      '| 名称 | 状态 |',
      '| --- | --- |',
      '| tool1 | ok |',
      '',
      '```js',
      'const x = 1 < 2;',
      '```',
    ].join('\n')
  );

  assert.match(html, /<h1>标题一<\/h1>/);
  assert.match(html, /<strong>加粗<\/strong>/);
  assert.match(html, /<code>inline\(\)<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com\/docs\?a=1" target="_blank"/);
  assert.match(html, /<table><thead><tr><th>名称<\/th><th>状态<\/th><\/tr><\/thead>/);
  assert.match(html, /const x = 1 &lt; 2;/);
});

test('renderMarkdown neutralizes XSS scripts and javascript: URLs', () => {
  const { renderMarkdown } = loadMd();
  const html = renderMarkdown(
    `<script>alert(1)</script>\n\n[xss](javascript:alert(1))\n\n<img src=x onerror=alert(1)>`
  );
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('javascript:'), false);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('renderMarkdown never hangs on partial streaming markdown tokens or prefixes', () => {
  const sandbox = { URL, String, Number, Array };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(mdSrc, sandbox);

  const partialTokens = [
    '# ',
    '## ',
    '### ',
    '####   ',
    '##### title',
    '   ### ',
    '- ',
    '1. ',
    '> ',
    '```cpp\n#include <stdio.h>\nint main() {',
  ];

  for (const token of partialTokens) {
    sandbox.__TEST_INPUT = token;
    const out = vm.runInNewContext('__BWKK_MD.renderMarkdown(__TEST_INPUT)', sandbox, { timeout: 500 });
    assert.equal(typeof out, 'string');
  }

  const sampleResponse = [
    '### 题目思路：求最大值及其下标',
    '',
    '1. 读入整数 `n` 与数组元素。',
    '- 记录当前最大值 `maxVal` 与下标 `idx`。',
    '',
    '| 变量 | 含义 |',
    '| --- | --- |',
    '| maxVal | 当前最大值 |',
    '',
    '```cpp',
    '#include <stdio.h>',
    'int main() {',
    '  return 0;',
    '}',
    '```',
  ].join('\n');

  for (let len = 1; len <= sampleResponse.length; len++) {
    sandbox.__TEST_INPUT = sampleResponse.slice(0, len);
    const out = vm.runInNewContext('__BWKK_MD.renderMarkdown(__TEST_INPUT)', sandbox, { timeout: 500 });
    assert.equal(typeof out, 'string');
  }
});
