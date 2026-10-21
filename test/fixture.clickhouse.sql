-- Same car-insurance-like schema as fixture.sql, for ClickHouse 25.8+.
-- A schema is a database. ClickHouse has no foreign or unique keys, and NOT NULL is the default.
-- docker compose -p dbeaver-mcp-test -f test/compose.yml exec -T clickhouse clickhouse-client --password clickhouse --multiquery < test/fixture.clickhouse.sql
DROP DATABASE IF EXISTS core;
CREATE DATABASE core;

CREATE TABLE core.customer (
  id          UInt64,
  full_name   String,
  email       Nullable(String),
  created_at  DateTime DEFAULT now()
) ENGINE = MergeTree ORDER BY id
COMMENT 'Policy holders';

CREATE TABLE core.vehicle (
  id     UInt64,
  vin    String,
  make   String,
  model  String,
  year   Nullable(Int32),
  CONSTRAINT vehicle_year_check CHECK year > 1950
) ENGINE = MergeTree ORDER BY id;

-- Block number and offset columns allow lightweight UPDATE statements (execute_sql test).
CREATE TABLE core.policy (
  id           UInt64,
  policy_no    String,
  customer_id  UInt64,
  vehicle_id   UInt64,
  status       String DEFAULT 'ACTIVE' COMMENT 'ACTIVE, CANCELLED or EXPIRED',
  premium      Nullable(Decimal(10, 2)),
  details      Nullable(String),
  valid_from   Date,
  valid_to     Nullable(Date),
  INDEX policy_customer_idx customer_id TYPE minmax GRANULARITY 1
) ENGINE = MergeTree ORDER BY id
SETTINGS enable_block_number_column = 1, enable_block_offset_column = 1
COMMENT 'Motor insurance policies';

CREATE TABLE core.claim (
  id          UInt64,
  policy_id   UInt64,
  reported_at DateTime,
  amount      Nullable(Decimal(12, 2)),
  notes       Nullable(String)
) ENGINE = MergeTree ORDER BY id;

CREATE VIEW core.active_policy AS
  SELECT p.policy_no, c.full_name, v.make, v.model, p.premium
  FROM core.policy p JOIN core.customer c ON c.id = p.customer_id JOIN core.vehicle v ON v.id = p.vehicle_id
  WHERE p.status = 'ACTIVE';

INSERT INTO core.customer (id, full_name, email)
  SELECT number, concat('Customer ', toString(number)), concat('c', toString(number), '@example.com') FROM numbers(1, 300);
INSERT INTO core.vehicle
  SELECT number, leftPad(toString(number), 17, 'X'), ['Skoda', 'Toyota', 'VW'][1 + number % 3], concat('Model ', toString(number)), 2000 + number % 25
  FROM numbers(1, 300);
INSERT INTO core.policy (id, policy_no, customer_id, vehicle_id, status, premium, details, valid_from)
  SELECT number, concat('POL-', toString(number)), number, number, if(number % 10 = 0, 'CANCELLED', 'ACTIVE'), 500 + number,
         concat('{"coverage": "OC", "note": "', repeat('x', 900), '"}'), toDate('2026-01-01')
  FROM numbers(1, 300);
INSERT INTO core.claim (id, policy_id, reported_at, amount)
  SELECT number, 1 + number % 300, toDateTime('2025-06-01 00:00:00') + toIntervalDay(number), number * 10 FROM numbers(1, 400);

-- A normal application user that CAN write. The server must still refuse writes.
DROP USER IF EXISTS app_rw;
CREATE USER app_rw IDENTIFIED WITH sha256_password BY 's3cret pass' DEFAULT DATABASE core;
GRANT ALL ON core.* TO app_rw;
