// Cloudflare Worker для Shawarma House.
//
//   POST /        — сайт надсилає замовлення → зберігаємо в D1 → повідомлення в Telegram з кнопками статусу
//   POST /tg      — вебхук Telegram: команда /menu і натискання кнопок
//   POST /setup   — один раз підключає вебхук і команду /menu (заголовок X-Setup-Key = WEBHOOK_SECRET)
//
// Секрети (Settings → Variables and Secrets або `wrangler secret put`):
//   BOT_TOKEN       — токен від @BotFather
//   CHAT_ID         — чат/група персоналу; тільки там бот відповідає і показує замовлення
//   WEBHOOK_SECRET  — довільний довгий рядок, яким Telegram підписує запити
// Змінні: ALLOWED_ORIGIN — адреса сайту. Біндинг D1: DB (таблиця з schema.sql).

const TZ = 'Europe/Kyiv';
const PAGE = 8;
const ST = {
  new:       { e: '🆕', t: 'Нове' },
  accepted:  { e: '👨‍🍳', t: 'Готується' },
  done:      { e: '✅', t: 'Видано' },
  cancelled: { e: '❌', t: 'Скасовано' },
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/tg' && request.method === 'POST') return await webhook(request, env);
      if (url.pathname === '/setup' && request.method === 'POST') return await setup(request, env, url);
      if (url.pathname === '/') return await siteOrder(request, env);
      return new Response('Not found', { status: 404 });
    } catch (e) {
      console.error(e);
      return new Response(JSON.stringify({ ok: false, error: 'server' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
  },
};

/* ---------- утиліти ---------- */
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const str = (v, n) => String(v ?? '').trim().slice(0, n);
const btn = (text, data) => ({ text, callback_data: data });
const dayOf = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(ms));
const fmt = (ms, withDate) =>
  new Intl.DateTimeFormat('uk-UA', {
    timeZone: TZ, hour: '2-digit', minute: '2-digit',
    ...(withDate ? { day: '2-digit', month: '2-digit' } : {}),
  }).format(new Date(ms));

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => ({ ok: false }));
}

