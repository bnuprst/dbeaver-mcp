-- Same car-insurance-like schema as fixture.sql, for CockroachDB (database defaultdb).
-- Differences: explicit ids (CockroachDB's serial is not a 1, 2, 3... sequence), no
-- PostgreSQL partitions, and a login without password (the test cluster runs --insecure).
DROP SCHEMA IF EXISTS core CASCADE;
CREATE SCHEMA core;
COMMENT ON SCHEMA core IS 'Policy administration';

CREATE TABLE core.customer (
  id          bigint PRIMARY KEY,
  full_name   text NOT NULL,
  email       text UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE core.customer IS 'Policy holders';

CREATE TABLE core.vehicle (
  id     bigint PRIMARY KEY,
  vin    varchar(17) NOT NULL UNIQUE,
  make   text NOT NULL,
  model  text NOT NULL,
  year   int CHECK (year > 1950)
);

CREATE TABLE core.policy (
  id           bigint PRIMARY KEY,
  policy_no    text NOT NULL UNIQUE,
  customer_id  bigint NOT NULL REFERENCES core.customer(id),
  vehicle_id   bigint NOT NULL REFERENCES core.vehicle(id),
  status       text NOT NULL DEFAULT 'ACTIVE',
  premium      numeric(10,2),
  details      jsonb,
  valid_from   date NOT NULL,
  valid_to     date
);
COMMENT ON TABLE core.policy IS 'Motor insurance policies';
COMMENT ON COLUMN core.policy.status IS 'ACTIVE, CANCELLED or EXPIRED';
CREATE INDEX policy_customer_idx ON core.policy (customer_id);

CREATE TABLE core.claim (
  id          bigint PRIMARY KEY,
  policy_id   bigint NOT NULL REFERENCES core.policy(id),
  reported_at timestamptz NOT NULL,
  amount      numeric(12,2),
  notes       text
);

CREATE VIEW core.active_policy AS
  SELECT p.policy_no, c.full_name, v.make, v.model, p.premium
  FROM core.policy p JOIN core.customer c ON c.id = p.customer_id JOIN core.vehicle v ON v.id = p.vehicle_id
  WHERE p.status = 'ACTIVE';

INSERT INTO core.customer (id, full_name, email)
  SELECT g, 'Customer ' || g, 'c' || g || '@example.com' FROM generate_series(1, 300) g;
INSERT INTO core.vehicle (id, vin, make, model, year)
  SELECT g, lpad(g::text, 17, 'X'), (ARRAY['Skoda','Toyota','VW'])[1 + g % 3], 'Model ' || g, 2000 + g % 25 FROM generate_series(1, 300) g;
INSERT INTO core.policy (id, policy_no, customer_id, vehicle_id, status, premium, details, valid_from)
  SELECT g, 'POL-' || g, g, g, CASE WHEN g % 10 = 0 THEN 'CANCELLED' ELSE 'ACTIVE' END, 500 + g,
         jsonb_build_object('coverage', 'OC', 'note', repeat('x', 900)), date '2026-01-01'
  FROM generate_series(1, 300) g;
INSERT INTO core.claim (id, policy_id, reported_at, amount)
  SELECT g, 1 + g % 300, timestamptz '2025-06-01' + g * interval '1 day', g * 10 FROM generate_series(1, 400) g;
ANALYZE core.customer;
ANALYZE core.vehicle;
ANALYZE core.policy;
ANALYZE core.claim;

-- A normal application user that CAN write. The server must still refuse writes.
DROP USER IF EXISTS app_rw;
CREATE USER app_rw;
GRANT USAGE ON SCHEMA core TO app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA core TO app_rw;
GRANT CREATE ON SCHEMA core TO app_rw;
GRANT DROP ON ALL TABLES IN SCHEMA core TO app_rw;
