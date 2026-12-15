/* =========================================================
   GRIP SPORTS — actualización integral: ofertas, cupones, carritos (rutas)
   =========================================================
   Públicas (sin sesión, validan todo en el servidor y tienen límite de pedidos por IP):
     POST /coupons/validate        vista previa del descuento de un cupón para el carrito
     POST /carts/track             registra/actualiza un carrito (sin reservar stock; contacto solo con consentimiento)
   Administración (TODAS exigen sesión de administrador):
     GET  /admin/offers            POST /admin/offers            POST /admin/offers/:id/cancel
     GET  /admin/coupons           POST /admin/coupons           POST /admin/coupons/:id/active   POST /admin/coupons/:id/edit
     GET  /admin/carts             POST /admin/carts/:id/contacted     POST /admin/carts/:id/delete
   (estadísticas y notificaciones: growthStats.js)
   Solo se escriben tablas NUEVAS (db/migrations/003_growth.sql). Nunca se modifican productos, stock,
   pedidos ni pagos. Las rutas de administración solo existen si el panel está habilitado. */
"use strict";

const fs = require("fs");
const path = require("path");
const express = require("express");
const { pool } = require("../db/pool");
const A = require("../admin/auth");
const P = require("../lib/pricing");
const Stats = require("./growthStats");

const router = express.Router();

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    console.error("[growth]", err.message); // sin datos de clientes
    res.status(503).json({ error: "No se pudo completar la operación. Probá de nuevo." });
  }
};
const noStore = (req, res, next) => { res.set("Cache-Control", "no-store"); res.set("X-Content-Type-Options", "nosniff"); next(); };

// ---------- esquema: el mismo archivo SQL de la migración (solo tablas nuevas, idempotente) ----------
let schemaPromise = null;
function ensureGrowthSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const sql = fs.readFileSync(path.join(__dirname, "../db/migrations/003_growth.sql"), "utf8")
        .split("\n").filter((l) => !/^\s*--/.test(l)).join("\n");
      for (const stmt of sql.split(";").map((s) => s.trim()).filter(Boolean)) await pool.query(stmt);
    })().catch((err) => { schemaPromise = null; throw err; });
  }
  return schemaPromise;
}

// ---------- validaciones ----------
const ID_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_MONEY = 99999999;

function money(v, label, { allowZero } = {}) {
  let n;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && /^\d{1,9}([.,]\d{1,2})?$/.test(v.trim())) n = Number(v.trim().replace(",", "."));
  else throw new HttpError(400, `${label}: ingresá un número válido.`);
  if (!Number.isFinite(n) || n > MAX_MONEY || n < 0 || (!allowZero && n <= 0)) throw new HttpError(400, `${label}: debe ser mayor a 0 y menor a ${MAX_MONEY}.`);
  if (Math.round(n * 100) / 100 !== n) throw new HttpError(400, `${label}: como máximo 2 decimales.`);
  return n;
}
function when(v, label) {
  if (typeof v !== "string" || !ISO_RE.test(v) || Number.isNaN(Date.parse(v))) throw new HttpError(400, `${label}: fecha y hora inválidas.`);
  return new Date(v);
}
async function inTx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); const r = await fn(client); await client.query("COMMIT"); return r; }
  catch (e) { try { await client.query("ROLLBACK"); } catch (_) { /* nada */ } throw e; }
  finally { client.release(); }
}

// ---------- límite de pedidos por IP (en memoria; alcanza para frenar abusos de las rutas públicas) ----------
const buckets = new Map();
function limited(req, name, max, windowMs) {
  const key = name + "|" + A.clientIp(req);
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || now - b.t > windowMs) { buckets.set(key, { t: now, n: 1 }); if (buckets.size > 5000) buckets.clear(); return false; }
  b.n += 1;
  return b.n > max;
}

