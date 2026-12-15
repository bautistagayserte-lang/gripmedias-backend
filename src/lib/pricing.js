/* =========================================================
   GRIP SPORTS — precios efectivos: ofertas programadas y cupones
   =========================================================
   Módulo compartido por orders.js (compra), products.js (API pública) y las rutas de administración.
   - El precio ORIGINAL (products.price) nunca se modifica. Una oferta es una fila aparte en `offers`,
     con fecha/hora de inicio y fin: empieza y termina sola, solo por comparar con la hora actual.
   - Un cupón se aplica bajando el precio UNITARIO de las líneas que le corresponden (mismo cálculo
     para la vista previa del carrito y para el pedido real). Como Mercado Pago cobra a partir de
     order_items.unit_price, cobra exactamente el monto con descuento sin tocar payments.js.
   - Si las tablas nuevas todavía no existen, todo se comporta como antes (sin ofertas ni cupones). */
"use strict";

const MAX_COUPON_PERCENT = 90; // un cupón nunca deja un producto gratis

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

const tableCache = {};
async function hasTable(db, name) {
  if (tableCache[name]) return true; // solo se cachea el "sí": si se crea después, se detecta
  try {
    const ok = !!(await db.query(`SELECT to_regclass('${name}') IS NOT NULL AS ok`)).rows[0].ok;
    if (ok) tableCache[name] = true;
    return ok;
  } catch (_) {
    return false;
  }
}

const nowIso = () => new Date().toISOString();

/* Oferta vigente ahora de UN producto → precio de oferta (número) o null. Solo cuenta si es menor al precio base. */
async function activeOfferPrice(db, productId, basePrice, at) {
  if (!(await hasTable(db, "offers"))) return null;
  const t = at || nowIso();
  const r = await db.query(
    `SELECT offer_price FROM offers WHERE product_id = $1 AND active = true AND starts_at <= $2 AND ends_at > $2 ORDER BY offer_price ASC LIMIT 1`,
    [productId, t]
  );
  if (!r.rows.length) return null;
  const p = Number(r.rows[0].offer_price);
  return Number.isFinite(p) && p > 0 && p < Number(basePrice) ? p : null;
}

/* Ofertas vigentes de todos los productos: { productId: { price, endsAt } } (para la API pública). */
async function activeOffersMap(db, at) {
  if (!(await hasTable(db, "offers"))) return {};
  const t = at || nowIso();
  const r = await db.query(`SELECT product_id, offer_price, ends_at FROM offers WHERE active = true AND starts_at <= $1 AND ends_at > $1 ORDER BY offer_price DESC`, [t]);
  const out = {};
  for (const row of r.rows) out[row.product_id] = { price: Number(row.offer_price), endsAt: new Date(row.ends_at).toISOString() }; // la más barata queda última y gana
  return out;
}

/* Aplica ofertas a productos ya armados para la API pública: price = oferta, comparePrice = precio habitual. */
function applyOffersToProducts(products, offers) {
  for (const p of products) {
    const o = offers[p.id];
    if (!o || !(o.price > 0) || !(o.price < p.price)) continue;
    p.comparePrice = p.price; // precio habitual (tachado en la tienda)
    p.price = o.price;
    p.offer = { endsAt: o.endsAt };
  }
  return products;
}

const COUPON_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,23}$/;
const normCode = (v) => (typeof v === "string" ? v.trim().toUpperCase().replace(/\s+/g, "") : "");

/* ---- Usos de un cupón: confirmados y reservados ----
   Un pedido con cupón guarda una fila en coupon_redemptions al crearse. Qué cuenta, SIEMPRE calculado en el momento
   a partir del estado real del pedido (no hay contador que se pueda desfasar y no hace falta tocar pagos ni webhooks):
     - CONFIRMADO (uso definitivo): Mercado Pago aprobado (orders.status = 'paid', lo escribe el webhook) o
       transferencia confirmada a mano en el panel (admin_order_fulfillment.transfer_confirmed_at).
     - RESERVADO (ocupa un lugar mientras se espera el pago): pedido pendiente (pending / payment_pending) creado hace
       menos que la ventana de reserva de su medio de pago.
     - LIBERADO (no ocupa lugar): pedido rechazado o cancelado, o pendiente que superó la ventana de reserva.
   Si un pedido ya vencido se paga igual más tarde, pasa a CONFIRMADO (el descuento ya estaba en el pedido y se respeta). */
const RESERVATION_MS = {
  mercadopago: 24 * 3600 * 1000, // incluye pagos en efectivo de Mercado Pago, que pueden tardar horas o días
  transferencia: 72 * 3600 * 1000,
};

