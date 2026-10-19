-- Same car-insurance-like schema as fixture.sql, for SQL Server 2017+.
-- Run as sa: sqlcmd -C -S localhost -U sa -P ... -i fixture.mssql.sql
-- Database "insurance", schema "core".
USE master;
GO
IF DB_ID('insurance') IS NOT NULL
BEGIN
  ALTER DATABASE insurance SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
  DROP DATABASE insurance;
END
GO
CREATE DATABASE insurance;
GO
USE insurance;
GO
CREATE SCHEMA core;
GO

CREATE TABLE core.customer (
  id          bigint IDENTITY PRIMARY KEY,
  full_name   nvarchar(200) NOT NULL,
  email       nvarchar(200) UNIQUE,
  created_at  datetime2 NOT NULL DEFAULT SYSDATETIME()
);

CREATE TABLE core.vehicle (
  id     bigint IDENTITY PRIMARY KEY,
  vin    varchar(17) NOT NULL UNIQUE,
  make   nvarchar(50) NOT NULL,
  model  nvarchar(50) NOT NULL,
  year   int,
  CONSTRAINT vehicle_year_check CHECK (year > 1950)
);

CREATE TABLE core.policy (
  id           bigint IDENTITY PRIMARY KEY,
  policy_no    varchar(20) NOT NULL UNIQUE,
  customer_id  bigint NOT NULL,
  vehicle_id   bigint NOT NULL,
  status       varchar(20) NOT NULL DEFAULT 'ACTIVE',
  premium      decimal(10,2),
  details      nvarchar(max),
  valid_from   date NOT NULL,
  valid_to     date,
  CONSTRAINT policy_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES core.customer(id),
  CONSTRAINT policy_vehicle_id_fkey FOREIGN KEY (vehicle_id) REFERENCES core.vehicle(id)
);
CREATE INDEX policy_customer_idx ON core.policy (customer_id);

CREATE TABLE core.claim (
  id          bigint IDENTITY PRIMARY KEY,
  policy_id   bigint NOT NULL,
  reported_at datetime2 NOT NULL,
  amount      decimal(12,2),
  notes       nvarchar(max),
  CONSTRAINT claim_policy_id_fkey FOREIGN KEY (policy_id) REFERENCES core.policy(id)
);
GO

CREATE VIEW core.active_policy AS
  SELECT p.policy_no, c.full_name, v.make, v.model, p.premium
  FROM core.policy p JOIN core.customer c ON c.id = p.customer_id JOIN core.vehicle v ON v.id = p.vehicle_id
  WHERE p.status = 'ACTIVE';
GO

EXEC sp_addextendedproperty 'MS_Description', 'Policy holders', 'SCHEMA', 'core', 'TABLE', 'customer';
EXEC sp_addextendedproperty 'MS_Description', 'Motor insurance policies', 'SCHEMA', 'core', 'TABLE', 'policy';
EXEC sp_addextendedproperty 'MS_Description', 'ACTIVE, CANCELLED or EXPIRED', 'SCHEMA', 'core', 'TABLE', 'policy', 'COLUMN', 'status';
GO

WITH seq AS (SELECT TOP (1000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects a CROSS JOIN sys.all_objects b)
SELECT n INTO #seq FROM seq;

INSERT INTO core.customer (full_name, email)
  SELECT CONCAT('Customer ', n), CONCAT('c', n, '@example.com') FROM #seq WHERE n <= 300 ORDER BY n;
INSERT INTO core.vehicle (vin, make, model, year)
  SELECT RIGHT(REPLICATE('X', 17) + CAST(n AS varchar(10)), 17), CHOOSE(1 + n % 3, 'Skoda', 'Toyota', 'VW'), CONCAT('Model ', n), 2000 + n % 25
  FROM #seq s WHERE s.n <= 300 ORDER BY s.n;
INSERT INTO core.policy (policy_no, customer_id, vehicle_id, status, premium, details, valid_from)
  SELECT CONCAT('POL-', n), n, n, IIF(n % 10 = 0, 'CANCELLED', 'ACTIVE'), 500 + n,
         CONCAT('{"coverage": "OC", "note": "', REPLICATE('x', 900), '"}'), '2026-01-01'
  FROM #seq s WHERE s.n <= 300 ORDER BY s.n;
INSERT INTO core.claim (policy_id, reported_at, amount)
  SELECT 1 + n % 300, DATEADD(day, n, '2025-06-01'), n * 10 FROM #seq WHERE n <= 400 ORDER BY n;
DROP TABLE #seq;
UPDATE STATISTICS core.customer;
UPDATE STATISTICS core.vehicle;
UPDATE STATISTICS core.policy;
UPDATE STATISTICS core.claim;
GO

-- A normal application login that CAN write. The server must still refuse writes.
IF SUSER_ID('app_rw') IS NOT NULL DROP LOGIN app_rw;
GO
CREATE LOGIN app_rw WITH PASSWORD = 's3cret pass', CHECK_POLICY = OFF, DEFAULT_DATABASE = insurance;
CREATE USER app_rw FOR LOGIN app_rw WITH DEFAULT_SCHEMA = core;
ALTER ROLE db_datareader ADD MEMBER app_rw;
ALTER ROLE db_datawriter ADD MEMBER app_rw;
ALTER ROLE db_ddladmin ADD MEMBER app_rw;
-- For explain_query: SHOWPLAN.
GRANT SHOWPLAN TO app_rw;
GO
