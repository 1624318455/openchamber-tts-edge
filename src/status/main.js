import { connectHost } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';

const host = connectHost();
const $ = (id) => document.getElementById(id);

async function refresh() {
  try {
    const result = await host.serviceRequest({ method: 'GET', path: '/status' });
    const state = JSON.parse(result.body || '{}');
    $('dot').className = 'dot' + (state.error ? ' err' : state.playing ? ' on' : '');
    $('text').textContent = state.error ? '合成失败' : state.playing ? '正在朗读' : '空闲';
    $('progress').textContent = state.index && state.total ? `${state.index}/${state.total}` : '';
    $('snippet').textContent = state.lastText || '';
    $('stop').disabled = !state.playing;
  } catch {
    $('dot').className = 'dot err';
    $('text').textContent = '本地服务未就绪';
    $('snippet').textContent = '';
    $('stop').disabled = true;
  }
}

$('stop').addEventListener('click', async () => {
  try {
    await host.serviceRequest({ method: 'POST', path: '/stop', body: '{}' });
    await host.toast({ kind: 'success', message: '已停止朗读' });
  } catch (error) {
    await host.toast({ kind: 'error', message: error.message || String(error) });
  }
  refresh();
});

host.onReady((ctx) => {
  applyHostReady(ctx, document.documentElement);
  refresh();
  setInterval(refresh, 1000);
});
