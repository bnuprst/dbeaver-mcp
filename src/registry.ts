import type { Settings } from "./config.js";
import { findWorkspace, loadWorkspace, type DbeaverConnection } from "./dbeaver/workspace.js";
import type { Driver } from "./drivers/types.js";

export class UserError extends Error {}

export interface ConnectionView {
  conn: DbeaverConnection;
  driver?: Driver;
  unavailable?: string;
  /** Writes are refused even if the server allows them. */
  writeBlocked?: string;
}

/**
 * Knows which DBeaver connections the model may see. Re-reads the workspace
 * every few seconds, so connections added in DBeaver show up without a restart.
 */
export class ConnectionRegistry {
  private cache?: { at: number; views: ConnectionView[]; warnings: string[]; path?: string };

  constructor(
    private settings: Settings,
    private drivers: Driver[],
  ) {}

  private matches(conn: DbeaverConnection, list: string[]): boolean {
    const keys = [conn.id, conn.name, `${conn.project}/${conn.name}`].map((k) => k.toLowerCase());
    return list.some((item) => keys.includes(item.toLowerCase()));
  }

  load(force = false): { views: ConnectionView[]; warnings: string[]; path?: string } {
    if (!force && this.cache && Date.now() - this.cache.at < 3000) return this.cache;
    const path = findWorkspace(this.settings.workspace);
    if (!path) {
      this.cache = {
        at: Date.now(),
        views: [],
        warnings: ["DBeaver workspace not found. Set DBEAVER_WORKSPACE to the folder that contains 'General'."],
      };
      return this.cache;
    }
    const ws = loadWorkspace(path, this.settings.projects);
    const s = this.settings;
    const views: ConnectionView[] = [];
    for (const conn of ws.connections) {
      if (s.allowConnections.length && !this.matches(conn, s.allowConnections)) continue;
      if (s.denyConnections.length && this.matches(conn, s.denyConnections)) continue;
      if (s.allowTypes.length && !s.allowTypes.map((t) => t.toLowerCase()).includes(conn.type.toLowerCase())) continue;

      const driver = this.drivers.find((d) => d.accepts(conn));
      let why = driver
        ? driver.unsupportedReason(conn)
        : `${conn.provider} is not supported yet (supported: ${this.drivers.map((d) => d.name).join(", ")})`;
      if (!why && driver?.readOnlyEnforcement === "guard-only" && s.requireDbReadOnly) {
        why = `${driver.name} cannot enforce read-only in the database, and DBEAVER_MCP_REQUIRE_DB_READONLY is on`;
      }
      let writeBlocked: string | undefined;
      if (conn.readOnly) writeBlocked = "marked read-only in DBeaver";
      else if (conn.confirmExecute) writeBlocked = `connection type '${conn.type}' is production-like`;
      views.push({
        conn,
        driver: why ? undefined : driver,
        unavailable: why,
        writeBlocked,
      });
    }
    this.cache = { at: Date.now(), views, warnings: ws.warnings, path };
    return this.cache;
  }

  /** Finds a connection by id, name, or "project/name". */
  resolve(ref: string): ConnectionView & { driver: Driver } {
    const { views } = this.load();
    const key = ref.trim().toLowerCase();
    const byId = views.filter((v) => v.conn.id.toLowerCase() === key);
    const byFull = views.filter((v) => `${v.conn.project}/${v.conn.name}`.toLowerCase() === key);
    const byName = views.filter((v) => v.conn.name.toLowerCase() === key);
    const found = byId.length ? byId : byFull.length ? byFull : byName;

    if (found.length === 0) {
      const names = views.map((v) => v.conn.name).join(", ") || "(none)";
      throw new UserError(`No DBeaver connection '${ref}'. Available: ${names}. Call list_connections for details.`);
    }
    if (found.length > 1) {
      const options = found.map((v) => `${v.conn.project}/${v.conn.name} (id ${v.conn.id})`).join(", ");
      throw new UserError(`'${ref}' matches several connections: ${options}. Use the id or project/name.`);
    }
    const view = found[0];
    if (!view.driver) throw new UserError(`Connection '${view.conn.name}' cannot be used: ${view.unavailable}.`);
    return view as ConnectionView & { driver: Driver };
  }
}
