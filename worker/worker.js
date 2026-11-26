// Cloudflare Worker: приймає замовлення з сайту і пересилає їх у Telegram.
// Токен бота і chat_id зберігаються в налаштуваннях воркера (Variables and Secrets),
// а не на сайті, тому їх ніхто не побачить у коді сторінки.
//
// Потрібні змінні:
//   BOT_TOKEN       — секрет, токен від @BotFather
//   CHAT_ID         — id групи/чату, куди слати замовлення (для групи починається з -100…)
//   ALLOWED_ORIGIN  — адреса сайту, напр. https://username.github.io (необовʼязково, але бажано)

export default {
  async fetch(request, env) {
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

    let data;
    try { data = await request.json(); } catch { return reply({ ok: false, error: 'json' }, 400); }

    const text = String(data.text || '').trim().slice(0, 3500);
    const phoneDigits = String(data.phone || '').replace(/\D/g, '');
    if (!text || phoneDigits.length < 10) return reply({ ok: false, error: 'invalid' }, 400);

    const tg = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.CHAT_ID, text }),
    });

    if (tg.ok) return reply({ ok: true });
    // Текст помилки Telegram (без токена) — щоб було видно, що саме не так.
    const err = await tg.json().catch(() => ({}));
    return reply({ ok: false, error: 'telegram', code: tg.status, description: err.description || '' }, 502);
  },
};
