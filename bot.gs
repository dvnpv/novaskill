/**
 * NovaSkill · Задача 2
 * Telegram-бот складывает email из сообщений на лист «Задача 2» Google Таблицы.
 *
 * Схема: Telegram webhook -> Cloudflare Worker (RELAY_URL) -> этим /exec?secret=... -> doPost.
 * Релей нужен потому, что Apps Script отвечает на POST редиректом 302, а Telegram
 * считает это ошибкой доставки ("Wrong response from the webhook: 302 Found")
 * и перестаёт присылать новые апдейты.
 *
 * Секреты в коде не хранятся, только в Script Properties:
 *   BOT_TOKEN     — токен бота от @BotFather;
 *   WEBAPP_SECRET — секрет проверки запросов от релея (?secret=...).
 *
 * Запасной режим — polling (pollUpdates + триггер раз в минуту), если релей недоступен.
 */
const SPREADSHEET_ID = '1RSpzV4aK07nmPHzpnJiU5mSpgR6cdz89LYfF_MK8VR8';
const SHEET_NAME = 'Задача 2';
const HEADERS = ['Дата и время', 'Email', 'От кого', 'Chat ID', 'Сообщение', 'Update ID'];
// Cloudflare Worker-релей: принимает webhook Telegram, отвечает 200 и пересылает сюда /exec.
const RELAY_URL = 'https://novaskill-tg-relay.xdevien.workers.dev/';

function doGet() {
  return ContentService.createTextOutput('NovaSkill bot endpoint is running.');
}

function doPost(e) {
  try {
    if (!isTrusted_(e)) return json_({ ok: false, error: 'forbidden' });

    const update = JSON.parse((e.postData && e.postData.contents) || '{}');
    return json_(processUpdate_(update));
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: String(err) });
  }
}

/** Обрабатывает один update от Telegram: пишет email в таблицу и отвечает. */
function processUpdate_(update) {
  try {
    const msg = update.message || update.channel_post;
    if (!msg) return { ok: true, skipped: 'no message' };

    const cache = CacheService.getScriptCache();
    const dedupeKey = 'tg_' + update.update_id;
    if (cache.get(dedupeKey)) return { ok: true, duplicate: true };

    const chatId = msg.chat && msg.chat.id;
    const from = msg.from || {};
    let who = from.username
      ? '@' + from.username
      : [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
    if (!who) who = 'unknown';

    const text = String(msg.text || msg.caption || '');

    if (/^\/start(\s|$)/i.test(text)) {
      reply_(chatId, 'Привет! Отправь мне любой email — он появится в таблице, на листе «Задача 2».');
      cache.put(dedupeKey, '1', 21600);
      return { ok: true, command: 'start' };
    }

    const emails = extractEmails_(text);
    if (!emails.length) {
      reply_(chatId, 'Не вижу email в сообщении. Пришли адрес, например: ivan@example.com');
      cache.put(dedupeKey, '1', 21600);
      return { ok: true, skipped: 'no email' };
    }

    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      const sheet = ensureSheet_();
      const now = new Date();
      emails.forEach(function (email) {
        sheet.appendRow([now, email, who, chatId, sanitize_(text), update.update_id]);
      });
    } finally {
      lock.releaseLock();
    }

    cache.put(dedupeKey, '1', 21600);
    reply_(chatId, 'Записал: ' + emails.join(', '));
    return { ok: true, saved: emails.length };
  } catch (err) {
    console.error(err);
    return { ok: false, error: String(err) };
  }
}

/**
 * Запасной режим: опрос Telegram через getUpdates по триггеру (раз в минуту).
 * Нужен, только если релей/webhook недоступны: при включённом webhook Telegram
 * отвечает на getUpdates ошибкой 409 Conflict.
 */
