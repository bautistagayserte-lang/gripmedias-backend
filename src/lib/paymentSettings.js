/* GRIP SPORTS — configuración de pagos: descuento por transferencia bancaria.
   Fuente de verdad: tabla payment_settings (una sola fila, id = 1). Se lee SIEMPRE en el servidor.
   Si la tabla todavía no existe (o no hay fila), el descuento queda DESACTIVADO (10% guardado como valor inicial). */
"use strict";
const fs = require("fs");
const path = require("path");
const P = require("./pricing");

const DEFAULTS = Object.freeze({ enabled: false, percent: 10 });
const round2 = P.round2;

/* Valida un porcentaje que llega del panel: número (o texto numérico), entre 0 y 100, máximo 2 decimales. */
function parsePercent(v) {
  let n;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && /^\d{1,3}([.,]\d{1,2})?$/.test(v.trim())) n = Number(v.trim().replace(",", "."));
  else return null;
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  if (Math.round(n * 100) / 100 !== n) return null;
  return n;
}

/* Lee la configuración. db = pool o cliente de transacción. Nunca falla por tabla inexistente. */
async function read(db) {
  if (!(await P.hasTable(db, "payment_settings"))) return { enabled: DEFAULTS.enabled, percent: DEFAULTS.percent, configured: false, updatedAt: null, updatedBy: null };
  const r = (await db.query(`SELECT transfer_discount_enabled AS enabled, transfer_discount_percent AS percent, updated_at, updated_by FROM payment_settings WHERE id = 1`)).rows[0];
  if (!r) return { enabled: DEFAULTS.enabled, percent: DEFAULTS.percent, configured: false, updatedAt: null, updatedBy: null };
  const pct = parsePercent(Number(r.percent));
  return {
    enabled: r.enabled === true || r.enabled === 1 || r.enabled === "t" || r.enabled === "true",
    percent: pct === null ? DEFAULTS.percent : pct,
    configured: true,
    updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
    updatedBy: r.updated_by || null,
  };
}

/* Porcentaje que efectivamente se descuenta hoy en una transferencia (0 si está desactivado). */
function effectivePercent(s) { return s && s.enabled && s.percent > 0 ? s.percent : 0; }

/* Descuento por transferencia sobre (productos + envío). Mismo redondeo que el cálculo anterior (round2). */
function transferDiscount(preDiscountTotal, settings) {
  const pct = effectivePercent(settings);
  return pct > 0 ? round2(preDiscountTotal * (pct / 100)) : 0;
}

/* Crea la tabla nueva si falta (idempotente, mismo mecanismo que 003_growth.sql). */
let schemaPromise = null;
function ensureSchema(pool) {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const sql = fs.readFileSync(path.join(__dirname, "../db/migrations/004_payment_settings.sql"), "utf8")
        .split("\n").filter((l) => !/^\s*--/.test(l)).join("\n");
      for (const stmt of sql.split(";").map((s) => s.trim()).filter(Boolean)) await pool.query(stmt);
    })().catch((err) => { schemaPromise = null; throw err; });
  }
  return schemaPromise;
}

/* Guarda (siempre una sola fila). Devuelve la configuración guardada. */
async function save(pool, { enabled, percent }, actor) {
  await ensureSchema(pool);
  await pool.query(
    `INSERT INTO payment_settings (id, transfer_discount_enabled, transfer_discount_percent, updated_at, updated_by)
     VALUES (1, $1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE SET transfer_discount_enabled = EXCLUDED.transfer_discount_enabled,
       transfer_discount_percent = EXCLUDED.transfer_discount_percent, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`,
    [!!enabled, percent, new Date(), actor || null]
  );
  return read(pool);
}

module.exports = { DEFAULTS, parsePercent, read, effectivePercent, transferDiscount, ensureSchema, save };
