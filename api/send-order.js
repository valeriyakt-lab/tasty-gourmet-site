'use strict';
const crypto = require('crypto');
const MenuOrder = require('../menu-order.js');
const { sb, staffFromRequest, telegram, iiko: iikoRaw, iikoIds, iikoConfigured, parseAddress, sleep, normPhone, notifyClient } = require('./_lib');

// Блюда в заказе для кассы идут в порядке меню: сначала категории (как на сайте), внутри категории порядок блюд меню.
async function inMenuOrder(lines) {
  const cats = (await sb('categories?select=id,name,sort&order=sort.asc,id.asc').catch(() => null)) || [];
  const byCat = new Map(cats.map((c, k) => [c.id, { c, k }]));
  const groups = new Map();
  for (const l of lines) {
    const id = l.menu_items ? l.menu_items.category_id : null, key = byCat.has(id) ? id : 'none';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(l);
  }
  const out = [];
  [...groups.keys()].sort((a, b) => (a === 'none' ? 1e9 : byCat.get(a).k) - (b === 'none' ? 1e9 : byCat.get(b).k)).forEach((key) => {
    const g = groups.get(key).slice().sort((x, y) => (Number(x.menu_items.sort) || 0) - (Number(y.menu_items.sort) || 0) || x.id - y.id);
    out.push(...(key === 'none' ? g : MenuOrder.sortItems(byCat.get(key).c.name, g)));
  });
  return out;
}

