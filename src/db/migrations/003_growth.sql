-- GRIP SPORTS — Actualización integral: ofertas, cupones, notificaciones y carritos.
-- SOLO crea tablas NUEVAS (CREATE TABLE IF NOT EXISTS). No modifica, borra ni copia ninguna tabla existente.
-- Es idempotente: se puede ejecutar más de una vez sin efectos. El servidor también la ejecuta solo,
-- la primera vez que se usa el panel (mismo mecanismo que las tablas admin_*), así que correrla a mano es opcional.

CREATE TABLE IF NOT EXISTS offers (
  id          SERIAL PRIMARY KEY,
  product_id  TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  offer_price NUMERIC(12,2) NOT NULL CHECK (offer_price > 0),
  starts_at   TIMESTAMPTZ NOT NULL,
  ends_at     TIMESTAMPTZ NOT NULL,
  active      BOOLEAN NOT NULL DEFAULT true,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_offers_product ON offers (product_id, starts_at, ends_at);

CREATE TABLE IF NOT EXISTS coupons (
  id           SERIAL PRIMARY KEY,
  code         TEXT NOT NULL UNIQUE,
  kind         TEXT NOT NULL CHECK (kind IN ('percent', 'fixed')),
  value        NUMERIC(12,2) NOT NULL CHECK (value > 0),
  expires_at   TIMESTAMPTZ,
  max_uses     INTEGER CHECK (max_uses IS NULL OR max_uses > 0),
  used_count   INTEGER NOT NULL DEFAULT 0,
  min_purchase NUMERIC(12,2),
  scope        TEXT NOT NULL DEFAULT 'all' CHECK (scope IN ('all', 'products')),
  active       BOOLEAN NOT NULL DEFAULT true,
  created_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS coupon_products (
  coupon_id  INTEGER NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  PRIMARY KEY (coupon_id, product_id)
);

-- Un cupón usado en un pedido. El pedido guarda los precios ya descontados; acá queda cuánto se descontó.
CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id         SERIAL PRIMARY KEY,
  coupon_id  INTEGER NOT NULL REFERENCES coupons(id),
  order_id   INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  code       TEXT NOT NULL,
  amount     NUMERIC(12,2) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS admin_notifications (
  id         SERIAL PRIMARY KEY,
  type       TEXT NOT NULL,
  ref        TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT,
  link       TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at    TIMESTAMPTZ,
  UNIQUE (type, ref)
);

-- Carritos: no reservan ni descuentan stock. Los datos de contacto solo se guardan con consentimiento.
CREATE TABLE IF NOT EXISTS abandoned_carts (
  id            SERIAL PRIMARY KEY,
  token         TEXT NOT NULL UNIQUE,
  items         TEXT NOT NULL,
  subtotal      NUMERIC(12,2) NOT NULL DEFAULT 0,
  contact_name  TEXT,
  contact_email TEXT,
  contact_phone TEXT,
  consent       BOOLEAN NOT NULL DEFAULT false,
  consent_at    TIMESTAMPTZ,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'recovered')),
  order_code    TEXT,
  contacted_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_abandoned_carts_updated ON abandoned_carts (updated_at);
