-- Redshift stand-ins on postgres:16 (no Redshift emulator exists): views and tables in
-- schema rs_standin named like the Redshift system views the connector reads, with only
-- the columns it uses; the database search_path puts them after pg_catalog. Used by the
-- connector's redshift.int test and the platform's connector matrix. Expects database shop.
CREATE SCHEMA rs_standin;

-- Stand-in for SVV_ALL_SCHEMAS: local schemas plus a Spectrum schema and a datashare database.
CREATE VIEW rs_standin.svv_all_schemas AS
  SELECT current_database()::varchar AS database_name, nspname::varchar AS schema_name, 'local'::varchar AS schema_type
  FROM pg_namespace WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema'
  UNION ALL SELECT current_database(), 'spectrum', 'external'
  UNION ALL SELECT 'partner_share', 'sales', 'shared';

-- Stand-in for SVV_ALL_TABLES.
CREATE VIEW rs_standin.svv_all_tables AS
  SELECT current_database()::varchar AS database_name, n.nspname::varchar AS schema_name, c.relname::varchar AS table_name,
         (CASE WHEN c.relkind IN ('v', 'm') THEN 'VIEW' ELSE 'TABLE' END)::varchar AS table_type,
         obj_description(c.oid, 'pg_class')::varchar AS remarks
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'v', 'm', 'p') AND n.nspname NOT LIKE 'pg\_%' AND n.nspname NOT IN ('information_schema', 'rs_standin')
  UNION ALL SELECT current_database(), 'spectrum', 'clicks', 'EXTERNAL TABLE', 'Click stream in S3'
  UNION ALL SELECT 'partner_share', 'sales', 'deals', 'SHARED TABLE', NULL;

-- Stand-in for SVV_ALL_COLUMNS: Postgres columns plus Redshift-only types on the fake objects.
CREATE VIEW rs_standin.svv_all_columns AS
  SELECT table_catalog::varchar AS database_name, table_schema::varchar AS schema_name, table_name::varchar AS table_name,
         column_name::varchar AS column_name, ordinal_position::int AS ordinal_position, is_nullable::varchar AS is_nullable,
         data_type::varchar AS data_type, character_maximum_length::int AS character_maximum_length,
         numeric_precision::int AS numeric_precision, numeric_scale::int AS numeric_scale,
         col_description(format('%I.%I', table_schema, table_name)::regclass, ordinal_position::int)::varchar AS remarks
  FROM information_schema.columns WHERE table_schema NOT IN ('pg_catalog', 'information_schema', 'rs_standin')
  UNION ALL VALUES
    (current_database()::varchar, 'spectrum'::varchar, 'clicks'::varchar, 'url'::varchar, 1, 'YES'::varchar, 'character varying'::varchar, 65535, NULL::int, NULL::int, NULL::varchar),
    (current_database(), 'spectrum', 'clicks', 'payload', 2, 'YES', 'super', NULL, NULL, NULL, NULL),
    ('partner_share', 'sales', 'deals', 'deal_id', 1, 'NO', 'integer', NULL, 32, 0, 'Producer key'),
    ('partner_share', 'sales', 'deals', 'territory', 2, 'YES', 'geometry', NULL, NULL, NULL, NULL);

-- Stand-ins for SVV_TABLES / SVV_COLUMNS, the fallback when SVV_ALL_* is missing (no remarks on tables).
CREATE VIEW rs_standin.svv_tables AS
  SELECT database_name AS table_catalog, schema_name AS table_schema, table_name, table_type FROM rs_standin.svv_all_tables WHERE database_name = current_database();
CREATE VIEW rs_standin.svv_columns AS
  SELECT database_name AS table_catalog, schema_name AS table_schema, table_name, column_name, ordinal_position, is_nullable,
         data_type, character_maximum_length, numeric_precision, numeric_scale, remarks
  FROM rs_standin.svv_all_columns WHERE database_name = current_database();

-- Stand-in for SVV_TABLE_INFO: like Redshift it omits empty tables. tbl_rows counts 5 extra
-- "deleted, not vacuumed" rows so the test sees estimated_visible_rows preferred.
CREATE VIEW rs_standin.svv_table_info AS
  SELECT current_database()::varchar AS "database", n.nspname::varchar AS "schema", c.oid::int AS table_id, c.relname::varchar AS "table",
         (c.reltuples + 5)::bigint AS tbl_rows, c.reltuples::bigint AS estimated_visible_rows, 1::bigint AS size, 0::numeric AS stats_off
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'r' AND c.reltuples > 0 AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema';

-- Stand-in for SVV_MV_INFO.
CREATE VIEW rs_standin.svv_mv_info AS
  SELECT current_database()::varchar AS database_name, schemaname::varchar AS schema_name, matviewname::char(128) AS name FROM pg_matviews;

-- Stand-ins for SYS_QUERY_HISTORY and STL_QUERY (STL pads char columns and escapes newlines as \n).
CREATE TABLE rs_standin.sys_query_history (
  user_id int, query_id bigint, database_name varchar(128), query_type varchar(32), status varchar(32), start_time timestamp, query_text varchar(4000)
);
CREATE TABLE rs_standin.stl_query (
  userid int, query int, database char(32), querytxt char(4000), starttime timestamp, aborted int
);

ALTER DATABASE shop SET search_path = "$user", public, rs_standin;
