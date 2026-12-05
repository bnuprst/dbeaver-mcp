/**
 * Runtime settings, all from environment variables so they can be set
 * in any MCP client config (Google Antigravity, Claude Code, Claude Desktop, VS Code, Cursor).
 */
export interface Settings {
  /** Explicit DBeaver workspace folder (the one that contains "General"). */
  workspace?: string;
  /** Only load these DBeaver projects (names). Empty = all. */
  projects: string[];
  /** Only expose these connections (names or ids, case-insensitive). Empty = all. */
  allowConnections: string[];
  /** Never expose these connections (names or ids, case-insensitive). */
  denyConnections: string[];
  /** Only expose connections of these DBeaver connection types (dev, test, prod...). Empty = all. */
  allowTypes: string[];
  /** Register the write tool. Off by default. */
  allowWrite: boolean;
  /**
   * Hide connections whose engine cannot enforce read-only itself (SQL Server:
   * only the SQL guard and a rollback protect it). Off by default; they get a warning.
   */
  requireDbReadOnly: boolean;
  /** Default and hard max for rows returned by one query. */
  defaultRows: number;
  maxRows: number;
  /** statement_timeout for every query, ms. */
  timeoutMs: number;
  /** Long text values are cut to this many characters in results. */
  maxCellChars: number;
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function bool(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((value ?? "").trim());
}

function int(value: string | undefined, fallback: number, min = 1): number {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const maxRows = int(env.DBEAVER_MCP_MAX_ROWS, 1000);
  return {
    workspace: env.DBEAVER_WORKSPACE?.trim() || undefined,
    projects: list(env.DBEAVER_PROJECTS),
    allowConnections: list(env.DBEAVER_MCP_CONNECTIONS),
    denyConnections: list(env.DBEAVER_MCP_EXCLUDE),
    allowTypes: list(env.DBEAVER_MCP_CONNECTION_TYPES),
    allowWrite: bool(env.DBEAVER_MCP_ALLOW_WRITE),
    requireDbReadOnly: bool(env.DBEAVER_MCP_REQUIRE_DB_READONLY),
    defaultRows: Math.min(int(env.DBEAVER_MCP_DEFAULT_ROWS, 100), maxRows),
    maxRows,
    timeoutMs: int(env.DBEAVER_MCP_TIMEOUT_MS, 30_000),
    maxCellChars: int(env.DBEAVER_MCP_MAX_CELL_CHARS, 500),
  };
}
