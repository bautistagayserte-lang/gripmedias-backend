require("dotenv").config();
const express = require("express");
const cors = require("cors");

const productsRouter = require("./routes/products");
const ordersRouter = require("./routes/orders");
const paymentsRouter = require("./routes/payments");
const shippingRouter = require("./routes/shipping");
const { pool } = require("./db/pool");

const app = express();

const allowedOrigins = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      // Permite herramientas sin origin (curl, Postman) y los orígenes configurados.
      if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      callback(new Error("Origen no permitido por CORS: " + origin));
    },
  })
);
app.use(express.json());

// Log simple de cada request (útil para depurar en desarrollo)
app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    console.log(`${req.method} ${req.originalUrl} → ${res.statusCode} (${Date.now() - start}ms)`);
  });
  next();
});

app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, db: "connected" });
  } catch (err) {
    res.status(500).json({ ok: false, db: "unreachable", error: err.message });
  }
});

app.use(productsRouter);
app.use(ordersRouter);
app.use(paymentsRouter);
app.use(shippingRouter);

// ⚠️ TEMPORAL — diagnóstico protegido (solo se habilita si existe DIAG_TOKEN).
// Para eliminarlo: borrar DIAG_TOKEN en Render, src/diagnostico.js y esta línea.
app.use(require("./diagnostico"));

// Panel de administración privado (solo se habilita si existen ADMIN_USER y ADMIN_PASSWORD_HASH).
app.use(require("./routes/adminAuth"));

// Administración de pedidos (Etapa 2): requiere sesión de administrador en cada ruta.
app.use(require("./routes/adminOrders"));

// Administración del catálogo (Etapa 3: precios, precio tachado y stock): requiere sesión de administrador.
app.use(require("./routes/adminCatalog"));

// Actualización integral: ofertas programadas, cupones, estadísticas, notificaciones y carritos
// (rutas públicas de cupón/carrito + rutas de administración con sesión). Solo usa tablas nuevas.
app.use(require("./routes/growth"));

// Configuración de pagos: descuento por transferencia editable desde el administrador (tabla nueva payment_settings).
// GET /payment-settings es público (solo lectura, para mostrar el descuento); /admin/payment-settings exige sesión.
app.use(require("./routes/paymentSettings"));

// 404
app.use((req, res) => {
  res.status(404).json({ error: "Ruta no encontrada" });
});

// manejador de errores genérico (por si algo no capturado llega hasta acá)
app.use((err, req, res, next) => {
  console.error("[unhandled]", err);
  res.status(500).json({ error: "Error interno del servidor" });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`GRIP MEDIAS API escuchando en http://localhost:${PORT}`);
});
