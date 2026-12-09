-- Demo warehouse, day two, ported to ClickHouse 26.11 from fixtures/demo-warehouse/day2.sql:
-- the same three changes for the drift gate. The update is a synchronous mutation.
-- 1. core.orders.discount_amount renamed to discount_total   -> field_renamed_suspected
-- 2. new status value 'partially_refunded'                    -> enum_value_added
-- 3. core.orders.net_amount dropped (a certified metric uses it) -> field_removed
ALTER TABLE core.orders RENAME COLUMN discount_amount TO discount_total;
ALTER TABLE core.orders DROP COLUMN net_amount;
ALTER TABLE core.orders UPDATE status = 'partially_refunded' WHERE status = 'refunded' AND order_id % 4 = 0 SETTINGS mutations_sync = 2;
