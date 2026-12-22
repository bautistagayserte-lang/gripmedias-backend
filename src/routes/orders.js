const express = require("express");
const crypto = require("crypto");
const { pool } = require("../db/pool");
const Pricing = require("../lib/pricing"); // ofertas programadas y cupones (precio efectivo)
const PaySettings = require("../lib/paymentSettings"); // descuento por transferencia configurable desde el administrador

const router = express.Router();

// El descuento por transferencia ya no es fijo: lo define el administrador (tabla payment_settings, desactivado por defecto)
// y se aplica sobre productos + envío. Ver lib/paymentSettings.js.

/* Tarifas FIJAS de envío (ARS). Ya no se cotiza contra Correo Argentino.
   Es la única fuente de verdad del costo de envío: nunca se usa un
   shipping_cost que mande el frontend. Para cambiar un precio, editar acá
   (y CONFIG.shippingPrices en el index.html, que solo se usa para mostrarlo). */
const SHIPPING_PRICES = { sucursal: 8500, domicilio: 11000, retiro: 0 };

function resolveShippingCost(shipping) {
  if (shipping.method === "retiro") {
    return { cost: SHIPPING_PRICES.retiro, deliveredType: null, productType: null, productName: null };
  }

  // sucursal y domicilio: el código postal sigue siendo un dato obligatorio de destino.
  if (!shipping.cp || !/^\d{3,5}$/.test(String(shipping.cp).trim())) {
    throw new OrderError(400, "Falta un código postal de destino válido para el envío");
  }

  if (shipping.method === "sucursal") {
    return { cost: SHIPPING_PRICES.sucursal, deliveredType: "S", productType: null, productName: "Sucursal" };
  }

  // shipping.method === "domicilio"
  return { cost: SHIPPING_PRICES.domicilio, deliveredType: "D", productType: null, productName: "Domicilio" };
}

class OrderError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || {};
  }
}

const VALID_SHIPPING_METHODS = ["domicilio", "sucursal", "retiro"];
const VALID_PAYMENT_METHODS = ["mercadopago", "transferencia"];

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/* GM-XXXXXXXX con una parte de timestamp y una parte aleatoria, para que dos
   pedidos creados en el mismo milisegundo (picos de tráfico, tests, etc.) no
   generen el mismo order_code — order_code es UNIQUE en la base. */
function generateOrderCode() {
  const time = Date.now().toString(36).toUpperCase().slice(-5);
  const random = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `GM-${time}${random}`;
}

function validateBody(body) {
  if (!body || typeof body !== "object") throw new OrderError(400, "Cuerpo de la petición inválido");
  const { items, buyer, shipping, payment } = body;

  if (!Array.isArray(items) || items.length === 0) {
    throw new OrderError(400, "El pedido no tiene productos");
  }
  for (const it of items) {
    if (!it.productId || typeof it.productId !== "string") throw new OrderError(400, "Falta productId en un ítem");
    if (!Number.isInteger(it.qty) || it.qty < 1) throw new OrderError(400, `Cantidad inválida para ${it.productId}`);
    if (it.color && typeof it.color !== "string") throw new OrderError(400, "Color inválido");
  }

  if (!buyer || !buyer.nombre || !buyer.apellido || !buyer.telefono) {
    throw new OrderError(400, "Faltan datos del comprador (nombre, apellido, teléfono)");
  }

  if (!shipping || !VALID_SHIPPING_METHODS.includes(shipping.method)) {
    throw new OrderError(400, "Modalidad de envío inválida");
  }

  if (!payment || !VALID_PAYMENT_METHODS.includes(payment.method)) {
    throw new OrderError(400, "Medio de pago inválido");
  }
}

/* Busca (con FOR UPDATE, bloqueando la fila) la variante real de un ítem
   del pedido. No confía en nada que haya mandado el frontend salvo
   productId/color/qty: precio y stock siempre se leen de la base. */
