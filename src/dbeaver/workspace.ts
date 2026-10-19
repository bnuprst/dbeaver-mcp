import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readCredentials } from "./credentials.js";

/** A DBeaver connection, normalized to what the server needs. */
export interface DbeaverConnection {
  id: string;
  name: string;
  project: string;
  folder?: string;
  /** DBeaver provider id, e.g. "postgresql", "mysql", "oracle". */
  provider: string;
  driver: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  /** DBeaver connection type id: "dev", "test", "prod" or a custom one. */
  type: string;
  /** DBeaver asks for confirmation before running queries on this type (prod-like). */
  confirmExecute: boolean;
  /** "Read-only connection" checkbox in DBeaver. */
  readOnly: boolean;
  /** JDBC URL, when the connection was saved in URL mode. */
  url?: string;
  /** DBeaver authentication model, e.g. "native", "sqlserver_database", "oracle_os". */
  authModel?: string;
  /** JDBC driver properties set on the connection (sslmode, ssl, ...). */
  driverProperties: Record<string, string>;
  /** DBeaver's own per-engine settings, e.g. Oracle's "@dbeaver-sid-service@". */
  providerProperties: Record<string, string>;
  /** Settings of the authentication model, e.g. Oracle's "oracle.logon-as". */
  authProperties: Record<string, string>;
  /** Network handlers (SSL, SSH, proxy) keyed by handler id. */
  handlers: Record<string, { enabled: boolean; properties: Record<string, string> }>;
  defaultSchema?: string;
}

export interface Workspace {
  path: string;
  connections: DbeaverConnection[];
  warnings: string[];
}

/** Default workspace locations, most specific first. */
export function candidateWorkspaces(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir();
  const paths: string[] = [];
  if (process.platform === "win32") {
    const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
    paths.push(join(appData, "DBeaverData", "workspace6"));
  } else if (process.platform === "darwin") {
    paths.push(join(home, "Library", "DBeaverData", "workspace6"));
  } else {
    const xdg = env.XDG_DATA_HOME || join(home, ".local", "share");
    paths.push(join(xdg, "DBeaverData", "workspace6"));
    // Flatpak and Snap installs keep their data elsewhere.
    paths.push(join(home, ".var", "app", "io.dbeaver.DBeaverCommunity", "data", "DBeaverData", "workspace6"));
    paths.push(join(home, "snap", "dbeaver-ce", "current", ".local", "share", "DBeaverData", "workspace6"));
  }
  return paths;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function findWorkspace(explicit?: string): string | undefined {
  if (explicit) return explicit;
  return candidateWorkspaces().find((p) => isDir(p));
}

function str(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s === "" ? undefined : s;
}

function strRecord(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === "object") {
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (val !== undefined && val !== null) out[k] = String(val);
    }
  }
  return out;
}

/**
 * Fills host/port/database from a JDBC URL when the connection was saved in "URL" mode.
 * Knows the URL shapes of the engines this server supports; returns {} for others.
 * A SQL Server named instance comes back as "host\instance".
 */
export function parseJdbcUrl(url: string): { host?: string; port?: number; database?: string } {
  const u = url.trim();
  // jdbc:sqlite:C:/data/app.db, jdbc:sqlite:file:app.db?mode=ro
  const sqlite = /^jdbc:sqlite:(.+)$/i.exec(u);
  if (sqlite) {
    const path = sqlite[1].replace(/^file:/i, "").replace(/\?.*$/, "");
    return { database: path };
  }
  // jdbc:sqlserver://host\instance:1433;databaseName=x;encrypt=true
  const mssql = /^jdbc:sqlserver:\/\/([^;:]*)(?::(\d+))?(;.*)?$/i.exec(u);
  if (mssql) {
    const props = urlProperties(mssql[3] ?? "", ";");
    const port = mssql[2] ?? props.portnumber;
    return {
      host: mssql[1] || props.servername,
      port: port ? Number(port) : undefined,
      database: props.databasename ?? props.database,
    };
  }
  // jdbc:jtds:sqlserver://host:1433/db;instance=x
  const jtds = /^jdbc:jtds:sqlserver:\/\/([^;:/]+)(?::(\d+))?(?:\/([^;]*))?(;.*)?$/i.exec(u);
  if (jtds) {
    const instance = urlProperties(jtds[4] ?? "", ";").instance;
    return {
      host: instance ? `${jtds[1]}\\${instance}` : jtds[1],
      port: jtds[2] ? Number(jtds[2]) : undefined,
      database: jtds[3] || undefined,
    };
  }
  // jdbc:oracle:thin:@host:1521:SID, @//host:1521/service, @host/service. Descriptors and TNS aliases have no host.
  const oracle = /^jdbc:oracle:thin:@(?:\/\/)?([^:/()]+)(?::(\d+))?[:/]([^?]+)/i.exec(u);
  if (oracle) return { host: oracle[1], port: oracle[2] ? Number(oracle[2]) : undefined, database: oracle[3] };
  // jdbc:postgresql://h:p/db, jdbc:mysql://h1,h2:p/db, jdbc:mysql:loadbalance://..., jdbc:mariadb://...
  const m = /^jdbc:(?:postgresql|mysql|mariadb)(?::[a-z]+)?:\/\/(\[[^\]]+\]|[^/:?,]+)(?::(\d+))?(?:,[^/?]*)?(?:\/([^?;]*))?/i.exec(u);
  if (!m) return {};
  return {
    host: m[1].replace(/^\[|\]$/g, ""),
    port: m[2] ? Number(m[2]) : undefined,
    database: m[3] ? decodeURIComponent(m[3]) : undefined,
  };
}

