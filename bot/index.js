const BOT_TOKEN = process.env.BOT_TOKEN;
const WEBAPP_URL = process.env.WEBAPP_URL || 'https://basilisk.test.crownville.online';
// EGGS-GAME: карманная мини-игра «Яйца Василиска» (статика на 46, /eggs/)
const EGGS_URL = process.env.EGGS_URL || 'https://basilisk.test.crownville.online/eggs/';
const EGGS_BUTTON = { text: '🥚 Яйца Василиска — мини-игра', web_app: { url: EGGS_URL } };
const SERVER_INTERNAL_URL = process.env.SERVER_INTERNAL_URL || 'http://localhost:3001';
const INTERNAL_SECRET = process.env.INTERNAL_SECRET || '';

if (!BOT_TOKEN) {
  console.error('BOT_TOKEN env var is required');
  process.exit(1);
}

let BOT_USERNAME = (process.env.BOT_USERNAME || '').replace(/^@/, '');

async function api(method, body = null) {
  const opts = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, opts);
  const data = await res.json();
  if (!data.ok) console.error('[tg-api] ' + method + ' failed:', data.description || JSON.stringify(data));
  return data;
}

// ── Admin task intake (owner 2026-08-08: Oleg sends Basilisk tasks to this bot) ──
// Same mechanism as the Crownville bot: owner + Oleg send text / voice (OGG→text
// via Whisper) / photo / forwards as TASKS. Each is appended to a JSONL inbox on a
// persistent volume, read by the Basilisk autopilot worker which does+deploys it,
// then streams progress/result back via the outbox.
const fs = require('fs');
const path = require('path');
const TASK_ADMIN_IDS = (process.env.TASK_ADMIN_IDS || '<ADMIN_TG_ID>,<ADMIN_TG_ID>,446223925')
  .split(',').map(function (s) { return Number(s.trim()); }).filter(Boolean);
const OWNER_ID = Number(process.env.OWNER_ID || <ADMIN_TG_ID>);
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const STT_MODEL = process.env.STT_MODEL || 'whisper-1';
const TASKS_DIR = process.env.TASKS_DIR || '/app/tasks';
try { fs.mkdirSync(TASKS_DIR, { recursive: true }); } catch (e) { /* ignore */ }
const TASKS_FILE = path.join(TASKS_DIR, 'admin-tasks.jsonl');
const OUTBOX_DIR = path.join(TASKS_DIR, 'outbox');
try { fs.mkdirSync(OUTBOX_DIR, { recursive: true }); } catch (e) { /* ignore */ }

// Download a Telegram file by file_id → Buffer.
async function tgDownload(fileId) {
  const gf = await api('getFile', { file_id: fileId });
  if (!gf.ok) throw new Error('getFile failed');
  const url = 'https://api.telegram.org/file/bot' + BOT_TOKEN + '/' + gf.result.file_path;
  const res = await fetch(url);
  return Buffer.from(await res.arrayBuffer());
}

// Download a Telegram file and save it into the tasks dir; return the filename.
async function saveTgFile(fileId, prefix, extension) {
  const buf = await tgDownload(fileId);
  const fn = prefix + '-' + Date.now() + '.' + (extension || 'bin');
  try { fs.writeFileSync(path.join(TASKS_DIR, fn), buf); } catch (e) { /* ignore */ }
  return fn;
}

// Transcribe audio/video media → text via OpenAI Whisper (if key set).
async function transcribeMedia(buf, mime, name) {
  if (!OPENAI_API_KEY) return null;
  const form = new FormData();
  form.append('file', new Blob([buf], { type: mime || 'audio/ogg' }), name || 'audio.ogg');
  form.append('model', STT_MODEL);
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + OPENAI_API_KEY }, body: form,
  });
  const j = await r.json().catch(function () { return {}; });
  if (!r.ok) throw new Error((j.error && j.error.message) || ('STT ' + r.status));
  return String(j.text || '').trim();
}