function pollUpdates() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1500)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    const token = props.getProperty('BOT_TOKEN');
    if (!token) return;
    const offset = Number(props.getProperty('LAST_UPDATE_ID') || 0) + 1;
    const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/getUpdates', {
      method: 'post',
      payload: {
        offset: String(offset),
        limit: '50',
        timeout: '0',
        allowed_updates: JSON.stringify(['message'])
      },
      muteHttpExceptions: true
    });
    const data = JSON.parse(res.getContentText());
    if (!data.ok) {
      Logger.log('getUpdates error: ' + res.getContentText().slice(0, 300));
      return;
    }
    const updates = data.result || [];
    updates.forEach(function (u) {
      let result;
      try {
        result = processUpdate_(u);
      } catch (err) {
        result = { ok: false, error: String(err) };
      }
      Logger.log('update ' + u.update_id + ' -> ' + JSON.stringify(result));
      props.setProperty('LAST_UPDATE_ID', String(u.update_id));
    });
  } catch (err) {
    console.error('pollUpdates failed: ' + err);
  } finally {
    lock.releaseLock();
  }
}

function isTrusted_(e) {
  const expected = PropertiesService.getScriptProperties().getProperty('WEBAPP_SECRET');
  if (!expected) return false;
  // Основная проверка: секрет в query-параметре webhook-URL (?secret=...).
  // Apps Script не передаёт HTTP-заголовки в e.headers, поэтому query надёжнее.
  const querySecret = e && e.parameter && e.parameter.secret;
  if (querySecret && querySecret === expected) return true;
  // Запасной вариант, если заголовок всё же доступен.
  const headers = (e && e.headers) || {};
  const key = Object.keys(headers).find(function (k) {
    return k.toLowerCase() === 'x-telegram-bot-api-secret-token';
  });
  return !!key && headers[key] === expected;
}

function extractEmails_(text) {
  const re = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g;
  const found = String(text).match(re) || [];
  const seen = {};
  return found
    .map(function (x) { return x.replace(/[.,;:]+$/, '').toLowerCase(); })
    .filter(function (x) {
      if (seen[x]) return false;
      seen[x] = 1;
      return true;
    });
}

function sanitize_(v) {
  const s = String(v == null ? '' : v);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function ensureSheet_() {
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) sh = ss.insertSheet(SHEET_NAME);

  if (sh.getLastRow() === 0) {
    sh.appendRow(HEADERS);
    const head = sh.getRange(1, 1, 1, HEADERS.length);
    head
      .setFontWeight('bold')
      .setBackground('#0B2545')
      .setFontColor('#FFFFFF')
      .setVerticalAlignment('middle');
    sh.setFrozenRows(1);
    sh.setColumnWidth(1, 160);
    sh.setColumnWidth(2, 240);
    sh.setColumnWidth(3, 180);
    sh.setColumnWidth(4, 110);
    sh.setColumnWidth(5, 420);
    sh.setColumnWidth(6, 110);
    sh.setRowHeight(1, 32);
    sh.getRange(1, 1, sh.getMaxRows(), 1).setNumberFormat('dd.MM.yyyy HH:mm:ss');
    sh.getRange(1, 2, sh.getMaxRows(), 2).setNumberFormat('@');
    sh.getRange(1, 5, sh.getMaxRows(), 1).setNumberFormat('@');
    sh.getRange(1, 6, sh.getMaxRows(), 1).setNumberFormat('@');
  }
  return sh;
}

function reply_(chatId, text) {
  if (!chatId) return;
  const token = PropertiesService.getScriptProperties().getProperty('BOT_TOKEN');
  if (!token) return;
  try {
    UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'post',
      payload: {
        chat_id: String(chatId),
        text: text,
        disable_web_page_preview: 'true'
      },
      muteHttpExceptions: true
    });
  } catch (err) {
    console.error('reply failed: ' + err);
  }
}

/**
 * Включает мгновенный webhook через Cloudflare Worker-релей.
 * Перед установкой забирает накопившиеся апдейты через getUpdates.
 */
function enableWebhook() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('BOT_TOKEN');
  const secret = props.getProperty('WEBAPP_SECRET');
  if (!token) throw new Error('Set BOT_TOKEN script property first');
  if (!secret) throw new Error('Set WEBAPP_SECRET script property first');

  pollUpdates();

  const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/setWebhook', {
    method: 'post',
    payload: {
      url: RELAY_URL,
      secret_token: secret,
      allowed_updates: JSON.stringify(['message'])
    },
    muteHttpExceptions: true
  });
  Logger.log('setWebhook: ' + res.getContentText());

  const info = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/getWebhookInfo', {
    muteHttpExceptions: true
  });
  Logger.log('getWebhookInfo: ' + info.getContentText());
}
