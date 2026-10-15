import { PostgresDriver } from "./postgres.js";
import type { Driver } from "./types.js";

/** Every driver the server knows. A connection uses the first one that accepts it. */
export function createDrivers(): Driver[] {
  return [new PostgresDriver()];
}