// Передача заказа на кассу iiko.
// Вызывает сайт (после оформления заказа клиентом) или администратор (кнопка «Отправить в iiko»).
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method' });
  let order = null;
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const admin = await staffFromRequest(req);
    const sel = '*,clients(name,phone,access_token),order_items(id,name,qty,price,menu_items(iiko_id,price,sort,category_id))';
    if (admin) {
      const q = body.order_id ? 'id=eq.' + encodeURIComponent(body.order_id) : 'number=eq.' + encodeURIComponent(body.number || '');
      order = ((await sb('orders?select=' + sel + '&' + q)) || [])[0];
    } else if (body.token && body.number) {
      const c = ((await sb('clients?select=id&status=eq.active&access_token=eq.' + encodeURIComponent(body.token))) || [])[0];
      if (!c) return res.status(403).json({ ok: false, error: 'unauthorized' });
      order = ((await sb('orders?select=' + sel + '&client_id=eq.' + c.id + '&number=eq.' + encodeURIComponent(body.number))) || [])[0];
    } else return res.status(401).json({ ok: false, error: 'unauthorized' });
    if (!order) return res.status(404).json({ ok: false, error: 'Заказ не найден' });
    if (order.iiko_order_id) return res.status(200).json({ ok: true, already: true, iiko_order_id: order.iiko_order_id });
    if (['cancelled'].includes(order.status)) return res.status(409).json({ ok: false, error: 'Заказ отменён' });

    if (!iikoConfigured()) {
      // касса ещё не подключена: заказ остаётся «новым» и обрабатывается вручную
      return res.status(admin ? 400 : 200).json({ ok: !admin, skipped: 'iiko_not_configured', error: admin ? 'iiko не настроен: добавьте IIKO_API_LOGIN в переменные окружения Vercel' : undefined });
    }

    // защита от двойной отправки: браузер клиента и страж в базе могут прийти одновременно
    const cutoff = new Date(Date.now() - 90000).toISOString();
    let orderUuid = order.iiko_uuid || crypto.randomUUID();   // постоянный номер заказа для iiko: повторные попытки не создают второй заказ
    const claim = await sb('orders?id=eq.' + order.id + '&iiko_order_id=is.null&or=(sending_at.is.null,sending_at.lt.' + cutoff + ')', { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ sending_at: new Date().toISOString(), send_attempts: Number(order.send_attempts || 0) + 1, iiko_uuid: orderUuid }) });
    if (!claim || !claim.length) return res.status(200).json({ ok: true, busy: true });
    const lastAuto = !!body.watchdog && Number(order.send_attempts || 0) >= 3;   // последняя автоматическая попытка: сначала сверяемся с iiko, и только потом объявляем неудачу

    const missing = order.order_items.filter((i) => !(i.menu_items && i.menu_items.iiko_id)).map((i) => i.name);
    if (missing.length) throw new Error('У блюд не задан iiko ID: ' + missing.join(', '));

    // общий бюджет времени (функция живёт 30 сек): каждый запрос к iiko получает только остаток, а не свои 10 секунд; когда время вышло, заказ остаётся в очереди на повтор
    const t0 = Date.now(), left = () => 26000 - (Date.now() - t0);
    const iiko = async (path, body, ms) => {
      if (left() < 2500) { const e = new Error('iiko отвечает слишком медленно'); e.timeout = true; throw e; }
      return iikoRaw(path, body, Math.min(ms || 10000, left()));
    };
    const soft = (p, fallback) => p.catch((e) => { if (e && e.timeout) throw e; return fallback; });
    // iiko требует телефон в заказе. Если у клиента номер неполный или пустой, подставляем телефон менеджера, а номер клиента как есть пишем в комментарий
    const clientPhoneRaw = String((order.clients && order.clients.phone) || '').trim();
    let phone = normPhone(clientPhoneRaw), phoneNote = '';
    if (!phone) {
      const mp = ((await sb('settings?select=value&key=eq.manager_phone').catch(() => null)) || [])[0];
      phone = normPhone(mp && mp.value) || process.env.IIKO_DEFAULT_PHONE || '+77000000000';
      phoneNote = clientPhoneRaw ? 'Тел. клиента: ' + clientPhoneRaw : 'Тел. клиента не указан';
    }
    const ids = await iikoIds();
    // в iiko комментарий не длиннее 500 символов: служебные части (самовывоз, адрес, номер) сохраняем, комментарий клиента при необходимости сокращаем
    const tail = [order.pickup ? '' : 'Адрес: ' + order.address, phoneNote, 'Заказ с сайта № ' + order.number].filter(Boolean).join(' | ');
    const head = order.pickup ? 'САМОВЫВОЗ' : '';
    const room = 490 - tail.length - head.length - 6;
    let userNote = String(order.comment || '').trim();
    if (userNote.length > Math.max(room, 0)) userNote = userNote.slice(0, Math.max(room - 1, 0)).trimEnd() + (room > 1 ? '…' : '');
    const comment = [head, userNote, tail].filter(Boolean).join(' | ').slice(0, 500);
    const payload = {
      organizationId: ids.org,
      terminalGroupId: ids.tg,
      order: {
        ...(phone ? { phone } : {}),
        customer: { name: (order.clients && order.clients.name) || 'Клиент', type: 'regular' },
        orderServiceType: order.pickup ? 'DeliveryByClient' : 'DeliveryByCourier',
        comment,
        // цена передаётся только если она отличается от обычной (оптовая цена клиента), иначе берётся цена iiko
        items: await inMenuOrder(order.order_items).then((list) => list.map((i) => ({ productId: i.menu_items.iiko_id, type: 'Product', amount: i.qty, ...(Number(i.price) !== Number(i.menu_items.price) ? { price: Number(i.price) } : {}) }))),
        ...(order.pickup ? {} : (() => { const a = parseAddress(order.address); // iiko перестал принимать адрес в виде «улица + дом» для доставки курьером: нужен тип 'city' и непустая строка адреса (line1)
          const city = process.env.IIKO_CITY || 'Алматы';
          const line1 = [city, a.street, a.house && a.house !== 'б/н' ? a.house : '', a.flat ? 'кв/оф ' + a.flat : ''].filter(Boolean).join(', ');
          return { deliveryPoint: { address: { type: 'city', line1 }, comment: order.address } }; })()),
      },
    };
    // оплата, как в старом сценарии: «Банковские карты» на всю сумму заказа
    const payName = process.env.IIKO_PAYMENT_NAME === undefined ? 'Банковские карты' : process.env.IIKO_PAYMENT_NAME;
    if (payName && Number(order.total) > 0) {
      const types = ((await soft(iiko('/api/1/payment_types', { organizationIds: [ids.org] }), {})).paymentTypes || []).filter((t) => !t.isDeleted);
      const w = payName.toLowerCase();
      const pt = types.find((t) => String(t.name).toLowerCase() === w) || types.find((t) => String(t.name).toLowerCase().includes(w)) || types.find((t) => t.paymentTypeKind === 'Card');
      if (pt) payload.order.payments = [{ paymentTypeKind: pt.paymentTypeKind || 'Card', sum: Number(order.total), paymentTypeId: pt.id, isProcessedExternally: false }];
    }
    // касса должна быть в сети: иначе iiko принимает команду, но заказ на кассе не появляется
    const alive = await soft(iiko('/api/1/terminal_groups/is_alive', { organizationIds: [ids.org], terminalGroupIds: [ids.tg] }), null);
    const st0 = alive && (alive.isAliveStatus || [])[0];
    if (st0 && st0.isAlive === false) throw new Error('Касса iiko не в сети (терминал отключён). Включите кассу и отправьте заказ заново.');
    // повторная попытка не создаёт второй заказ: если заказ с нашим номером уже есть в iiko (создала прежняя попытка), просто подтверждаем его
    const had = await soft(iiko('/api/1/deliveries/by_id', { organizationId: ids.org, orderIds: [orderUuid] }), null);
    const hadOrder = had && (had.orders || [])[0];
    let r;
    if (hadOrder && hadOrder.creationStatus !== 'Error') r = { orderInfo: { id: orderUuid } };
    else {
      if (lastAuto) throw new Error('Автоматическая отправка не удалась с нескольких попыток (заказа в iiko нет)');
      if (hadOrder) { orderUuid = crypto.randomUUID(); await sb('orders?id=eq.' + order.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ iiko_uuid: orderUuid }) }); }
      payload.order.id = orderUuid;
      try { r = await iiko('/api/1/deliveries/create', payload, 20000); }
      catch (e) {
        const em = String(e && e.message || '');
        if (/already|exist|duplicate|уже/i.test(em)) r = { orderInfo: { id: orderUuid } };           // заказ с таким номером уже создан прежней попыткой
        else if (/guid|uuid|\bid\b/i.test(em)) { delete payload.order.id; r = await iiko('/api/1/deliveries/create', payload, 20000); }   // iiko не принял наш номер: отправляем по-старому, номер выдаст iiko
        else throw e;
      }
      // запоминаем номер, под которым заказ создан в iiko, до ожидания подтверждения: если функция оборвётся, повтор найдёт этот заказ
      const real = r.orderInfo && r.orderInfo.id;
      if (real && real !== orderUuid) await sb('orders?id=eq.' + order.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ iiko_uuid: real }) }).catch(() => {});
    }
    const iikoId = (r.orderInfo && r.orderInfo.id) || r.correlationId || 'ok';
    // как в старом сценарии: ждём, пока касса примет команду (до 6 проверок), и сообщаем об ошибке, если она есть
    let confirmed = !r.correlationId;
    for (let i = 0; i < 12 && r.correlationId && !confirmed; i++) {
      await sleep(Number(process.env.IIKO_POLL_MS === undefined ? 1000 : process.env.IIKO_POLL_MS));
      const st = await soft(iiko('/api/1/commands/status', { organizationId: ids.org, correlationId: r.correlationId }), null);
      if (!st || st.state === 'InProgress') continue;
      if (st.state !== 'Success') throw new Error('iiko: ' + ((st.exception && st.exception.message) || JSON.stringify(st.exception || st)));
      confirmed = true;
    }
    // убеждаемся, что iiko не вернул ошибку создания. Команда уже выполнена («Success») — этого достаточно: статус «в обработке» в карточке заказа
    // iiko обновляет с задержкой, и раньше из-за этого заказ, который на кассе уже был, ошибочно помечался как не переданный.
    if (r.orderInfo && r.orderInfo.id) {
      const pause = () => sleep(Number(process.env.IIKO_POLL_MS === undefined ? 1000 : process.env.IIKO_POLL_MS));
      for (let k = 0; k < 4; k++) {
        const chk = await soft(iiko('/api/1/deliveries/by_id', { organizationId: ids.org, orderIds: [r.orderInfo.id] }), null);
        const o = chk && (chk.orders || [])[0];
        if (o && o.creationStatus === 'Error') throw new Error('iiko не создал заказ: ' + ((o.errorInfo && (o.errorInfo.message || o.errorInfo.description)) || 'неизвестная ошибка'));
        if (o && o.creationStatus === 'Success') { confirmed = true; break; }
        if (confirmed) break;                        // команда выполнена, ошибки нет
        if (!o || o.creationStatus !== 'InProgress') break;
        await pause();
      }
    }
    if (!confirmed) throw new Error('iiko не подтвердил создание заказа (возможно, касса недоступна). Проверьте iikoWeb; если заказа там нет, отправьте заново.');
    await sb('orders?id=eq.' + order.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ sending_at: null, iiko_order_id: String(iikoId), iiko_error: null, status: ['new', 'failed'].includes(order.status) ? 'accepted' : order.status }) });
    let notified = 0;
    try { notified = await notifyClient(order, phone); } catch (e) { /* подтверждение клиенту не должно ломать передачу заказа */ }
    return res.status(200).json({ ok: true, iiko_order_id: String(iikoId), client_notified: notified });
  } catch (e) {
    const msg = e.message || String(e);
    // iiko не ответило вовремя: заказ не помечаем «не передан» (он мог создаться), освобождаем блокировку, повтор сделает страж; номер заказа в iiko уже сохранён, дубля не будет
    if (e.timeout && order && !(req.body && req.body.watchdog && Number(order.send_attempts || 0) >= 3)) {
      try { await sb('orders?id=eq.' + order.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ sending_at: null, iiko_error: msg + ' — повторим автоматически' }) }); } catch (e2) { /* не критично */ }
      return res.status(200).json({ ok: false, retry: true, error: msg });
    }
    let tg = null;
    if (order) {
      try { await sb('orders?id=eq.' + order.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'failed', sending_at: null, iiko_error: msg.slice(0, 500) }) }); } catch (e2) { /* ошибку базы сообщит Telegram ниже */ }
      // причина остаётся в истории заявки, даже когда заказ потом отправят заново
      try {
        const ev = ((await sb('order_events?select=id&order_id=eq.' + order.id + '&status=eq.failed&order=id.desc&limit=1')) || [])[0];
        if (ev) await sb('order_events?id=eq.' + ev.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ note: msg.slice(0, 500) }) });
      } catch (e3) { /* история необязательна */ }
    }
    tg = await telegram(['⚠️ Заказ не попал на кассу', order ? 'Заказ № ' + order.number + (order.clients ? ' · ' + order.clients.name : '') : 'Заказ не определён', 'Причина: ' + msg, order ? 'Отправьте заново в админ-панели (вкладка «Заказы»).' : ''].filter(Boolean).join('\n'));
    return res.status(e.config ? 500 : 502).json({ ok: false, error: msg, telegram: tg });
  }
};
