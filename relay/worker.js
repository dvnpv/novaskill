// Cloudflare Worker: релей Telegram webhook -> Google Apps Script (NovaSkill, Задача 2).
//
// Зачем: Apps Script на POST отвечает редиректом 302, а Telegram считает это
// ошибкой доставки ("Wrong response from the webhook: 302 Found") и копит апдейты.
// Этот Worker принимает webhook, проверяет секрет, сразу отвечает 200 OK
// и в фоне (ctx.waitUntil) пересылает JSON в /exec?secret=... Apps Script.
//
// Переменные окружения (Settings -> Variables and Secrets):
//   TG_SECRET      — секрет, который Telegram шлёт в X-Telegram-Bot-Api-Secret-Token;
//   APPS_SCRIPT_URL — URL деплоя Apps Script вида https://script.google.com/macros/s/.../exec?secret=...
export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'POST') {
      return new Response('NovaSkill relay is running.', { status: 200 });
    }

    if (!env.TG_SECRET || request.headers.get('x-telegram-bot-api-secret-token') !== env.TG_SECRET) {
      return new Response('forbidden', { status: 403 });
    }

    const body = await request.text();

    const forward = fetch(env.APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    })
      .then(async (res) => {
        const text = await res.text();
        console.log('apps script response', res.status, text.slice(0, 300));
      })
      .catch((err) => {
        console.error('forward failed', err && err.message ? err.message : String(err));
      });

    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(forward);
    } else {
      await forward;
    }

    return new Response('ok', { status: 200 });
  }
};
