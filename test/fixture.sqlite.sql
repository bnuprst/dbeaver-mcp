-- Same car-insurance-like schema as fixture.sql, for SQLite. The conformance test
-- builds a fresh file from this script, so it needs no setup.
PRAGMA foreign_keys = ON;

CREATE TABLE customer (
  id          integer PRIMARY KEY,
  full_name   text NOT NULL,
  email       text UNIQUE,
  created_at  text NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE vehicle (
  id     integer PRIMARY KEY,
  vin    varchar(17) NOT NULL UNIQUE,
  make   text NOT NULL,
  model  text NOT NULL,
  year   int CHECK (year > 1950)
);

CREATE TABLE policy (
  id           integer PRIMARY KEY,
  policy_no    text NOT NULL UNIQUE,
  customer_id  bigint NOT NULL REFERENCES customer(id),
  vehicle_id   bigint NOT NULL REFERENCES vehicle(id),
  status       text NOT NULL DEFAULT 'ACTIVE',
  premium      numeric(10,2),
  details      text,
  valid_from   date NOT NULL,
  valid_to     date
);
CREATE INDEX policy_customer_idx ON policy (customer_id);

CREATE TABLE claim (
  id          integer PRIMARY KEY,
  policy_id   bigint NOT NULL REFERENCES policy(id),
  reported_at text NOT NULL,
  amount      numeric(12,2),
  notes       text
);

CREATE VIEW active_policy AS
  SELECT p.policy_no, c.full_name, v.make, v.model, p.premium
  FROM policy p JOIN customer c ON c.id = p.customer_id JOIN vehicle v ON v.id = p.vehicle_id
  WHERE p.status = 'ACTIVE';

INSERT INTO customer (full_name, email)
  WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 300)
  SELECT 'Customer ' || n, 'c' || n || '@example.com' FROM g;
INSERT INTO vehicle (vin, make, model, year)
  WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 300)
  SELECT printf('%017d', n), CASE n % 3 WHEN 0 THEN 'Skoda' WHEN 1 THEN 'Toyota' ELSE 'VW' END, 'Model ' || n, 2000 + n % 25 FROM g;
INSERT INTO policy (policy_no, customer_id, vehicle_id, status, premium, details, valid_from)
  WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 300)
  SELECT 'POL-' || n, n, n, CASE WHEN n % 10 = 0 THEN 'CANCELLED' ELSE 'ACTIVE' END, 500 + n,
         json_object('coverage', 'OC', 'note', printf('%.900c', 'x')), '2026-01-01'
  FROM g;
INSERT INTO claim (policy_id, reported_at, amount)
  WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 400)
  SELECT 1 + n % 300, date('2025-06-01', '+' || n || ' days'), n * 10 FROM g;
