-- Demo warehouse, day two, ported to MySQL 8.4 from fixtures/demo-warehouse/day2.sql:
-- the same three changes for the drift gate.
-- 1. core.orders.discount_amount renamed to discount_total   -> field_renamed_suspected
-- 2. new status value 'partially_refunded'                    -> enum_value_added
-- 3. core.orders.net_amount dropped (a certified metric uses it) -> field_removed
ALTER TABLE core.orders RENAME COLUMN discount_amount TO discount_total;
ALTER TABLE core.orders DROP COLUMN net_amount;
UPDATE core.orders SET status = 'partially_refunded' WHERE status = 'refunded' AND order_id % 4 = 0;
ANALYZE TABLE core.orders;
ANALYZE TABLE core.orders UPDATE HISTOGRAM ON status, currency WITH 16 BUCKETS;
