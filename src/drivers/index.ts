import { MysqlDriver } from "./mysql.js";
import { PostgresDriver } from "./postgres.js";
import { SqliteDriver } from "./sqlite.js";
import type { Driver } from "./types.js";

/** Every driver the server knows. A connection uses the first one that accepts it. */
export function createDrivers(): Driver[] {
  return [new PostgresDriver(), new MysqlDriver(), new SqliteDriver()];
}
