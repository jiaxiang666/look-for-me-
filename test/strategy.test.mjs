import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isPrivateHostname,
  probeWellKnown,
  mergeDiscoveredTools,
  requiresDestructiveConfirmation,
  truncateToolResult,
  computeReadiness,
  diffManifests,
  isSensitiveUiTarget,
} from '../src/webmcp/strategy.js';

test('isPrivateHostname detects loopback, private IPv4/IPv6, and local suffixes', () => {
  assert.equal(isPrivateHostname('localhost'), true);
  assert.equal(isPrivateHostname('127.0.0.1'), true);
  assert.equal(isPrivateHostname('192.168.1.10'), true);
  assert.equal(isPrivateHostname('10.0.0.5'), true);
  assert.equal(isPrivateHostname('172.16.0.1'), true);
  assert.equal(isPrivateHostname('[::1]'), true);
  assert.equal(isPrivateHostname('dev.local'), true);
  assert.equal(isPrivateHostname('api.deepseek.com'), false);
});

test('probeWellKnown reads /.well-known/webmcp and /.well-known/mcp.json', async () => {
  const mockFetch = async (url) => {
    if (url.endsWith('/.well-known/webmcp')) {
      return {
        ok: true,
        async json() {
          return {
            tools: [
              { name: 'wk_search', description: 'from webmcp', inputSchema: { type: 'object' } },
            ],
          };
        },
      };
    }
    if (url.endsWith('/.well-known/mcp.json')) {
      return {
        ok: true,
        async json() {
          return {
            webmcp: {
              tools: [
                { name: 'wk_search', description: 'dup should be skipped' },
                { name: 'wk_info', description: 'from mcp.json' },
              ],
            },
          };
        },
      };
    }
    return { ok: false };
  };

  const tools = await probeWellKnown('https://example.com/page', mockFetch);
  assert.equal(tools.length, 2);
  assert.equal(tools[0].name, 'wk_search');
  assert.equal(tools[0].surface, 'well-known');
  assert.equal(tools[1].name, 'wk_info');

  const nonHttp = await probeWellKnown('chrome://extensions', mockFetch);
  assert.deepEqual(nonHttp, []);
});

test('mergeDiscoveredTools keeps DOM surfaces ahead of well-known', () => {
  const merged = mergeDiscoveredTools(
    [{ name: 'search', surface: 'navigator.modelContext' }],
    [
      { name: 'search', surface: 'well-known' },
      { name: 'meta', surface: 'well-known' },
    ]
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].surface, 'navigator.modelContext');
  assert.equal(merged[1].name, 'meta');
});

test('requiresDestructiveConfirmation enforces destructiveHint gate', () => {
  const tool = { name: 'delete_all', annotations: { destructiveHint: true } };
  const blocked = requiresDestructiveConfirmation(tool, false, true);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'confirm-required');

  assert.equal(requiresDestructiveConfirmation(tool, true, true), null);
  assert.equal(requiresDestructiveConfirmation(tool, false, false), null);
  assert.equal(requiresDestructiveConfirmation({ name: 'read', annotations: { readOnlyHint: true } }, false, true), null);
});

test('truncateToolResult trims long human fields first, then clips envelope', () => {
  const small = truncateToolResult({ ok: true, count: 3 }, 1000);
  assert.equal(small.truncated, false);
  assert.equal(small.truncatedHumanFields, false);

  const humanBig = { count: 42, description: 'A'.repeat(1500) };
  const trimmed = truncateToolResult(humanBig, 1000);
  assert.equal(trimmed.truncated, false);
  assert.equal(trimmed.truncatedHumanFields, true);
  assert.equal(trimmed.result.count, 42);
  assert.ok(trimmed.result.description.endsWith('…'));

  const hugeArray = { items: Array.from({ length: 200 }, (_, i) => ({ id: i, val: 'X'.repeat(20) })) };
  const clipped = truncateToolResult(hugeArray, 500);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.result.truncated, true);
  assert.ok(clipped.result.totalBytes > 500);
  assert.equal(clipped.result.preview.length, 500);
});

test('computeReadiness and diffManifests match dsh-webmcp formulas', () => {
  const r = computeReadiness([
    { name: 'a', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
    { name: 'b', inputSchema: null, annotations: { destructiveHint: true } },
  ]);
  // 0.6 * 0.5 + 0.4 * 1.0 = 0.7 -> 70
  assert.equal(r.score, 70);
  assert.equal(r.readOnly, 1);
  assert.equal(r.destructive, 1);

  assert.equal(diffManifests(['a', 'b'], ['a', 'b']), null);
  assert.deepEqual(diffManifests(['a', 'b'], ['b', 'c']), { added: ['c'], removed: ['a'] });
});

test('isSensitiveUiTarget flags destructive and payment actions only', () => {
  assert.equal(isSensitiveUiTarget('删除此项目'), true);
  assert.equal(isSensitiveUiTarget('立即购买并付款'), true);
  assert.equal(isSensitiveUiTarget('Delete Repository'), true);
  assert.equal(isSensitiveUiTarget('Pay Now'), true);
  assert.equal(isSensitiveUiTarget('搜索商品'), false);
  assert.equal(isSensitiveUiTarget('提交代码运行测试'), false);
  assert.equal(isSensitiveUiTarget(''), false);
});
