/**
 * Loads Node's built-in node:sqlite (Node 22.13+ / 23.4+), or returns undefined when
 * this Node does not have it. Node prints an ExperimentalWarning the first time the
 * module loads; that one is dropped, other warnings pass through.
 */
export function loadNodeSqlite(): typeof import("node:sqlite") | undefined {
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: any[]) => {
    if (/SQLite is an experimental feature/.test(String(warning))) return;
    return (emit as any).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    const mod = (process as any).getBuiltinModule?.("node:sqlite");
    return mod?.DatabaseSync ? mod : undefined;
  } catch {
    return undefined;
  } finally {
    process.emitWarning = emit;
  }
}