/* ---------- precios actuales de un carrito (misma lógica que usa el pedido real) ---------- */
async function priceLines(db, rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 30) throw new HttpError(400, "Carrito inválido.");
  const lines = [];
  for (const it of rawItems) {
    if (!it || typeof it.productId !== "string" || !ID_RE.test(it.productId)) throw new HttpError(400, "Carrito inválido.");
    if (!Number.isInteger(it.qty) || it.qty < 1 || it.qty > 100) throw new HttpError(400, "Carrito inválido.");
    const pr = (await db.query(`SELECT id, name, price FROM products WHERE id = $1 AND active = true`, [it.productId])).rows[0];
    if (!pr) throw new HttpError(409, "Un producto del carrito ya no está disponible.");
    const offer = await P.activeOfferPrice(db, pr.id, Number(pr.price));
    lines.push({ productId: pr.id, name: pr.name, unitPrice: offer !== null ? offer : Number(pr.price), quantity: it.qty,
      color: typeof it.color === "string" ? it.color.slice(0, 30) : null, size: typeof it.size === "string" ? it.size.slice(0, 10) : null });
  }
  return lines;
}

// POST /coupons/validate
router.post("/coupons/validate", noStore, wrap(async (req, res) => {
  if (limited(req, "coupon", 30, 60 * 1000)) throw new HttpError(429, "Demasiados intentos. Esperá un minuto.");
  const b = req.body || {};
  const code = P.normCode(b.code);
  const INVALID = "El cupón no es válido.";
  if (!P.COUPON_CODE_RE.test(code)) throw new HttpError(400, INVALID);
  if (!(await P.hasTable(pool, "coupons"))) throw new HttpError(400, INVALID);
  const lines = await priceLines(pool, b.items);
  const c = (await pool.query(`SELECT * FROM coupons WHERE code = $1`, [code])).rows[0];
  if (!c) throw new HttpError(400, INVALID);
  const allowed = await P.couponProducts(pool, c);
  const calc = P.applyCoupon(c, lines, allowed);
  const problem = P.couponProblem(c, calc.eligibleSubtotal, null, await P.couponUsage(pool, c.id));
  if (problem) throw new HttpError(400, problem);
  const before = P.round2(lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0));
  res.json({ valid: true, code: c.code, kind: c.kind, value: Number(c.value), discount: calc.discount, subtotalBefore: before, subtotalAfter: P.round2(before - calc.discount),
    scope: c.scope, message: c.scope === "products" ? "Cupón aplicado a los productos incluidos." : "Cupón aplicado." });
}));

