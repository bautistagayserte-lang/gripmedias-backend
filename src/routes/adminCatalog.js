/* =========================================================
   GRIP SPORTS — administración del catálogo (Etapa 3, pasos 1 a 6)
   =========================================================
   Rutas (TODAS exigen sesión de administrador válida):
     GET  /admin/products                 listado de productos con precios y stock por variante
     GET  /admin/products/:id             detalle de un producto + historial de cambios
     POST /admin/products/:id/price       cambia precio y/o precio tachado ("Promo vigente")
     POST /admin/products/:id/stock       cambia el stock de UNA variante (color o producto simple)
     POST /admin/products/:id/active      activa o desactiva un producto (visible / oculto en la tienda)
     POST /admin/products/:id/details     cambia nombre, descripción, marca y/o categoría
     POST /admin/products                 CREA un producto nuevo con sus variantes y stock inicial
     GET  /admin/catalog/history          últimos cambios del catálogo (todos los productos)
     (paso 6: eliminar, fotos, stock por talle y variantes → ver adminCatalogExtra.js)

   Alcance de esta etapa (lo demás queda explícitamente fuera):
   - Solo se ESCRIBE: products.price, products.compare_price, products.active, products.name,
     products.description, products.brand, products.category_id y variants.stock.
     La categoría se ELIGE entre las que ya existen (no se crean ni se renombran categorías).
   - La creación (paso 5) hace INSERT en products y variants, en UNA transacción (o se crea todo
     o no se crea nada). Nunca modifica ni borra filas existentes.
     Nada más de products/variants/categories se modifica. No se crean ni se borran productos.
   - Desactivar NO borra nada: el producto, sus variantes, su stock y sus pedidos quedan intactos.
     Un producto inactivo no se lista en la API pública y orders.js (sin modificar) rechaza
     cualquier compra que lo incluya. Los pedidos ya creados no se ven afectados.
   - Nunca se toca orders, order_items, payments ni los archivos de checkout/pagos/envíos.
   - El stock se cambia con el MISMO bloqueo de fila que usa la compra (SELECT ... FOR UPDATE
     sobre la variante): una compra simultánea y un cambio del panel se ordenan, no se pisan.
     Además el panel manda el valor que vio ("from"): si en el medio hubo una venta, responde
     409 en vez de pisar el stock con un número viejo.
   - Cada cambio queda en admin_catalog_events (fecha, usuario, valor anterior y nuevo) y en
     el registro de auditoría general.
   Solo se registra si ADMIN_USER y ADMIN_PASSWORD_HASH están definidos. */
"use strict";

const express = require("express");
const { pool } = require("../db/pool");
const A = require("../admin/auth");
const Extra = require("./adminCatalogExtra");

const router = express.Router();

// ---------- constantes ----------
const MAX_PRICE = 99999999; // la columna es NUMERIC(12,2)
const MAX_STOCK = 100000;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,99}$/; // ids de producto: slugs como 'remera-termica-calcio'
const HISTORY_LIMIT = 50;
const NAME_MAX = 100;
const BRAND_MAX = 60;
const DESC_MAX = 500;
const MODES = ["color-size-pending", "color-only", "color-qty", "simple-qty", "simple-status"];
const COLOR_MODES = ["color-size-pending", "color-only", "color-qty"];
const MAX_COLORS = 12;
const MAX_SIZES = 10;
const COLOR_NAME_MAX = 30;
const SIZE_MAX = 10;
const TALLE_MAX = 30;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const SIZE_RE = /^[A-Za-z0-9ÁÉÍÓÚÜÑáéíóúüñ][A-Za-z0-9ÁÉÍÓÚÜÑáéíóúüñ./ -]{0,9}$/;