// Human-readable origin of a forwarded message ("пересылка"), if any.
function forwardInfo(msg) {
  const fo = msg.forward_origin;
  if (fo) {
    if (fo.type === 'user' && fo.sender_user) return 'от ' + ((fo.sender_user.first_name || '') + (fo.sender_user.username ? ' @' + fo.sender_user.username : '')).trim();
    if (fo.type === 'hidden_user') return 'от ' + (fo.sender_user_name || 'скрытого пользователя');
    if (fo.type === 'channel' && fo.chat) return 'из канала ' + (fo.chat.title || fo.chat.username || '');
    if (fo.type === 'chat' && fo.sender_chat) return 'из чата ' + (fo.sender_chat.title || '');
    return 'переслано';
  }
  if (msg.forward_from) return 'от ' + ((msg.forward_from.first_name || '') + (msg.forward_from.username ? ' @' + msg.forward_from.username : '')).trim();
  if (msg.forward_from_chat) return 'из ' + (msg.forward_from_chat.title || msg.forward_from_chat.username || 'чата');
  return null;
}

const AUDIO_KINDS = ['voice', 'audio', 'video_note', 'video'];

// Record an admin task: append to the JSONL inbox, confirm to sender, notify owner.
async function captureTask(msg, kind, text, mediaFile, fwd) {
  const from = msg.from || {};
  const name = (from.first_name || '') + (from.last_name ? ' ' + from.last_name : '');
  const rec = {
    ts: new Date().toISOString(),
    fromId: from.id, fromName: name.trim(), username: from.username || '',
    kind: kind, text: text || '', media: mediaFile || null,
    forwarded: fwd || null, status: 'new',
  };
  try { fs.appendFileSync(TASKS_FILE, JSON.stringify(rec) + '\n'); }
  catch (e) { console.error('[task] write failed:', e.message); }

  await api('sendMessage', { chat_id: msg.chat.id, text: '✅ Задача по Василискам принята, беру в работу. Отпишу по результату.' });

  if (from.id !== OWNER_ID) {
    const who = (name.trim() || String(from.id)) + (from.username ? ' (@' + from.username + ')' : '');
    await api('sendMessage', {
      chat_id: OWNER_ID,
      text: '📨 Василиски — новая задача от ' + who + (fwd ? ' (пересылка ' + fwd + ')' : '') + ':\n\n' + (text || '(' + kind + ')'),
      link_preview_options: { is_disabled: true },
    });
    try { await api('copyMessage', { chat_id: OWNER_ID, from_chat_id: msg.chat.id, message_id: msg.message_id }); } catch (e) { /* ignore */ }
  }
  console.log('[task] captured ' + kind + ' from ' + from.id + (fwd ? ' [fwd]' : '') + (text ? ': ' + text.slice(0, 80) : ''));
}

// Capture ANY message from an admin (owner + Oleg) as a task. Slash-commands pass
// through to the bot menu; non-admins/groups are ignored.
async function tryCaptureAdminTask(msg) {
  const uid = msg.from && msg.from.id;
  if (!uid || !TASK_ADMIN_IDS.includes(uid)) return false;
  if (!msg.chat || msg.chat.type !== 'private') return false;
  // BOT-STATUS 11.12.2026: «Чек статус» (/status, «чек статус», «статус») — мгновенный ответ из файлов, до очереди и без нейросети. Модуль лежит в папке задач (bot-status.cjs).
  try {
    const __BS = require(path.join(TASKS_DIR, 'bot-status.cjs'));
    if (__BS.isStatusCmd(msg.text || msg.caption || '')) {
      await api('sendMessage', { chat_id: msg.chat.id, text: __BS.statusText({ tasksDir: TASKS_DIR, admins: TASK_ADMIN_IDS }) });
      return true;
    }
  } catch (e) { console.error('[bot-status]', e.message); }
  if (msg.text && msg.text.startsWith('/')) return false;

  try {
    let text = String(msg.text || msg.caption || '').trim();
    const fwd = forwardInfo(msg);
    let kind = 'text';
    let mediaFile = null;
    let mime = 'audio/ogg';

    if (msg.voice)           { kind = 'voice';      mediaFile = await saveTgFile(msg.voice.file_id, 'voice', 'ogg'); mime = 'audio/ogg'; }
    else if (msg.audio)      { kind = 'audio';      mediaFile = await saveTgFile(msg.audio.file_id, 'audio', 'mp3'); mime = msg.audio.mime_type || 'audio/mpeg'; }
    else if (msg.video_note) { kind = 'video_note'; mediaFile = await saveTgFile(msg.video_note.file_id, 'circle', 'mp4'); mime = 'video/mp4'; }
    else if (msg.video)      { kind = 'video';      mediaFile = await saveTgFile(msg.video.file_id, 'video', 'mp4'); mime = msg.video.mime_type || 'video/mp4'; }
    else if (msg.photo)      { kind = 'photo';      mediaFile = await saveTgFile(msg.photo[msg.photo.length - 1].file_id, 'photo', 'jpg'); }
    else if (msg.document)   { kind = 'document';   mediaFile = await saveTgFile(msg.document.file_id, 'doc', (String(msg.document.file_name || '').split('.').pop() || 'bin')); }
    else if (!text)          { return false; }

    if (AUDIO_KINDS.includes(kind) && OPENAI_API_KEY && mediaFile) {
      await api('sendMessage', { chat_id: msg.chat.id, text: '🎧 Распознаю…' });
      try {
        const buf = fs.readFileSync(path.join(TASKS_DIR, mediaFile));
        const tr = await transcribeMedia(buf, mime, mediaFile);
        if (tr) text = (text ? text + '\n' : '') + tr;
      } catch (e) { console.error('[stt]', e.message); }
    }

    await captureTask(msg, kind, text, mediaFile, fwd);

    if (AUDIO_KINDS.includes(kind)) {
      const tail = text ? '📝 Расшифровка:\n' + text
        : (OPENAI_API_KEY ? '(не разобрал звук, файл сохранил)' : '(медиа сохранил; для авто-расшифровки нужен OPENAI_API_KEY)');
      await api('sendMessage', { chat_id: msg.chat.id, text: tail });
    }
    return true;
  } catch (e) {
    console.error('[task-intake]', e.message);
    try { await api('sendMessage', { chat_id: msg.chat.id, text: '⚠️ Не смог принять задачу: ' + e.message }); } catch (_) {}
    return true;
  }
}

