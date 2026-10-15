-- Small car-insurance-like schema used by the integration test.
DROP SCHEMA IF EXISTS core CASCADE;
CREATE SCHEMA core;
COMMENT ON SCHEMA core IS 'Policy administration';

CREATE TABLE core.customer (
  id          bigserial PRIMARY KEY,
  full_name   text NOT NULL,
  email       text UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE core.customer IS 'Policy holders';

CREATE TABLE core.vehicle (
  id     bigserial PRIMARY KEY,
  vin    varchar(17) NOT NULL UNIQUE,
  make   text NOT NULL,
  model  text NOT NULL,
  year   int CHECK (year > 1950)
);

CREATE TABLE core.policy (
  id           bigserial PRIMARY KEY,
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
  id          bigserial,
  policy_id   bigint NOT NULL REFERENCES core.policy(id),
  reported_at timestamptz NOT NULL,
  amount      numeric(12,2),
  notes       text,
  PRIMARY KEY (id, reported_at)
) PARTITION BY RANGE (reported_at);
CREATE TABLE core.claim_2025 PARTITION OF core.claim FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE core.claim_2026 PARTITION OF core.claim FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');

CREATE VIEW core.active_policy AS
  SELECT p.policy_no, c.full_name, v.make, v.model, p.premium
  FROM core.policy p JOIN core.customer c ON c.id = p.customer_id JOIN core.vehicle v ON v.id = p.vehicle_id
  WHERE p.status = 'ACTIVE';

INSERT INTO core.customer (full_name, email)
  SELECT 'Customer ' || g, 'c' || g || '@example.com' FROM generate_series(1, 300) g;
INSERT INTO core.vehicle (vin, make, model, year)
  SELECT lpad(g::text, 17, 'X'), (ARRAY['Skoda','Toyota','VW'])[1 + g % 3], 'Model ' || g, 2000 + g % 25 FROM generate_series(1, 300) g;
INSERT INTO core.policy (policy_no, customer_id, vehicle_id, status, premium, details, valid_from)
  SELECT 'POL-' || g, g, g, CASE WHEN g % 10 = 0 THEN 'CANCELLED' ELSE 'ACTIVE' END, 500 + g,
         jsonb_build_object('coverage', 'OC', 'note', repeat('x', 900)), date '2026-01-01'
  FROM generate_series(1, 300) g;
INSERT INTO core.claim (policy_id, reported_at, amount)
  SELECT 1 + g % 300, timestamptz '2025-06-01' + g * interval '1 day', g * 10 FROM generate_series(1, 400) g;
ANALYZE;

-- A normal application user that CAN write. The server must still refuse writes.
DROP ROLE IF EXISTS app_rw;
CREATE ROLE app_rw LOGIN PASSWORD 's3cret pass';
GRANT USAGE ON SCHEMA core TO app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA core TO app_rw;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA core TO app_rw;
GRANT CREATE ON SCHEMA core TO app_rw;
