/* GRIP SPORTS — configuración de pagos (descuento por transferencia).
     GET  /payment-settings          público: solo { transferDiscount: { enabled, percent } } para mostrar en la tienda.
                                     El precio que se cobra lo calcula SIEMPRE el servidor al crear el pedido (orders.js).
     GET  /admin/payment-settings    requiere sesión de administrador
     POST /admin/payment-settings    requiere sesión de administrador: { transferDiscountEnabled: bool, transferDiscountPercent: 0..100 }
   Solo toca la tabla nueva payment_settings. No modifica pedidos, productos, stock ni pagos. */
"use strict";
const express = require("express");
const { pool } = require("../db/pool");
const A = require("../admin/auth");
const S = require("../lib/paymentSettings");

const router = express.Router();
const noStore = (req, res, next) => { res.set("Cache-Control", "no-store"); res.set("X-Content-Type-Options", "nosniff"); next(); };
const view = (s) => ({ enabled: s.enabled, percent: s.percent });

router.get("/payment-settings", noStore, async (req, res) => {
  try {
    res.json({ transferDiscount: view(await S.read(pool)) });
  } catch (err) {
    console.error("[payment-settings]", err.message);
    // ante cualquier falla: descuento desactivado (nunca se muestra un descuento que no se pueda confirmar)
    res.json({ transferDiscount: { enabled: false, percent: S.DEFAULTS.percent }, degraded: true });
  }
});

async function adminGet(req, res) {
  await S.ensureSchema(pool);
  const s = await S.read(pool);
  res.json({ transferDiscount: { enabled: s.enabled, percent: s.percent }, updatedAt: s.updatedAt, updatedBy: s.updatedBy });
}

async function adminSave(req, res) {
  const b = req.body || {};
  if (typeof b.transferDiscountEnabled !== "boolean") return res.status(400).json({ error: "Indicá si el descuento está activado o desactivado." });
  const percent = S.parsePercent(b.transferDiscountPercent);
  if (percent === null) return res.status(400).json({ error: "El porcentaje debe ser un número entre 0 y 100 (hasta 2 decimales)." });
  await S.ensureSchema(pool);
  const before = await S.read(pool);
  const after = await S.save(pool, { enabled: b.transferDiscountEnabled, percent }, req.admin.username);
  await A.audit(req.admin.username, "config_pagos", req.admin.ip, {
    antes: { activado: before.enabled, porcentaje: before.percent }, despues: { activado: after.enabled, porcentaje: after.percent },
  });
  res.json({ transferDiscount: { enabled: after.enabled, percent: after.percent }, updatedAt: after.updatedAt, updatedBy: after.updatedBy });
}

const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    console.error("[payment-settings]", err.message);
    res.status(503).json({ error: "No se pudo completar la operación. Probá de nuevo." });
  }
};

if (A.getConfig().enabled) {
  const guard = [noStore, A.requireAdmin];
  router.get("/admin/payment-settings", ...guard, wrap(adminGet));
  router.post("/admin/payment-settings", ...guard, wrap(adminSave));
}

module.exports = router;
