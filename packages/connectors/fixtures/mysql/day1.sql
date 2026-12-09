-- Demo warehouse, day one, ported to MySQL 8.4 from fixtures/demo-warehouse/day1.sql:
-- the same tables, columns and generated values, with Postgres schemas as databases.
-- Deterministic: no RAND(); histograms are built explicitly at the end.
SET SESSION cte_max_recursion_depth = 30000;
SET time_zone = '+00:00';
DROP DATABASE IF EXISTS core;
DROP DATABASE IF EXISTS staging;
CREATE DATABASE core;
CREATE DATABASE staging;

CREATE TABLE core.customers (
  customer_id INT PRIMARY KEY,
  email VARCHAR(200) NOT NULL,
  full_name VARCHAR(200) NOT NULL,
  segment VARCHAR(40) NOT NULL COMMENT 'Commercial segment assigned by sales',
  country CHAR(2) NOT NULL,
  created_at DATETIME NOT NULL,
  notes TEXT
) COMMENT 'One row per customer account';

INSERT INTO core.customers
WITH RECURSIVE s (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 2000)
SELECT i,
       CONCAT('customer', i, '@example.test'),
       CONCAT('Customer ', i),
       ELT(1 + (i * 7) % 3, 'enterprise', 'mid_market', 'smb'),
       ELT(1 + (i * 13) % 6, 'DE', 'FR', 'US', 'GB', 'PT', 'ES'),
       TIMESTAMP '2024-01-01 00:00:00' + INTERVAL (i * 7) HOUR,
       CASE WHEN i % 5 = 0 THEN CONCAT('Called on ', i, ', prefers invoice by post') END
FROM s;

CREATE TABLE core.products (
  product_id INT PRIMARY KEY,
  sku VARCHAR(20) NOT NULL UNIQUE,
  name VARCHAR(200) NOT NULL,
  category VARCHAR(40) NOT NULL,
  list_price DECIMAL(10,2) NOT NULL
) COMMENT 'Product catalogue';
INSERT INTO core.products
WITH RECURSIVE s (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 400)
SELECT i, CONCAT('SKU-', LPAD(i, 5, '0')), CONCAT('Product ', i), ELT(1 + i % 4, 'books', 'games', 'garden', 'kitchen'), ROUND(5 + (i * 37) % 200, 2)
FROM s;

-- orders.customer_id has no declared foreign key; 1% of rows point at missing customers.
CREATE TABLE core.orders (
  order_id INT PRIMARY KEY,
  customer_id INT NOT NULL,
  status VARCHAR(40) NOT NULL,
  ordered_at DATETIME NOT NULL,
  gross_amount DECIMAL(12,2) NOT NULL,
  discount_amount DECIMAL(12,2) NOT NULL,
  net_amount DECIMAL(12,2) NOT NULL COMMENT 'Gross minus discounts, in order currency',
  currency CHAR(3) NOT NULL,
  notes TEXT
) COMMENT 'One row per order';
INSERT INTO core.orders
WITH RECURSIVE s (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 20000)
SELECT i,
       CASE WHEN i % 100 = 0 THEN 900000 + (i DIV 100) % 20 ELSE 1 + (i * 17) % 2000 END,
       ELT(1 + (i * 3) % 10, 'completed', 'completed', 'completed', 'completed', 'completed', 'completed', 'refunded', 'pending', 'cancelled', 'shipped'),
       TIMESTAMP '2025-01-01 00:00:00' + INTERVAL (i * 23) MINUTE,
       ROUND(20 + (i * 53) % 480, 2),
       ROUND((i * 11) % 20, 2),
       ROUND(20 + (i * 53) % 480 - (i * 11) % 20, 2),
       'EUR',
       CASE WHEN i % 7 = 0 THEN CONCAT('Leave at door ', i) END
FROM s;

CREATE TABLE core.order_items (
  order_item_id INT PRIMARY KEY,
  order_id INT NOT NULL,
  product_id INT NOT NULL,
  quantity INT NOT NULL,
  unit_price DECIMAL(10,2) NOT NULL,
  CONSTRAINT fk_items_order FOREIGN KEY (order_id) REFERENCES core.orders (order_id),
  CONSTRAINT fk_items_product FOREIGN KEY (product_id) REFERENCES core.products (product_id)
);
INSERT INTO core.order_items
WITH RECURSIVE s (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 20000)
SELECT i, i, 1 + (i * 29) % 400, 1 + i % 3, ROUND(5 + (i * 37) % 200, 2)
FROM s;

CREATE TABLE core.refunds (
  refund_id INT PRIMARY KEY,
  order_id INT NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  reason VARCHAR(40) NOT NULL,
  refunded_at DATETIME NOT NULL,
  CONSTRAINT fk_refunds_order FOREIGN KEY (order_id) REFERENCES core.orders (order_id)
);
INSERT INTO core.refunds
SELECT r, o, ROUND(10 + o % 90, 2), ELT(1 + o % 3, 'damaged', 'late', 'wrong_item'), TIMESTAMP '2025-02-01 00:00:00' + INTERVAL (r * 3) HOUR
FROM (SELECT ROW_NUMBER() OVER (ORDER BY order_id) AS r, order_id AS o FROM core.orders WHERE status = 'refunded') x;

CREATE TABLE core.payments (
  payment_id INT PRIMARY KEY,
  order_id INT NOT NULL,
  method VARCHAR(40) NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  paid_at DATETIME NOT NULL,
  CONSTRAINT fk_payments_order FOREIGN KEY (order_id) REFERENCES core.orders (order_id)
);
INSERT INTO core.payments
WITH RECURSIVE s (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 20000)
SELECT i, i, ELT(1 + i % 3, 'card', 'paypal', 'bank_transfer'), ROUND(20 + (i * 53) % 480, 2), TIMESTAMP '2025-01-01 00:00:00' + INTERVAL (i * 23) MINUTE
FROM s;

CREATE TABLE staging.stg_orders (
  id INT PRIMARY KEY,
  customer_ref INT NOT NULL,
  state VARCHAR(40) NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  loaded_at DATETIME NOT NULL
);
INSERT INTO staging.stg_orders SELECT order_id, customer_id, status, net_amount, ordered_at FROM core.orders;

-- False friend: product_id here is a marketplace listing id, mostly outside core.products.
CREATE TABLE staging.stg_reviews (
  review_id INT PRIMARY KEY,
  product_id INT NOT NULL,
  rating INT NOT NULL,
  reviewed_at DATETIME NOT NULL
);
INSERT INTO staging.stg_reviews
WITH RECURSIVE s (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 3000)
SELECT i, CASE WHEN i % 33 = 0 THEN 1 + i % 400 ELSE 50000 + i END, 1 + i % 5, TIMESTAMP '2025-03-01 00:00:00' + INTERVAL i HOUR
FROM s;

ANALYZE TABLE core.customers, core.products, core.orders, core.order_items, core.refunds, core.payments, staging.stg_orders, staging.stg_reviews;
ANALYZE TABLE core.customers UPDATE HISTOGRAM ON segment, country WITH 16 BUCKETS;
ANALYZE TABLE core.orders UPDATE HISTOGRAM ON status, currency WITH 16 BUCKETS;