/** "a=1;b=2" style URL properties, keys lowercased (SQL Server treats them case-insensitively). */
export function urlProperties(text: string, separator: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of text.split(separator)) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
  }
  return out;
}

/** Parses one data-sources*.json file. Exported for tests. */
export function parseDataSources(
  json: any,
  project: string,
  creds: Map<string, { user?: string; password?: string }>,
): DbeaverConnection[] {
  const types: Record<string, any> = json?.["connection-types"] ?? {};
  const result: DbeaverConnection[] = [];
  for (const [id, raw] of Object.entries<any>(json?.connections ?? {})) {
    const cfg = raw?.configuration ?? {};
    const fromUrl = cfg.url ? parseJdbcUrl(String(cfg.url)) : {};
    const saved = creds.get(id) ?? {};
    const type = str(cfg.type) ?? "dev";
    const handlers: DbeaverConnection["handlers"] = {};
    for (const [hid, h] of Object.entries<any>(cfg.handlers ?? {})) {
      handlers[hid] = { enabled: h?.enabled === true, properties: strRecord(h?.properties) };
    }
    result.push({
      id,
      name: str(raw?.name) ?? id,
      project,
      folder: str(raw?.folder),
      provider: str(raw?.provider) ?? "unknown",
      driver: str(raw?.driver) ?? "unknown",
      host: str(cfg.host) ?? fromUrl.host,
      port: cfg.port ? Number(cfg.port) : fromUrl.port,
      database: str(cfg.database) ?? fromUrl.database,
      // Saved credentials win; very old configs kept them in plain text.
      user: saved.user ?? str(cfg.user),
      password: saved.password ?? str(cfg.password),
      type,
      confirmExecute: types[type]?.["confirm-execute"] === true || type === "prod",
      readOnly: raw?.["read-only"] === true || cfg["read-only"] === true,
      url: str(cfg.url),
      authModel: str(cfg["auth-model"]),
      driverProperties: strRecord(cfg.properties),
      providerProperties: strRecord(cfg["provider-properties"]),
      authProperties: strRecord(cfg["auth-properties"]),
      handlers,
      defaultSchema: str(cfg.bootstrap?.defaultSchema),
    });
  }
  return result;
}

/** Reads every project of a workspace. Never throws for a broken file, only warns. */
export function loadWorkspace(path: string, onlyProjects: string[] = []): Workspace {
  const warnings: string[] = [];
  const connections: DbeaverConnection[] = [];
  if (!isDir(path)) {
    return { path, connections, warnings: [`DBeaver workspace not found: ${path}`] };
  }
  const wanted = onlyProjects.map((p) => p.toLowerCase());
  for (const project of readdirSync(path)) {
    if (project.startsWith(".")) continue;
    if (wanted.length && !wanted.includes(project.toLowerCase())) continue;
    const metaDir = join(path, project, ".dbeaver");
    if (!isDir(metaDir)) continue;
    // DBeaver may split connections over several data-sources<sub>.json files;
    // each one keeps its passwords in the matching credentials-config<sub>.json.
    const files = readdirSync(metaDir).filter((f) => /^data-sources.*\.json$/.test(f)).sort();
    for (const file of files) {
      const sub = file.slice("data-sources".length, -".json".length);
      const creds = readCredentials(join(metaDir, `credentials-config${sub}.json`), (m) => warnings.push(m));
      try {
        const json = JSON.parse(readFileSync(join(metaDir, file), "utf8"));
        connections.push(...parseDataSources(json, project, creds));
      } catch (err) {
        warnings.push(`could not read ${join(metaDir, file)}: ${(err as Error).message}`);
      }
    }
  }
  if (!connections.length && !warnings.length) {
    warnings.push(`no connections found in ${path}`);
  }
  return { path, connections, warnings };
}

