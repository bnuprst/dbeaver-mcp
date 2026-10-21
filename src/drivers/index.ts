import { ClickhouseDriver } from "./clickhouse.js";
import { MssqlDriver } from "./mssql.js";
import { MysqlDriver } from "./mysql.js";
import { OracleDriver } from "./oracle.js";
import { PostgresDriver } from "./postgres.js";
import { SqliteDriver } from "./sqlite.js";
import type { Driver } from "./types.js";

/** Every driver the server knows. A connection uses the first one that accepts it. */
export function createDrivers(): Driver[] {
  return [new PostgresDriver(), new MysqlDriver(), new SqliteDriver(), new MssqlDriver(), new OracleDriver(), new ClickhouseDriver()];
}