// ---------- esquema (solo tabla NUEVA, idempotente) ----------
const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS admin_catalog_events (
     id            SERIAL PRIMARY KEY,
     at            TIMESTAMPTZ NOT NULL,
     actor         TEXT,
     product_id    TEXT NOT NULL,
     product_name  TEXT,
     variant_id    INTEGER,
     color         TEXT,
     field         TEXT NOT NULL,
     from_value    TEXT,
     to_value      TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_admin_catalog_events_product ON admin_catalog_events (product_id, at)`,
  // Paso 6 (misma definición que db/migrations/002_catalogo_completo.sql; solo CREATE, nunca toca datos)
  `CREATE TABLE IF NOT EXISTS variant_sizes (
     id          SERIAL PRIMARY KEY,
     variant_id  INTEGER NOT NULL REFERENCES variants(id) ON DELETE CASCADE,
     size        TEXT NOT NULL,
     stock       INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
     sort_order  INTEGER NOT NULL DEFAULT 0,
     UNIQUE (variant_id, size)
   )`,
  `CREATE TABLE IF NOT EXISTS product_images (
     id          SERIAL PRIMARY KEY,
     product_id  TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
     public_id   TEXT NOT NULL UNIQUE,
     url         TEXT NOT NULL,
     color       TEXT,
     position    INTEGER NOT NULL DEFAULT 0,
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_product_images_product ON product_images (product_id, position)`,
  `CREATE INDEX IF NOT EXISTS idx_variant_sizes_variant ON variant_sizes (variant_id)`,
];

let schemaPromise = null;
function ensureCatalogSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      for (const sql of SCHEMA_SQL) await pool.query(sql);
    })().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

// ---------- utilidades ----------
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function noStore(req, res, next) {
  res.set("Cache-Control", "no-store");
  res.set("X-Content-Type-Options", "nosniff");
  next();
}

function num(v) {
  return v === null || v === undefined ? null : Number(v);
}

function parseProductId(v) {
  return typeof v === "string" && ID_RE.test(v) ? v : null;
}

/* Número de dinero válido: finito, con a lo sumo 2 decimales, entre 0 y MAX_PRICE.
   Acepta número o texto numérico ("18000", "18000.5"); rechaza todo lo demás. */
function parseMoney(v, label) {
  let n;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && /^\d{1,9}([.,]\d{1,2})?$/.test(v.trim())) n = Number(v.trim().replace(",", "."));
  else throw new HttpError(400, `${label}: ingresá un número válido.`);
  if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) throw new HttpError(400, `${label}: debe estar entre 0 y ${MAX_PRICE}.`);
  if (Math.round(n * 100) / 100 !== n) throw new HttpError(400, `${label}: como máximo 2 decimales.`);
  return n;
}

function parseStock(v, label) {
  if (typeof v !== "number" || !Number.isInteger(v)) throw new HttpError(400, `${label}: ingresá un número entero.`);
  if (v < 0 || v > MAX_STOCK) throw new HttpError(400, `${label}: debe estar entre 0 y ${MAX_STOCK}.`);
  return v;
}

/* Texto libre del catálogo (nombre, marca, descripción). La tienda pública inserta estos textos
   en el HTML, así que se rechaza todo lo que pueda abrir una etiqueta o romper un atributo:
   < > " ` y caracteres de control / invisibles / de dirección de texto. Los espacios y saltos
   de línea se normalizan a un solo espacio. */
const BAD_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;
function cleanText(v, label, { max, required, noQuotes }) {
  if (typeof v !== "string") throw new HttpError(400, `${label}: texto inválido.`);
  const t = v.replace(/[\t\r\n]+/g, " ").replace(/ {2,}/g, " ").trim();
  if (BAD_CHARS_RE.test(t)) throw new HttpError(400, `${label}: contiene caracteres no permitidos.`);
  if (/[<>`]/.test(t) || (noQuotes && t.includes('"'))) {
    throw new HttpError(400, `${label}: no puede contener los símbolos < > \` ${noQuotes ? 'ni comillas dobles (")' : ""}`.trim() + ".");
  }
  if (required && !t) throw new HttpError(400, `${label}: no puede quedar vacío.`);
  if (t.length > max) throw new HttpError(400, `${label}: máximo ${max} caracteres (tiene ${t.length}).`);
  return t;
}
/* Código (id) del producto a partir del nombre: minúsculas, sin tildes, solo a-z 0-9 y guiones. */
function slugify(name) {
  return String(name)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
}
const norm = (v) => (v === null || v === undefined ? "" : String(v));

function money(n) {
  return n === null || n === undefined ? null : String(n);
}

function shapeVariant(v) {
  return { id: v.id, color: v.color, colorHex: v.color_hex, stock: Number(v.stock) };
}

function shapeProduct(p, variants) {
  const vs = variants.map(shapeVariant);
  return {
    id: p.id,
    name: p.name,
    brand: p.brand,
    category: p.category_name,
    mode: p.mode,
    price: num(p.price),
    comparePrice: num(p.compare_price),
    active: !!p.active,
    stockTotal: vs.reduce((a, v) => a + v.stock, 0),
    variants: vs,
  };
}

function shapeEvent(e) {
  return {
    id: e.id,
    at: e.at,
    actor: e.actor,
    productId: e.product_id,
    productName: e.product_name,
    variantId: e.variant_id,
    color: e.color,
    field: e.field,
    from: e.from_value,
    to: e.to_value,
  };
}

const PRODUCT_COLS = `p.id, p.name, p.brand, p.description, p.category_id, p.mode, p.price, p.compare_price, p.active, c.name AS category_name`;

// ---------- lecturas ----------
async function listProducts(req, res) {
  await ensureCatalogSchema();
  const categories = (await pool.query(`SELECT id, name FROM categories ORDER BY sort_order, id`)).rows;
  const prods = (
    await pool.query(
      `SELECT ${PRODUCT_COLS}
       FROM products p JOIN categories c ON c.id = p.category_id
       ORDER BY c.sort_order, p.name`
    )
  ).rows;
  const vars = (await pool.query(`SELECT id, product_id, color, color_hex, stock FROM variants ORDER BY id`)).rows;
  const byProduct = {};
  for (const v of vars) (byProduct[v.product_id] = byProduct[v.product_id] || []).push(v);
  res.json({
    products: prods.map((p) => shapeProduct(p, byProduct[p.id] || [])),
    categories: categories.map((c) => ({ id: c.id, name: c.name })),
  });
}

async function loadProduct(id) {
  const p = (
    await pool.query(
      `SELECT ${PRODUCT_COLS}
       FROM products p JOIN categories c ON c.id = p.category_id
       WHERE p.id = $1`,
      [id]
    )
  ).rows[0];
  if (!p) return null;
  const vars = (await pool.query(`SELECT id, product_id, color, color_hex, stock FROM variants WHERE product_id = $1 ORDER BY id`, [id])).rows;
  const hist = (
    await pool.query(
      `SELECT id, at, actor, product_id, product_name, variant_id, color, field, from_value, to_value
       FROM admin_catalog_events WHERE product_id = $1 ORDER BY at DESC, id DESC LIMIT ${HISTORY_LIMIT}`,
      [id]
    )
  ).rows;
  const cats = (await pool.query(`SELECT id, name FROM categories ORDER BY sort_order, id`)).rows;
  const extra = await Extra.loadExtras(pool, id);
  const shaped = shapeProduct(p, vars);
  shaped.variants = shaped.variants.map((v) => ({ ...v, sizeStock: extra.sizeStock ? extra.sizeStock[v.id] || null : null, orders: extra.sold ? extra.sold[v.id] || 0 : 0 }));
  delete extra.sizeStock;
  delete extra.sold;
  return {
    ...shaped,
    ...extra,
    description: p.description === null ? "" : p.description,
    categoryId: p.category_id,
    categories: cats.map((c) => ({ id: c.id, name: c.name })),
    history: hist.map(shapeEvent),
  };
}

async function getProduct(req, res) {
  await ensureCatalogSchema();
  const id = parseProductId(req.params.id);
  if (!id) throw new HttpError(400, "Producto inválido");
  const product = await loadProduct(id);
  if (!product) throw new HttpError(404, "Producto no encontrado");
  res.json({ product });
}

async function catalogHistory(req, res) {
  await ensureCatalogSchema();
  const rows = (
    await pool.query(
      `SELECT id, at, actor, product_id, product_name, variant_id, color, field, from_value, to_value
       FROM admin_catalog_events ORDER BY at DESC, id DESC LIMIT ${HISTORY_LIMIT}`
    )
  ).rows;
  res.json({ events: rows.map(shapeEvent) });
}

// ---------- escrituras ----------
function addEvent(client, actor, product, variant, field, from, to) {
  return client.query(
    `INSERT INTO admin_catalog_events (at, actor, product_id, product_name, variant_id, color, field, from_value, to_value)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      new Date(),
      actor,
      product.id,
      String(product.name || "").slice(0, 200),
      variant ? variant.id : null,
      variant ? variant.color : null,
      field,
      from === null || from === undefined ? null : String(from),
      to === null || to === undefined ? null : String(to),
    ]
  );
}

async function inTx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch (_) { /* nada */ }
    throw err;
  } finally {
    client.release();
  }
}

async function changePrice(req, res) {
  await ensureCatalogSchema();
  const id = parseProductId(req.params.id);
  if (!id) throw new HttpError(400, "Producto inválido");
  const body = req.body || {};
  const hasPrice = body.price !== undefined;
  const hasCompare = body.comparePrice !== undefined;
  if (!hasPrice && !hasCompare) throw new HttpError(400, "No hay nada para guardar.");
  if (!body.from || typeof body.from !== "object") throw new HttpError(400, "Falta el valor anterior (recargá el producto).");

  const newPrice = hasPrice ? parseMoney(body.price, "Precio") : undefined;
  if (hasPrice && newPrice <= 0) throw new HttpError(400, "Precio: debe ser mayor a 0.");
  // comparePrice: null o "" = quitar la promo
  let newCompare;
  if (hasCompare) {
    newCompare = body.comparePrice === null || body.comparePrice === "" ? null : parseMoney(body.comparePrice, "Precio tachado");
  }
  const fromPrice = body.from.price === undefined ? undefined : parseMoney(body.from.price, "Precio anterior");
  const fromCompare =
    body.from.comparePrice === undefined ? undefined : body.from.comparePrice === null ? null : parseMoney(body.from.comparePrice, "Precio tachado anterior");

  const info = await inTx(async (client) => {
    const p = (await client.query(`SELECT id, name, price, compare_price FROM products WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!p) throw new HttpError(404, "Producto no encontrado");
    const curPrice = Number(p.price);
    const curCompare = num(p.compare_price);

    if (fromPrice !== undefined && fromPrice !== curPrice) throw new HttpError(409, "El precio cambió mientras editabas. Recargá el producto y volvé a intentar.");
    if (fromCompare !== undefined && fromCompare !== curCompare) throw new HttpError(409, "El precio tachado cambió mientras editabas. Recargá el producto y volvé a intentar.");

    const finalPrice = hasPrice ? newPrice : curPrice;
    const finalCompare = hasCompare ? newCompare : curCompare;
    if (finalCompare !== null && finalCompare <= finalPrice) {
      throw new HttpError(400, "El precio tachado tiene que ser mayor que el precio de venta. Si no hay promo, dejalo vacío.");
    }

    const changed = [];
    if (finalPrice !== curPrice) {
      await client.query(`UPDATE products SET price = $1 WHERE id = $2`, [finalPrice, id]);
      await addEvent(client, req.admin.username, p, null, "precio", money(curPrice), money(finalPrice));
      changed.push("precio");
    }
    if (finalCompare !== curCompare) {
      await client.query(`UPDATE products SET compare_price = $1 WHERE id = $2`, [finalCompare, id]);
      await addEvent(client, req.admin.username, p, null, "precio_tachado", money(curCompare), money(finalCompare));
      changed.push("precio_tachado");
    }
    return { productId: id, changed, price: [curPrice, finalPrice], comparePrice: [curCompare, finalCompare] };
  });

  if (info.changed.length) await A.audit(req.admin.username, "catalogo_precio", req.admin.ip, info);
  res.json({ product: await loadProduct(id), changed: info.changed });
}

