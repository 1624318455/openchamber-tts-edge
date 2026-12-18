import { connectHost } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';

const VOICES = [
  ['zh-CN-XiaoxuanNeural', '晓萱 · 普通话女声'],
  ['zh-CN-XiaoxiaoNeural', '晓晓 · 普通话女声'],
  ['zh-CN-XiaoyiNeural', '晓伊 · 普通话女声'],
  ['zh-CN-YunxiNeural', '云希 · 普通话男声'],
  ['zh-CN-YunyangNeural', '云扬 · 普通话男声'],
  ['zh-CN-YunjianNeural', '云健 · 普通话男声'],
  ['zh-CN-YunxiaNeural', '云夏 · 普通话男声'],
  ['zh-CN-liaoning-XiaobeiNeural', '晓北 · 东北话'],
  ['zh-CN-shaanxi-XiaoniNeural', '晓妮 · 陕西话'],
  ['zh-TW-HsiaoChenNeural', '曉臻 · 台湾女声'],
  ['zh-TW-HsiaoYuNeural', '曉雨 · 台湾女声'],
  ['zh-TW-YunJheNeural', '雲哲 · 台湾男声'],
  ['zh-HK-HiuGaaiNeural', '曉佳 · 粤语女声'],
  ['zh-HK-HiuMaanNeural', '曉曼 · 粤语女声'],
  ['zh-HK-WanLungNeural', '雲龍 · 粤语男声'],
  ['en-US-AriaNeural', 'Aria · 英语女声'],
  ['en-US-JennyNeural', 'Jenny · 英语女声'],
  ['en-US-GuyNeural', 'Guy · 英语男声'],
  ['en-GB-SoniaNeural', 'Sonia · 英式英语'],
  ['ja-JP-NanamiNeural', 'Nanami · 日语女声'],
  ['ko-KR-SunHiNeural', 'SunHi · 韩语女声'],
  ['fr-FR-DeniseNeural', 'Denise · 法语女声'],
  ['ru-RU-SvetlanaNeural', 'Svetlana · 俄语女声'],
  ['ru-RU-DmitryNeural', 'Dmitry · 俄语男声'],
];
const PROSODY = {
  rate: [['default', '默认'], ['x-slow', '特慢'], ['slow', '慢'], ['medium', '中'], ['fast', '快'], ['x-fast', '特快']],
  pitch: [['default', '默认'], ['x-low', '特低'], ['low', '低'], ['medium', '中'], ['high', '高'], ['x-high', '特高']],
  volume: [['default', '默认'], ['silent', '静音'], ['x-low', '特低'], ['low', '低'], ['medium', '中'], ['high', '高'], ['x-high', '特高']],
  speed: [['1', '1x'], ['1.25', '1.25x'], ['1.5', '1.5x'], ['2', '2x']],
};
const DEFAULTS = { voice: 'zh-CN-XiaoxuanNeural', rate: 'default', pitch: 'default', volume: 'default', speed: 1, autoRead: false };

const $ = (id) => document.getElementById(id);
const host = connectHost();
let settings = { ...DEFAULTS };

function fillSelect(id, entries, value) {
  const el = $(id);
  el.replaceChildren();
  for (const [key, label] of entries) {
    const option = document.createElement('option');
    option.value = key;
    option.textContent = label;
    el.append(option);
  }
  if (value) el.value = value;
}

function readForm() {
  return {
    voice: $('voice').value,
    rate: $('rate').value,
    pitch: $('pitch').value,
    volume: $('volume').value,
    speed: Number($('speed').value) || 1,
    autoRead: $('autoRead').checked,
  };
}

async function call(pathname, options = {}) {
  const result = await host.serviceRequest({
    method: options.method || 'GET',
    path: pathname,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  if (result.status >= 400) {
    let detail = '';
    try { detail = JSON.parse(result.body || '{}').error || ''; } catch { /* ignore */ }
    throw new Error(detail || `服务返回 ${result.status}`);
  }
  return result;
}

async function save() {
  settings = readForm();
  await call('/settings', { method: 'POST', body: settings });
  $('voiceLabel').textContent = VOICES.find(([id]) => id === settings.voice)?.[1] || settings.voice;
  await host.toast({ kind: 'success', message: '设置已保存' });
}

async function load() {
  try {
    const result = await call('/settings');
    settings = { ...DEFAULTS, ...JSON.parse(result.body || '{}') };
  } catch {
    // Not approved yet; defaults still render.
  }
  fillSelect('voice', VOICES, settings.voice);
  fillSelect('rate', PROSODY.rate, settings.rate);
  fillSelect('pitch', PROSODY.pitch, settings.pitch);
  fillSelect('volume', PROSODY.volume, settings.volume);
  fillSelect('speed', PROSODY.speed, String(settings.speed || 1));
  $('autoRead').checked = settings.autoRead === true;
  $('voiceLabel').textContent = VOICES.find(([id]) => id === settings.voice)?.[1] || settings.voice;
}

async function refreshStatus() {
  try {
    const result = await call('/status');
    const state = JSON.parse(result.body || '{}');
    $('status-dot').className = 'dot' + (state.error ? ' bad' : state.playing ? ' ok' : '');
    $('status-text').textContent = state.error ? '合成失败' : state.playing ? '正在朗读' : '空闲';
    $('progress').textContent = state.index && state.total
      ? `第 ${state.index}/${state.total} 段 · ${state.playing ? '边播边合成' : '已读完'}`
      : state.playing ? '播放中' : '空闲';
    $('lastText').textContent = state.lastText || '暂无';
    $('errorText').textContent = state.error || '';
  } catch (error) {
    $('status-dot').className = 'dot bad';
    $('status-text').textContent = '本地服务未授权或未启动';
  }
}

$('reset').addEventListener('click', async () => {
  try {
    await call('/settings', { method: 'POST', body: { ...DEFAULTS } });
    await load();
    await host.toast({ kind: 'success', message: '已恢复默认设置' });
  } catch (error) {
    await host.toast({ kind: 'error', message: error.message });
  }
});

$('preview').addEventListener('click', async () => {
  const button = $('preview');
  button.disabled = true;
  button.textContent = '合成中…';
  try {
    await call('/play', { method: 'POST', body: { text: '你好，这是 Edge 朗读的试听。' } });
    await host.toast({ kind: 'success', message: '开始试听' });
  } catch (error) {
    await host.toast({ kind: 'error', message: error.message });
  } finally {
    button.disabled = false;
    button.textContent = '试听一句';
    refreshStatus();
  }
});
for (const id of ['voice', 'rate', 'pitch', 'volume', 'speed']) $(id).addEventListener('change', () => save().catch((e) => host.toast({ kind: 'error', message: e.message })));
$('autoRead').addEventListener('change', () => save().catch((e) => host.toast({ kind: 'error', message: e.message })));

host.onReady((ctx) => {
  applyHostReady(ctx, document.documentElement);
  load().then(refreshStatus);
  setInterval(refreshStatus, 2000);
});
