-- Таблиця замовлень. Застосувати: wrangler d1 execute shawarma-orders --remote --file schema.sql
CREATE TABLE IF NOT EXISTS orders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at  INTEGER NOT NULL,          -- мс з 1970
  day         TEXT    NOT NULL,          -- дата за Києвом, YYYY-MM-DD
  status      TEXT    NOT NULL DEFAULT 'new',
  name        TEXT    NOT NULL,
  phone       TEXT    NOT NULL,
  mode        TEXT    NOT NULL,          -- pickup | delivery
  address     TEXT,
  pay         TEXT    NOT NULL,          -- cash | card
  change_from TEXT,
  comment     TEXT,
  items       TEXT    NOT NULL,          -- JSON [{n, sub, q, sum}]
  total       INTEGER NOT NULL,
  chat_id     TEXT,
  message_id  INTEGER,
  updated_by  TEXT,
  updated_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_day ON orders(day);
