'use strict';
const { sb, staffFromRequest, tgCall } = require('./_lib');
const MenuOrder = require('../menu-order.js');

// Сводка по блюдам за день: сколько порций каждого блюда заказали (без отменённых и не переданных заказов).
// Рассылается подтверждённым получателям. Запуск: каждый день в 21:00 по Алматы (по расписанию в базе, ключ report_key)
// или кнопкой «Отправить сводку» в админке (за выбранную дату).
const DAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const num = (n) => String(Math.round(Number(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const almatyToday = () => new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10);

// Собирает текст сводки (список сообщений не длиннее лимита Telegram)
function buildReport(date, orders, cats) {
  const [y, m, d] = date.split('-').map(Number), wd = DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const agg = new Map();           // item_id|name → { name, qty, cat, sort }
  let portions = 0, sum = 0;
  for (const o of orders) {
    sum += Number(o.total) || 0;
    for (const i of o.order_items || []) {
      const key = i.item_id || i.name, mi = i.menu_items || {};
      if (!agg.has(key)) agg.set(key, { name: i.name, qty: 0, cat: mi.category_id, sort: Number(mi.sort) || 0 });
      agg.get(key).qty += Number(i.qty) || 0; portions += Number(i.qty) || 0;
    }
  }
  const catIdx = new Map(cats.map((c, k) => [c.id, k]));
  const groups = new Map();
  for (const it of agg.values()) { const k = catIdx.has(it.cat) ? it.cat : 'none'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(it); }
  const keys = [...groups.keys()].sort((a, b) => (a === 'none' ? 1e9 : catIdx.get(a)) - (b === 'none' ? 1e9 : catIdx.get(b)));
  const blocks = keys.map((k) => {
    const cat = k === 'none' ? { name: 'Прочее' } : cats[catIdx.get(k)];
    const items = groups.get(k).sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
    const ordered = k === 'none' ? items : MenuOrder.sortItems(cat.name, items);
    const total = ordered.reduce((a, x) => a + x.qty, 0);
    return cat.name.toUpperCase() + ' · ' + total + '\n' + ordered.map((x) => '• ' + x.name + ' — ' + x.qty).join('\n');
  });
  const head = '📊 Сводка по блюдам · ' + d + ' ' + MONTHS[m - 1] + ' (' + wd + ')\nЗаказов: ' + orders.length + ' · порций: ' + portions + ' · на сумму ' + num(sum) + ' тг';
  const messages = []; let cur = head;
  for (const b of blocks) { if ((cur + '\n\n' + b).length > 3500) { messages.push(cur); cur = b; } else cur += '\n\n' + b; }
  messages.push(cur);
  return { messages, orders: orders.length, portions, sum, dishes: agg.size };
}

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST' && req.method !== 'GET') return res.status(405).json({ ok: false });
    // доступ: ключ из базы (для расписания) или вход в админку
    let manual = false;
    const key = req.headers['x-report-key'];
    if (key) {
      const row = ((await sb('app_config?select=value&key=eq.report_key')) || [])[0];
      if (!row || row.value !== key) return res.status(401).json({ ok: false, error: 'unauthorized' });
    } else {
      if (!(await staffFromRequest(req))) return res.status(401).json({ ok: false, error: 'unauthorized' });
      manual = true;
    }
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? body.date : almatyToday();
    const from = new Date(date + 'T00:00:00+05:00').toISOString(), to = new Date(new Date(date + 'T00:00:00+05:00').getTime() + 864e5).toISOString();
    const orders = (await sb('orders?select=id,total,status,order_items(item_id,name,qty,menu_items(category_id,sort))&legacy_id=is.null&status=not.in.(cancelled,failed)&created_at=gte.' + encodeURIComponent(from) + '&created_at=lt.' + encodeURIComponent(to) + '&order=id.asc&limit=2000')) || [];
    const cats = (await sb('categories?select=id,name,sort&order=sort.asc,id.asc')) || [];
    const rep = buildReport(date, orders, cats);
    if (!orders.length && !manual) return res.status(200).json({ ok: true, skipped: 'no_orders', date });
    const text = orders.length ? rep.messages : ['📊 Сводка по блюдам · ' + date + '\nЗаказов за этот день нет.'];
    const rcpts = ((await sb('report_recipients?select=chat_id,name&status=eq.active')) || []);
    let sent = 0, failed = 0;
    for (const r of rcpts) {
      try { for (const t of text) await tgCall('sendMessage', { chat_id: r.chat_id, text: t, disable_web_page_preview: true }); sent++; } catch (e) { failed++; }
    }
    return res.status(200).json({ ok: true, date, orders: rep.orders, portions: rep.portions, dishes: rep.dishes, recipients: rcpts.length, sent, failed, preview: manual ? text[0] : undefined });
  } catch (e) { return res.status(200).json({ ok: false, error: e.message }); }
};
module.exports.buildReport = buildReport;