// POST /carts/track — carrito sin reserva de stock; contacto solo con consentimiento expreso
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const EMAIL_RE = /^[^\s@<>"'`]{1,64}@[^\s@<>"'`]{1,190}\.[^\s@<>"'`]{2,}$/;
const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f<>`"]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

router.post("/carts/track", noStore, wrap(async (req, res) => {
  if (limited(req, "cart", 90, 60 * 1000)) return res.status(429).json({ ok: false });
  await ensureGrowthSchema();
  const b = req.body || {};
  if (typeof b.token !== "string" || !TOKEN_RE.test(b.token)) throw new HttpError(400, "Datos inválidos.");
  const now = new Date();
  const existing = (await pool.query(`SELECT id, status, consent FROM abandoned_carts WHERE token = $1`, [b.token])).rows[0];

  if (b.ordered === true) { // la compra se concretó: deja de ser un carrito abandonado
    const code = typeof b.orderCode === "string" && /^[A-Z0-9-]{3,30}$/.test(b.orderCode) ? b.orderCode : null;
    if (existing) await pool.query(`UPDATE abandoned_carts SET status = 'recovered', order_code = $1, updated_at = $2 WHERE id = $3`, [code, now, existing.id]);
    return res.json({ ok: true });
  }
  if (!Array.isArray(b.items) || b.items.length === 0) { // carrito vaciado: no se guarda nada
    if (existing) await pool.query(`DELETE FROM abandoned_carts WHERE id = $1`, [existing.id]);
    return res.json({ ok: true });
  }
  let lines;
  try { lines = await priceLines(pool, b.items); } catch (e) { if (e instanceof HttpError && e.status === 409) return res.json({ ok: true }); throw e; }
  const items = JSON.stringify(lines.map((l) => ({ productId: l.productId, name: l.name, color: l.color, size: l.size, qty: l.quantity, unitPrice: l.unitPrice })));
  const subtotal = P.round2(lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0));

  // Contacto: solo si el cliente tildó el consentimiento. Sin consentimiento (o si lo retira) se borra.
  let name = null, email = null, phone = null, consent = false;
  const c = b.contact;
  if (c && c.consent === true) {
    const e = clean(c.email, 254).toLowerCase(), ph = clean(c.phone, 30).replace(/[^\d+ ()-]/g, ""), nm = clean(c.name, 80);
    if (e && !EMAIL_RE.test(e)) throw new HttpError(400, "Email inválido.");
    if (ph && ph.replace(/\D/g, "").length < 8) throw new HttpError(400, "Teléfono inválido.");
    if (e || ph) { consent = true; name = nm || null; email = e || null; phone = ph || null; }
  }
  if (!existing) {
    await pool.query(
      `INSERT INTO abandoned_carts (token, items, subtotal, contact_name, contact_email, contact_phone, consent, consent_at, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open',$9,$9)`,
      [b.token, items, subtotal, name, email, phone, consent, consent ? now : null, now]);
  } else if (existing.status === "recovered") {
    // ya compró con ese token: un carrito nuevo arranca de cero
    await pool.query(`UPDATE abandoned_carts SET items=$1, subtotal=$2, contact_name=$3, contact_email=$4, contact_phone=$5, consent=$6, consent_at=$7, status='open', order_code=NULL, contacted_at=NULL, updated_at=$8 WHERE id=$9`,
      [items, subtotal, name, email, phone, consent, consent ? now : null, now, existing.id]);
  } else {
    await pool.query(`UPDATE abandoned_carts SET items=$1, subtotal=$2, contact_name=$3, contact_email=$4, contact_phone=$5, consent=$6, updated_at=$7 WHERE id=$8`,
      [items, subtotal, name, email, phone, consent, now, existing.id]);
    if (!consent) await pool.query(`UPDATE abandoned_carts SET consent_at = NULL WHERE id = $1`, [existing.id]);
    else if (!existing.consent) await pool.query(`UPDATE abandoned_carts SET consent_at = $1 WHERE id = $2`, [now, existing.id]);
  }
  res.json({ ok: true });
}));

// =====================================================================
// Administración
// =====================================================================
const offerState = (o, now) => (!o.active ? "cancelada" : now < new Date(o.starts_at) ? "programada" : now < new Date(o.ends_at) ? "activa" : "finalizada");

async function listOffers(req, res) {
  await ensureGrowthSchema();
  const rows = (await pool.query(
    `SELECT o.*, p.name AS product_name, p.price AS base_price FROM offers o JOIN products p ON p.id = o.product_id ORDER BY o.starts_at DESC, o.id DESC LIMIT 200`)).rows;
  const now = new Date();
  res.json({ offers: rows.map((o) => ({ id: o.id, productId: o.product_id, productName: o.product_name, originalPrice: Number(o.base_price), offerPrice: Number(o.offer_price),
    startsAt: new Date(o.starts_at).toISOString(), endsAt: new Date(o.ends_at).toISOString(), state: offerState(o, now), createdBy: o.created_by })) });
}