// Convert the autopilot's CommonMark-ish markdown into the small HTML subset
// Telegram renders. Code spans are stashed first (their contents are left raw),
// then the rest is HTML-escaped. On parse failure the caller falls back to text.
function mdToTgHtml(src) {
  let text = String(src == null ? '' : src);
  const codes = [];
  const stash = function (html) { codes.push(html); return '\x00' + (codes.length - 1) + '\x00'; };
  const esc = function (s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
  text = text.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, function (_, code) { return stash('<pre>' + esc(code.replace(/\n$/, '')) + '</pre>'); });
  text = text.replace(/`([^`\n]+)`/g, function (_, code) { return stash('<code>' + esc(code) + '</code>'); });
  text = esc(text);
  text = text.replace(/^\s{0,3}#{1,6}\s+(.+)$/gm, '<b>$1</b>');
  text = text.replace(/\*\*([^\n]+?)\*\*/g, '<b>$1</b>');
  text = text.replace(/__([^\n]+?)__/g, '<b>$1</b>');
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
  text = text.replace(/\x00(\d+)\x00/g, function (_, i) { return codes[+i]; });
  return text;
}

// Outbox: the autopilot drops result files here; deliver them to the requester.
async function pumpOutbox() {
  let files;
  try { files = fs.readdirSync(OUTBOX_DIR).filter(function (f) { return f.endsWith('.json'); }); }
  catch (e) { return; }
  for (const f of files) {
    const fp = path.join(OUTBOX_DIR, f);
    try {
      const rec = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (rec && rec.chatId && rec.text) {
        const raw = String(rec.text).slice(0, 4000);
        const r = await api('sendMessage', { chat_id: rec.chatId, text: mdToTgHtml(raw), parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
        if (!r || !r.ok) await api('sendMessage', { chat_id: rec.chatId, text: raw, link_preview_options: { is_disabled: true } });
        console.log('[outbox] sent result to ' + rec.chatId);
      }
      fs.unlinkSync(fp);
    } catch (e) { console.error('[outbox]', f, e.message); try { fs.unlinkSync(fp); } catch (_) {} }
  }
}

// Tell the game server that `userId` was referred by the deep-link `param`.
async function recordPendingReferral(userId, param) {
  if (!INTERNAL_SECRET) return;
  try {
    await fetch(`${SERVER_INTERNAL_URL}/api/internal/referral/pending`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': INTERNAL_SECRET },
      body: JSON.stringify({ userId: String(userId), param }),
    });
  } catch (e) { console.error('[ref] pending failed:', e.message); }
}

function inviteLink(userId) {
  // ?start= (not ?startapp=) — startapp requires a Main Mini App configured in
  // BotFather, otherwise Telegram drops the param and the referral is lost.
  return BOT_USERNAME ? `https://t.me/${BOT_USERNAME}?start=ref_${userId}` : '';
}

