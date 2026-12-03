'use strict';
const { sb, tgCall, telegram, webhookSecret, decideRequest } = require('./_lib');

// Подписка на ежедневную сводку по блюдам: человек пишет боту /start, менеджер подтверждает кнопкой в чате или в админке.
async function handleMessage(msg) {
  const text = String(msg.text || '').trim().toLowerCase(), chat = msg.chat.id;
  const name = [msg.from && msg.from.first_name, msg.from && msg.from.last_name].filter(Boolean).join(' ') || 'без имени';
  const username = (msg.from && msg.from.username) || null;
  const say = (t) => tgCall('sendMessage', { chat_id: chat, text: t }).catch(() => {});
  const cur = ((await sb('report_recipients?select=id,status&chat_id=eq.' + chat)) || [])[0];
  if (/^\/stop/.test(text)) {
    if (cur && cur.status !== 'off') await sb('report_recipients?id=eq.' + cur.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'off' }) });
    return say('Сводка отключена. Чтобы включить снова, отправьте /start.');
  }
  if (!/^\/start/.test(text)) return say('Этот бот присылает ежедневную сводку по блюдам. Чтобы подключиться, отправьте /start. Отключиться: /stop.');
  if (cur && cur.status === 'active') return say('Вы уже подключены: сводка по блюдам приходит каждый день в 21:00. Отключить: /stop.');
  let id = cur && cur.id;
  if (cur) await sb('report_recipients?id=eq.' + cur.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'pending', name, username }) });
  else id = (await sb('report_recipients', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ chat_id: chat, name, username, status: 'pending' }) }))[0].id;
  await say('Спасибо! Запрос на получение ежедневной сводки отправлен менеджеру. Как только его подтвердят, сводка начнёт приходить сюда.');
  await telegram(['📊 Запрос на ежедневную сводку по блюдам', 'Кто: ' + name + (username ? ' (@' + username + ')' : ''), 'Подтвердить, чтобы этому человеку приходила сводка в 21:00?'].join('\n'),
    { reply_markup: { inline_keyboard: [[{ text: '✅ Разрешить', callback_data: 'rp:ok:' + id }, { text: '❌ Не разрешать', callback_data: 'rp:no:' + id }]] } });
}

// Приём нажатий кнопок в Telegram (webhook). Работает только для отдельного бота нового сайта.
module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') return res.status(405).end();
    if (req.headers['x-telegram-bot-api-secret-token'] !== webhookSecret()) return res.status(401).end();
    const u = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    if (u.message && u.message.chat && u.message.chat.type === 'private' && u.message.text) { await handleMessage(u.message); return res.status(200).json({ ok: true }); }
    const cb = u.callback_query;
    if (!cb || !cb.message) return res.status(200).json({ ok: true });

    // кнопки принимаются только из настроенного чата (и, если задан список, только от указанных людей)
    const allowedChat = String(process.env.TELEGRAM_CHAT_ID || '');
    const approvers = (process.env.TELEGRAM_APPROVER_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (String(cb.message.chat.id) !== allowedChat || (approvers.length && !approvers.includes(String(cb.from.id)))) {
      await tgCall('answerCallbackQuery', { callback_query_id: cb.id, text: 'Нет прав', show_alert: true });
      return res.status(200).json({ ok: true });
    }
    const rp = /^rp:(ok|no):(\d+)$/.exec(cb.data || '');
    if (rp) {
      const row = ((await sb('report_recipients?select=id,chat_id,name,status&id=eq.' + rp[2])) || [])[0];
      if (!row) { await tgCall('answerCallbackQuery', { callback_query_id: cb.id, text: 'Запрос не найден' }); return res.status(200).json({ ok: true }); }
      const on = rp[1] === 'ok';
      await sb('report_recipients?id=eq.' + row.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: on ? 'active' : 'off', approved_at: on ? new Date().toISOString() : null }) });
      await tgCall('answerCallbackQuery', { callback_query_id: cb.id, text: on ? 'Разрешено' : 'Отклонено' });
      await tgCall('editMessageText', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, text: (cb.message.text || '') + '\n\n' + (on ? '✅ Разрешено' : '❌ Не разрешено') }).catch(() => {});
      await tgCall('sendMessage', { chat_id: row.chat_id, text: on ? '✅ Готово! Сводка по блюдам будет приходить сюда каждый день в 21:00. Отключить: /stop.' : 'Запрос на сводку не подтверждён.' }).catch(() => {});
      return res.status(200).json({ ok: true });
    }
    const m = /^(ap|rj):(\d+)$/.exec(cb.data || '');
    if (!m) return res.status(200).json({ ok: true });

    const who = [cb.from.first_name, cb.from.username ? '@' + cb.from.username : ''].filter(Boolean).join(' ');
    let out;
    try { out = await decideRequest(m[2], m[1] === 'ap' ? 'approve' : 'reject'); }
    catch (e) { await tgCall('answerCallbackQuery', { callback_query_id: cb.id, text: 'Ошибка: ' + e.message, show_alert: true }); return res.status(200).json({ ok: false }); }

    if (out.status === 'already' || out.status === 'missing') {
      await tgCall('answerCallbackQuery', { callback_query_id: cb.id, text: out.status === 'already' ? 'Заявка уже обработана' : 'Заявка не найдена' });
      await tgCall('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      return res.status(200).json({ ok: true });
    }
    const ok = out.status === 'approved';
    await tgCall('answerCallbackQuery', { callback_query_id: cb.id, text: ok ? 'Одобрено' : 'Отклонено' });
    await tgCall('editMessageText', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, text: (cb.message.text || '') + '\n\n' + (ok ? '✅ Одобрено' : '❌ Отклонено') + (who ? ' · ' + who : ''), reply_markup: { inline_keyboard: [] } });
    if (ok) await tgCall('sendMessage', { chat_id: cb.message.chat.id, text: 'Личная ссылка для входа клиента «' + out.request.name + '» (отправьте ему в WhatsApp):\n' + out.link, disable_web_page_preview: true });
    return res.status(200).json({ ok: true });
  } catch (e) { return res.status(200).json({ ok: false, error: e.message }); }
};
