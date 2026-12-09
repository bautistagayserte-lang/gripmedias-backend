/* =========================================================
   GRIP SPORTS — administración del catálogo, Etapa 3 (paso 6 consolidado)
   =========================================================
   Se registra desde adminCatalog.js (comparte sesión, historial, auditoría y utilidades).
   Rutas (TODAS exigen sesión de administrador):
     POST /admin/products/:id/delete                     elimina un producto SIN pedidos (si no, solo desactivar)
     POST /admin/products/:id/size-stock                 stock independiente por talle de UN color
     POST /admin/products/:id/sizes                      agrega / quita talles (o cambia el talle único)
     POST /admin/products/:id/variants                   agrega un color
     POST /admin/products/:id/variants/:vid/edit         cambia nombre y/o color de un color existente
     POST /admin/products/:id/variants/:vid/delete       quita un color SIN pedidos
     POST /admin/products/:id/images/sign                firma una subida directa a Cloudinary
     POST /admin/products/:id/images                     registra una foto ya subida
     POST /admin/products/:id/images/:imgId/main         la hace foto principal
     POST /admin/products/:id/images/:imgId/move         la sube o baja en el orden
     POST /admin/products/:id/images/:imgId/color        la asocia a un color (o a ninguno)
     POST /admin/products/:id/images/:imgId/delete       la elimina

   Reglas de seguridad:
   - Nada de pedidos, pagos ni envíos se toca (order_items solo se LEE para saber si hay ventas).
   - Un producto o color con ventas NUNCA se borra (se verifica en el servidor y además lo
     impide la base con las claves foráneas de order_items).
   - Stock por talle: variants.stock sigue siendo la SUMA de los talles de ese color, así la API
     pública y todo lo anterior siguen funcionando. Se usa el mismo orden de bloqueo que la
     compra (primero la variante, después sus talles).
   - Las fotos viven en Cloudinary. El navegador sube directo con una firma de un solo uso
     (el secreto nunca sale del servidor); el servidor arma él mismo la URL a partir de los
     datos validados, nunca guarda una URL enviada por el navegador.
   ========================================================= */
const crypto = require("crypto");

const MAX_IMAGES = 10;
const IMG_FORMATS = ["jpg", "jpeg", "png", "webp"];
const MAX_TOTAL_STOCK = 1000000;

function cloudConfig() {
  const cloud = process.env.CLOUDINARY_CLOUD_NAME || "";
  const key = process.env.CLOUDINARY_API_KEY || "";
  const secret = process.env.CLOUDINARY_API_SECRET || "";
  if (!/^[a-z0-9_-]{2,60}$/i.test(cloud) || !/^\d{6,20}$/.test(key) || secret.length < 10) return null;
  return { cloud, key, secret };
}
const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");