async function createOffer(req, res) {
  await ensureGrowthSchema();
  const b = req.body || {};
  if (typeof b.productId !== "string" || !ID_RE.test(b.productId)) throw new HttpError(400, "Elegí un producto.");
  const price = money(b.offerPrice, "Precio de oferta");
  const starts = when(b.startsAt, "Inicio"), ends = when(b.endsAt, "Fin");
  if (ends <= starts) throw new HttpError(400, "El fin debe ser posterior al inicio.");
  if (ends <= new Date()) throw new HttpError(400, "El fin debe ser una fecha futura.");
  if (ends - starts > 366 * 86400000) throw new HttpError(400, "Una oferta puede durar como máximo 366 días.");
  const info = await inTx(async (client) => {
    const p = (await client.query(`SELECT id, name, price FROM products WHERE id = $1`, [b.productId])).rows[0];
    if (!p) throw new HttpError(404, "Producto no encontrado.");
    if (price >= Number(p.price)) throw new HttpError(400, `El precio de oferta debe ser menor al precio actual ($ ${Number(p.price)}).`);
    const clash = (await client.query(`SELECT id FROM offers WHERE product_id = $1 AND active = true AND starts_at < $3 AND ends_at > $2`, [p.id, starts, ends])).rows;
    if (clash.length) throw new HttpError(409, "Ya hay una oferta de ese producto en esas fechas. Cancelala o cambiá el período.");
    const ins = await client.query(`INSERT INTO offers (product_id, offer_price, starts_at, ends_at, active, created_by) VALUES ($1,$2,$3,$4,true,$5) RETURNING id`,
      [p.id, price, starts, ends, req.admin.username]);
    return { offerId: ins.rows[0].id, productId: p.id, offerPrice: price, originalPrice: Number(p.price), startsAt: starts.toISOString(), endsAt: ends.toISOString() };
  });
  await A.audit(req.admin.username, "oferta_crear", req.admin.ip, info);
  res.status(201).json({ ok: true, offerId: info.offerId });
}

async function cancelOffer(req, res) {
  await ensureGrowthSchema();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new HttpError(400, "Oferta inválida.");
  const o = (await pool.query(`SELECT id, product_id, active FROM offers WHERE id = $1`, [id])).rows[0];
  if (!o) throw new HttpError(404, "Oferta no encontrada.");
  if (o.active) await pool.query(`UPDATE offers SET active = false WHERE id = $1`, [id]); // el precio habitual nunca se tocó
  await A.audit(req.admin.username, "oferta_cancelar", req.admin.ip, { offerId: id, productId: o.product_id });
  res.json({ ok: true });
}

const CODE_MSG = "Código: 3 a 24 caracteres, solo letras, números, guion y guion bajo (ej: VERANO10).";
async function listCoupons(req, res) {
  await ensureGrowthSchema();
  const rows = (await pool.query(`SELECT * FROM coupons ORDER BY created_at DESC, id DESC LIMIT 200`)).rows;
  const prods = (await pool.query(`SELECT cp.coupon_id, cp.product_id, p.name FROM coupon_products cp JOIN products p ON p.id = cp.product_id`)).rows;
  const now = new Date();
  const out = [];
  for (const c of rows) {
    const u = await P.couponUsage(pool, c.id);
    const expired = c.expires_at && new Date(c.expires_at) <= now;
    const maxUses = c.max_uses === null ? null : Number(c.max_uses);
    const exhausted = maxUses !== null && u.confirmed >= maxUses;
    const full = maxUses !== null && u.confirmed + u.reserved >= maxUses;
    out.push({ id: c.id, code: c.code, kind: c.kind, value: Number(c.value), expiresAt: c.expires_at ? new Date(c.expires_at).toISOString() : null,
      maxUses, usedCount: u.confirmed, reservedCount: u.reserved, minPurchase: c.min_purchase === null ? null : Number(c.min_purchase),
      scope: c.scope, products: prods.filter((x) => x.coupon_id === c.id).map((x) => ({ id: x.product_id, name: x.name })), active: !!c.active,
      state: !c.active ? "desactivado" : expired ? "vencido" : exhausted ? "agotado" : full ? "reservado" : "vigente", discountTotal: u.confirmedAmount });
  }
  res.json({ coupons: out });
}