function classifyRedemption(o, at) {
  if (o.status === "rejected" || o.status === "cancelled") return "released";
  if (o.status === "paid") return "confirmed";
  if (o.payment_method === "transferencia" && o.transfer_confirmed_at) return "confirmed";
  if (o.status === "pending" || o.status === "payment_pending") {
    const age = (at ? new Date(at) : new Date()).getTime() - new Date(o.created_at).getTime();
    return age < (RESERVATION_MS[o.payment_method] || RESERVATION_MS.mercadopago) ? "reserved" : "released";
  }
  return "released"; // estados antiguos que nunca prueban un pago aprobado
}

/* { confirmed, reserved, confirmedAmount } de un cupón. Dentro de la compra se llama con el cupón ya bloqueado. */
async function couponUsage(db, couponId, at) {
  const hasF = await hasTable(db, "admin_order_fulfillment");
  const rows = (await db.query(
    hasF
      ? `SELECT r.amount, o.status, o.payment_method, o.created_at, f.transfer_confirmed_at
         FROM coupon_redemptions r JOIN orders o ON o.id = r.order_id
         LEFT JOIN admin_order_fulfillment f ON f.order_id = o.id WHERE r.coupon_id = $1`
      : `SELECT r.amount, o.status, o.payment_method, o.created_at, NULL AS transfer_confirmed_at
         FROM coupon_redemptions r JOIN orders o ON o.id = r.order_id WHERE r.coupon_id = $1`,
    [couponId])).rows;
  const out = { confirmed: 0, reserved: 0, confirmedAmount: 0 };
  for (const o of rows) {
    const k = classifyRedemption(o, at);
    if (k === "confirmed") { out.confirmed += 1; out.confirmedAmount = round2(out.confirmedAmount + Number(o.amount)); }
    else if (k === "reserved") out.reserved += 1;
  }
  return out;
}

/* Valida el estado de un cupón (fila de `coupons`) para una compra. Devuelve null si sirve o un mensaje claro.
   `usage` = resultado de couponUsage (confirmados + reservados ocupan lugar del máximo de usos). */
function couponProblem(c, eligibleSubtotal, at, usage) {
  if (!c || !c.active) return "El cupón no es válido.";
  const now = at ? new Date(at) : new Date();
  if (c.expires_at && new Date(c.expires_at) <= now) return "El cupón está vencido.";
  if (c.max_uses !== null && c.max_uses !== undefined) {
    const u = usage || { confirmed: 0, reserved: 0 };
    if (u.confirmed >= Number(c.max_uses)) return "El cupón ya alcanzó su cantidad máxima de usos.";
    if (u.confirmed + u.reserved >= Number(c.max_uses)) return "El cupón no está disponible en este momento: sus usos están reservados por pedidos pendientes de pago. Probá más tarde.";
  }
  if (!(eligibleSubtotal > 0)) return "El cupón no aplica a los productos de tu carrito.";
  if (c.min_purchase !== null && c.min_purchase !== undefined && eligibleSubtotal < Number(c.min_purchase)) {
    return `El cupón requiere una compra mínima de $ ${Number(c.min_purchase).toLocaleString("es-AR")}.`;
  }
  return null;
}

/* Cálculo puro del descuento. lines: [{ productId, unitPrice, quantity }]; allowed: Set de productIds o null (toda la tienda).
   Devuelve { eligibleSubtotal, discount, lines: [{...línea, unitPrice (con descuento), originalUnitPrice}] }. */
function applyCoupon(c, lines, allowed) {
  const eligible = (l) => !allowed || allowed.has(l.productId);
  const E = lines.reduce((s, l) => s + (eligible(l) ? l.unitPrice * l.quantity : 0), 0);
  let D = 0;
  if (E > 0) {
    D = c.kind === "percent" ? (E * Number(c.value)) / 100 : Number(c.value);
    D = Math.min(D, E * (MAX_COUPON_PERCENT / 100));
  }
  const r = E > 0 ? D / E : 0;
  const out = lines.map((l) => {
    const original = l.unitPrice;
    const unit = eligible(l) ? Math.max(0.01, round2(original * (1 - r))) : original;
    return { ...l, originalUnitPrice: original, unitPrice: unit };
  });
  const discount = round2(out.reduce((s, l) => s + (l.originalUnitPrice - l.unitPrice) * l.quantity, 0));
  return { eligibleSubtotal: round2(E), discount, lines: out };
}

/* Productos a los que aplica un cupón: Set o null si es de toda la tienda. */
async function couponProducts(db, coupon) {
  if (coupon.scope !== "products") return null;
  const r = await db.query(`SELECT product_id FROM coupon_products WHERE coupon_id = $1`, [coupon.id]);
  return new Set(r.rows.map((x) => x.product_id));
}

module.exports = {
  MAX_COUPON_PERCENT, COUPON_CODE_RE, round2, hasTable, activeOfferPrice, activeOffersMap, applyOffersToProducts,
  normCode, couponProblem, applyCoupon, couponProducts, couponUsage, classifyRedemption, RESERVATION_MS,
};