/* ---------- замовлення з сайту ---------- */
async function siteOrder(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = env.ALLOWED_ORIGIN || '*';
  const cors = {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
  const reply = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

  if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (request.method !== 'POST') return reply({ ok: false, error: 'method' }, 405);
  if (allowed !== '*' && origin !== allowed) return reply({ ok: false, error: 'origin' }, 403);

  let d;
  try { d = await request.json(); } catch { return reply({ ok: false, error: 'json' }, 400); }

  const items = (Array.isArray(d.items) ? d.items : []).slice(0, 50).map((i) => ({
    n: str(i?.n, 80),
    sub: str(i?.sub, 200),
    q: Math.max(1, Math.min(99, parseInt(i?.q) || 1)),
    sum: Math.max(0, Math.min(100000, parseInt(i?.sum) || 0)),
  })).filter((i) => i.n);
  const o = {
    name: str(d.name, 60),
    phone: str(d.phone, 30),
    mode: d.mode === 'delivery' ? 'delivery' : 'pickup',
    address: str(d.address, 200),
    pay: d.pay === 'card' ? 'card' : 'cash',
    change_from: d.pay === 'card' ? '' : str(d.change, 10),
    comment: str(d.comment, 300),
    items,
    total: items.reduce((a, i) => a + i.sum, 0),
    status: 'new',
    created_at: Date.now(),
  };
  if (!items.length || o.name.length < 2 || o.phone.replace(/\D/g, '').length < 10 || (o.mode === 'delivery' && o.address.length < 3)) {
    return reply({ ok: false, error: 'invalid' }, 400);
  }

  const row = await env.DB.prepare(
    `INSERT INTO orders (created_at, day, status, name, phone, mode, address, pay, change_from, comment, items, total)
     VALUES (?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).bind(o.created_at, dayOf(o.created_at), o.name, o.phone, o.mode, o.address, o.pay, o.change_from, o.comment, JSON.stringify(items), o.total).first();
  o.id = row.id;
  o.items = JSON.stringify(items);

  const sent = await tg(env, 'sendMessage', {
    chat_id: env.CHAT_ID, text: orderText(o), parse_mode: 'HTML', reply_markup: orderKb(o),
  });
  if (!sent.ok) {
    // Не залишаємо «загублене» замовлення: клієнт побачить помилку й надішле ще раз.
    await env.DB.prepare('DELETE FROM orders WHERE id = ?').bind(o.id).run();
    return reply({ ok: false, error: 'telegram', description: sent.description || '' }, 502);
  }
  await env.DB.prepare('UPDATE orders SET chat_id = ?, message_id = ? WHERE id = ?')
    .bind(String(sent.result.chat.id), sent.result.message_id, o.id).run();
  return reply({ ok: true, id: o.id });
}

/* ---------- як виглядає замовлення в Telegram ---------- */
function orderText(o) {
  const st = ST[o.status] || ST.new;
  const items = JSON.parse(o.items || '[]');
  let t = `${st.e} <b>Замовлення №${o.id}</b> · ${fmt(o.created_at, true)}\n\n`;
  t += items.map((i) => `• ${esc(i.n)}${i.sub ? ` <i>(${esc(i.sub)})</i>` : ''} ×${i.q} — ${i.sum} ₴`).join('\n');
  t += `\n\n💰 <b>Разом: ${o.total} ₴</b>\n`;
  t += o.pay === 'card' ? '💳 Оплата: термінал' : `💵 Оплата: готівка${o.change_from ? ` (решта з ${esc(o.change_from)} ₴)` : ''}`;
  t += '\n' + (o.mode === 'delivery' ? `🚗 Доставка: ${esc(o.address)}` : '🏃 Самовивіз');
  t += `\n👤 ${esc(o.name)}\n📞 ${esc(o.phone)}`;
  if (o.comment) t += `\n💬 ${esc(o.comment)}`;
  t += `\n\nСтатус: <b>${st.e} ${st.t}</b>`;
  if (o.updated_by) t += ` · ${esc(o.updated_by)}, ${fmt(o.updated_at)}`;
  return t;
}

// back — куди повертатись (callback), якщо картку відкрито з меню
function orderKb(o, back) {
  const id = o.id, b = back ? ':' + back.replace(':', '') : '';
  const rows = [];
  if (o.status === 'new') rows.push([btn('👨‍🍳 Прийняти', `s:${id}:accepted${b}`), btn('❌ Скасувати', `s:${id}:cancelled${b}`)]);
  else if (o.status === 'accepted') rows.push([btn('✅ Видано', `s:${id}:done${b}`), btn('❌ Скасувати', `s:${id}:cancelled${b}`)]);
  else rows.push([btn('↩️ Повернути в роботу', `s:${id}:accepted${b}`)]);
  if (back) rows.push([btn('⬅️ Назад', back)]);
  return { inline_keyboard: rows };
}
// 'act' → 'act', 'h16' → 'h:16'
const backCb = (k) => (!k ? null : k === 'act' ? 'act' : k.startsWith('h') ? `h:${parseInt(k.slice(1)) || 0}` : null);

/* ---------- екрани меню ---------- */
const line = (o, withDate) =>
  `${(ST[o.status] || ST.new).e} <b>№${o.id}</b> · ${fmt(o.created_at, withDate)} · ${o.total} ₴ · ${esc(o.name)}`;
const orderButtons = (list, back) => {
  const rows = [];
  for (let i = 0; i < list.length; i += 4) rows.push(list.slice(i, i + 4).map((o) => btn(`№${o.id}`, `o:${o.id}:${back}`)));
  return rows;
};

async function menuView(env) {
  const a = await env.DB.prepare(`SELECT COUNT(*) AS c FROM orders WHERE status IN ('new','accepted')`).first();
  return {
    text: '🍽 <b>Shawarma House</b> · панель замовлень\n\nОберіть розділ:',
    kb: { inline_keyboard: [
      [btn(`🔥 Активні замовлення (${a.c})`, 'act')],
      [btn('📜 Історія замовлень', 'h:0'), btn('📊 Сьогодні', 'today')],
    ] },
  };
}

async function activeView(env) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM orders WHERE status IN ('new','accepted') ORDER BY id DESC LIMIT 20`
  ).all();
  const text = '🔥 <b>Активні замовлення</b>\n\n' +
    (results.length ? results.map((o) => line(o)).join('\n') + '\n\nНатисніть номер, щоб відкрити замовлення.' : 'Активних замовлень немає 👌');
  return { text, kb: { inline_keyboard: [...orderButtons(results, 'act'), [btn('🔄 Оновити', 'act'), btn('⬅️ Меню', 'menu')]] } };
}

async function historyView(env, off) {
  off = Math.max(0, off);
  const { results } = await env.DB.prepare(`SELECT * FROM orders ORDER BY id DESC LIMIT ? OFFSET ?`).bind(PAGE + 1, off).all();
  const more = results.length > PAGE;
  const list = results.slice(0, PAGE);
  const page = Math.floor(off / PAGE) + 1;
  const text = `📜 <b>Історія замовлень</b> · сторінка ${page}\n\n` +
    (list.length ? list.map((o) => line(o, true)).join('\n') : 'Замовлень ще немає');
  const nav = [];
  if (off > 0) nav.push(btn('◀️ Новіші', `h:${off - PAGE}`));
  if (more) nav.push(btn('Старіші ▶️', `h:${off + PAGE}`));
  return { text, kb: { inline_keyboard: [...orderButtons(list, 'h' + off), ...(nav.length ? [nav] : []), [btn('⬅️ Меню', 'menu')]] } };
}

async function todayView(env) {
  const day = dayOf(Date.now());
  const { results } = await env.DB.prepare(`SELECT status, total, items FROM orders WHERE day = ?`).bind(day).all();
  const ok = results.filter((o) => o.status !== 'cancelled');
  const sum = ok.reduce((a, o) => a + o.total, 0);
  const by = {};
  results.forEach((o) => (by[o.status] = (by[o.status] || 0) + 1));
  const top = {};
  ok.forEach((o) => JSON.parse(o.items).forEach((i) => (top[i.n] = (top[i.n] || 0) + i.q)));
  const topList = Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 3);
  const [y, m, dd] = day.split('-');
  let text = `📊 <b>Сьогодні, ${dd}.${m}.${y}</b>\n\n`;
  text += `Замовлень: <b>${ok.length}</b>\nВиручка: <b>${sum} ₴</b>\n`;
  if (ok.length) text += `Середній чек: <b>${Math.round(sum / ok.length)} ₴</b>\n`;
  text += '\n' + Object.keys(ST).map((k) => `${ST[k].e} ${ST[k].t}: ${by[k] || 0}`).join('\n');
  if (topList.length) text += '\n\n🏆 <b>Топ сьогодні</b>\n' + topList.map(([n, q], i) => `${i + 1}. ${esc(n)} — ${q} шт`).join('\n');
  return { text, kb: { inline_keyboard: [[btn('🔄 Оновити', 'today'), btn('⬅️ Меню', 'menu')]] } };
}

