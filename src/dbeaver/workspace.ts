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
  /** JDBC driver properties set on the connection (sslmode, ssl, ...). */
  driverProperties: Record<string, string>;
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
 */
export function parseJdbcUrl(url: string): { host?: string; port?: number; database?: string } {
  const u = url.trim();
  // jdbc:sqlite:C:/data/app.db, jdbc:sqlite:file:app.db?mode=ro
  const sqlite = /^jdbc:sqlite:(.+)$/i.exec(u);
  if (sqlite) {
    const path = sqlite[1].replace(/^file:/i, "").replace(/\?.*$/, "");
    return { database: path };
  }
  // jdbc:postgresql://h:p/db, jdbc:mysql://h1,h2:p/db, jdbc:mysql:loadbalance://..., jdbc:mariadb://...
  const m = /^jdbc:(?:postgresql|mysql|mariadb)(?::[a-z]+)?:\/\/(\[[^\]]+\]|[^/:?,]+)(?::(\d+))?(?:,[^/?]*)?(?:\/([^?;]*))?/i.exec(u);
  if (!m) return {};
  return {
    host: m[1].replace(/^\[|\]$/g, ""),
    port: m[2] ? Number(m[2]) : undefined,
    database: m[3] ? decodeURIComponent(m[3]) : undefined,
  };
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
      driverProperties: strRecord(cfg.properties),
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

