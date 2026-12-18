// Edge-only TTS service for the OpenChamber extension.
// Runs as a host-started local service: loopback HTTP + bearer token from the app.
import http from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import poolSource from '../edge-pool.txt';
import fallbackSource from '../edge-worker.txt';
import { createEdgeSynth } from '../edge-pool-client.js';
import { createAudioCache } from '../audio-cache.js';
import { createPlayback } from '../playback.js';
import { splitText } from '../text-split.js';

const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN || '';
const DATA_DIR = process.env.OPENCHAMBER_SERVICE_DATA_DIR || path.join(os.tmpdir(), 'openchamber-edge-tts');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const AUDIO_CACHE_DIR = path.join(DATA_DIR, 'audio-cache');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

if (!PORT || !TOKEN) {
  console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}
mkdirSync(CACHE_DIR, { recursive: true });

const VOICES = [
  'zh-CN-XiaoxuanNeural', 'zh-CN-XiaoxiaoNeural', 'zh-CN-XiaoyiNeural',
  'zh-CN-YunxiNeural', 'zh-CN-YunyangNeural', 'zh-CN-YunjianNeural', 'zh-CN-YunxiaNeural',
  'zh-CN-liaoning-XiaobeiNeural', 'zh-CN-shaanxi-XiaoniNeural',
  'zh-TW-HsiaoChenNeural', 'zh-TW-HsiaoYuNeural', 'zh-TW-YunJheNeural',
  'zh-HK-HiuGaaiNeural', 'zh-HK-HiuMaanNeural', 'zh-HK-WanLungNeural',
  'en-US-AriaNeural', 'en-US-JennyNeural', 'en-US-GuyNeural', 'en-GB-SoniaNeural',
  'ja-JP-NanamiNeural', 'ko-KR-SunHiNeural', 'fr-FR-DeniseNeural',
  'ru-RU-SvetlanaNeural', 'ru-RU-DmitryNeural',
];
const ALLOWED = {
  rate: new Set(['default', 'x-slow', 'slow', 'medium', 'fast', 'x-fast']),
  pitch: new Set(['default', 'x-low', 'low', 'medium', 'high', 'x-high']),
  volume: new Set(['default', 'silent', 'x-low', 'low', 'medium', 'high', 'x-high']),
};
const DEFAULTS = {
  voice: 'zh-CN-XiaoxuanNeural', rate: 'default', pitch: 'default', volume: 'default',
  speed: 1, autoRead: false,
};
const MAX_TEXT = 20000;
const CHUNK_SIZE = 800;

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString();
      if (raw.length > 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function loadSettings() {
  try {
    const saved = JSON.parse(readSettingsFile());
    return normalizeSettings(saved);
  } catch {
    return { ...DEFAULTS };
  }
}

function readSettingsFile() {
  // Lazy import avoided: fs.readFileSync is small and this runs rarely.
  return readFileSync(SETTINGS_FILE, 'utf8');
}

function normalizeSettings(input) {
  const source = input && typeof input === 'object' ? input : {};
  const voice = typeof source.voice === 'string' && /^[a-zA-Z-]{2,80}$/.test(source.voice) ? source.voice : DEFAULTS.voice;
  const out = { voice };
  for (const key of ['rate', 'pitch', 'volume']) {
    out[key] = ALLOWED[key].has(source[key]) ? source[key] : DEFAULTS[key];
  }
  const speed = Number(source.speed);
  out.speed = Number.isFinite(speed) ? Math.min(2, Math.max(0.5, speed)) : DEFAULTS.speed;
  out.autoRead = source.autoRead === true;
  return out;
}

function saveSettings(value) {
  const settings = normalizeSettings(value);
  writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + '\n');
  return settings;
}

