-- Demo warehouse, day one. Synthetic e-commerce data; every value is generated.
-- Deterministic: no random(); tables stay under 30k rows so ANALYZE reads every row.
DROP SCHEMA IF EXISTS core CASCADE;
DROP SCHEMA IF EXISTS staging CASCADE;
CREATE SCHEMA core;
CREATE SCHEMA staging;
COMMENT ON SCHEMA core IS 'Modelled tables used by analysts';
COMMENT ON SCHEMA staging IS 'Raw copies loaded by the ingestion jobs';

CREATE TABLE core.customers (
  customer_id integer PRIMARY KEY,
  email text NOT NULL,
  full_name text NOT NULL,
  segment text NOT NULL,
  country text NOT NULL,
  created_at timestamptz NOT NULL,
  notes text
);
COMMENT ON TABLE core.customers IS 'One row per customer account';
COMMENT ON COLUMN core.customers.segment IS 'Commercial segment assigned by sales';

INSERT INTO core.customers
SELECT i,
       'customer' || i || '@example.test',
       'Customer ' || i,
       (ARRAY['enterprise','mid_market','smb'])[1 + (i * 7) % 3],
       (ARRAY['DE','FR','US','GB','PT','ES'])[1 + (i * 13) % 6],
       timestamptz '2024-01-01' + (i * interval '7 hours'),
       CASE WHEN i % 5 = 0 THEN 'Called on ' || i || ', prefers invoice by post' END
FROM generate_series(1, 2000) AS i;

CREATE TABLE core.products (
  product_id integer PRIMARY KEY,
  sku text NOT NULL UNIQUE,
  name text NOT NULL,
  category text NOT NULL,
  list_price numeric(10,2) NOT NULL
);
COMMENT ON TABLE core.products IS 'Product catalogue';
INSERT INTO core.products
SELECT i, 'SKU-' || lpad(i::text, 5, '0'), 'Product ' || i,
       (ARRAY['books','games','garden','kitchen'])[1 + i % 4],
       round((5 + (i * 37) % 200)::numeric, 2)
FROM generate_series(1, 400) AS i;

-- orders.customer_id has no declared foreign key; 1% of rows point at missing customers.
CREATE TABLE core.orders (
  order_id integer PRIMARY KEY,
  customer_id integer NOT NULL,
  status text NOT NULL,
  ordered_at timestamptz NOT NULL,
  gross_amount numeric(12,2) NOT NULL,
  discount_amount numeric(12,2) NOT NULL,
  net_amount numeric(12,2) NOT NULL,
  currency text NOT NULL,
  notes text
);
COMMENT ON TABLE core.orders IS 'One row per order';
COMMENT ON COLUMN core.orders.net_amount IS 'Gross minus discounts, in order currency';
INSERT INTO core.orders
SELECT i,
       CASE WHEN i % 100 = 0 THEN 900000 + (i / 100) % 20 ELSE 1 + (i * 17) % 2000 END,
       (ARRAY['completed','completed','completed','completed','completed','completed','refunded','pending','cancelled','shipped'])[1 + (i * 3) % 10],
       timestamptz '2025-01-01' + (i * interval '23 minutes'),
       round((20 + (i * 53) % 480)::numeric, 2),
       round(((i * 11) % 20)::numeric, 2),
       round((20 + (i * 53) % 480 - (i * 11) % 20)::numeric, 2),
       'EUR',
       CASE WHEN i % 7 = 0 THEN 'Leave at door ' || i END
FROM generate_series(1, 20000) AS i;

CREATE TABLE core.order_items (
  order_item_id integer PRIMARY KEY,
  order_id integer NOT NULL REFERENCES core.orders(order_id),
  product_id integer NOT NULL REFERENCES core.products(product_id),
  quantity integer NOT NULL,
  unit_price numeric(10,2) NOT NULL
);
INSERT INTO core.order_items
SELECT i, 1 + (i - 1) / 1, 1 + (i * 29) % 400, 1 + i % 3, round((5 + (i * 37) % 200)::numeric, 2)
FROM generate_series(1, 20000) AS i;

CREATE TABLE core.refunds (
  refund_id integer PRIMARY KEY,
  order_id integer NOT NULL REFERENCES core.orders(order_id),
  amount numeric(12,2) NOT NULL,
  reason text NOT NULL,
  refunded_at timestamptz NOT NULL
);
INSERT INTO core.refunds
SELECT r, o, round((10 + o % 90)::numeric, 2), (ARRAY['damaged','late','wrong_item'])[1 + o % 3], timestamptz '2025-02-01' + (r * interval '3 hours')
FROM (SELECT row_number() OVER (ORDER BY order_id) AS r, order_id AS o FROM core.orders WHERE status = 'refunded') s;

CREATE TABLE core.payments (
  payment_id integer PRIMARY KEY,
  order_id integer NOT NULL REFERENCES core.orders(order_id),
  method text NOT NULL,
  amount numeric(12,2) NOT NULL,
  paid_at timestamptz NOT NULL
);
INSERT INTO core.payments
SELECT i, i, (ARRAY['card','paypal','bank_transfer'])[1 + i % 3], round((20 + (i * 53) % 480)::numeric, 2), timestamptz '2025-01-01' + (i * interval '23 minutes')
FROM generate_series(1, 20000) AS i;

CREATE TABLE staging.stg_orders (
  id integer PRIMARY KEY,
  customer_ref integer NOT NULL,
  state text NOT NULL,
  amount numeric(12,2) NOT NULL,
  loaded_at timestamptz NOT NULL
);
INSERT INTO staging.stg_orders SELECT order_id, customer_id, status, net_amount, ordered_at FROM core.orders;

-- False friend: product_id here is a marketplace listing id, mostly outside core.products.
CREATE TABLE staging.stg_reviews (
  review_id integer PRIMARY KEY,
  product_id integer NOT NULL,
  rating integer NOT NULL,
  reviewed_at timestamptz NOT NULL
);
INSERT INTO staging.stg_reviews
SELECT i, CASE WHEN i % 33 = 0 THEN 1 + i % 400 ELSE 50000 + i END, 1 + i % 5, timestamptz '2025-03-01' + (i * interval '1 hour')
FROM generate_series(1, 3000) AS i;


ANALYZE;
