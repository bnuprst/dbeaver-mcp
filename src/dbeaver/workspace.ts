import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readCredentials, type SavedCredentials } from "./credentials.js";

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
  /** JDBC URL. DBeaver saves one for most connections, also in host/port mode. */
  url?: string;
  /** Saved in URL mode ("configurationType": "URL"): the URL is the truth, host/port/database are derived from it. */
  urlMode: boolean;
  /** DBeaver authentication model, e.g. "native", "sqlserver_database", "oracle_os". */
  authModel?: string;
  /** JDBC driver properties set on the connection (sslmode, ssl, ...). */
  driverProperties: Record<string, string>;
  /** DBeaver's own per-engine settings, e.g. Oracle's "@dbeaver-sid-service@". */
  providerProperties: Record<string, string>;
  /** Settings of the authentication model, e.g. Oracle's "oracle.logon-as". */
  authProperties: Record<string, string>;
  /** Network handlers (SSL, SSH, proxy) keyed by handler id, from the connection or its network profile. */
  handlers: Record<string, NetworkHandler>;
  defaultSchema?: string;
}

export interface NetworkHandler {
  enabled: boolean;
  properties: Record<string, string>;
  /** The handler's own login, e.g. the SSH user. */
  user?: string;
  password?: string;
  /** Settings DBeaver keeps in the credentials file, e.g. "jumpServer1.password", "keyValue". */
  secureProperties?: Record<string, string>;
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

/** Converts a file: URI (including SQLite/JDBC forms like file:/tmp/a.db or file:app.db) to a filesystem path. */
function fileUriToPath(uri: string): string {
  const clean = uri.replace(/\?.*$/, "");
  // Only call fileURLToPath when there is a leading slash (file:/... or file://...);
  // relative URIs like file:app.db would otherwise be misparsed as an authority/absolute path.
  if (/^file:\//i.test(clean)) {
    try {
      return fileURLToPath(clean);
    } catch {
      // e.g. POSIX file:///tmp/app.db parsed on Windows (no drive letter): strip authority and decode below.
    }
  }
  const raw = clean.replace(/^file:(?:\/\/(?:localhost)?)?(?=\/)/i, "").replace(/^file:/i, "");
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Expands leading ~/, ~\, ${user.home}/${home}, and converts file: URIs to filesystem paths. */
export function expandPath(path: string): string {
  let p = path.trim();
  if (/^file:/i.test(p)) p = fileUriToPath(p);
  const home = homedir();
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(home, p.slice(2));
  if (/^\$\{(?:user\.home|home)\}(?:[\\/]|$)/i.test(p)) {
    const rest = p.replace(/^\$\{(?:user\.home|home)\}[\\/]?/i, "");
    return rest ? join(home, rest) : home;
  }
  return p;
}

export function findWorkspace(explicit?: string): string | undefined {
  if (explicit) return expandPath(explicit);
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
  // jdbc:sqlite:C:/data/app.db, jdbc:sqlite:file:app.db?mode=ro, jdbc:sqlite:file:///C:/data/app.db
  const sqlite = /^jdbc:sqlite:(.+)$/i.exec(u);
  if (sqlite) {
    const target = sqlite[1];
    const path = /^file:/i.test(target) ? fileUriToPath(target) : target.replace(/\?.*$/, "");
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
  // jdbc:postgresql://h:p/db, jdbc:mysql://h1,h2:p/db, jdbc:mysql:loadbalance://..., jdbc:mariadb://...,
  // jdbc:redshift://, jdbc:redshift:iam://, jdbc:edb://, jdbc:clickhouse://, jdbc:clickhouse:https://, jdbc:ch://
  const m = /^jdbc:(?:postgresql|mysql|mariadb|redshift|edb|clickhouse|ch)(?::[a-z]+)?:\/\/(\[[^\]]+\]|[^/:?,]+)(?::(\d+))?(?:,[^/?]*)?(?:\/([^?;]*))?/i.exec(u);
  if (!m) return {};
  return {
    host: m[1].replace(/^\[|\]$/g, ""),
    port: m[2] ? Number(m[2]) : undefined,
    database: m[3] ? decodeURIComponent(m[3]) : undefined,
  };
}

/**
 * "a=1;b=2" style URL properties, keys lowercased (SQL Server treats them case-insensitively).
 * A value in braces may contain the separator, with "}}" for a literal "}": databaseName={a;b}.
 */
export function urlProperties(text: string, separator: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < text.length) {
    const eq = text.indexOf("=", i);
    const sep = text.indexOf(separator, i);
    if (eq < 0 || (sep >= 0 && sep < eq)) {
      if (sep < 0) break;
      i = sep + separator.length;
      continue;
    }
    const key = text.slice(i, eq).trim().toLowerCase();
    let j = eq + 1;
    while (text[j] === " ") j++;
    let value: string;
    if (text[j] === "{") {
      value = "";
      for (j++; j < text.length; j++) {
        if (text[j] !== "}") value += text[j];
        else if (text[j + 1] === "}") value += text[j++];
        else break;
      }
      const next = text.indexOf(separator, j);
      i = next < 0 ? text.length : next + separator.length;
    } else {
      const end = text.indexOf(separator, eq);
      value = text.slice(eq + 1, end < 0 ? text.length : end).trim();
      i = end < 0 ? text.length : end + separator.length;
    }
    if (key) out[key] = value;
  }
  return out;
}

/** "?a=1&b=2" query parameters of a JDBC URL (PostgreSQL, MySQL, MariaDB, ClickHouse), keys as written. */
export function jdbcUrlQuery(url: string | undefined): Record<string, string> {
  const q = url?.indexOf("?") ?? -1;
  if (!url || q < 0) return {};
  const out: Record<string, string> = {};
  for (const part of url.slice(q + 1).split("&")) {
    const eq = part.indexOf("=");
    const key = eq < 0 ? part : part.slice(0, eq);
    if (!key) continue;
    const value = eq < 0 ? "true" : part.slice(eq + 1);
    try {
      out[decodeURIComponent(key)] = decodeURIComponent(value.replace(/\+/g, " "));
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/**
 * The TLS-relevant settings of a connection with keys lowercased, so property names
 * match however they are spelled. Precedence, lowest first: JDBC URL query parameters,
 * driver properties, then the SSL tab (any enabled "ssl" network handler).
 */
export function tlsProperties(conn: DbeaverConnection): { props: Record<string, string>; handlerEnabled: boolean } {
  const props: Record<string, string> = {};
  const merge = (from: Record<string, string>) => {
    for (const [k, v] of Object.entries(from)) if (v !== undefined && v !== "") props[k.toLowerCase()] = v;
  };
  merge(jdbcUrlQuery(conn.url));
  merge(conn.driverProperties);
  let handlerEnabled = false;
  for (const [id, h] of Object.entries(conn.handlers)) {
    if (/ssl/i.test(id) && h.enabled) {
      handlerEnabled = true;
      merge(h.properties);
    }
  }
  return { props, handlerEnabled };
}

/** One network handler: settings from data-sources.json, secrets from the credentials file (or, when unencrypted, the handler itself). */
function networkHandler(h: any, secret: Record<string, string> | undefined): NetworkHandler {
  const { user, password, ...secureProperties } = secret ?? {};
  return {
    enabled: h?.enabled === true,
    properties: strRecord(h?.properties),
    user: user ?? str(h?.user),
    password: password ?? str(h?.password),
    secureProperties,
  };
}

/** Parses one data-sources*.json file. Exported for tests. */
export function parseDataSources(
  json: any,
  project: string,
  creds: Map<string, SavedCredentials>,
): DbeaverConnection[] {
  const types: Record<string, any> = json?.["connection-types"] ?? {};
  const profiles: Record<string, any> = json?.["network-profiles"] ?? {};
  const result: DbeaverConnection[] = [];
  for (const [id, raw] of Object.entries<any>(json?.connections ?? {})) {
    const cfg = raw?.configuration ?? {};
    const fromUrl = cfg.url ? parseJdbcUrl(String(cfg.url)) : {};
    // DBeaver keeps the host/port/database fields after switching to URL mode, and ignores them there.
    const urlMode = /^url$/i.test(str(cfg.configurationType) ?? "") && !!str(cfg.url);
    const manual = urlMode ? {} : cfg;
    const saved = creds.get(id) ?? {};
    const type = str(cfg.type) ?? "dev";
    const handlers: DbeaverConnection["handlers"] = {};
    // A network profile (Preferences > Network profiles) supplies the handlers the connection does not set itself.
    const profileName = str(cfg["config-profile"]);
    const profile = profileName
      ? Object.entries<any>(profiles).find(([pid, p]) => pid === profileName || str(p?.name) === profileName)
      : undefined;
    if (profile) {
      // Its secrets are under "profile:<id>" / "network/<handler>/profile/<name>".
      const secrets = creds.get(`profile:${profile[0]}`)?.handlers ?? {};
      for (const [hid, h] of Object.entries<any>(profile[1]?.handlers ?? {})) {
        const secret = Object.entries(secrets).find(([k]) => k === hid || k.startsWith(`${hid}/`))?.[1];
        handlers[hid] = networkHandler(h, secret);
      }
    }
    for (const [hid, h] of Object.entries<any>(cfg.handlers ?? {})) {
      handlers[hid] = networkHandler(h, saved.handlers?.[hid]);
    }
    const rawPort = str(manual.port) ? Number(manual.port) : undefined;
    const port = rawPort !== undefined && Number.isFinite(rawPort) && rawPort > 0 ? rawPort : fromUrl.port;
    result.push({
      id,
      name: str(raw?.name) ?? id,
      project,
      folder: str(raw?.folder),
      provider: str(raw?.provider) ?? "unknown",
      driver: str(raw?.driver) ?? "unknown",
      host: str(manual.host) ?? fromUrl.host,
      port,
      database: str(manual.database) ?? fromUrl.database,
      // Saved credentials win; very old configs kept them in plain text.
      user: saved.user ?? str(cfg.user),
      password: saved.password ?? str(cfg.password),
      type,
      confirmExecute: types[type]?.["confirm-execute"] === true || type === "prod",
      readOnly: raw?.["read-only"] === true || cfg["read-only"] === true,
      url: str(cfg.url),
      urlMode,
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

