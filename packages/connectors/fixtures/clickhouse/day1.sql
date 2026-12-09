-- Demo warehouse, day one, ported to ClickHouse 26.11 from fixtures/demo-warehouse/day1.sql:
-- the same tables, columns and generated values, with Postgres schemas as databases and
-- sorting keys in place of primary keys (ClickHouse declares no foreign keys).
-- Deterministic: no rand(); every value is computed from the row number.
DROP DATABASE IF EXISTS core;
DROP DATABASE IF EXISTS staging;
CREATE DATABASE core COMMENT 'Modelled tables used by analysts';
CREATE DATABASE staging COMMENT 'Raw copies loaded by the ingestion jobs';

CREATE TABLE core.customers (
  customer_id UInt32,
  email String,
  full_name String,
  segment LowCardinality(String) COMMENT 'Commercial segment assigned by sales',
  country LowCardinality(String),
  created_at DateTime('UTC'),
  notes Nullable(String)
) ENGINE = MergeTree ORDER BY customer_id COMMENT 'One row per customer account';
INSERT INTO core.customers
SELECT i,
       concat('customer', toString(i), '@example.test'),
       concat('Customer ', toString(i)),
       ['enterprise', 'mid_market', 'smb'][1 + (i * 7) % 3],
       ['DE', 'FR', 'US', 'GB', 'PT', 'ES'][1 + (i * 13) % 6],
       toDateTime('2024-01-01 00:00:00', 'UTC') + toIntervalHour(i * 7),
       if(i % 5 = 0, concat('Called on ', toString(i), ', prefers invoice by post'), NULL)
FROM (SELECT toUInt32(number + 1) AS i FROM numbers(2000));

CREATE TABLE core.products (
  product_id UInt32,
  sku String,
  name String,
  category LowCardinality(String),
  list_price Decimal(10, 2)
) ENGINE = MergeTree ORDER BY product_id COMMENT 'Product catalogue';
INSERT INTO core.products
SELECT i, concat('SKU-', leftPad(toString(i), 5, '0')), concat('Product ', toString(i)), ['books', 'games', 'garden', 'kitchen'][1 + i % 4], toDecimal64(5 + (i * 37) % 200, 2)
FROM (SELECT toUInt32(number + 1) AS i FROM numbers(400));

-- orders.customer_id points at customers by name only; 1% of rows point at missing customers.
CREATE TABLE core.orders (
  order_id UInt32,
  customer_id UInt32,
  status LowCardinality(String),
  ordered_at DateTime('UTC'),
  gross_amount Decimal(12, 2),
  discount_amount Decimal(12, 2),
  net_amount Decimal(12, 2) COMMENT 'Gross minus discounts, in order currency',
  currency LowCardinality(String),
  notes Nullable(String)
) ENGINE = MergeTree ORDER BY order_id COMMENT 'One row per order';
INSERT INTO core.orders
SELECT i,
       if(i % 100 = 0, 900000 + intDiv(i, 100) % 20, 1 + (i * 17) % 2000),
       ['completed', 'completed', 'completed', 'completed', 'completed', 'completed', 'refunded', 'pending', 'cancelled', 'shipped'][1 + (i * 3) % 10],
       toDateTime('2025-01-01 00:00:00', 'UTC') + toIntervalMinute(i * 23),
       toDecimal64(20 + (i * 53) % 480, 2),
       toDecimal64((i * 11) % 20, 2),
       toDecimal64(20 + (i * 53) % 480 - (i * 11) % 20, 2),
       'EUR',
       if(i % 7 = 0, concat('Leave at door ', toString(i)), NULL)
FROM (SELECT toUInt32(number + 1) AS i FROM numbers(20000));

CREATE TABLE core.order_items (
  order_item_id UInt32,
  order_id UInt32,
  product_id UInt32,
  quantity UInt32,
  unit_price Decimal(10, 2)
) ENGINE = MergeTree ORDER BY order_item_id;
INSERT INTO core.order_items
SELECT i, i, 1 + (i * 29) % 400, 1 + i % 3, toDecimal64(5 + (i * 37) % 200, 2)
FROM (SELECT toUInt32(number + 1) AS i FROM numbers(20000));

CREATE TABLE core.refunds (
  refund_id UInt32,
  order_id UInt32,
  amount Decimal(12, 2),
  reason LowCardinality(String),
  refunded_at DateTime('UTC')
) ENGINE = MergeTree ORDER BY refund_id;
INSERT INTO core.refunds
SELECT toUInt32(r), o, toDecimal64(10 + o % 90, 2), ['damaged', 'late', 'wrong_item'][1 + o % 3], toDateTime('2025-02-01 00:00:00', 'UTC') + toIntervalHour(r * 3)
FROM (SELECT row_number() OVER (ORDER BY order_id) AS r, order_id AS o FROM core.orders WHERE status = 'refunded');

CREATE TABLE core.payments (
  payment_id UInt32,
  order_id UInt32,
  method LowCardinality(String),
  amount Decimal(12, 2),
  paid_at DateTime('UTC')
) ENGINE = MergeTree ORDER BY payment_id;
INSERT INTO core.payments
SELECT i, i, ['card', 'paypal', 'bank_transfer'][1 + i % 3], toDecimal64(20 + (i * 53) % 480, 2), toDateTime('2025-01-01 00:00:00', 'UTC') + toIntervalMinute(i * 23)
FROM (SELECT toUInt32(number + 1) AS i FROM numbers(20000));

CREATE TABLE staging.stg_orders (
  id UInt32,
  customer_ref UInt32,
  state LowCardinality(String),
  amount Decimal(12, 2),
  loaded_at DateTime('UTC')
) ENGINE = MergeTree ORDER BY id;
INSERT INTO staging.stg_orders SELECT order_id, customer_id, status, net_amount, ordered_at FROM core.orders;

-- False friend: product_id here is a marketplace listing id, mostly outside core.products.
CREATE TABLE staging.stg_reviews (
  review_id UInt32,
  product_id UInt32,
  rating UInt8,
  reviewed_at DateTime('UTC')
) ENGINE = MergeTree ORDER BY review_id;
INSERT INTO staging.stg_reviews
SELECT i, if(i % 33 = 0, 1 + i % 400, 50000 + i), 1 + i % 5, toDateTime('2025-03-01 00:00:00', 'UTC') + toIntervalHour(i)
FROM (SELECT toUInt32(number + 1) AS i FROM numbers(3000));

OPTIMIZE TABLE core.customers FINAL;
OPTIMIZE TABLE core.orders FINAL;