function parseCouponLimits(b) {
  let expiresAt = null, maxUses = null, minPurchase = null;
  if (b.expiresAt !== null && b.expiresAt !== undefined && b.expiresAt !== "") {
    expiresAt = when(b.expiresAt, "Vencimiento");
    if (expiresAt <= new Date()) throw new HttpError(400, "El vencimiento debe ser una fecha futura.");
  }
  if (b.maxUses !== null && b.maxUses !== undefined && b.maxUses !== "") {
    if (typeof b.maxUses !== "number" || !Number.isInteger(b.maxUses) || b.maxUses < 1 || b.maxUses > 1000000) throw new HttpError(400, "Cantidad máxima de usos: un entero mayor a 0.");
    maxUses = b.maxUses;
  }
  if (b.minPurchase !== null && b.minPurchase !== undefined && b.minPurchase !== "") minPurchase = money(b.minPurchase, "Monto mínimo de compra");
  return { expiresAt, maxUses, minPurchase };
}

async function createCoupon(req, res) {
  await ensureGrowthSchema();
  const b = req.body || {};
  const code = P.normCode(b.code);
  if (typeof b.code !== "string" || /\s/.test(b.code.trim()) || !P.COUPON_CODE_RE.test(code)) throw new HttpError(400, CODE_MSG);
  if (b.kind !== "percent" && b.kind !== "fixed") throw new HttpError(400, "Elegí descuento porcentual o importe fijo.");
  const value = money(b.value, "Valor del descuento");
  if (b.kind === "percent" && (value < 1 || value > P.MAX_COUPON_PERCENT || !Number.isInteger(value))) throw new HttpError(400, `El porcentaje debe ser un entero entre 1 y ${P.MAX_COUPON_PERCENT}.`);
  const { expiresAt, maxUses, minPurchase } = parseCouponLimits(b);
  const scope = b.scope === "products" ? "products" : "all";
  let productIds = [];
  if (scope === "products") {
    if (!Array.isArray(b.productIds) || b.productIds.length === 0 || b.productIds.length > 100 || b.productIds.some((x) => typeof x !== "string" || !ID_RE.test(x))) throw new HttpError(400, "Elegí al menos un producto.");
    productIds = [...new Set(b.productIds)];
  }
  const info = await inTx(async (client) => {
    if ((await client.query(`SELECT id FROM coupons WHERE code = $1`, [code])).rows.length) throw new HttpError(409, "Ya existe un cupón con ese código.");
    for (const pid of productIds) if (!(await client.query(`SELECT id FROM products WHERE id = $1`, [pid])).rows.length) throw new HttpError(400, "Un producto elegido no existe.");
    let ins;
    try {
      ins = await client.query(`INSERT INTO coupons (code, kind, value, expires_at, max_uses, min_purchase, scope, active, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8) RETURNING id`,
        [code, b.kind, value, expiresAt, maxUses, minPurchase, scope, req.admin.username]);
    } catch (err) {
      if (err && (err.code === "23505" || /UNIQUE|duplicate/i.test(err.message || ""))) throw new HttpError(409, "Ya existe un cupón con ese código.");
      throw err;
    }
    for (const pid of productIds) await client.query(`INSERT INTO coupon_products (coupon_id, product_id) VALUES ($1,$2)`, [ins.rows[0].id, pid]);
    return { couponId: ins.rows[0].id, code, kind: b.kind, value, scope, products: productIds.length };
  });
  await A.audit(req.admin.username, "cupon_crear", req.admin.ip, info);
  res.status(201).json({ ok: true, couponId: info.couponId });
}

const couponId = (req) => { const id = Number(req.params.id); if (!Number.isInteger(id) || id < 1) throw new HttpError(400, "Cupón inválido."); return id; };

async function setCouponActive(req, res) {
  await ensureGrowthSchema();
  const id = couponId(req);
  if (typeof (req.body || {}).active !== "boolean") throw new HttpError(400, "Indicá si se activa o se desactiva.");
  const c = (await pool.query(`SELECT id, code FROM coupons WHERE id = $1`, [id])).rows[0];
  if (!c) throw new HttpError(404, "Cupón no encontrado.");
  await pool.query(`UPDATE coupons SET active = $1 WHERE id = $2`, [req.body.active, id]);
  await A.audit(req.admin.username, req.body.active ? "cupon_activar" : "cupon_desactivar", req.admin.ip, { couponId: id, code: c.code });
  res.json({ ok: true });
}

