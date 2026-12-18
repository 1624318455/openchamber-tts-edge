// Offline contract self-test for src/edge-pool-client.js.
// Real Edge synthesis requires network, so it is opt-in: EDGE_POOL_REAL=1.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEdgeSynth } from '../src/edge-pool-client.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POOL_SRC = fs.readFileSync(path.join(ROOT, 'src', 'edge-pool.txt'), 'utf8');
const FALLBACK_SRC = fs.readFileSync(path.join(ROOT, 'src', 'edge-worker.txt'), 'utf8');

// --- fake workers (no network) ---
const fakePoolOk = [
  "const fs = require('node:fs');",
  "let buf = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', c => {",
  "  buf += c; let i;",
  "  while ((i = buf.indexOf('\\n')) >= 0) {",
  "    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);",
  "    if (!line) continue;",
  "    const req = JSON.parse(line);",
  "    const payload = Buffer.from('POOL:' + req.text + ':' + req.voice);",
  "    fs.writeFileSync(req.outPath, payload);",
  "    process.stdout.write(JSON.stringify({ id: req.id, ok: true, path: req.outPath, bytes: payload.length, ttfb: 1, total: 2, retries: 0 }) + '\\n');",
  "  }",
  "});",
].join('\n');

const fakePoolFail = [
  "let buf = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', c => {",
  "  buf += c; let i;",
  "  while ((i = buf.indexOf('\\n')) >= 0) {",
  "    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);",
  "    if (!line) continue;",
  "    const req = JSON.parse(line);",
  "    process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: 'forced pool failure' }) + '\\n');",
  "  }",
  "});",
].join('\n');

const fakePoolCrash = 'process.exit(7);';

const fakeFallbackOk = [
  "const fs = require('node:fs'); const path = require('node:path');",
  "let t = ''; process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', c => { t += c; });",
  "process.stdin.on('end', () => {",
  "  const out = path.join(process.env.DSH_TTS_OUT_DIR, 'fake-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.mp3');",
  "  fs.writeFileSync(out, Buffer.from('FALLBACK:' + t.trim() + ':' + process.argv[1] + ':' + process.argv[2]));",
  "  console.log('OK ' + out);",
  "  console.log('SIZE 1');",
  "});",
].join('\n');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'edge-pool-test-'));
}

async function withSynth(poolSource, fn) {
  const cacheDir = tmpDir();
  const synth = createEdgeSynth({ poolSource, fallbackSource: fakeFallbackOk, cacheDir });
  try {
    await fn(synth, cacheDir);
  } finally {
    synth.stop();
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
}

function assertNoMp3(dir) {
  const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.mp3'));
  assert.deepEqual(leftovers, [], `temp files left behind: ${leftovers.join(', ')}`);
}

test('API shape and input validation', () => {
  const synth = createEdgeSynth({ poolSource: fakePoolOk, fallbackSource: fakeFallbackOk });
  assert.equal(typeof synth.synthesize, 'function');
  assert.equal(typeof synth.stop, 'function');
  synth.stop();
  assert.throws(() => createEdgeSynth({}), TypeError);
  assert.throws(() => createEdgeSynth({ poolSource: fakePoolOk }), TypeError);
});

test('extracted pool source is valid JS and speaks the line protocol', () => {
  assert.ok(POOL_SRC.length > 5000, 'pool source looks truncated');
  assert.ok(!POOL_SRC.includes('`'), 'pool source must be plain JS, not a template wrapper');
  assert.ok(POOL_SRC.includes("req.op === 'warm'"));
  assert.ok(POOL_SRC.includes('Path:turn.end'));
  new Function(POOL_SRC); // syntax check only; never execute
});

test('pool happy path returns a Buffer and cleans up temp files', async () => {
  await withSynth(fakePoolOk, async (synth, dir) => {
    const a = await synth.synthesize({ text: 'hi', voice: 'v-test', rate: 'fast' });
    assert.ok(Buffer.isBuffer(a));
    assert.equal(a.toString(), 'POOL:hi:v-test');
    // Second call reuses the same worker (same child, still correct).
    const b = await synth.synthesize({ text: 'again', voice: 'v-test' });
    assert.equal(b.toString(), 'POOL:again:v-test');
    assertNoMp3(dir);
  });
});

test('falls back to stock worker on pool ok:false', async () => {
  await withSynth(fakePoolFail, async (synth, dir) => {
    const buf = await synth.synthesize({ text: 'hello', voice: 'v-test', rate: 'r-test' });
    assert.ok(Buffer.isBuffer(buf));
    assert.equal(buf.toString(), 'FALLBACK:hello:v-test:r-test');
    assertNoMp3(dir);
  });
});

test('falls back to stock worker when pool child dies', async () => {
  await withSynth(fakePoolCrash, async (synth, dir) => {
    const buf = await synth.synthesize({ text: 'crash', voice: 'v-test' });
    assert.equal(buf.toString(), 'FALLBACK:crash:v-test:default');
    assertNoMp3(dir);
  });
});

test('empty text is rejected before spawning anything', async () => {
  await withSynth(fakePoolOk, async (synth) => {
    await assert.rejects(() => synth.synthesize({ text: '' }), /empty text/);
  });
});

test('real Edge synthesis (opt-in, needs network)', { skip: process.env.EDGE_POOL_REAL !== '1' }, async () => {
  const cacheDir = tmpDir();
  const synth = createEdgeSynth({ poolSource: POOL_SRC, fallbackSource: FALLBACK_SRC, cacheDir });
  try {
    const buf = await synth.synthesize({ text: '你好，这是一次真实合成测试。', voice: 'zh-CN-XiaoxuanNeural' });
    assert.ok(Buffer.isBuffer(buf));
    assert.ok(buf.length > 1000, `audio too small: ${buf.length}`);
    assertNoMp3(cacheDir);
  } finally {
    synth.stop();
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});
