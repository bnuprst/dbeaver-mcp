-- Same car-insurance-like schema as fixture.sql, for MySQL 8 and MariaDB 10.6+.
-- In MySQL a schema is a database, so "core" is a database here.
DROP DATABASE IF EXISTS core;
CREATE DATABASE core;
USE core;

CREATE TABLE customer (
  id          bigint AUTO_INCREMENT PRIMARY KEY,
  full_name   varchar(200) NOT NULL,
  email       varchar(200) UNIQUE,
  created_at  datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) COMMENT 'Policy holders';

CREATE TABLE vehicle (
  id     bigint AUTO_INCREMENT PRIMARY KEY,
  vin    varchar(17) NOT NULL UNIQUE,
  make   varchar(50) NOT NULL,
  model  varchar(50) NOT NULL,
  year   int,
  CONSTRAINT vehicle_year_check CHECK (year > 1950)
);

CREATE TABLE policy (
  id           bigint AUTO_INCREMENT PRIMARY KEY,
  policy_no    varchar(20) NOT NULL UNIQUE,
  customer_id  bigint NOT NULL,
  vehicle_id   bigint NOT NULL,
  status       varchar(20) NOT NULL DEFAULT 'ACTIVE' COMMENT 'ACTIVE, CANCELLED or EXPIRED',
  premium      decimal(10,2),
  details      json,
  valid_from   date NOT NULL,
  valid_to     date,
  CONSTRAINT policy_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES customer(id),
  CONSTRAINT policy_vehicle_id_fkey FOREIGN KEY (vehicle_id) REFERENCES vehicle(id),
  INDEX policy_customer_idx (customer_id)
) COMMENT 'Motor insurance policies';

CREATE TABLE claim (
  id          bigint AUTO_INCREMENT PRIMARY KEY,
  policy_id   bigint NOT NULL,
  reported_at datetime NOT NULL,
  amount      decimal(12,2),
  notes       text,
  CONSTRAINT claim_policy_id_fkey FOREIGN KEY (policy_id) REFERENCES policy(id)
);

CREATE VIEW active_policy AS
  SELECT p.policy_no, c.full_name, v.make, v.model, p.premium
  FROM policy p JOIN customer c ON c.id = p.customer_id JOIN vehicle v ON v.id = p.vehicle_id
  WHERE p.status = 'ACTIVE';

-- 1..1000 without recursive CTEs, which INSERT ... SELECT handles differently across versions.
-- (MySQL cannot join a TEMPORARY table to itself, so these live in a throwaway database.)
DROP DATABASE IF EXISTS fixture_tmp;
CREATE DATABASE fixture_tmp;
CREATE TABLE fixture_tmp.digit (d int);
INSERT INTO fixture_tmp.digit VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9);
CREATE TABLE fixture_tmp.seq (n int PRIMARY KEY);
INSERT INTO fixture_tmp.seq SELECT 1 + a.d + 10 * b.d + 100 * c.d FROM fixture_tmp.digit a, fixture_tmp.digit b, fixture_tmp.digit c;

INSERT INTO customer (full_name, email)
  SELECT CONCAT('Customer ', n), CONCAT('c', n, '@example.com') FROM fixture_tmp.seq WHERE n <= 300 ORDER BY n;
INSERT INTO vehicle (vin, make, model, year)
  SELECT LPAD(n, 17, 'X'), ELT(1 + n % 3, 'Skoda', 'Toyota', 'VW'), CONCAT('Model ', n), 2000 + n % 25
  FROM fixture_tmp.seq WHERE n <= 300 ORDER BY n;
INSERT INTO policy (policy_no, customer_id, vehicle_id, status, premium, details, valid_from)
  SELECT CONCAT('POL-', n), n, n, IF(n % 10 = 0, 'CANCELLED', 'ACTIVE'), 500 + n,
         JSON_OBJECT('coverage', 'OC', 'note', REPEAT('x', 900)), '2026-01-01'
  FROM fixture_tmp.seq WHERE n <= 300 ORDER BY n;
INSERT INTO claim (policy_id, reported_at, amount)
  SELECT 1 + n % 300, '2025-06-01' + INTERVAL n DAY, n * 10 FROM fixture_tmp.seq WHERE n <= 400 ORDER BY n;
DROP DATABASE fixture_tmp;
ANALYZE TABLE customer, vehicle, policy, claim;

-- A normal application user that CAN write. The server must still refuse writes.
DROP USER IF EXISTS 'app_rw'@'%';
CREATE USER 'app_rw'@'%' IDENTIFIED BY 's3cret pass';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP ON core.* TO 'app_rw'@'%';
