/* =========================================================
   GRIP SPORTS — estadísticas de ventas y notificaciones del administrador
   =========================================================
     GET  /admin/stats?from=AAAA-MM-DD&to=AAAA-MM-DD&group=day|week|month
     GET  /admin/notifications            (genera los avisos nuevos a partir de pedidos y stock reales, y los lista)
     POST /admin/notifications/read       { ids: [..] } o { all: true }
   SOLO LEE pedidos, ítems, pagos y stock. Lo único que escribe es admin_notifications (tabla nueva).

   Qué es "venta cobrada" (la única que suma a la facturación):
     - Mercado Pago: orders.status = 'paid' (lo escribe el webhook cuando el pago está aprobado).
     - Transferencia: confirmada a mano en el panel (admin_order_fulfillment.transfer_confirmed_at).
     Los pedidos sin pagar, pendientes, rechazados o cancelados NO suman nunca.
   La fecha de cada venta es la del pedido (orders.created_at), en hora de Argentina (UTC-3). */
"use strict";

const P = require("../lib/pricing");

const TZ_OFFSET_MS = -3 * 3600 * 1000; // Argentina no usa horario de verano
const DAY = 86400000;
const MAX_RANGE_DAYS = 400;
const LOW_STOCK = 3; // stock bajo: de 1 a 3 unidades
const NOTIF_WINDOW_DAYS = 14;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const argDate = (d) => new Date(d.getTime() + TZ_OFFSET_MS).toISOString().slice(0, 10); // AAAA-MM-DD en hora local
const startOfArgDay = (s) => new Date(Date.parse(s + "T00:00:00Z") - TZ_OFFSET_MS); // 00:00 local → instante UTC
function weekKey(day) { // lunes de esa semana
  const d = new Date(Date.parse(day + "T00:00:00Z"));
  const wd = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - wd * DAY).toISOString().slice(0, 10);
}
const bucketKey = (day, group) => (group === "month" ? day.slice(0, 7) : group === "week" ? weekKey(day) : day);

function isPaid(o) {
  if (o.status === "rejected" || o.status === "cancelled") return false;
  if (o.status === "paid") return true;
  return o.payment_method === "transferencia" && !!o.transfer_confirmed_at;
}
function isPending(o) {
  return (o.status === "pending" || o.status === "payment_pending") && !isPaid(o);
}