async function changeStock(req, res) {
  await ensureCatalogSchema();
  const id = parseProductId(req.params.id);
  if (!id) throw new HttpError(400, "Producto inválido");
  const body = req.body || {};
  if (!Number.isInteger(body.variantId) || body.variantId < 1) throw new HttpError(400, "Variante inválida.");
  const from = parseStock(body.from, "Stock anterior");
  const to = parseStock(body.to, "Stock nuevo");

  const info = await inTx(async (client) => {
    const p = (await client.query(`SELECT id, name FROM products WHERE id = $1`, [id])).rows[0];
    if (!p) throw new HttpError(404, "Producto no encontrado");
    // Mismo bloqueo que usa la compra (orders.js): fila de la variante FOR UPDATE.
    const v = (await client.query(`SELECT id, color, stock FROM variants WHERE id = $1 AND product_id = $2 FOR UPDATE`, [body.variantId, id])).rows[0];
    if (!v) throw new HttpError(404, "La variante no pertenece a este producto.");
    const tracked = Number((await client.query(`SELECT COUNT(*) AS n FROM variant_sizes WHERE variant_id = $1`, [v.id])).rows[0].n);
    if (tracked > 0) throw new HttpError(409, "Este color usa stock por talle: cambialo desde “Stock por talle”.");
    const cur = Number(v.stock);
    if (cur !== from) {
      throw new HttpError(409, `El stock cambió mientras editabas (ahora hay ${cur}). Revisá el número y volvé a guardarlo.`);
    }
    if (to === cur) return { productId: id, changed: false };
    await client.query(`UPDATE variants SET stock = $1 WHERE id = $2`, [to, v.id]);
    await addEvent(client, req.admin.username, p, v, "stock", cur, to);
    return { productId: id, variantId: v.id, color: v.color, stock: [cur, to], changed: true };
  });

  if (info.changed) await A.audit(req.admin.username, "catalogo_stock", req.admin.ip, info);
  res.json({ product: await loadProduct(id), changed: info.changed });
}

