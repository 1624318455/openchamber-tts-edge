// tests/playback.test.mjs — 契约测试：不实际出声（OCTTS_NO_PLAY=1）。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.OCTTS_NO_PLAY = '1';

const { createPlayback, splitIntoChunks } = await import('../src/playback.js');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push({ name, ok: false, detail: e.message });
    console.log(`FAIL  ${name} — ${e.message}`);
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push({ name, ok: false, detail: e.message });
    console.log(`FAIL  ${name} — ${e.message}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, timeout = 3000, interval = 5) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return true;
    await sleep(interval);
  }
  return false;
}

function makeSynth({ delay = 0, onCall } = {}) {
  const calls = [];
  const fn = async ({ text, voice, rate, pitch, volume }) => {
    calls.push({ text, voice, rate, pitch, volume });
    if (onCall) onCall(calls.length, text);
    if (delay) await sleep(delay);
    return Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  };
  fn.calls = calls;
  return fn;
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-playback-test-'));
const SETTINGS = { voice: 'V', rate: 'fast', pitch: 'high', volume: 'loud' };

await checkAsync('分句：标点切分 + 超长按逗号切 + 800 上限', async () => {
  check('  split 基本标点', () => {
    assert.deepEqual(splitIntoChunks('第一句。第二句！第三句？'), ['第一句。', '第二句！', '第三句？']);
  });
  check('  split 超长无标点按 800 切', () => {
    const chunks = splitIntoChunks('a'.repeat(1700));
    assert.equal(chunks.length, 3);
    assert.ok(chunks.every((c) => c.length <= 800));
  });
  check('  split 超长带逗号优先在逗号切', () => {
    const text = 'x'.repeat(700) + '，' + 'y'.repeat(700);
    const chunks = splitIntoChunks(text);
    assert.equal(chunks.length, 2);
    assert.ok(chunks.every((c) => c.length <= 800));
  });
});

await checkAsync('play 立即返回 job、不等待合成、进度事件完整', async () => {
  process.env.OCTTS_PLAY_DELAY_MS = '5';
  const events = [];
  const synth = makeSynth({ delay: 1 });
  const pb = createPlayback({ cacheDir: tmp, synth, onProgress: (e) => events.push(e) });
  const job = pb.play('第一句。第二句！第三句？', SETTINGS);

  assert.deepEqual(Object.keys(job).sort(), ['id', 'index', 'total']);
  assert.equal(job.index, 0);
  assert.equal(job.total, 3);
  assert.equal(typeof job.id, 'number');
  assert.equal(synth.calls.length, 0); // 同步返回，尚未合成

  const done = await waitFor(() => events.some((e) => e.id === job.id && e.playing === false && e.index === 3));
  assert.ok(done, '应在超时前完成');
  assert.ok(events.length >= 3, '应有 start/playing/end 多个进度事件');
  assert.ok(events.every((e) => e.id === job.id && e.total === 3));
  assert.ok(events.some((e) => e.playing === true), '应有 playing=true 事件');
  assert.equal(events.at(-1).playing, false);
  assert.equal(events.at(-1).index, 3);
  for (let i = 1; i < events.length; i++) assert.ok(events[i].index >= events[i - 1].index);
  assert.deepEqual(synth.calls.map((c) => c.text), ['第一句。', '第二句！', '第三句？']);
  assert.ok(synth.calls.every((c) => c.voice === 'V' && c.rate === 'fast' && c.pitch === 'high' && c.volume === 'loud'));

  const st = pb.status();
  assert.deepEqual(Object.keys(st).sort(), ['error', 'index', 'lastText', 'playing', 'total']);
  assert.equal(st.playing, false);
  assert.equal(st.index, 3);
  assert.equal(st.total, 3);
  assert.equal(st.lastText, '第一句。第二句！第三句？');
  assert.equal(st.error, null);
});

await checkAsync('stop 立即中断：kill 进程、取消合成链、playing=false', async () => {
  process.env.OCTTS_PLAY_DELAY_MS = '120'; // 让写入阻塞，留出 stop 窗口
  const events = [];
  const synth = makeSynth({ delay: 3 });
  const pb = createPlayback({ cacheDir: tmp, synth, onProgress: (e) => events.push(e) });
  const job = pb.play('甲。乙。丙。丁。戊。己。', SETTINGS);
  assert.equal(job.total, 6);

  assert.ok(await waitFor(() => events.some((e) => e.playing === true)), '播放器应启动');
  assert.ok(synth.calls.length >= 2, '预热块应先合成');
  pb.stop();
  assert.equal(pb.status().playing, false);
  const atStop = synth.calls.length;
  await sleep(200);
  assert.equal(synth.calls.length, atStop, 'stop 后不应再合成后续块');
  assert.equal(events.at(-1).playing, false);
});

await checkAsync('新 play 打断旧朗读：旧进度停止、id 变化、lastText 更新', async () => {
  process.env.OCTTS_PLAY_DELAY_MS = '80';
  const events = [];
  const synth = makeSynth({ delay: 3 });
  const pb = createPlayback({ cacheDir: tmp, synth, onProgress: (e) => events.push(e) });
  const a = pb.play('旧文本。一二。三四。五六。七八。', SETTINGS);
  assert.ok(await waitFor(() => events.some((e) => e.id === a.id && e.playing === true)));

  const b = pb.play('新文本。九十。', SETTINGS);
  assert.notEqual(b.id, a.id);
  assert.equal(b.index, 0);
  assert.equal(pb.status().lastText, '新文本。九十。');
  assert.equal(pb.status().playing, false);
  const aEventsAtInterrupt = events.filter((e) => e.id === a.id).length;

  assert.ok(await waitFor(() => events.some((e) => e.id === b.id && e.playing === false && e.index === b.total)));
  assert.equal(events.filter((e) => e.id === a.id).length, aEventsAtInterrupt, '旧朗读不应再上报进度');
  assert.equal(events.at(-1).id, b.id);
});

await checkAsync('空文本：total=0、不调用 synth、status.error 非空', async () => {
  const synth = makeSynth();
  const pb = createPlayback({ cacheDir: tmp, synth });
  const job = pb.play('', SETTINGS);
  assert.equal(job.total, 0);
  await sleep(20);
  assert.equal(synth.calls.length, 0);
  assert.ok(pb.status().error);
  assert.equal(pb.status().playing, false);
});

await checkAsync('synth 抛错写入 status.error 且上报最终进度', async () => {
  const events = [];
  const synth = async () => { throw new Error('合成失败'); };
  const pb = createPlayback({ cacheDir: tmp, synth, onProgress: (e) => events.push(e) });
  const job = pb.play('错误文本。', SETTINGS);
  assert.ok(await waitFor(() => events.some((e) => e.playing === false && e.id === job.id && events.indexOf(e) > 0)));
  assert.equal(pb.status().error, '合成失败');
  assert.equal(pb.status().playing, false);
});

rmSync(tmp, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
if (failed.length) process.exit(1);