function cleanForSpeech(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/[*_~>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Pool-backed Edge synthesis with an LRU disk cache. The pool keeps one warm
// WSS socket for the whole reply; cache hits skip synthesis entirely.
const edge = createEdgeSynth({ poolSource, fallbackSource, cacheDir: CACHE_DIR });
const audioCache = createAudioCache({
  dir: AUDIO_CACHE_DIR,
  maxEntries: 60,
  maxBytes: 200 * 1024 * 1024,
  ttlMs: 2 * 60 * 60 * 1000,
});

async function synthChunk(text, settings) {
  const clean = cleanForSpeech(text);
  if (!clean) throw new Error('没有可朗读的文字');
  const key = audioCache.keyOf(clean, settings.voice, settings.rate, settings.pitch, settings.volume);
  const hit = audioCache.get(key);
  if (hit) return hit;
  const audio = await edge.synthesize({
    text: clean,
    voice: settings.voice,
    rate: settings.rate,
    pitch: settings.pitch,
    volume: settings.volume,
  });
  audioCache.set(key, audio);
  return audio;
}

async function synthesize(text, settings) {
  const chunks = splitText(cleanForSpeech(text), CHUNK_SIZE);
  if (!chunks.length) throw new Error('没有可朗读的文字');
  const pieces = [];
  for (const chunk of chunks) pieces.push(await synthChunk(chunk, settings));
  return Buffer.concat(pieces);
}

let playback = null;
let progress = { index: 0, total: 0, playing: false };

function getPlayback() {
  if (!playback) {
    playback = createPlayback({
      cacheDir: CACHE_DIR,
      synth: (request) => synthChunk(request.text, normalizeSettings(request)),
      onProgress: (event) => {
        progress = { index: event.index, total: event.total, playing: event.playing };
      },
    });
  }
  return playback;
}

function startPlayback(text, settings) {
  const clean = cleanForSpeech(text);
  if (!clean) throw new Error('没有可朗读的文字');
  progress = { index: 0, total: 0, playing: false };
  return getPlayback().play(clean, settings, { speed: settings.speed });
}

function stopPlayback() {
  const result = getPlayback().stop();
  edge.stop();
  progress = { index: 0, total: 0, playing: false };
  return result;
}

const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${TOKEN}`) {
    json(res, 401, { error: 'unauthorized' });
    return;
  }
  let url;
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    json(res, 400, { error: 'bad-url' });
    return;
  }
  try {
    if (url.pathname === '/health') {
      json(res, 200, { ok: true, version: '0.3.0' });
      return;
    }
    if (url.pathname === '/voices') {
      json(res, 200, { voices: VOICES });
      return;
    }
    if (url.pathname === '/settings' && req.method === 'GET') {
      json(res, 200, loadSettings());
      return;
    }
    if (url.pathname === '/settings' && req.method === 'POST') {
      json(res, 200, saveSettings(JSON.parse(await readBody(req) || '{}')));
      return;
    }
    if (url.pathname === '/speak' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req) || '{}');
      const text = typeof body.text === 'string' ? body.text : '';
      if (!text.trim()) { json(res, 400, { error: 'text is required' }); return; }
      if (text.length > MAX_TEXT) { json(res, 400, { error: `text too long (max ${MAX_TEXT})` }); return; }
      const settings = normalizeSettings({ ...loadSettings(), ...body });
      const audio = await synthesize(text, settings);
      // Older hosts cannot transfer bytes between panel and service; base64
      // text goes through the ordinary serviceRequest channel.
      const encoded = audio.toString('base64');
      if (encoded.length > 7000000) {
        json(res, 400, { error: '音频过长，超过文本通道上限，请缩短文本' });
        return;
      }
      json(res, 200, { format: 'base64', bytes: audio.length, audio: encoded });
      return;
    }
    if (url.pathname === '/play' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req) || '{}');
      const text = typeof body.text === 'string' ? body.text : '';
      if (!text.trim()) { json(res, 400, { error: 'text is required' }); return; }
      const settings = normalizeSettings({ ...loadSettings(), ...body });
      // Answer before synthesis: prewarm + streaming happens in the background.
      const job = startPlayback(text, settings);
      json(res, 200, { ok: true, queued: true, ...job });
      return;
    }
    if (url.pathname === '/stop' && req.method === 'POST') {
      json(res, 200, { ok: true, ...stopPlayback() });
      return;
    }
    if (url.pathname === '/status' && req.method === 'GET') {
      const state = playback ? playback.status() : { playing: false, index: 0, total: 0, lastText: '', error: null };
      json(res, 200, {
        playing: state.playing,
        index: progress.index || state.index,
        total: progress.total || state.total,
        lastText: state.lastText,
        error: state.error,
        settings: loadSettings(),
      });
      return;
    }
    if (url.pathname === '/session-events' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req) || '{}');
      const settings = loadSettings();
      const reply = body?.content?.type === 'turn-finished' ? body.content.reply : '';
      if (settings.autoRead && typeof reply === 'string' && reply.trim()) {
        startPlayback(reply, settings);
      }
      json(res, 200, { ok: true });
      return;
    }
    if (url.pathname === '/cache-info' && req.method === 'GET') {
      audioCache.prune();
      json(res, 200, audioCache.stats());
      return;
    }
    if (url.pathname === '/cache-clear' && req.method === 'POST') {
      audioCache.clear();
      json(res, 200, { ok: true });
      return;
    }
    json(res, 404, { error: 'not-found' });
  } catch (error) {
    json(res, 500, { error: error.message || String(error) });
  }
});

server.listen(PORT, '127.0.0.1');
