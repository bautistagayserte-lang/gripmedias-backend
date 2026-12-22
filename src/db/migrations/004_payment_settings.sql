-- GRIP SPORTS — Configuración de pagos (descuento por transferencia editable desde el administrador).
-- SOLO crea una tabla NUEVA (CREATE TABLE IF NOT EXISTS) y una fila inicial. No modifica, borra ni copia
-- ninguna tabla existente (pedidos, clientes, productos, stock...).
-- Es idempotente: se puede ejecutar todas las veces que quieras. NUNCA pisa lo que ya guardaste
-- (ON CONFLICT DO NOTHING), así que volver a correrla o volver a desplegar no cambia la configuración.
-- Valores iniciales: descuento DESACTIVADO, porcentaje 10.
-- El servidor también la ejecuta solo la primera vez que abrís "Pagos" en el administrador,
-- así que correrla a mano es opcional.

CREATE TABLE IF NOT EXISTS payment_settings (
  id                        SMALLINT PRIMARY KEY CHECK (id = 1),
  transfer_discount_enabled BOOLEAN NOT NULL DEFAULT false,
  transfer_discount_percent NUMERIC(5,2) NOT NULL DEFAULT 10
                            CHECK (transfer_discount_percent >= 0 AND transfer_discount_percent <= 100),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by                TEXT
);

INSERT INTO payment_settings (id, transfer_discount_enabled, transfer_discount_percent)
VALUES (1, false, 10)
ON CONFLICT (id) DO NOTHING;