function register(router, ctx) {
  const { pool, A, HttpError, cleanText, parseStock, parseProductId, inTx, addEvent, loadProduct, ensureCatalogSchema, wrap, noStore,
    HEX_RE, SIZE_RE, COLOR_NAME_MAX, MAX_COLORS, MAX_SIZES, SIZE_MAX, TALLE_MAX } = ctx;
  const guard = [noStore, A.requireAdmin];
  const post = (path, fn) => router.post(path, ...guard, wrap(fn));

  function pid(req) {
    const id = parseProductId(req.params.id);
    if (!id) throw new HttpError(400, "Producto inválido");
    return id;
  }
  function intParam(v, label) {
    if (typeof v !== "string" || !/^\d{1,9}$/.test(v)) throw new HttpError(400, `${label} inválido`);
    return Number(v);
  }
  // FOR NO KEY UPDATE (y no FOR UPDATE): no choca con el KEY SHARE que toma una compra al
  // registrar el pedido, así que panel y compras no se bloquean entre sí.
  async function lockProduct(client, id) {
    const p = (await client.query(`SELECT id, name, mode, sizes, talle_unico, active FROM products WHERE id = $1 FOR NO KEY UPDATE`, [id])).rows[0];
    if (!p) throw new HttpError(404, "Producto no encontrado");
    p.sizes = Array.isArray(p.sizes) ? p.sizes : [];
    return p;
  }
  const sizesOf = async (client, variantId) =>
    (await client.query(`SELECT id, size, stock FROM variant_sizes WHERE variant_id = $1 ORDER BY sort_order, id`, [variantId])).rows;
  /* El flag size_stock_pending queda en false solo si TODOS los colores tienen stock por talle. */
  async function refreshPending(client, p) {
    if (p.mode !== "color-size-pending") return;
    const vs = (await client.query(`SELECT id FROM variants WHERE product_id = $1`, [p.id])).rows;
    let all = vs.length > 0;
    for (const v of vs) {
      const n = (await client.query(`SELECT COUNT(*) AS n FROM variant_sizes WHERE variant_id = $1`, [v.id])).rows[0].n;
      if (Number(n) === 0) all = false;
    }
    await client.query(`UPDATE products SET size_stock_pending = $1 WHERE id = $2`, [!all, p.id]);
  }
  const orderCountOf = async (client, id) =>
    Number((await client.query(`SELECT COUNT(*) AS n FROM order_items WHERE product_id = $1`, [id])).rows[0].n);

  function parseSizeList(list) {
    if (!Array.isArray(list) || list.length < 1) throw new HttpError(400, "Cargá al menos un talle.");
    if (list.length > MAX_SIZES) throw new HttpError(400, `Como máximo ${MAX_SIZES} talles.`);
    const out = [];
    for (const sz of list) {
      if (typeof sz !== "string") throw new HttpError(400, "Talle inválido.");
      const t = sz.trim().replace(/ {2,}/g, " ");
      if (!SIZE_RE.test(t) || t.length > SIZE_MAX) throw new HttpError(400, `Talle “${t.slice(0, 15)}” inválido (hasta ${SIZE_MAX} caracteres: letras, números, . / -).`);
      if (out.some((x) => x.toLowerCase() === t.toLowerCase())) throw new HttpError(400, `El talle “${t}” está repetido.`);
      out.push(t);
    }
    return out;
  }
  /* stocks: { talle: entero } con EXACTAMENTE los talles del producto. */
  function parseStocks(obj, sizes) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new HttpError(400, "Stock por talle inválido.");
    const keys = Object.keys(obj);
    if (keys.length !== sizes.length || !sizes.every((s) => Object.prototype.hasOwnProperty.call(obj, s))) {
      throw new HttpError(400, "Cargá el stock de todos los talles del producto.");
    }
    const out = {};
    let total = 0;
    for (const s of sizes) {
      out[s] = parseStock(obj[s], `Stock del talle ${s}`);
      total += out[s];
    }
    if (total > MAX_TOTAL_STOCK) throw new HttpError(400, "El stock total es demasiado grande.");
    return out;
  }

  // ---------- eliminar producto ----------
  post("/admin/products/:id/delete", async (req, res) => {
    await ensureCatalogSchema();
    const id = pid(req);
    if (!req.body || req.body.confirm !== "ELIMINAR") throw new HttpError(400, "Falta la confirmación (escribí ELIMINAR).");
    const info = await inTx(async (client) => {
      const p = await lockProduct(client, id);
      const vs = (await client.query(`SELECT id, color, stock FROM variants WHERE product_id = $1 FOR UPDATE`, [id])).rows;
      const n = await orderCountOf(client, id);
      if (n > 0) {
        throw new HttpError(409, `No se puede eliminar: tiene ${n} ítem${n === 1 ? "" : "s"} en pedidos. Para sacarlo de la tienda, desactivalo.`);
      }
      const imgs = (await client.query(`SELECT public_id FROM product_images WHERE product_id = $1`, [id])).rows;
      for (const v of vs) await client.query(`DELETE FROM variant_sizes WHERE variant_id = $1`, [v.id]);
      await client.query(`DELETE FROM product_images WHERE product_id = $1`, [id]);
      await client.query(`DELETE FROM variants WHERE product_id = $1`, [id]);
      await client.query(`DELETE FROM products WHERE id = $1`, [id]);
      const stock = vs.reduce((a, v) => a + Number(v.stock), 0);
      await addEvent(client, req.admin.username, p, null, "eliminado", `${p.active ? "Activo" : "Inactivo"} · ${p.mode} · stock ${stock}`, null);
      return { productId: id, variants: vs.length, images: imgs.length, publicIds: imgs.map((r) => r.public_id) };
    });
    const cloud = await destroyMany(info.publicIds);
    await A.audit(req.admin.username, "catalogo_eliminar", req.admin.ip, { productId: info.productId, variants: info.variants, images: info.images });
    res.json({ deleted: true, productId: id, cloudCleanup: cloud });
  });

  // ---------- stock por talle ----------
  post("/admin/products/:id/size-stock", async (req, res) => {
    await ensureCatalogSchema();
    const id = pid(req);
    const b = req.body || {};
    if (!Number.isInteger(b.variantId) || b.variantId < 1) throw new HttpError(400, "Variante inválida.");
    const info = await inTx(async (client) => {
      const p = await lockProduct(client, id);
      if (p.mode !== "color-size-pending" || p.sizes.length === 0) throw new HttpError(400, "Este producto no usa talles.");
      const v = (await client.query(`SELECT id, color, stock FROM variants WHERE id = $1 AND product_id = $2 FOR UPDATE`, [b.variantId, id])).rows[0];
      if (!v) throw new HttpError(404, "El color no pertenece a este producto.");
      const stocks = parseStocks(b.stocks, p.sizes);
      const rows = await sizesOf(client, v.id);
      if (rows.length === 0) {
        if (b.from !== null && b.from !== undefined) throw new HttpError(409, "El stock por talle cambió mientras editabas. Recargá la página.");
      } else {
        const cur = {};
        rows.forEach((r) => (cur[r.size] = Number(r.stock)));
        const from = b.from;
        if (!from || typeof from !== "object" || p.sizes.some((s) => from[s] !== cur[s])) {
          throw new HttpError(409, "El stock por talle cambió mientras editabas (hubo una venta u otro cambio). Recargá y volvé a guardarlo.");
        }
      }
      const total = p.sizes.reduce((a, s) => a + stocks[s], 0);
      const oldTotal = Number(v.stock);
      const events = [];
      let idx = 0;
      for (const s of p.sizes) {
        const ex = rows.find((r) => r.size === s);
        if (ex) {
          if (Number(ex.stock) !== stocks[s]) {
            await client.query(`UPDATE variant_sizes SET stock = $1, sort_order = $2 WHERE id = $3`, [stocks[s], idx, ex.id]);
            events.push([s, ex.stock, stocks[s]]);
          } else if (ex.sort_order !== idx) {
            await client.query(`UPDATE variant_sizes SET sort_order = $1 WHERE id = $2`, [idx, ex.id]);
          }
        } else {
          await client.query(`INSERT INTO variant_sizes (variant_id, size, stock, sort_order) VALUES ($1,$2,$3,$4)`, [v.id, s, stocks[s], idx]);
          events.push([s, null, stocks[s]]);
        }
        idx++;
      }
      if (events.length === 0 && rows.length > 0) return { productId: id, changed: false };
      await client.query(`UPDATE variants SET stock = $1 WHERE id = $2`, [total, v.id]);
      if (rows.length === 0) await addEvent(client, req.admin.username, p, v, "stock_talle", `Sin stock por talle (total ${oldTotal})`, `Activado (total ${total})`);
      for (const [s, a, c] of events) await addEvent(client, req.admin.username, p, v, "stock_talle", a === null ? null : `${s}: ${a}`, `${s}: ${c}`);
      if (oldTotal !== total) await addEvent(client, req.admin.username, p, v, "stock", oldTotal, total);
      await refreshPending(client, p);
      return { productId: id, variantId: v.id, enabled: rows.length === 0, total: [oldTotal, total], changed: true };
    });
    if (info.changed) await A.audit(req.admin.username, "catalogo_stock_talle", req.admin.ip, info);
    res.json({ product: await loadProduct(id), changed: info.changed });
  });

  // ---------- talles / talle único ----------
  post("/admin/products/:id/sizes", async (req, res) => {
    await ensureCatalogSchema();
    const id = pid(req);
    const b = req.body || {};
    const info = await inTx(async (client) => {
      const p = await lockProduct(client, id);
      if (p.mode === "color-qty") {
        const talle = cleanText(b.talle, "Talle único", { max: TALLE_MAX, required: true, noQuotes: true });
        if (talle === (p.talle_unico || "")) return { productId: id, changed: false };
        await client.query(`UPDATE products SET talle_unico = $1 WHERE id = $2`, [talle, id]);
        await addEvent(client, req.admin.username, p, null, "talle", p.talle_unico, talle);
        return { productId: id, changed: true, field: "talle" };
      }
      if (p.mode !== "color-size-pending") throw new HttpError(400, "Este producto no usa talles.");
      const next = parseSizeList(b.sizes);
      const removed = p.sizes.filter((s) => !next.some((n) => n === s));
      const added = next.filter((n) => !p.sizes.some((s) => s === n));
      const vs = (await client.query(`SELECT id, color FROM variants WHERE product_id = $1 FOR UPDATE`, [id])).rows;
      const tracked = [];
      for (const v of vs) {
        const rows = await sizesOf(client, v.id);
        if (rows.length) tracked.push({ v, rows });
      }
      for (const r of removed) {
        for (const t of tracked) {
          const row = t.rows.find((x) => x.size === r);
          if (row && Number(row.stock) > 0) {
            throw new HttpError(409, `No se puede quitar el talle ${r}: el color ${t.v.color} tiene ${row.stock} unidades. Ponelo en 0 primero.`);
          }
        }
      }
      if (removed.length === 0 && added.length === 0 && next.join("|") === p.sizes.join("|")) return { productId: id, changed: false };
      for (const r of removed) for (const t of tracked) await client.query(`DELETE FROM variant_sizes WHERE variant_id = $1 AND size = $2`, [t.v.id, r]);
      for (const a of added) for (const t of tracked) await client.query(`INSERT INTO variant_sizes (variant_id, size, stock, sort_order) VALUES ($1,$2,0,$3)`, [t.v.id, a, next.indexOf(a)]);
      for (const t of tracked) for (const s of next) await client.query(`UPDATE variant_sizes SET sort_order = $1 WHERE variant_id = $2 AND size = $3`, [next.indexOf(s), t.v.id, s]);
      await client.query(`UPDATE products SET sizes = $1 WHERE id = $2`, [next, id]);
      await addEvent(client, req.admin.username, p, null, "talles", p.sizes.join(", "), next.join(", "));
      return { productId: id, changed: true, field: "talles", added: added.length, removed: removed.length };
    });
    if (info.changed) await A.audit(req.admin.username, "catalogo_talles", req.admin.ip, info);
    res.json({ product: await loadProduct(id), changed: info.changed });
  });

  // ---------- variantes (colores) ----------
  function colorFields(b) {
    const name = cleanText(b.name, "Nombre del color", { max: COLOR_NAME_MAX, required: true, noQuotes: true });
    if (typeof b.hex !== "string" || !HEX_RE.test(b.hex)) throw new HttpError(400, `Color “${name}”: elegí un color válido.`);
    return { name, hex: b.hex.toUpperCase() };
  }
  post("/admin/products/:id/variants", async (req, res) => {
    await ensureCatalogSchema();
    const id = pid(req);
    const b = req.body || {};
    const info = await inTx(async (client) => {
      const p = await lockProduct(client, id);
      if (!["color-size-pending", "color-only", "color-qty"].includes(p.mode)) throw new HttpError(400, "Este producto no tiene colores.");
      const f = colorFields(b);
      const vs = (await client.query(`SELECT id, color FROM variants WHERE product_id = $1 FOR UPDATE`, [id])).rows;
      if (vs.length >= MAX_COLORS) throw new HttpError(400, `Como máximo ${MAX_COLORS} colores.`);
      if (vs.some((v) => String(v.color).toLowerCase() === f.name.toLowerCase())) throw new HttpError(409, `El color “${f.name}” ya existe en este producto.`);
      let anyTracked = false;
      for (const v of vs) if ((await sizesOf(client, v.id)).length) anyTracked = true;
      let stocks = null;
      let stock;
      if (b.stocks !== undefined && b.stocks !== null) {
        if (p.mode !== "color-size-pending") throw new HttpError(400, "Este producto no usa talles.");
        stocks = parseStocks(b.stocks, p.sizes);
        stock = p.sizes.reduce((a, s) => a + stocks[s], 0);
      } else {
        if (anyTracked) throw new HttpError(400, "Este producto usa stock por talle: cargá el stock de cada talle.");
        stock = parseStock(b.stock, `Stock de “${f.name}”`);
      }
      const ins = await client.query(`INSERT INTO variants (product_id, color, color_hex, stock) VALUES ($1,$2,$3,$4) RETURNING id`, [id, f.name, f.hex, stock]);
      const vid = ins.rows[0].id;
      if (stocks) {
        let i = 0;
        for (const s of p.sizes) await client.query(`INSERT INTO variant_sizes (variant_id, size, stock, sort_order) VALUES ($1,$2,$3,$4)`, [vid, s, stocks[s], i++]);
      }
      await addEvent(client, req.admin.username, p, { id: vid, color: f.name }, "variante", null, `Agregado (${f.hex}) · stock ${stock}`);
      await refreshPending(client, p);
      return { productId: id, variantId: vid, tracked: !!stocks, stock };
    });
    await A.audit(req.admin.username, "catalogo_variante_alta", req.admin.ip, info);
    res.status(201).json({ product: await loadProduct(id) });
  });

  post("/admin/products/:id/variants/:vid/edit", async (req, res) => {
    await ensureCatalogSchema();
    const id = pid(req);
    const vid = intParam(req.params.vid, "Color");
    const b = req.body || {};
    const info = await inTx(async (client) => {
      const p = await lockProduct(client, id);
      const v = (await client.query(`SELECT id, color, color_hex FROM variants WHERE id = $1 AND product_id = $2 FOR UPDATE`, [vid, id])).rows[0];
      if (!v || v.color === null) throw new HttpError(404, "El color no pertenece a este producto.");
      const f = colorFields({ name: b.name === undefined ? v.color : b.name, hex: b.hex === undefined ? v.color_hex : b.hex });
      if (b.from && typeof b.from === "object") {
        if ((b.from.name !== undefined && b.from.name !== v.color) || (b.from.hex !== undefined && String(b.from.hex).toUpperCase() !== String(v.color_hex).toUpperCase())) {
          throw new HttpError(409, "El color cambió mientras editabas. Recargá la página.");
        }
      }
      const nameChanged = f.name !== v.color;
      const hexChanged = f.hex !== String(v.color_hex).toUpperCase();
      if (!nameChanged && !hexChanged) return { productId: id, changed: false };
      if (nameChanged) {
        const others = (await client.query(`SELECT id, color FROM variants WHERE product_id = $1 AND id <> $2`, [id, vid])).rows;
        if (others.some((o) => String(o.color).toLowerCase() === f.name.toLowerCase())) throw new HttpError(409, `El color “${f.name}” ya existe en este producto.`);
      }
      await client.query(`UPDATE variants SET color = $1, color_hex = $2 WHERE id = $3`, [f.name, f.hex, vid]);
      if (nameChanged) await addEvent(client, req.admin.username, p, { id: vid, color: f.name }, "color_nombre", v.color, f.name);
      if (hexChanged) await addEvent(client, req.admin.username, p, { id: vid, color: f.name }, "color_hex", v.color_hex, f.hex);
      // las fotos asociadas al nombre viejo siguen al nuevo nombre
      if (nameChanged) await client.query(`UPDATE product_images SET color = $1 WHERE product_id = $2 AND color = $3`, [f.name, id, v.color]);
      return { productId: id, variantId: vid, changed: true, name: nameChanged, hex: hexChanged };
    });
    if (info.changed) await A.audit(req.admin.username, "catalogo_variante_edicion", req.admin.ip, info);
    res.json({ product: await loadProduct(id), changed: info.changed });
  });

  post("/admin/products/:id/variants/:vid/delete", async (req, res) => {
    await ensureCatalogSchema();
    const id = pid(req);
    const vid = intParam(req.params.vid, "Color");
    if (!req.body || req.body.confirm !== "ELIMINAR") throw new HttpError(400, "Falta la confirmación (escribí ELIMINAR).");
    const info = await inTx(async (client) => {
      const p = await lockProduct(client, id);
      if (!["color-size-pending", "color-only", "color-qty"].includes(p.mode)) throw new HttpError(400, "Este producto no tiene colores.");
      const vs = (await client.query(`SELECT id, color, stock FROM variants WHERE product_id = $1 FOR UPDATE`, [id])).rows;
      const v = vs.find((x) => x.id === vid);
      if (!v) throw new HttpError(404, "El color no pertenece a este producto.");
      if (vs.length <= 1) throw new HttpError(409, "El producto tiene que conservar al menos un color.");
      const n = Number((await client.query(`SELECT COUNT(*) AS n FROM order_items WHERE variant_id = $1`, [vid])).rows[0].n);
      if (n > 0) throw new HttpError(409, `No se puede quitar el color ${v.color}: tiene ${n} ítem${n === 1 ? "" : "s"} en pedidos. Ponele stock 0 si no querés venderlo más.`);
      await client.query(`DELETE FROM variant_sizes WHERE variant_id = $1`, [vid]);
      await client.query(`UPDATE product_images SET color = NULL WHERE product_id = $1 AND color = $2`, [id, v.color]);
      await client.query(`DELETE FROM variants WHERE id = $1`, [vid]);
      await addEvent(client, req.admin.username, p, { id: vid, color: v.color }, "variante", `Quitado · stock ${v.stock}`, null);
      await refreshPending(client, p);
      return { productId: id, variantId: vid };
    });
    await A.audit(req.admin.username, "catalogo_variante_baja", req.admin.ip, info);
    res.json({ product: await loadProduct(id) });
  });

  // ---------- fotos (Cloudinary) ----------
  async function destroyMany(publicIds) {
    const c = cloudConfig();
    if (!c || !publicIds.length) return { attempted: 0, failed: 0 };
    let failed = 0;
    for (const pidv of publicIds) {
      try {
        const ts = Math.floor(Date.now() / 1000);
        const signature = sha1(`invalidate=true&public_id=${pidv}&timestamp=${ts}${c.secret}`);
        const body = new URLSearchParams({ public_id: pidv, timestamp: String(ts), api_key: c.key, signature, invalidate: "true" });
        const r = await fetch(`https://api.cloudinary.com/v1_1/${c.cloud}/image/destroy`, { method: "POST", body });
        if (!r.ok) failed++;
      } catch (_) {
        failed++;
      }
    }
    return { attempted: publicIds.length, failed };
  }
  function needCloud() {
    const c = cloudConfig();
    if (!c) throw new HttpError(503, "Las fotos todavía no están configuradas en el servidor (faltan las variables CLOUDINARY_* en Render).");
    return c;
  }
  const imagesOf = async (client, id) => (await client.query(`SELECT id, public_id, url, color, position FROM product_images WHERE product_id = $1 ORDER BY position, id`, [id])).rows;
  async function renumber(client, ids) {
    let i = 0;
    for (const x of ids) await client.query(`UPDATE product_images SET position = $1 WHERE id = $2`, [i++, x]);
  }

  post("/admin/products/:id/images/sign", async (req, res) => {
    await ensureCatalogSchema();
    const id = pid(req);
    const c = needCloud();
    const p = (await pool.query(`SELECT id FROM products WHERE id = $1`, [id])).rows[0];
    if (!p) throw new HttpError(404, "Producto no encontrado");
    const n = Number((await pool.query(`SELECT COUNT(*) AS n FROM product_images WHERE product_id = $1`, [id])).rows[0].n);
    if (n >= MAX_IMAGES) throw new HttpError(409, `Máximo ${MAX_IMAGES} fotos por producto.`);
    const timestamp = Math.floor(Date.now() / 1000);
    const folder = `gripsports/${id}`;
    const allowed = IMG_FORMATS.join(",");
    const signature = sha1(`allowed_formats=${allowed}&folder=${folder}&timestamp=${timestamp}${c.secret}`);
    res.json({ upload: { url: `https://api.cloudinary.com/v1_1/${c.cloud}/image/upload`, apiKey: c.key, timestamp, signature, folder, allowedFormats: allowed } });
  });

  post("/admin/products/:id/images", async (req, res) => {
    await ensureCatalogSchema();
    const id = pid(req);
    const c = needCloud();
    const b = req.body || {};
    const publicId = typeof b.publicId === "string" ? b.publicId : "";
    const prefix = `gripsports/${id}/`;
    if (!publicId.startsWith(prefix) || !/^[A-Za-z0-9_-]{4,80}$/.test(publicId.slice(prefix.length))) throw new HttpError(400, "Foto inválida.");
    if (typeof b.format !== "string" || !IMG_FORMATS.includes(b.format.toLowerCase())) throw new HttpError(400, "Formato de foto no permitido (JPG, PNG o WEBP).");
    if (typeof b.version !== "number" || !Number.isInteger(b.version) || b.version < 1 || b.version > 99999999999) throw new HttpError(400, "Foto inválida.");
    const url = `https://res.cloudinary.com/${c.cloud}/image/upload/v${b.version}/${publicId}.${b.format.toLowerCase()}`;
    const info = await inTx(async (client) => {
      const p = await lockProduct(client, id);
      const imgs = await imagesOf(client, id);
      if (imgs.length >= MAX_IMAGES) throw new HttpError(409, `Máximo ${MAX_IMAGES} fotos por producto.`);
      if (imgs.some((i) => i.public_id === publicId)) throw new HttpError(409, "Esa foto ya está cargada.");
      const ins = await client.query(`INSERT INTO product_images (product_id, public_id, url, color, position) VALUES ($1,$2,$3,NULL,$4) RETURNING id`, [id, publicId, url, imgs.length]);
      await addEvent(client, req.admin.username, p, null, "foto", null, `Agregada (${imgs.length + 1} en total)`);
      return { productId: id, imageId: ins.rows[0].id, total: imgs.length + 1 };
    });
    await A.audit(req.admin.username, "catalogo_foto_alta", req.admin.ip, info);
    res.status(201).json({ product: await loadProduct(id) });
  });

  async function imageAction(req, res, action) {
    await ensureCatalogSchema();
    const id = pid(req);
    const imgId = intParam(req.params.imgId, "Foto");
    const b = req.body || {};
    const info = await inTx(async (client) => {
      const p = await lockProduct(client, id);
      const imgs = await imagesOf(client, id);
      const idx = imgs.findIndex((i) => i.id === imgId);
      if (idx < 0) throw new HttpError(404, "La foto no pertenece a este producto.");
      const img = imgs[idx];
      const ids = imgs.map((i) => i.id);
      if (action === "main") {
        if (idx === 0) return { productId: id, changed: false };
        ids.splice(idx, 1);
        ids.unshift(imgId);
        await renumber(client, ids);
        await addEvent(client, req.admin.username, p, null, "foto_principal", `Foto ${idx + 1}`, "Foto 1");
        return { productId: id, imageId: imgId, changed: true, action };
      }
      if (action === "move") {
        const dir = b.direction;
        if (dir !== "up" && dir !== "down") throw new HttpError(400, "Dirección inválida.");
        const to = dir === "up" ? idx - 1 : idx + 1;
        if (to < 0 || to >= ids.length) return { productId: id, changed: false };
        [ids[idx], ids[to]] = [ids[to], ids[idx]];
        await renumber(client, ids);
        await addEvent(client, req.admin.username, p, null, "foto_orden", `Foto ${idx + 1}`, `Foto ${to + 1}`);
        return { productId: id, imageId: imgId, changed: true, action };
      }
      if (action === "color") {
        let color = null;
        if (b.color !== null && b.color !== undefined && b.color !== "") {
          if (typeof b.color !== "string") throw new HttpError(400, "Color inválido.");
          const vs = (await client.query(`SELECT color FROM variants WHERE product_id = $1`, [id])).rows;
          if (!vs.some((v) => v.color === b.color)) throw new HttpError(400, "Ese color no existe en el producto.");
          color = b.color;
        }
        if ((img.color || null) === color) return { productId: id, changed: false };
        await client.query(`UPDATE product_images SET color = $1 WHERE id = $2`, [color, imgId]);
        await addEvent(client, req.admin.username, p, null, "foto_color", img.color, color);
        return { productId: id, imageId: imgId, changed: true, action };
      }
      // delete
      await client.query(`DELETE FROM product_images WHERE id = $1`, [imgId]);
      ids.splice(idx, 1);
      await renumber(client, ids);
      await addEvent(client, req.admin.username, p, null, "foto", `Foto ${idx + 1} eliminada`, `${ids.length} en total`);
      return { productId: id, imageId: imgId, changed: true, action, publicId: img.public_id };
    });
    let cloud;
    if (info.action === "delete") cloud = await destroyMany([info.publicId]);
    if (info.changed) await A.audit(req.admin.username, "catalogo_foto_" + action, req.admin.ip, { productId: id, imageId: info.imageId });
    res.json({ product: await loadProduct(id), changed: info.changed, cloudCleanup: cloud });
  }
  post("/admin/products/:id/images/:imgId/main", (req, res) => imageAction(req, res, "main"));
  post("/admin/products/:id/images/:imgId/move", (req, res) => imageAction(req, res, "move"));
  post("/admin/products/:id/images/:imgId/color", (req, res) => imageAction(req, res, "color"));
  post("/admin/products/:id/images/:imgId/delete", (req, res) => imageAction(req, res, "delete"));
}