async function lockVariantForItem(client, item) {
  const query = item.color
    ? `SELECT v.id AS variant_id, v.stock, p.id AS product_id, p.name AS product_name, p.price, p.active
       FROM variants v JOIN products p ON p.id = v.product_id
       WHERE v.product_id = $1 AND v.color = $2
       FOR UPDATE OF v`
    : `SELECT v.id AS variant_id, v.stock, p.id AS product_id, p.name AS product_name, p.price, p.active
       FROM variants v JOIN products p ON p.id = v.product_id
       WHERE v.product_id = $1 AND v.color IS NULL
       FOR UPDATE OF v`;
  const params = item.color ? [item.productId, item.color] : [item.productId];
  const result = await client.query(query, params);

  if (result.rows.length === 0) {
    throw new OrderError(404, `No existe la variante solicitada para "${item.productId}"`, {
      productId: item.productId,
      color: item.color || null,
    });
  }
  const row = result.rows[0];
  if (!row.active) {
    throw new OrderError(409, `"${row.product_name}" ya no está disponible`, { productId: item.productId });
  }
  return row;
}

/* Stock por talle (Etapa 3, paso 6). Solo actúa si el color tiene filas en variant_sizes (las carga
   el panel); para cualquier otro producto devuelve null y la compra sigue EXACTAMENTE como antes.
   variants.stock se mantiene como la suma de los talles, así que el chequeo y el descuento de
   siempre siguen valiendo; esto agrega el chequeo y el descuento del talle elegido.
   Orden de bloqueo: primero la variante (arriba), después sus talles — el mismo que usa el panel. */
async function lockSizeForItem(client, variant, item, hasTable) {
  if (!hasTable) return null;
  const rows = (await client.query(`SELECT id, size, stock FROM variant_sizes WHERE variant_id = $1 FOR UPDATE`, [variant.variant_id])).rows;
  if (rows.length === 0) return null;
  const wanted = typeof item.size === "string" ? item.size : "";
  const row = rows.find((r) => r.size === wanted);
  if (!row) {
    throw new OrderError(400, `Elegí un talle disponible de "${variant.product_name}"${item.color ? " (" + item.color + ")" : ""}`, {
      productId: item.productId,
      color: item.color || null,
    });
  }
  return row;
}

