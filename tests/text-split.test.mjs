import assert from 'node:assert/strict';
import test from 'node:test';
import { splitText, __test } from '../src/text-split.js';

test('URL 不会被切断', () => {
  const url = 'https://example.com/a/b?x=3.14&v=2.0.1';
  const text = `请访问 ${url} 查看详情。`;
  const chunks = splitText(text, 24);

  assert.equal(chunks.filter((c) => c.includes('https://')).length, 1);
  assert.ok(chunks.some((c) => c.includes(url)), '完整 URL 应出现在单个块中');
  assert.equal(chunks.join(''), text, '还原后不得丢失或残留占位符');
});

test('URL 中的英文逗号和问号不作为切分点', () => {
  const url = 'https://site.test/a,b?x=1&y=2.0';
  const text = `参考 ${url}，然后继续。`;
  const chunks = splitText(text, 16);

  assert.ok(chunks.some((c) => c.includes(url)));
  assert.equal(chunks.join(''), text);
});

test('邮箱不会被切断', () => {
  const email = 'long.address+tag@sub.example-domain.co.uk';
  const text = `邮箱是 ${email}，请查收。`;
  const chunks = splitText(text, 18);

  assert.equal(chunks.filter((c) => c.includes('@')).length, 1);
  assert.ok(chunks.some((c) => c.includes(email)), '完整邮箱应出现在单个块中');
  assert.equal(chunks.join(''), text);
});

test('小数 3.14 与版本号 v2.0.1 不被误拆', () => {
  const text = '圆周率是 3.14，当前版本 v2.0.1 已发布。';
  const chunks = splitText(text, 12);

  assert.equal(chunks.join(''), text);
  assert.ok(chunks.some((c) => c.includes('3.14')), '3.14 应完整保留在同一块');
  assert.ok(chunks.some((c) => c.includes('v2.0.1')), 'v2.0.1 应完整保留在同一块');
  assert.ok(!chunks.some((c) => /(?:\d\.$)|(?:^\.\d)/u.test(c)), '不得出现被切断的小数片段');
});

test('末尾孤儿块并入前一块（合并后不超限）', () => {
  const text = '第一句话内容足够长到这里结束。短。';
  assert.deepEqual(splitText(text, 20), [text], '短尾块应合并');
});

test('合并后会超限时保留孤儿块', () => {
  const text = '第一句话内容足够长到这里结束。短。';
  assert.deepEqual(splitText(text, 16), ['第一句话内容足够长到这里结束。', '短。']);
});

test('空输入返回空数组', () => {
  assert.deepEqual(splitText(''), []);
  assert.deepEqual(splitText('   \n\t '), []);
  assert.deepEqual(splitText(null), []);
  assert.deepEqual(splitText(undefined), []);
});

test('默认 maxChars 为 800，且所有块都不超限', () => {
  const long = '这是一段没有标点的长文本'.repeat(120);
  const chunks = splitText(long);

  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) assert.ok(chunk.length <= 800, `块长度 ${chunk.length} 超限`);
  assert.equal(chunks.join(''), long);
});

test('__test 暴露 splitText 便于测试', () => {
  assert.equal(__test.splitText, splitText);
});