const getOrder = (env, id) => env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first();

/* ---------- вебхук Telegram ---------- */
async function webhook(request, env) {
  if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
    return new Response('forbidden', { status: 403 });
  }
  const u = await request.json().catch(() => ({}));
  const staff = String(env.CHAT_ID);

  if (u.message) {
    const m = u.message;
    const cmd = (m.text || '').split(/[\s@]/)[0];
    if (String(m.chat.id) !== staff) {
      if (m.chat.type === 'private') await tg(env, 'sendMessage', { chat_id: m.chat.id, text: '⛔ Цей бот лише для персоналу Shawarma House.' });
    } else if (cmd === '/menu' || cmd === '/start') {
      const v = await menuView(env);
      await tg(env, 'sendMessage', { chat_id: m.chat.id, text: v.text, parse_mode: 'HTML', reply_markup: v.kb });
    }
  }

  if (u.callback_query) {
    const q = u.callback_query;
    const msg = q.message;
    if (!msg || String(msg.chat.id) !== staff) {
      await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: '⛔ Немає доступу' });
      return new Response('ok');
    }
    const [k, a, b, c] = String(q.data || '').split(':');
    let v = null, note = '';

    if (k === 'menu') v = await menuView(env);
    else if (k === 'act') v = await activeView(env);
    else if (k === 'h') v = await historyView(env, parseInt(a) || 0);
    else if (k === 'today') v = await todayView(env);
    else if (k === 'o') {
      const o = await getOrder(env, parseInt(a));
      v = o ? { text: orderText(o), kb: orderKb(o, backCb(b)) } : { text: 'Замовлення не знайдено', kb: { inline_keyboard: [[btn('⬅️ Меню', 'menu')]] } };
    } else if (k === 's' && ST[b]) {
      const id = parseInt(a);
      const by = [q.from.first_name, q.from.last_name].filter(Boolean).join(' ').slice(0, 40);
      await env.DB.prepare('UPDATE orders SET status = ?, updated_by = ?, updated_at = ? WHERE id = ?').bind(b, by, Date.now(), id).run();
      const o = await getOrder(env, id);
      if (o) {
        v = { text: orderText(o), kb: orderKb(o, backCb(c)) };
        note = `${ST[b].e} №${id}: ${ST[b].t}`;
        // Якщо статус змінили з меню — оновлюємо й початкове повідомлення про замовлення.
        if (o.message_id && o.message_id !== msg.message_id) {
          await tg(env, 'editMessageText', { chat_id: o.chat_id, message_id: o.message_id, text: orderText(o), parse_mode: 'HTML', reply_markup: orderKb(o) });
        }
      }
    }

    if (v) await tg(env, 'editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text: v.text, parse_mode: 'HTML', reply_markup: v.kb });
    await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: note });
  }
  return new Response('ok');
}

/* ---------- одноразове налаштування бота ---------- */
async function setup(request, env, url) {
  if (!env.WEBHOOK_SECRET || request.headers.get('X-Setup-Key') !== env.WEBHOOK_SECRET) {
    return new Response('forbidden', { status: 403 });
  }
  const hook = await tg(env, 'setWebhook', {
    url: `${url.origin}/tg`,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
  });
  const cmds = await tg(env, 'setMyCommands', { commands: [{ command: 'menu', description: 'Меню: замовлення та історія' }] });
  return new Response(JSON.stringify({ webhook: hook.ok, commands: cmds.ok, error: hook.description || cmds.description || '' }), {
    headers: { 'Content-Type': 'application/json' },
  });
}