// POST /orders
router.post("/orders", async (req, res) => {
  let client;
  try {
    validateBody(req.body);
  } catch (err) {
    if (err instanceof OrderError) return res.status(err.status).json({ error: err.message, ...err.extra });
    throw err;
  }

  const { items, buyer, shipping, payment } = req.body;

  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const resolvedItems = [];
    let subtotal = 0;
    const hasSizeTable = !!(await client.query(`SELECT to_regclass('variant_sizes') IS NOT NULL AS ok`)).rows[0].ok;

    for (const item of items) {
      const variant = await lockVariantForItem(client, item);

      if (variant.stock < item.qty) {
        throw new OrderError(
          409,
          `Sin stock suficiente de "${variant.product_name}"${item.color ? " (" + item.color + ")" : ""}. Quedan ${variant.stock}.`,
          { productId: item.productId, color: item.color || null, available: variant.stock }
        );
      }

      const sizeRow = await lockSizeForItem(client, variant, item, hasSizeTable);
      if (sizeRow && Number(sizeRow.stock) < item.qty) {
        throw new OrderError(
          409,
          `Sin stock suficiente de "${variant.product_name}"${item.color ? " (" + item.color + ")" : ""} talle ${sizeRow.size}. Quedan ${sizeRow.stock}.`,
          { productId: item.productId, color: item.color || null, size: sizeRow.size, available: Number(sizeRow.stock) }
        );
      }

      // Descuento atómico: la fila ya está bloqueada por el FOR UPDATE de arriba,
      // así que este UPDATE es seguro incluso con pedidos concurrentes.
      await client.query(`UPDATE variants SET stock = stock - $1 WHERE id = $2`, [item.qty, variant.variant_id]);
      if (sizeRow) await client.query(`UPDATE variant_sizes SET stock = stock - $1 WHERE id = $2`, [item.qty, sizeRow.id]);

      let unitPrice = Number(variant.price); // precio SIEMPRE desde la DB, nunca el que mande el navegador
      // Oferta programada vigente en este momento (el precio habitual de la base no se modifica nunca).
      const offerPrice = await Pricing.activeOfferPrice(client, variant.product_id, unitPrice);
      if (offerPrice !== null) unitPrice = offerPrice;
      const lineTotal = unitPrice * item.qty;
      subtotal += lineTotal;

      resolvedItems.push({
        productId: item.productId,
        variantId: variant.variant_id,
        productName: variant.product_name,
        color: item.color || null,
        size: item.size || null, // se descuenta del talle si el color usa stock por talle (ver lockSizeForItem)
        unitPrice,
        quantity: item.qty,
        lineTotal,
      });
    }

    // Cupón de descuento (opcional): se valida acá, en el servidor, con el cupón bloqueado para que el
    // máximo de usos no se pueda superar con compras simultáneas. Baja el precio unitario de las líneas que
    // corresponden, así que Mercado Pago (que cobra desde order_items) cobra el monto ya descontado.
    let couponApplied = null;
    const rawCoupon = req.body.couponCode;
    if (rawCoupon !== undefined && rawCoupon !== null && rawCoupon !== "") {
      const code = Pricing.normCode(rawCoupon);
      const coupon = Pricing.COUPON_CODE_RE.test(code) && (await Pricing.hasTable(client, "coupons"))
        ? (await client.query(`SELECT * FROM coupons WHERE code = $1 FOR UPDATE`, [code])).rows[0] : null;
      if (!coupon) throw new OrderError(409, "El cupón no es válido.", { coupon: true });
      const calc = Pricing.applyCoupon(coupon, resolvedItems, await Pricing.couponProducts(client, coupon));
      // El cupón está bloqueado (FOR UPDATE): las compras simultáneas se ordenan acá y cada una ve las reservas de las anteriores.
      const problem = Pricing.couponProblem(coupon, calc.eligibleSubtotal, null, await Pricing.couponUsage(client, coupon.id));
      if (problem) throw new OrderError(409, problem, { coupon: true });
      calc.lines.forEach((l, i) => {
        resolvedItems[i].unitPrice = l.unitPrice;
        resolvedItems[i].lineTotal = round2(l.unitPrice * resolvedItems[i].quantity);
      });
      subtotal = round2(resolvedItems.reduce((acc, it) => acc + it.lineTotal, 0));
      couponApplied = { id: coupon.id, code: coupon.code, amount: calc.discount };
    }

    // Costo de envío SIEMPRE recalculado/validado en el backend — nunca se
    // confía en un shipping_cost enviado por el navegador.
    const shippingResolved = resolveShippingCost(shipping);
    const shippingCost = shippingResolved.cost;

    // Descuento por transferencia: porcentaje configurado en el administrador, sobre (productos + envío).
    // Solo con transferencia y solo si está activado; se lee acá, en el servidor (nunca del navegador).
    const preDiscountTotal = subtotal + shippingCost;
    const paySettings = payment.method === "transferencia" ? await PaySettings.read(client) : null;
    const transferPercent = paySettings ? PaySettings.effectivePercent(paySettings) : 0;
    const discount = paySettings ? PaySettings.transferDiscount(preDiscountTotal, paySettings) : 0;
    const total = round2(preDiscountTotal - discount);

    const status = payment.method === "transferencia" ? "payment_pending" : "pending";

    // Reintenta con un order_code nuevo si hubiera una colisión (muy
    // improbable, pero order_code es UNIQUE en la base y no vale la pena
    // devolverle un 500 al cliente por una coincidencia de milisegundos).
    let order;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const orderCode = generateOrderCode();
      try {
        const orderRes = await client.query(
          `INSERT INTO orders
            (order_code, status, buyer_name, buyer_lastname, buyer_email, buyer_phone,
             shipping_method, shipping_cp, shipping_province, shipping_locality, shipping_address, shipping_notes,
             shipping_cost, shipping_delivered_type, shipping_product_type, shipping_product_name,
             payment_method, subtotal, discount, total)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
           RETURNING id, order_code, status, created_at`,
          [
            orderCode,
            status,
            buyer.nombre,
            buyer.apellido,
            buyer.email || null,
            buyer.telefono,
            shipping.method,
            shipping.cp || null,
            shipping.provincia || null,
            shipping.localidad || null,
            shipping.direccion || null,
            shipping.notas || null,
            shippingCost,
            shippingResolved.deliveredType,
            shippingResolved.productType,
            shippingResolved.productName,
            payment.method,
            subtotal,
            discount,
            total,
          ]
        );
        order = orderRes.rows[0];
        break;
      } catch (err) {
        // 23505 = unique_violation en Postgres. Si fue por order_code, reintenta.
        if (err.code === "23505" && attempt < 3) continue;
        throw err;
      }
    }

    if (couponApplied) {
      await client.query(`INSERT INTO coupon_redemptions (coupon_id, order_id, code, amount) VALUES ($1,$2,$3,$4)`, [couponApplied.id, order.id, couponApplied.code, couponApplied.amount]);
    }

    for (const it of resolvedItems) {
      await client.query(
        `INSERT INTO order_items
          (order_id, product_id, variant_id, product_name, color, size, unit_price, quantity, line_total)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [order.id, it.productId, it.variantId, it.productName, it.color, it.size, it.unitPrice, it.quantity, it.lineTotal]
      );
    }

    await client.query("COMMIT");

    res.status(201).json({
      orderId: order.id,
      orderCode: order.order_code,
      status: order.status,
      createdAt: order.created_at,
      subtotal,
      shipping: {
        method: shipping.method,
        cost: shippingCost,
        productType: shippingResolved.productType,
        productName: shippingResolved.productName,
      },
      discount,
      transferDiscountPercent: transferPercent,
      total,
      coupon: couponApplied ? { code: couponApplied.code, amount: couponApplied.amount } : null,
      items: resolvedItems,
    });
  } catch (err) {
    if (client) await client.query("ROLLBACK");
    if (err instanceof OrderError) {
      return res.status(err.status).json({ error: err.message, ...err.extra });
    }
    console.error("[POST /orders]", err);
    res.status(500).json({ error: "No se pudo crear el pedido" });
  } finally {
    if (client) client.release();
  }
});

// GET /orders/:id  (acepta el id numérico o el order_code, ej. GM-12345678)
router.get("/orders/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const isNumeric = /^\d+$/.test(id);
    const orderRes = await pool.query(
      isNumeric ? `SELECT * FROM orders WHERE id = $1` : `SELECT * FROM orders WHERE order_code = $1`,
      [isNumeric ? Number(id) : id]
    );
    if (orderRes.rows.length === 0) return res.status(404).json({ error: "Pedido no encontrado" });

    const order = orderRes.rows[0];
    const itemsRes = await pool.query(`SELECT * FROM order_items WHERE order_id = $1 ORDER BY id`, [order.id]);

    res.json({
      order: {
        id: order.id,
        orderCode: order.order_code,
        status: order.status,
        buyer: {
          nombre: order.buyer_name,
          apellido: order.buyer_lastname,
          email: order.buyer_email,
          telefono: order.buyer_phone,
        },
        shipping: {
          method: order.shipping_method,
          cp: order.shipping_cp,
          provincia: order.shipping_province,
          localidad: order.shipping_locality,
          direccion: order.shipping_address,
          notas: order.shipping_notes,
          cost: order.shipping_cost !== null ? Number(order.shipping_cost) : null,
          deliveredType: order.shipping_delivered_type,
          productType: order.shipping_product_type,
          productName: order.shipping_product_name,
        },
        paymentMethod: order.payment_method,
        subtotal: Number(order.subtotal),
        discount: order.discount !== null && order.discount !== undefined ? Number(order.discount) : 0,
        total: order.total !== null ? Number(order.total) : null,
        createdAt: order.created_at,
        updatedAt: order.updated_at,
        items: itemsRes.rows.map((it) => ({
          productId: it.product_id,
          productName: it.product_name,
          color: it.color,
          size: it.size,
          unitPrice: Number(it.unit_price),
          quantity: it.quantity,
          lineTotal: Number(it.line_total),
        })),
      },
    });
  } catch (err) {
    console.error("[GET /orders/:id]", err);
    res.status(500).json({ error: "No se pudo obtener el pedido" });
  }
});

module.exports = router;
