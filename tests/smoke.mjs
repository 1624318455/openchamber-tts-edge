import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const root = process.cwd();
const token = 'test-token';
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'oc-edge-tts-test-'));
const port = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const value = probe.address().port;
    probe.close(() => resolve(value));
  });
});
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [path.join(root, 'service', 'main.js')], {
  env: {
    ...process.env,
    OPENCHAMBER_SERVICE_PORT: String(port),
    OPENCHAMBER_SERVICE_TOKEN: token,
    OPENCHAMBER_SERVICE_DATA_DIR: dataDir,
    OCTTS_NO_PLAY: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
child.stdout.on('data', (d) => { logs += d.toString(); });
child.stderr.on('data', (d) => { logs += d.toString(); });

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
async function call(pathname, options = {}) {
  const res = await fetch(base + pathname, {
    method: options.method || 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, data, type };
}

try {
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(base + '/health', { headers: { Authorization: `Bearer ${token}` } });
      if (res.status === 200) { ready = true; break; }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  check('service becomes ready', ready, ready ? '' : logs.slice(-500));

  const health = await call('/health');
  check('GET /health returns ok', health.status === 200 && health.data.ok === true);

  const unauth = await fetch(base + '/health');
  check('missing token is rejected', unauth.status === 401);

  const voices = await call('/voices');
  check('GET /voices lists Edge voices', voices.status === 200 && voices.data.voices?.length >= 20, `${voices.data.voices?.length} voices`);

  const before = await call('/settings');
  check('GET /settings returns defaults', before.status === 200 && before.data.voice === 'zh-CN-XiaoxuanNeural' && before.data.autoRead === false);

  const saved = await call('/settings', { method: 'POST', body: { voice: 'en-US-AriaNeural', rate: 'fast' } });
  check('POST /settings persists and normalizes', saved.status === 200 && saved.data.voice === 'en-US-AriaNeural' && saved.data.rate === 'fast' && saved.data.pitch === 'default');
  const after = await call('/settings');
  check('GET /settings reads saved values', after.data.voice === 'en-US-AriaNeural');

  const bad = await call('/speak', { method: 'POST', body: { text: '' } });
  check('empty text is rejected', bad.status === 400);

  const spoken = await call('/speak', { method: 'POST', body: { text: '你好，这是测试。', voice: 'zh-CN-XiaoxuanNeural' } });
  const audioBytes = spoken.status === 200 && spoken.data.audio ? Buffer.from(spoken.data.audio, 'base64') : Buffer.alloc(0);
  check('POST /speak returns base64 audio', spoken.status === 200 && spoken.data.format === 'base64' && audioBytes.length > 100, `${spoken.status}, ${audioBytes.length} bytes`);
  if (spoken.status !== 200) console.log('   service error:', JSON.stringify(spoken.data).slice(0, 300));

  const played = await call('/play', { method: 'POST', body: { text: '后台朗读测试', voice: 'zh-CN-XiaoxuanNeural', rate: 'default' } });
  check('POST /play queues local playback', played.status === 200 && played.data.ok === true);

  let status = await call('/status');
  for (let i = 0; i < 100 && status.data?.lastText !== '后台朗读测试'; i++) {
    await new Promise((r) => setTimeout(r, 100));
    status = await call('/status');
  }
  check('GET /status reports last text', status.status === 200 && status.data.lastText === '后台朗读测试', JSON.stringify(status.data).slice(0, 200));

  const stopped = await call('/stop', { method: 'POST', body: {} });
  check('POST /stop returns ok', stopped.status === 200 && stopped.data.ok === true);

  const event = await call('/session-events', { method: 'POST', body: { v: 1, event: { type: 'turn-finished' }, content: { type: 'turn-finished', reply: '自动朗读测试' } } });
  check('POST /session-events acknowledges turn', event.status === 200 && event.data.ok === true);

  const missing = await call('/nope');
  check('unknown route is 404', missing.status === 404);
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 150));
  if (child.exitCode === null) child.kill('SIGKILL');
  rmSync(dataDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
if (failed.length) process.exit(1);