function register(router, { pool, A, HttpError, wrap, guard, ensureGrowthSchema }) {
  async function ordersJoin(from, to) {
    const hasF = await P.hasTable(pool, "admin_order_fulfillment");
    const cols = `o.id, o.order_code, o.status, o.payment_method, o.created_at, o.subtotal, o.shipping_cost, o.discount, o.total, o.buyer_name, o.buyer_lastname`;
    const rows = (await pool.query(
      hasF
        ? `SELECT ${cols}, f.transfer_confirmed_at, f.fulfillment_status FROM orders o LEFT JOIN admin_order_fulfillment f ON f.order_id = o.id WHERE o.created_at >= $1 AND o.created_at < $2 ORDER BY o.created_at LIMIT 50001`
        : `SELECT ${cols} FROM orders o WHERE o.created_at >= $1 AND o.created_at < $2 ORDER BY o.created_at LIMIT 50001`,
      [from, to])).rows;
    if (rows.length > 50000) throw new HttpError(400, "El período tiene demasiados pedidos. Elegí uno más corto.");
    return rows;
  }

  // ---------- estadísticas ----------
  async function stats(req, res) {
    const today = argDate(new Date());
    let fromS = req.query.from, toS = req.query.to;
    if (!toS) toS = today;
    if (!fromS) fromS = argDate(new Date(Date.now() - 29 * DAY));
    if (typeof fromS !== "string" || typeof toS !== "string" || !DATE_RE.test(fromS) || !DATE_RE.test(toS) || Number.isNaN(Date.parse(fromS)) || Number.isNaN(Date.parse(toS))) {
      throw new HttpError(400, "Fechas inválidas.");
    }
    if (toS < fromS) throw new HttpError(400, "La fecha “hasta” no puede ser anterior a “desde”.");
    const days = Math.round((Date.parse(toS) - Date.parse(fromS)) / DAY) + 1;
    if (days > MAX_RANGE_DAYS) throw new HttpError(400, `El período puede tener como máximo ${MAX_RANGE_DAYS} días.`);
    let group = req.query.group;
    if (!["day", "week", "month"].includes(group)) group = days <= 62 ? "day" : days <= 200 ? "week" : "month";

    const from = startOfArgDay(fromS), to = new Date(startOfArgDay(toS).getTime() + DAY);
    const orders = await ordersJoin(from, to);
    const paid = orders.filter(isPaid);
    const paidIds = new Set(paid.map((o) => o.id));

    // ítems de las ventas cobradas
    const itemsRows = (await pool.query(
      `SELECT oi.order_id, oi.product_id, oi.product_name, oi.quantity, oi.line_total FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.created_at >= $1 AND o.created_at < $2`,
      [from, to])).rows.filter((r) => paidIds.has(r.order_id));

    // serie temporal (con ceros en los períodos sin ventas)
    const series = new Map();
    for (let t = Date.parse(fromS); t <= Date.parse(toS); t += DAY) {
      const k = bucketKey(new Date(t).toISOString().slice(0, 10), group);
      if (!series.has(k)) series.set(k, { key: k, revenue: 0, orders: 0 });
    }
    for (const o of paid) {
      const s = series.get(bucketKey(argDate(new Date(o.created_at)), group));
      if (s) { s.revenue = P.round2(s.revenue + Number(o.total)); s.orders += 1; }
    }

    // por producto
    const byProd = new Map();
    for (const r of itemsRows) {
      const e = byProd.get(r.product_id) || { productId: r.product_id, name: r.product_name, units: 0, revenue: 0 };
      e.units += Number(r.quantity); e.revenue = P.round2(e.revenue + Number(r.line_total));
      byProd.set(r.product_id, e);
    }
    const sold = [...byProd.values()].sort((a, b) => b.units - a.units || b.revenue - a.revenue);
    const active = (await pool.query(`SELECT id, name FROM products WHERE active = true`)).rows;
    const all = active.map((p) => byProd.get(p.id) || { productId: p.id, name: p.name, units: 0, revenue: 0 });
    for (const e of sold) if (!all.find((x) => x.productId === e.productId)) all.push(e); // vendidos que hoy están inactivos
    const bottom = all.sort((a, b) => a.units - b.units || a.revenue - b.revenue || a.name.localeCompare(b.name));

    // medios de pago
    const methods = ["mercadopago", "transferencia"].map((m) => {
      const mine = orders.filter((o) => o.payment_method === m), mp = paid.filter((o) => o.payment_method === m);
      return { method: m, created: mine.length, paidOrders: mp.length, revenue: P.round2(mp.reduce((s, o) => s + Number(o.total), 0)) };
    });

    const revenue = P.round2(paid.reduce((s, o) => s + Number(o.total), 0));
    const pending = orders.filter(isPending);
    const completed = paid.filter((o) => o.fulfillment_status === "delivered");
    const bestBucket = [...series.values()].sort((a, b) => b.revenue - a.revenue)[0];
    const units = itemsRows.reduce((s, r) => s + Number(r.quantity), 0);

    // stock bajo / agotado (hoy)
    const stockRows = (await pool.query(`SELECT v.stock FROM variants v JOIN products p ON p.id = v.product_id WHERE p.active = true`)).rows;
    res.json({
      range: { from: fromS, to: toS, days }, group,
      totals: {
        revenue, paidOrders: paid.length, avgTicket: paid.length ? P.round2(revenue / paid.length) : 0, units,
        productsRevenue: P.round2(paid.reduce((s, o) => s + Number(o.subtotal), 0)),
        shippingRevenue: P.round2(paid.reduce((s, o) => s + Number(o.shipping_cost || 0), 0)),
        transferDiscounts: P.round2(paid.reduce((s, o) => s + Number(o.discount || 0), 0)),
      },
      counts: {
        totalOrders: orders.length, pending: pending.length, paid: paid.length, completed: completed.length,
        cancelled: orders.filter((o) => o.status === "cancelled").length, rejected: orders.filter((o) => o.status === "rejected").length,
      },
      pendingAmount: P.round2(pending.reduce((s, o) => s + Number(o.total), 0)),
      pendingTransfers: pending.filter((o) => o.payment_method === "transferencia").length,
      series: [...series.values()],
      topProducts: sold.slice(0, 10), bottomProducts: bottom.slice(0, 10),
      methods,
      summary: {
        bestPeriod: bestBucket && bestBucket.revenue > 0 ? { key: bestBucket.key, revenue: bestBucket.revenue, orders: bestBucket.orders } : null,
        topProduct: sold[0] || null, unsoldProducts: bottom.filter((x) => x.units === 0).length,
        lowStock: stockRows.filter((r) => Number(r.stock) > 0 && Number(r.stock) <= LOW_STOCK).length, outOfStock: stockRows.filter((r) => Number(r.stock) === 0).length,
      },
      rules: "Solo suman las ventas cobradas: Mercado Pago aprobado o transferencia confirmada en el panel. Fecha = día del pedido (hora Argentina).",
    });
  }

  // ---------- notificaciones ----------
  const ars = (n) => "$ " + Number(n).toLocaleString("es-AR");
  const PAY = { mercadopago: "Mercado Pago", transferencia: "Transferencia" };

  async function syncNotifications() {
    await ensureGrowthSchema();
    const first = !(await pool.query(`SELECT id FROM admin_notifications LIMIT 1`)).rows.length;
    const now = new Date();
    const stamp = first ? now : null; // primera vez: lo que ya existía queda como leído (sin avalancha)
    const add = (type, ref, title, body, link, at) =>
      pool.query(`INSERT INTO admin_notifications (type, ref, title, body, link, created_at, read_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (type, ref) DO NOTHING`,
        [type, ref, title, body, link, at || now, stamp]);

    const since = new Date(now.getTime() - NOTIF_WINDOW_DAYS * DAY);
    const orders = await ordersJoin(since, new Date(now.getTime() + DAY));
    for (const o of orders) {
      const who = `${o.buyer_name} ${o.buyer_lastname}`.trim();
      const base = `${who} · ${ars(o.total)} · ${PAY[o.payment_method] || o.payment_method}`;
      const created = new Date(o.created_at);
      if (o.status !== "cancelled" && o.status !== "rejected") await add("new_order", o.order_code, `Pedido nuevo ${o.order_code}`, base, "orders", created);
      if (o.payment_method === "transferencia" && o.status === "payment_pending" && !o.transfer_confirmed_at) {
        await add("transfer_pending", o.order_code, `Transferencia pendiente de confirmar · ${o.order_code}`, base, "orders", created);
      }
      if (isPaid(o)) {
        await add("payment_confirmed", o.order_code, `Pago confirmado · ${o.order_code}`, base, "orders", created);
        if (!o.fulfillment_status || o.fulfillment_status === "none") await add("ready_to_prepare", o.order_code, `Pedido listo para preparar · ${o.order_code}`, base, "orders", created);
      }
    }
    // Ya no corresponde avisar una transferencia que se confirmó, canceló o rechazó: se retira el aviso pendiente.
    const open = new Set(orders.filter((o) => o.payment_method === "transferencia" && o.status === "payment_pending" && !o.transfer_confirmed_at).map((o) => o.order_code));
    for (const r of (await pool.query(`SELECT ref FROM admin_notifications WHERE type = 'transfer_pending'`)).rows) {
      if (!open.has(r.ref)) await pool.query(`DELETE FROM admin_notifications WHERE type = 'transfer_pending' AND ref = $1`, [r.ref]);
    }
    // El aviso de "listo para preparar" también se retira cuando el pedido ya está en preparación o más.
    const toPrep = new Set(orders.filter((o) => isPaid(o) && (!o.fulfillment_status || o.fulfillment_status === "none")).map((o) => o.order_code));
    for (const r of (await pool.query(`SELECT ref FROM admin_notifications WHERE type = 'ready_to_prepare'`)).rows) {
      if (!toPrep.has(r.ref)) await pool.query(`DELETE FROM admin_notifications WHERE type = 'ready_to_prepare' AND ref = $1`, [r.ref]);
    }

    // Stock (solo productos activos). Por color; y por talle si el color usa stock por talle.
    const stockRows = (await pool.query(`SELECT v.id, v.stock, v.color, p.id AS pid, p.name FROM variants v JOIN products p ON p.id = v.product_id WHERE p.active = true`)).rows;
    const sizeRows = (await P.hasTable(pool, "variant_sizes"))
      ? (await pool.query(`SELECT s.id, s.size, s.stock, v.color, p.id AS pid, p.name FROM variant_sizes s JOIN variants v ON v.id = s.variant_id JOIN products p ON p.id = v.product_id WHERE p.active = true`)).rows : [];
    const watch = new Set();
    const check = async (ref, stock, label, pid) => {
      stock = Number(stock);
      if (stock === 0) { watch.add("stock_out:" + ref); await add("stock_out", ref, `Sin stock · ${label}`, "Se agotó. Cargá stock desde Productos.", "products:" + pid); }
      else if (stock <= LOW_STOCK) { watch.add("stock_low:" + ref); await add("stock_low", ref, `Poco stock · ${label}`, `Quedan ${stock} unidades.`, "products:" + pid); }
    };
    for (const r of stockRows) await check("v" + r.id, r.stock, r.name + (r.color ? ` (${r.color})` : ""), r.pid);
    for (const r of sizeRows) await check("s" + r.id, r.stock, `${r.name}${r.color ? " (" + r.color + ")" : ""} talle ${r.size}`, r.pid);
    // Si el stock se repuso, el aviso se retira para poder avisar de nuevo la próxima vez.
    for (const r of (await pool.query(`SELECT type, ref FROM admin_notifications WHERE type IN ('stock_low','stock_out')`)).rows) {
      if (!watch.has(r.type + ":" + r.ref)) await pool.query(`DELETE FROM admin_notifications WHERE type = $1 AND ref = $2`, [r.type, r.ref]);
    }
    await pool.query(`DELETE FROM admin_notifications WHERE created_at < $1`, [new Date(now.getTime() - 90 * DAY)]);
  }

  async function listNotifications(req, res) {
    await syncNotifications();
    const unreadOnly = req.query.unread === "1";
    const rows = (await pool.query(
      `SELECT id, type, ref, title, body, link, created_at, read_at FROM admin_notifications ${unreadOnly ? "WHERE read_at IS NULL" : ""} ORDER BY created_at DESC, id DESC LIMIT 150`)).rows;
    const unread = Number((await pool.query(`SELECT COUNT(*) AS n FROM admin_notifications WHERE read_at IS NULL`)).rows[0].n);
    res.json({ unread, notifications: rows.map((n) => ({ id: n.id, type: n.type, ref: n.ref, title: n.title, body: n.body, link: n.link, createdAt: new Date(n.created_at).toISOString(), read: !!n.read_at })) });
  }

  async function readNotifications(req, res) {
    await ensureGrowthSchema();
    const b = req.body || {};
    const now = new Date();
    if (b.all === true) await pool.query(`UPDATE admin_notifications SET read_at = $1 WHERE read_at IS NULL`, [now]);
    else if (Array.isArray(b.ids) && b.ids.length && b.ids.length <= 200 && b.ids.every((i) => Number.isInteger(i) && i > 0)) {
      for (const id of b.ids) await pool.query(`UPDATE admin_notifications SET read_at = $1 WHERE id = $2 AND read_at IS NULL`, [now, id]);
    } else throw new HttpError(400, "Indicá qué avisos marcar como leídos.");
    res.json({ ok: true });
  }

  router.get("/admin/stats", ...guard, wrap(stats));
  router.get("/admin/notifications", ...guard, wrap(listNotifications));
  router.post("/admin/notifications/read", ...guard, wrap(readNotifications));
}

module.exports = { register, isPaid, isPending, argDate };