async function changeActive(req, res) {
  await ensureCatalogSchema();
  const id = parseProductId(req.params.id);
  if (!id) throw new HttpError(400, "Producto inválido");
  const body = req.body || {};
  if (typeof body.active !== "boolean") throw new HttpError(400, "Indicá si el producto queda activo o inactivo.");
  if (typeof body.from !== "boolean") throw new HttpError(400, "Falta el estado anterior (recargá el producto).");

  const info = await inTx(async (client) => {
    const p = (await client.query(`SELECT id, name, active FROM products WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!p) throw new HttpError(404, "Producto no encontrado");
    const cur = !!p.active;
    if (cur !== body.from) throw new HttpError(409, "El estado del producto cambió mientras editabas. Recargá el producto y volvé a intentar.");
    if (body.active === cur) return { productId: id, changed: false };
    if (!body.active) {
      // La tienda se apoya en que la API devuelva al menos un producto activo.
      const n = (await client.query(`SELECT COUNT(*) AS n FROM products WHERE active = $1`, [true])).rows[0].n;
      if (Number(n) <= 1) throw new HttpError(409, "No se puede desactivar el último producto activo: la tienda quedaría vacía.");
    }
    await client.query(`UPDATE products SET active = $1 WHERE id = $2`, [body.active, id]);
    await addEvent(client, req.admin.username, p, null, "activo", cur ? "Activo" : "Inactivo", body.active ? "Activo" : "Inactivo");
    return { productId: id, changed: true, active: [cur, body.active] };
  });

  if (info.changed) await A.audit(req.admin.username, "catalogo_activo", req.admin.ip, info);
  res.json({ product: await loadProduct(id), changed: info.changed });
}

async function changeDetails(req, res) {
  await ensureCatalogSchema();
  const id = parseProductId(req.params.id);
  if (!id) throw new HttpError(400, "Producto inválido");
  const body = req.body || {};
  const from = body.from;
  if (!from || typeof from !== "object") throw new HttpError(400, "Falta el valor anterior (recargá el producto).");

  // Solo estos cuatro campos; cualquier otro se ignora. Cada campo enviado exige su valor anterior.
  const want = {};
  if (body.name !== undefined) want.name = cleanText(body.name, "Nombre", { max: NAME_MAX, required: true, noQuotes: true });
  if (body.brand !== undefined) want.brand = cleanText(body.brand, "Marca", { max: BRAND_MAX, required: false, noQuotes: true });
  if (body.description !== undefined) want.description = cleanText(body.description, "Descripción", { max: DESC_MAX, required: false, noQuotes: false });
  if (body.categoryId !== undefined) {
    if (!Number.isInteger(body.categoryId) || body.categoryId < 1) throw new HttpError(400, "Categoría inválida.");
    want.categoryId = body.categoryId;
  }
  const fields = Object.keys(want);
  if (!fields.length) throw new HttpError(400, "No hay nada para guardar.");
  for (const f of fields) {
    if (from[f] === undefined) throw new HttpError(400, "Falta el valor anterior (recargá el producto).");
  }

  const info = await inTx(async (client) => {
    const p = (await client.query(`SELECT id, name, brand, description, category_id FROM products WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!p) throw new HttpError(404, "Producto no encontrado");
    const cur = { name: norm(p.name), brand: norm(p.brand), description: norm(p.description), categoryId: p.category_id };

    for (const f of fields) {
      const sent = f === "categoryId" ? from[f] : norm(from[f]);
      if (sent !== cur[f]) throw new HttpError(409, "Este producto cambió mientras lo editabas. Recargalo y volvé a intentar.");
    }

    let newCatName = null;
    let oldCatName = null;
    if (want.categoryId !== undefined) {
      const c = (await client.query(`SELECT id, name FROM categories WHERE id = $1`, [want.categoryId])).rows[0];
      if (!c) throw new HttpError(400, "La categoría elegida no existe.");
      newCatName = c.name;
      oldCatName = (await client.query(`SELECT name FROM categories WHERE id = $1`, [cur.categoryId])).rows[0];
      oldCatName = oldCatName ? oldCatName.name : null;
    }

    // Solo se actualizan las columnas que realmente cambian, en orden fijo.
    const COLS = [["name", "name"], ["description", "description"], ["brand", "brand"], ["categoryId", "category_id"]];
    const sets = [];
    const params = [];
    const changed = [];
    for (const [key, col] of COLS) {
      if (want[key] === undefined) continue;
      if (want[key] === cur[key]) continue;
      params.push(key === "categoryId" || key === "name" ? want[key] : want[key] === "" ? null : want[key]);
      sets.push(`${col} = $${params.length}`);
      changed.push(key);
    }
    if (!sets.length) return { productId: id, changed: [] };
    params.push(id);
    await client.query(`UPDATE products SET ${sets.join(", ")} WHERE id = $${params.length}`, params);

    const LABEL = { name: "nombre", description: "descripcion", brand: "marca", categoryId: "categoria" };
    for (const key of changed) {
      const fromV = key === "categoryId" ? oldCatName : cur[key];
      const toV = key === "categoryId" ? newCatName : want[key];
      await addEvent(client, req.admin.username, p, null, LABEL[key], fromV, toV);
    }
    return { productId: id, changed: changed.map((k) => LABEL[k]) };
  });

  if (info.changed.length) await A.audit(req.admin.username, "catalogo_datos", req.admin.ip, info); // solo qué campos, no los textos
  res.json({ product: await loadProduct(id), changed: info.changed });
}

async function createProduct(req, res) {
  await ensureCatalogSchema();
  const b = req.body || {};
  if (typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "Datos inválidos.");

  const name = cleanText(b.name, "Nombre", { max: NAME_MAX, required: true, noQuotes: true });
  const brand = b.brand === undefined || b.brand === null ? "" : cleanText(b.brand, "Marca", { max: BRAND_MAX, required: false, noQuotes: true });
  const description = b.description === undefined || b.description === null ? "" : cleanText(b.description, "Descripción", { max: DESC_MAX, required: false, noQuotes: false });
  if (!Number.isInteger(b.categoryId) || b.categoryId < 1) throw new HttpError(400, "Elegí una categoría.");
  if (!MODES.includes(b.mode)) throw new HttpError(400, "Elegí el tipo de producto.");
  const price = parseMoney(b.price, "Precio");
  if (price <= 0) throw new HttpError(400, "Precio: debe ser mayor a 0.");
  let comparePrice = null;
  if (b.comparePrice !== undefined && b.comparePrice !== null && b.comparePrice !== "") {
    comparePrice = parseMoney(b.comparePrice, "Precio anterior");
    if (comparePrice <= price) throw new HttpError(400, "El precio anterior tiene que ser mayor que el precio de venta. Si no hay promo, dejalo vacío.");
  }
  if (b.active !== undefined && typeof b.active !== "boolean") throw new HttpError(400, "Estado inválido.");
  const active = b.active === true;

  const slug = slugify(name);
  if (!slug || !ID_RE.test(slug)) throw new HttpError(400, "Nombre: tiene que incluir letras o números.");

  // Variantes según el modo (misma estructura que ya usa la tienda y orders.js).
  const variants = [];
  let sizes = null;
  let talle = null;
  if (COLOR_MODES.includes(b.mode)) {
    if (!Array.isArray(b.colors) || b.colors.length < 1) throw new HttpError(400, "Cargá al menos un color con su stock.");
    if (b.colors.length > MAX_COLORS) throw new HttpError(400, `Como máximo ${MAX_COLORS} colores.`);
    const seen = new Set();
    b.colors.forEach((c, i) => {
      if (!c || typeof c !== "object" || Array.isArray(c)) throw new HttpError(400, `Color ${i + 1}: datos inválidos.`);
      const cname = cleanText(c.name, `Color ${i + 1}: nombre`, { max: COLOR_NAME_MAX, required: true, noQuotes: true });
      if (typeof c.hex !== "string" || !HEX_RE.test(c.hex)) throw new HttpError(400, `Color “${cname}”: elegí un color válido.`);
      const key = cname.toLowerCase();
      if (seen.has(key)) throw new HttpError(400, `El color “${cname}” está repetido.`);
      seen.add(key);
      variants.push({ color: cname, hex: c.hex.toUpperCase(), stock: parseStock(c.stock, `Stock de “${cname}”`) });
    });
    if (b.mode === "color-size-pending") {
      if (!Array.isArray(b.sizes) || b.sizes.length < 1) throw new HttpError(400, "Cargá al menos un talle.");
      if (b.sizes.length > MAX_SIZES) throw new HttpError(400, `Como máximo ${MAX_SIZES} talles.`);
      sizes = [];
      for (const sz of b.sizes) {
        if (typeof sz !== "string") throw new HttpError(400, "Talle inválido.");
        const t = sz.trim().replace(/ {2,}/g, " ");
        if (!SIZE_RE.test(t) || t.length > SIZE_MAX) throw new HttpError(400, `Talle “${t.slice(0, 15)}” inválido (hasta ${SIZE_MAX} caracteres: letras, números, . / -).`);
        if (sizes.some((x) => x.toLowerCase() === t.toLowerCase())) throw new HttpError(400, `El talle “${t}” está repetido.`);
        sizes.push(t);
      }
    }
    if (b.mode === "color-qty") {
      talle = cleanText(b.talle, "Talle único", { max: TALLE_MAX, required: true, noQuotes: true });
    }
  } else {
    // Producto único: se carga la cantidad REAL (0 = sin stock, más de 0 = disponible), en ambos modos.
    const st = parseStock(b.stock, "Stock");
    variants.push({ color: null, hex: null, stock: st });
  }

  const info = await inTx(async (client) => {
    const cat = (await client.query(`SELECT id, name FROM categories WHERE id = $1`, [b.categoryId])).rows[0];
    if (!cat) throw new HttpError(400, "La categoría elegida no existe.");

    // Duplicados: mismo código o mismo nombre (sin importar mayúsculas ni tildes).
    const existing = (await client.query(`SELECT id, name FROM products`)).rows;
    if (existing.some((r) => r.id === slug || slugify(r.name) === slug)) {
      throw new HttpError(409, "Ya existe un producto con ese nombre. Usá un nombre distinto.");
    }

    try {
      await client.query(
        `INSERT INTO products (id, category_id, brand, name, description, mode, price, compare_price, talle_unico, sizes, size_stock_pending, active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [slug, cat.id, brand === "" ? null : brand, name, description === "" ? null : description, b.mode, price, comparePrice, talle, sizes, b.mode === "color-size-pending", active]
      );
    } catch (err) {
      if (err && (err.code === "23505" || /UNIQUE|duplicate/i.test(err.message || ""))) throw new HttpError(409, "Ya existe un producto con ese nombre. Usá un nombre distinto.");
      throw err;
    }
    const prod = { id: slug, name };
    const created = [];
    for (const v of variants) {
      await client.query(`INSERT INTO variants (product_id, color, color_hex, stock) VALUES ($1,$2,$3,$4)`, [slug, v.color, v.hex, v.stock]);
    }
    await addEvent(client, req.admin.username, prod, null, "creado", null, `${active ? "Activo" : "Inactivo"} · ${b.mode} · ${cat.name}`);
    for (const v of variants) {
      await addEvent(client, req.admin.username, prod, { id: null, color: v.color }, "stock", null, v.stock);
      created.push(v.color);
    }
    return { productId: slug, mode: b.mode, category: cat.name, active, variants: variants.length };
  });

  await A.audit(req.admin.username, "catalogo_crear", req.admin.ip, info); // sin textos libres
  res.status(201).json({ product: await loadProduct(info.productId), created: true });
}

// ---------- categorías nuevas (solo crear; no se renombran ni se borran) ----------
const CAT_NAME_MAX = 40;
const CAT_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} .,()\/+-]*$/u; // sin < > & comillas: el nombre se usa en la tienda
const catKey = (v) => String(v).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

async function createCategory(req, res) {
  await ensureCatalogSchema();
  const b = req.body || {};
  const name = cleanText(b.name, "Nombre de la categoría", { max: CAT_NAME_MAX, required: true, noQuotes: true });
  if (name.length < 2 || !CAT_NAME_RE.test(name)) {
    throw new HttpError(400, "Nombre de la categoría: usá letras, números y espacios (también . , ( ) / + -), mínimo 2 caracteres.");
  }
  const dupMsg = "Ya existe una categoría con ese nombre (sin importar mayúsculas, tildes o espacios).";
  const info = await inTx(async (client) => {
    const rows = (await client.query(`SELECT id, name, sort_order FROM categories`)).rows;
    const key = catKey(name);
    if (rows.some((r) => catKey(r.name) === key)) throw new HttpError(409, dupMsg);
    const next = rows.reduce((m, r) => Math.max(m, Number(r.sort_order) || 0), -1) + 1;
    try {
      const ins = await client.query(`INSERT INTO categories (name, sort_order) VALUES ($1, $2) RETURNING id`, [name, next]);
      return { categoryId: ins.rows[0].id };
    } catch (err) {
      if (err && (err.code === "23505" || /UNIQUE|duplicate/i.test(err.message || ""))) throw new HttpError(409, dupMsg);
      throw err;
    }
  });
  await A.audit(req.admin.username, "catalogo_categoria_crear", req.admin.ip, info); // sin textos libres
  const categories = (await pool.query(`SELECT id, name FROM categories ORDER BY sort_order, id`)).rows.map((c) => ({ id: c.id, name: c.name }));
  res.status(201).json({ category: { id: info.categoryId, name }, categories });
}

// ---------- envoltorio de errores ----------
function wrap(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
      console.error("[admin/catalog]", err.message); // sin datos de clientes
      res.status(503).json({ error: "No se pudo completar la operación. Probá de nuevo." });
    }
  };
}

if (A.getConfig().enabled) {
  router.get("/admin/products", noStore, A.requireAdmin, wrap(listProducts));
  router.get("/admin/catalog/history", noStore, A.requireAdmin, wrap(catalogHistory));
  router.get("/admin/products/:id", noStore, A.requireAdmin, wrap(getProduct));
  router.post("/admin/products/:id/price", noStore, A.requireAdmin, wrap(changePrice));
  router.post("/admin/products/:id/stock", noStore, A.requireAdmin, wrap(changeStock));
  router.post("/admin/products/:id/active", noStore, A.requireAdmin, wrap(changeActive));
  router.post("/admin/products/:id/details", noStore, A.requireAdmin, wrap(changeDetails));
  router.post("/admin/products", noStore, A.requireAdmin, wrap(createProduct));
  router.post("/admin/categories", noStore, A.requireAdmin, wrap(createCategory));
  Extra.register(router, {
    pool, A, HttpError, cleanText, parseStock, parseProductId, inTx, addEvent, loadProduct, ensureCatalogSchema, wrap, noStore,
    HEX_RE, SIZE_RE, COLOR_NAME_MAX, MAX_COLORS, MAX_SIZES, SIZE_MAX, TALLE_MAX,
  });
}

module.exports = router;