async function editCoupon(req, res) { // solo vencimiento, usos y mínimo; el tipo y el valor no cambian (se crea otro cupón)
  await ensureGrowthSchema();
  const id = couponId(req);
  const b = req.body || {};
  const { expiresAt, maxUses, minPurchase } = parseCouponLimits(b);
  const c = (await pool.query(`SELECT id, code FROM coupons WHERE id = $1`, [id])).rows[0];
  if (!c) throw new HttpError(404, "Cupón no encontrado.");
  const u = await P.couponUsage(pool, id);
  if (maxUses !== null && maxUses < u.confirmed + u.reserved) throw new HttpError(400, `Hay ${u.confirmed} uso(s) confirmado(s) y ${u.reserved} reservado(s): el máximo no puede ser menor.`);
  await pool.query(`UPDATE coupons SET expires_at = $1, max_uses = $2, min_purchase = $3 WHERE id = $4`, [expiresAt, maxUses, minPurchase, id]);
  await A.audit(req.admin.username, "cupon_editar", req.admin.ip, { couponId: id, code: c.code });
  res.json({ ok: true });
}

// Carritos para recuperar: sin compra y sin actividad hace más de 1 hora.
const CART_IDLE_MS = 60 * 60 * 1000;
async function listCarts(req, res) {
  await ensureGrowthSchema();
  const now = Date.now();
  await pool.query(`DELETE FROM abandoned_carts WHERE updated_at < $1`, [new Date(now - 45 * 86400000)]); // retención: 45 días
  const rows = (await pool.query(`SELECT * FROM abandoned_carts WHERE status = 'open' AND updated_at < $1 ORDER BY updated_at DESC LIMIT 200`, [new Date(now - CART_IDLE_MS)])).rows;
  res.json({ carts: rows.map((r) => ({
    id: r.id, updatedAt: new Date(r.updated_at).toISOString(), subtotal: Number(r.subtotal), items: JSON.parse(r.items), consent: !!r.consent,
    // los datos de contacto solo salen si el cliente dio su consentimiento
    contact: r.consent ? { name: r.contact_name, email: r.contact_email, phone: r.contact_phone, consentAt: r.consent_at ? new Date(r.consent_at).toISOString() : null } : null,
    contactedAt: r.contacted_at ? new Date(r.contacted_at).toISOString() : null })) });
}
async function cartContacted(req, res) {
  await ensureGrowthSchema();
  const id = couponId(req);
  await pool.query(`UPDATE abandoned_carts SET contacted_at = $1 WHERE id = $2`, [new Date(), id]);
  await A.audit(req.admin.username, "carrito_contactado", req.admin.ip, { cartId: id });
  res.json({ ok: true });
}
async function cartDelete(req, res) {
  await ensureGrowthSchema();
  const id = couponId(req);
  await pool.query(`DELETE FROM abandoned_carts WHERE id = $1`, [id]);
  await A.audit(req.admin.username, "carrito_borrar", req.admin.ip, { cartId: id });
  res.json({ ok: true });
}

if (A.getConfig().enabled) {
  const guard = [noStore, A.requireAdmin];
  router.get("/admin/offers", ...guard, wrap(listOffers));
  router.post("/admin/offers", ...guard, wrap(createOffer));
  router.post("/admin/offers/:id/cancel", ...guard, wrap(cancelOffer));
  router.get("/admin/coupons", ...guard, wrap(listCoupons));
  router.post("/admin/coupons", ...guard, wrap(createCoupon));
  router.post("/admin/coupons/:id/active", ...guard, wrap(setCouponActive));
  router.post("/admin/coupons/:id/edit", ...guard, wrap(editCoupon));
  router.get("/admin/carts", ...guard, wrap(listCarts));
  router.post("/admin/carts/:id/contacted", ...guard, wrap(cartContacted));
  router.post("/admin/carts/:id/delete", ...guard, wrap(cartDelete));
  Stats.register(router, { pool, A, HttpError, wrap, guard, ensureGrowthSchema });
}

module.exports = router;
