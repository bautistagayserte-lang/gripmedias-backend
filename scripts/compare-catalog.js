#!/usr/bin/env node
/* Comparación de SOLO LECTURA entre la base real (Postgres/Neon) y el catálogo
   que está escrito en el index.html de la tienda (scripts/catalogo-html.json).
   NO modifica nada: abre una transacción READ ONLY y solo ejecuta SELECT
   (el propio script rechaza cualquier otra sentencia).

   Uso (en tu computadora, con tu .env local con DATABASE_URL y PGSSL=true):
       node scripts/compare-catalog.js
   Opcional, guardar el informe:  node scripts/compare-catalog.js > informe-catalogo.txt

   El informe NO incluye datos de compradores, claves ni la URL de conexión:
   solo productos, precios, stock y conteos. Es seguro pegarlo en el chat. */
"use strict";

const path = require("path");
const catalog = require("./catalogo-html.json").products;

const fmt = (n) => (n === null || n === undefined ? "—" : String(n));
const money = (n) => (n === null || n === undefined ? "—" : "$" + Number(n).toLocaleString("es-AR"));

async function buildReport(pool) {
  const out = [];
  const log = (s = "") => out.push(s);
  const issues = [];
  const warn = (s) => { issues.push(s); log("  ⚠ " + s); };

  const client = await pool.connect();
  const q = async (sql, params) => {
    if (!/^\s*SELECT\b/i.test(sql)) throw new Error("Solo se permiten SELECT en este script");
    return (await client.query(sql, params)).rows;
  };
  try {
    await client.query("BEGIN READ ONLY");

    const cats = await q(`SELECT id, name, sort_order FROM categories ORDER BY sort_order, id`);
    const prods = await q(`SELECT p.id, p.name, p.brand, p.mode, p.description, p.price, p.compare_price, p.active, p.sizes, p.size_stock_pending, c.name AS category
                           FROM products p JOIN categories c ON c.id = p.category_id ORDER BY p.id`);
    const vars = await q(`SELECT id, product_id, color, color_hex, stock FROM variants ORDER BY product_id, id`);
    const sold = await q(`SELECT product_id, color, SUM(quantity)::int AS vendido FROM order_items GROUP BY product_id, color`);
    const ordStatus = await q(`SELECT status, payment_method, COUNT(*)::int AS n FROM orders GROUP BY status, payment_method ORDER BY status, payment_method`);
    const orphan = await q(`SELECT COUNT(*)::int AS n FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE p.id IS NULL`);

    log("=== 1. Resumen de la base ===");
    log(`  categorías: ${cats.length} | productos: ${prods.length} (activos: ${prods.filter((p) => p.active).length}) | variantes: ${vars.length}`);
    log(`  productos en el HTML de la tienda: ${catalog.length}`);
    log("  categorías (orden): " + cats.map((c) => c.name).join(" · "));
    log("  pedidos por estado/medio de pago: " + (ordStatus.map((r) => `${r.status}/${r.payment_method || "—"}=${r.n}`).join(", ") || "sin pedidos"));
    const legacy = ordStatus.filter((r) => ["preparing", "shipped", "completed"].includes(r.status));
    if (legacy.length) warn("Hay pedidos con estados operativos antiguos en orders.status: " + legacy.map((r) => `${r.status}=${r.n}`).join(", "));
    if (orphan[0].n) warn(`${orphan[0].n} ítems de pedidos apuntan a productos que no existen`);

    const dbById = new Map(prods.map((p) => [p.id, p]));
    const htmlById = new Map(catalog.map((p) => [p.id, p]));
    const soldMap = new Map(sold.map((s) => [s.product_id + "|" + (s.color || ""), s.vendido]));

    log("\n=== 2. Productos: presentes en un lado y no en el otro ===");
    const onlyHtml = catalog.filter((p) => !dbById.has(p.id)).map((p) => p.id);
    const onlyDb = prods.filter((p) => !htmlById.has(p.id)).map((p) => p.id);
    if (!onlyHtml.length && !onlyDb.length) log("  ✔ Los mismos productos en la base y en el HTML.");
    onlyHtml.forEach((id) => warn(`En el HTML pero NO en la base: ${id}`));
    onlyDb.forEach((id) => warn(`En la base pero NO en el HTML (la tienda lo ignora): ${id}`));

    log("\n=== 3. Datos de cada producto (HTML vs base) ===");
    let diffs = 0;
    for (const h of catalog) {
      const d = dbById.get(h.id);
      if (!d) continue;
      const bad = [];
      if (d.name !== h.name) bad.push(`nombre: HTML "${h.name}" / base "${d.name}"`);
      if (d.category !== h.category) bad.push(`categoría: HTML "${h.category}" / base "${d.category}"`);
      if ((d.brand || "") !== (h.brand || "")) bad.push(`marca: HTML "${h.brand || ""}" / base "${d.brand || ""}"`);
      if ((d.description || "") !== (h.description || "")) bad.push(`descripción: HTML "${h.description || ""}" / base "${d.description || ""}"`);
      if (d.mode !== h.mode) bad.push(`modo: HTML ${h.mode} / base ${d.mode}`);
      if (Number(d.price) !== Number(h.price)) bad.push(`precio: HTML ${money(h.price)} / base ${money(d.price)}`);
      const dc = d.compare_price === null ? null : Number(d.compare_price);
      if ((dc ?? null) !== (h.comparePrice ?? null)) bad.push(`precio tachado: HTML ${money(h.comparePrice)} / base ${money(dc)}`);
      if (!d.active) bad.push("INACTIVO en la base (la tienda igual lo muestra)");
      if (bad.length) { diffs++; log(`  ${h.id}`); bad.forEach((b) => warn("  " + b)); }
    }
    if (!diffs) log("  ✔ Nombre, marca, descripción, categoría, modo, precio, precio tachado y activo coinciden en todos.");

    log("\n=== 4. Stock por color / producto simple ===");
    log("  'vendido' = unidades en order_items (el stock se descuenta al crear el pedido, sin importar si luego se paga).");
    log("  'HTML-vendido' es solo una referencia: el HTML puede haberse cargado antes o después de las ventas.");
    log("  " + ["producto", "color", "HTML", "base", "vendido", "HTML-vendido"].map((s, i) => s.padEnd([30, 10, 10, 6, 8, 12][i])).join(" "));
    const rows = [];
    for (const h of catalog) {
      const d = dbById.get(h.id);
      const dv = vars.filter((v) => v.product_id === h.id);
      if (h.colors) {
        for (const c of h.colors) {
          const v = dv.find((x) => x.color === c.name);
          rows.push({ id: h.id, color: c.name, html: c.stock, db: v ? v.stock : null, sold: soldMap.get(h.id + "|" + c.name) || 0, exists: !!d });
        }
        dv.filter((v) => v.color !== null && !h.colors.some((c) => c.name === v.color)).forEach((v) => warn(`Color en la base que no está en el HTML: ${h.id} / ${v.color}`));
      } else {
        const v = dv.find((x) => x.color === null);
        const html = h.mode === "simple-status" ? (h.available ? "disp." : "sin stock") : h.stock;
        rows.push({ id: h.id, color: "(único)", html, db: v ? v.stock : null, sold: soldMap.get(h.id + "|") || 0, simpleStatus: h.mode === "simple-status", available: h.available, exists: !!d });
      }
    }
    let stockDiffs = 0;
    for (const r of rows) {
      if (!r.exists) continue;
      let ref = typeof r.html === "number" ? String(r.html - r.sold) : "—";
      let mark = "";
      if (r.db === null) { mark = "  ⚠ SIN VARIANTE EN LA BASE"; warn(`Falta la variante: ${r.id} / ${r.color}`); }
      else if (r.simpleStatus) {
        if ((r.db > 0) !== !!r.available) { mark = "  ⚠ disponibilidad distinta"; stockDiffs++; }
      } else if (r.db !== r.html - r.sold) { mark = "  ≠ difiere de HTML-vendido"; stockDiffs++; }
      log("  " + [r.id, r.color, fmt(r.html), fmt(r.db), String(r.sold), ref].map((s, i) => String(s).padEnd([30, 10, 10, 6, 8, 12][i])).join(" ") + mark);
    }
    log(stockDiffs ? `\n  ${stockDiffs} fila(s) con stock distinto a la referencia (no es un error por sí mismo: puede ser stock cargado a mano o ventas anteriores).` : "\n  ✔ El stock de la base coincide con HTML − vendido en todos los casos.");

    log("\n=== 5. Verificaciones de estructura ===");
    const dupColors = vars.filter((v, i) => vars.findIndex((x) => x.product_id === v.product_id && x.color === v.color) !== i);
    if (!dupColors.length) log("  ✔ Sin variantes duplicadas por producto/color.");
    dupColors.forEach((v) => warn(`Variante duplicada: ${v.product_id} / ${v.color}`));
    const noVar = prods.filter((p) => !vars.some((v) => v.product_id === p.id));
    if (!noVar.length) log("  ✔ Todos los productos tienen al menos una variante.");
    noVar.forEach((p) => warn(`Producto sin variantes: ${p.id}`));
    const neg = vars.filter((v) => v.stock < 0);
    if (!neg.length) log("  ✔ Ningún stock negativo.");
    neg.forEach((v) => warn(`Stock negativo: ${v.product_id} / ${v.color}`));

    await client.query("ROLLBACK"); // la transacción era de solo lectura: no hay nada que confirmar
    log("\n=== Resultado ===");
    log(issues.length ? `  ${issues.length} advertencia(s). Revisalas antes de pasar a editar datos.` : "  ✔ Sin advertencias.");
    log("  (Este informe no modificó nada en la base.)");
  } finally {
    client.release();
  }
  return { text: out.join("\n"), issues };
}

module.exports = { buildReport };

if (require.main === module) {
  const { pool } = require("../src/db/pool");
  buildReport(pool)
    .then((r) => console.log(r.text))
    .catch((e) => { console.error("No se pudo generar el informe:", e.message); process.exitCode = 1; })
    .finally(() => pool.end());
}