// START-ART: арт «куда нажать» над кнопками приветствия (04.12). При сбое sendPhoto — обычный sendMessage.
const START_ART = {}; // lang -> file_id
const START_I18N = JSON.parse(require('fs').readFileSync(__dirname + '/art/start-i18n.json', 'utf8'));
async function sendStartArt(chatId, art, caption, reply_markup) {
  try {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', caption);
    form.append('show_caption_above_media', 'true');
    form.append('reply_markup', JSON.stringify(reply_markup));
    if (START_ART[art]) form.append('photo', START_ART[art]);
    else form.append('photo', new Blob([fs.readFileSync(path.join(__dirname, 'art', 'start-' + art + '.jpg'))], { type: 'image/jpeg' }), 'start.jpg');
    const res = await fetch('https://api.telegram.org/bot' + BOT_TOKEN + '/sendPhoto', { method: 'POST', body: form, signal: AbortSignal.timeout(20000) });
    const r = await res.json();
    if (r.ok) { START_ART[art] = r.result.photo[r.result.photo.length - 1].file_id; return r; }
    delete START_ART[art];
    console.error('[start-art]', r.description);
  } catch (e) { console.error('[start-art]', e.message); }
  return api('sendMessage', { chat_id: chatId, text: caption, link_preview_options: { is_disabled: true }, reply_markup });
}

let offset = 0;

// Telegram Stars: approve every pre-checkout (the invoice was created by our
// own server, so it's always valid), then fulfill on successful_payment.
async function answerPreCheckout(q) {
  await api('answerPreCheckoutQuery', { pre_checkout_query_id: q.id, ok: true });
}

async function fulfillStarsPayment(msg) {
  const sp = msg.successful_payment;
  if (!INTERNAL_SECRET) { console.error('[stars] no INTERNAL_SECRET — cannot fulfill'); return; }
  try {
    const res = await fetch(`${SERVER_INTERNAL_URL}/api/internal/stars/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': INTERNAL_SECRET },
      body: JSON.stringify({
        userId: String(msg.from.id),
        payload: sp.invoice_payload,
        chargeId: sp.telegram_payment_charge_id,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.ok) {
      await api('sendMessage', { chat_id: msg.chat.id, text: '✅ Оплата получена — авто-мердж активирован! Открой игру.' });
    } else {
      console.error('[stars] fulfill failed:', JSON.stringify(data));
      await api('sendMessage', { chat_id: msg.chat.id, text: '⚠️ Оплата прошла, но активация не удалась. Напиши в поддержку — мы всё начислим.' });
    }
  } catch (e) { console.error('[stars] fulfill error:', e.message); }
}

// Report a comment seen in a channel's linked discussion group to the server, so
// auto-verified COMMENT ads can confirm the doer (Oleg 2026-08-23). The bot only
// sees these once it's admin of the discussion group (admins bypass privacy mode).
async function reportComment(msg) {
  if (!INTERNAL_SECRET) return;
  const chat = msg.chat;
  if (!chat || (chat.type !== 'group' && chat.type !== 'supergroup')) return;
  if (msg.is_automatic_forward) return;                 // the auto-forwarded channel post itself, not a comment
  if (!msg.from || msg.from.is_bot) return;
  if (!msg.reply_to_message && !msg.message_thread_id) return; // comments are threaded replies
  // First-level comments reply to the auto-forwarded channel post → derive the post id.
  const rt = msg.reply_to_message;
  let postId = null;
  if (rt && rt.forward_from_message_id &&
      (rt.is_automatic_forward || (rt.forward_from_chat && rt.forward_from_chat.type === 'channel'))) {
    postId = rt.forward_from_message_id;
  }
  try {
    await fetch(`${SERVER_INTERNAL_URL}/api/internal/comment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': INTERNAL_SECRET },
      body: JSON.stringify({ chatId: chat.id, userId: msg.from.id, postId }),
    });
  } catch (e) { /* best-effort */ }
}

