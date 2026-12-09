-- GRIP SPORTS — Etapa 3 (paso 6): stock por talle y fotos de productos.
-- SOLO CREA tablas nuevas (CREATE ... IF NOT EXISTS). No modifica, borra ni mueve ningún dato existente.
-- Se puede ejecutar varias veces sin problema. HACER BACKUP (branch de Neon) ANTES de aplicarla.
-- Si no se aplica a mano, el panel la crea sola (la misma definición) la primera vez que se usa.

CREATE TABLE IF NOT EXISTS variant_sizes (
  id          SERIAL PRIMARY KEY,
  variant_id  INTEGER NOT NULL REFERENCES variants(id) ON DELETE CASCADE,
  size        TEXT NOT NULL,
  stock       INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  sort_order  INTEGER NOT NULL DEFAULT 0,
  UNIQUE (variant_id, size)
);

CREATE TABLE IF NOT EXISTS product_images (
  id          SERIAL PRIMARY KEY,
  product_id  TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  public_id   TEXT NOT NULL UNIQUE,
  url         TEXT NOT NULL,
  color       TEXT,
  position    INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_product_images_product ON product_images (product_id, position);
CREATE INDEX IF NOT EXISTS idx_variant_sizes_variant ON variant_sizes (variant_id);

-- Para deshacer (solo si todavía no cargaste fotos ni stock por talle):
--   DROP TABLE product_images; DROP TABLE variant_sizes;
