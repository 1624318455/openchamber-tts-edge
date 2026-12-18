import { connectHost, isGuestMessageItem } from '@openchamber/sdk';

const host = connectHost();

async function call(pathname, body = {}) {
  const result = await host.serviceRequest({ method: 'POST', path: pathname, body: JSON.stringify(body) });
  if (result.status >= 400) {
    let detail = '';
    try { detail = JSON.parse(result.body || '{}').error || ''; } catch { /* ignore */ }
    throw new Error(detail || `服务返回 ${result.status}`);
  }
  return result;
}

host.onAction(async (item) => {
  try {
    if (item.action === 'tts-stop') {
      await call('/stop');
      await host.toast({ kind: 'success', message: '已停止朗读' });
      return;
    }
    if (item.action === 'tts-speak') {
      const text = isGuestMessageItem(item) ? item.text : '';
      if (!text || !text.trim()) {
        await host.toast({ kind: 'error', message: '这条消息没有可朗读的文字' });
        return;
      }
      await call('/play', { text });
      await host.toast({ kind: 'success', message: '开始朗读' });
    }
  } catch (error) {
    await host.toast({ kind: 'error', message: error.message || String(error) });
  }
});