/* Datos extra del detalle (talles, stock por talle, fotos, pedidos) que se suman a loadProduct. */
async function loadExtras(pool, id) {
  const p = (await pool.query(`SELECT mode, sizes, talle_unico, size_stock_pending FROM products WHERE id = $1`, [id])).rows[0];
  if (!p) return {};
  const vs = (await pool.query(`SELECT id FROM variants WHERE product_id = $1 ORDER BY id`, [id])).rows;
  const bySize = {};
  for (const v of vs) {
    const rows = (await pool.query(`SELECT size, stock FROM variant_sizes WHERE variant_id = $1 ORDER BY sort_order, id`, [v.id])).rows;
    bySize[v.id] = rows.length ? rows.map((r) => ({ size: r.size, stock: Number(r.stock) })) : null;
  }
  const images = (await pool.query(`SELECT id, url, color, position FROM product_images WHERE product_id = $1 ORDER BY position, id`, [id])).rows;
  const orderCount = Number((await pool.query(`SELECT COUNT(*) AS n FROM order_items WHERE product_id = $1`, [id])).rows[0].n);
  const sold = {};
  for (const v of vs) sold[v.id] = Number((await pool.query(`SELECT COUNT(*) AS n FROM order_items WHERE variant_id = $1`, [v.id])).rows[0].n);
  return {
    sizes: Array.isArray(p.sizes) ? p.sizes : [],
    talle: p.talle_unico || null,
    sizeStockPending: !!p.size_stock_pending,
    sizeStock: bySize,
    sold,
    images: images.map((r) => ({ id: r.id, url: r.url, color: r.color, position: Number(r.position) })),
    orderCount,
    maxImages: MAX_IMAGES,
    photosConfigured: !!cloudConfig(),
  };
}

module.exports = { register, loadExtras, cloudConfig };