async function handleUpdate(update) {
  if (update.pre_checkout_query) return answerPreCheckout(update.pre_checkout_query);

  const msg = update.message;
  if (!msg) return;
  if (msg.successful_payment) return fulfillStarsPayment(msg);
  await reportComment(msg).catch(function () {}); // discussion-group comments → server
  if (await tryCaptureAdminTask(msg)) return; // owner/Oleg messages → Basilisk task inbox
  if (!msg.text) return;
  const chatId = msg.chat.id;
  const text = msg.text.trim();
  console.log('[' + new Date().toISOString() + '] user=' + msg.from.id + ' text="' + text + '"');

  if (text === '/start' || text.startsWith('/start ')) {
    // Capture referral deep-link: /start ref_<id> (or a bare id).
    const param = text.startsWith('/start ') ? text.slice(7).trim() : '';
    if (param && /\d{4,}/.test(param)) await recordPendingReferral(msg.from.id, param);
    // START-ART: 14 языков (art/start-i18n.json); be/kk и без языка — ru, прочие — en
    const lc = String(msg.from.language_code || '').slice(0, 2).toLowerCase();
    const art = !lc || lc === 'be' || lc === 'kk' ? 'ru' : (Object.hasOwn(START_I18N, lc) ? lc : 'en');
    const T = START_I18N[art];
    // картинок две: ru (ru/uk/be/kk) и en
    await sendStartArt(chatId, art === 'ru' || art === 'uk' ? 'ru' : 'en', T.caption, { inline_keyboard: [
      [{ text: T.play, web_app: { url: WEBAPP_URL } }],
      [{ ...EGGS_BUTTON, text: T.eggs }],
    ] });
  } else if (text === '/eggs' || text.startsWith('/eggs@')) { // EGGS-GAME
    await api('sendMessage', {
      chat_id: chatId,
      text: '🥚 Яйца Василиска — карманная мини-игра.\n\n' +
        'Четыре василиска несут драконьи яйца, страж ловит их корзиной. ' +
        'Разбилось, пока сова не смотрит, — целый штраф, смотрит — половина. Три штрафа — конец игры.\n\n' +
        'Жми кнопку ниже.',
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[EGGS_BUTTON]] },
    });
  } else if (text === '/invite') {
    const link = inviteLink(msg.from.id);
    await api('sendMessage', {
      chat_id: chatId,
      text: link
        ? '🤝 Твоя реферальная ссылка:\n' + link + '\n\nЗа каждого друга ты получаешь 5% от его трат в TON внутри события.'
        : 'Реферальные ссылки временно недоступны.',
      link_preview_options: { is_disabled: true },
    });
  } else if (text === '/help') {
    await api('sendMessage', {
      chat_id: chatId,
      text: '🐉 Василиски — конечное событие Crownville.\n\nЖми /start или кнопку «Играть».\n\n' +
        '• Покупай/майни яйца\n• Крафти василисков (2→1)\n• Слияние 2→1 растит тир — Legend редок\n• Продавай яйца за TON или выводи',
      link_preview_options: { is_disabled: true },
    });
  } else if (text === '/myid') {
    await api('sendMessage', { chat_id: chatId, text: 'Ваш Telegram ID: ' + msg.from.id });
  }
}

async function registerCommands() {
  await api('setMyCommands', {
    commands: [
      { command: 'start', description: '🐉 Открыть событие' },
      { command: 'eggs', description: '🥚 Мини-игра «Яйца Василиска»' }, // EGGS-GAME
      { command: 'invite', description: '🤝 Пригласить друга (5% бонус)' },
      { command: 'help', description: '❓ Как играть' },
      { command: 'myid', description: '🆔 Мой Telegram ID' },
    ],
  });
  console.log('[bot] commands registered');
}

async function poll() {
  console.log('Basilisk bot started. WebApp: ' + WEBAPP_URL);
  if (!BOT_USERNAME) {
    const me = await api('getMe');
    if (me.ok) { BOT_USERNAME = me.result.username; console.log('[bot] username @' + BOT_USERNAME); }
  }
  await registerCommands();
  console.log('[bot] task intake: admins=[' + TASK_ADMIN_IDS.join(',') + '], voice=' + (OPENAI_API_KEY ? 'on' : 'off') + ', outbox on');
  setInterval(function () { pumpOutbox().catch(function () {}); }, 8000);
  while (true) {
    try {
      const data = await api('getUpdates', { offset, timeout: 30 });
      if (data.ok && data.result.length) {
        offset = data.result[data.result.length - 1].update_id + 1;
        await Promise.all(data.result.map(u => handleUpdate(u).catch(e => console.error('handle:', e.message))));
      }
    } catch (err) {
      console.error('Poll error:', err.message);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

poll();
