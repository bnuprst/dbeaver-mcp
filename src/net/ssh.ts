/**
 * SSH tunnels for every driver, read from DBeaver's "ssh_tunnel" network handler.
 *
 * Each tunnel is a local TCP listener on 127.0.0.1 (random port) whose connections
 * are forwarded through the SSH server (and its jump server, if any) to the database
 * host as the SSH server sees it. Drivers connect to that local address instead of
 * the database: see SshTunnels.route().
 */

import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, isIP, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { Client, ConnectConfig } from "ssh2";
import { expandPath, type DbeaverConnection, type NetworkHandler } from "../dbeaver/workspace.js";

type Ssh2 = typeof import("ssh2");

let ssh2Module: Ssh2 | undefined;
async function loadSsh2(): Promise<Ssh2> {
  if (!ssh2Module) {
    const mod: any = await import("ssh2");
    ssh2Module = (mod.Client ? mod : mod.default) as Ssh2;
  }
  return ssh2Module;
}

/** ssh2 is an optional dependency; undefined when it is installed. */
const missingSsh2 = (() => {
  try {
    createRequire(import.meta.url).resolve("ssh2");
    return undefined;
  } catch {
    return "SSH tunnels need the optional package ssh2 (npm install ssh2)";
  }
})();

export type SshAuth =
  | { type: "password"; password?: string }
  | { type: "key"; keyPath?: string; keyValue?: string; passphrase?: string }
  | { type: "agent" };

/** One SSH server on the way to the database. */
export interface SshHop {
  host: string;
  port: number;
  user: string;
  auth: SshAuth;
}

export interface SshTunnelConfig {
  /** Jump server first, then the SSH server that reaches the database. */
  hops: SshHop[];
  /** The database as seen from the last hop. */
  target: { host: string; port: number };
  connectTimeoutMs: number;
  /** DBeaver's "Bypass host verification". */
  bypassHostVerification: boolean;
}

function isSshHandler(id: string): boolean {
  return /ssh/i.test(id);
}

/** The enabled SSH tunnel handler of a connection, if any. */
export function sshHandler(conn: DbeaverConnection): NetworkHandler | undefined {
  return Object.entries(conn.handlers).find(([id, h]) => h.enabled && isSshHandler(id))?.[1];
}

function hop(h: NetworkHandler, prefix: string): SshHop {
  const prop = (k: string) => h.properties[prefix + k] || undefined;
  const secure = (k: string) => h.secureProperties?.[prefix + k] || h.properties[prefix + k] || undefined;
  // The main server uses the handler's own login; a jump server keeps its login in properties.
  const user = (prefix ? prop("name") : h.user) || process.env.USER || process.env.USERNAME || "";
  const password = prefix ? secure("password") : h.password;
  const type = (prop("authType") ?? "PASSWORD").toUpperCase();
  const rawKeyPath = prop("keyPath");
  const auth: SshAuth =
    type === "PUBLIC_KEY"
      ? { type: "key", keyPath: rawKeyPath ? expandPath(rawKeyPath) : undefined, keyValue: secure("keyValue"), passphrase: password }
      : type === "AGENT"
        ? { type: "agent" }
        : { type: "password", password };
  return { host: prop("host") ?? "", port: Number(prop("port") ?? 22) || 22, user, auth };
}

/**
 * Reads DBeaver's SSH tunnel settings: host, port, authType (PASSWORD, PUBLIC_KEY, AGENT),
 * keyPath or keyValue, the handler's user and password (the key's passphrase for
 * PUBLIC_KEY), "jumpServer1.*" for a jump server, and remoteHost/remotePort overrides.
 */
export function sshTunnelConfig(conn: DbeaverConnection, defaultPort: number): SshTunnelConfig | undefined {
  const h = sshHandler(conn);
  if (!h) return undefined;
  const p = h.properties;
  const hops = [hop(h, "")];
  if (p["jumpServer1.enabled"] === "true") hops.unshift(hop(h, "jumpServer1."));
  return {
    hops,
    target: { host: p.remoteHost || conn.host || "", port: Number(p.remotePort) || conn.port || defaultPort },
    connectTimeoutMs: Number(p.sshConnectTimeout) || 15_000,
    bypassHostVerification: p.bypassHostVerification === "true",
  };
}

/**
 * Why the connection's network settings cannot be used, or undefined. Shared by every
 * driver: SSH tunnels are supported, proxies are not.
 */
export function networkUnsupportedReason(conn: DbeaverConnection): string | undefined {
  for (const [id, h] of Object.entries(conn.handlers)) {
    if (h.enabled && /proxy/i.test(id)) return `network handler '${id}' (proxy) is not supported yet`;
  }
  const cfg = sshTunnelConfig(conn, 0);
  if (!cfg) return undefined;
  if (missingSsh2) return missingSsh2;
  for (const [i, hop] of cfg.hops.entries()) {
    const what = i < cfg.hops.length - 1 ? "SSH jump server" : "SSH tunnel";
    if (!hop.host) return `${what} has no host configured`;
    if (hop.auth.type === "key") {
      if (!hop.auth.keyPath && !hop.auth.keyValue) return `${what} uses a private key, but none is configured`;
      if (hop.auth.keyPath && !existsSync(hop.auth.keyPath)) return `${what} private key file '${hop.auth.keyPath}' does not exist`;
    }
    if (hop.auth.type === "password" && !hop.auth.password) {
      return `${what} password is not saved in DBeaver (check "Save credentials" on the SSH tab)`;
    }
  }
  if (!cfg.target.host) return "connection has no host configured";
  return undefined;
}

/** DBeaver saves keyValue either as the key text or base64 of it. */
function keyText(value: string): string {
  if (/-----BEGIN|PuTTY-User-Key-File/.test(value)) return value;
  const decoded = Buffer.from(value, "base64").toString("utf8");
  return /-----BEGIN|PuTTY-User-Key-File/.test(decoded) ? decoded : value;
}

/** ssh-agent: SSH_AUTH_SOCK, else on Windows the OpenSSH agent's pipe or Pageant. */
function agentPath(): string | undefined {
  if (process.env.SSH_AUTH_SOCK) return process.env.SSH_AUTH_SOCK;
  if (process.platform !== "win32") return undefined;
  const pipe = "\\\\.\\pipe\\openssh-ssh-agent";
  return existsSync(pipe) ? pipe : "pageant";
}

// --- known_hosts -----------------------------------------------------------

export type HostKeyVerdict = "known" | "unknown" | "changed" | "revoked";

function hostPatternMatches(pattern: string, name: string): boolean {
  // "[host]:port" entries have brackets, which must match literally.
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
  return re.test(name);
}

function hostFieldMatches(field: string, name: string): boolean {
  if (field.startsWith("|1|")) {
    const [, , salt, hash] = field.split("|");
    if (!salt || !hash) return false;
    return createHmac("sha1", Buffer.from(salt, "base64")).update(name).digest("base64") === hash;
  }
  let matched = false;
  for (const pattern of field.split(",")) {
    if (pattern.startsWith("!")) {
      if (hostPatternMatches(pattern.slice(1), name)) return false;
    } else if (hostPatternMatches(pattern, name)) matched = true;
  }
  return matched;
}

/**
 * Checks a host key against OpenSSH known_hosts text, the same file DBeaver uses.
 * key is the raw public key blob. A host that is not listed is "unknown". The whole
 * file is read first: a matching @revoked entry wins wherever it appears.
 */
export function checkKnownHosts(text: string, host: string, port: number, key: Buffer): HostKeyVerdict {
  const name = port === 22 ? host : `[${host}]:${port}`;
  const keyB64 = key.toString("base64");
  let listed = false;
  let matched = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    const marker = parts[0].startsWith("@") ? parts.shift() : undefined;
    if (parts.length < 3 || marker === "@cert-authority") continue;
    if (!hostFieldMatches(parts[0], name)) continue;
    if (marker === "@revoked") {
      if (parts[2] === keyB64) return "revoked";
      continue;
    }
    if (parts[2] === keyB64) matched = true;
    else listed = true;
  }
  return matched ? "known" : listed ? "changed" : "unknown";
}

function knownHostsFile(): string {
  const custom = process.env.DBEAVER_MCP_KNOWN_HOSTS?.trim();
  return custom ? expandPath(custom) : join(homedir(), ".ssh", "known_hosts");
}

/** The known_hosts text; a missing file is empty, any other read error is thrown. */
function knownHostsText(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new SshError(`cannot read ${file}: ${(err as Error).message}`);
  }
}

/** DBEAVER_MCP_SSH_ACCEPT_UNKNOWN_HOSTS=true accepts hosts not listed in known_hosts. */
function acceptUnknownHosts(): boolean {
  return /^(1|true|yes|on)$/i.test((process.env.DBEAVER_MCP_SSH_ACCEPT_UNKNOWN_HOSTS ?? "").trim());
}

/** Why a host key is refused, or undefined when it is trusted. */
export function hostKeyProblem(host: string, port: number, key: Buffer): string | undefined {
  const file = knownHostsFile();
  let text: string;
  try {
    text = knownHostsText(file);
  } catch (err) {
    return (err as Error).message;
  }
  const where = `${host}:${port}`;
  switch (checkKnownHosts(text, host, port, key)) {
    case "known":
      return undefined;
    case "changed":
      return `the host key of ${where} does not match ${file}`;
    case "revoked":
      return `the host key of ${where} is revoked in ${file}`;
    case "unknown":
      if (acceptUnknownHosts()) return undefined;
      return (
        `${where} is not listed in ${file}; connect once with ssh (or DBeaver) to add it, ` +
        `or set DBEAVER_MCP_SSH_ACCEPT_UNKNOWN_HOSTS=true`
      );
  }
}

// --- tunnels ---------------------------------------------------------------

class SshError extends Error {}

/** A connected chain of SSH clients; the last one opens the forwarded channels. */
interface Chain {
  clients: Client[];
  closed: boolean;
}

function closeChain(chain: Chain): void {
  chain.closed = true;
  for (const c of [...chain.clients].reverse()) c.end();
}

function forward(client: Client, host: string, port: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    client.forwardOut("127.0.0.1", 0, host, port, (err, stream) => (err ? reject(err) : resolve(stream)));
  });
}

class Tunnel {
  private server?: Server;
  private chain?: Promise<Chain>;
  private opening?: Promise<{ host: string; port: number }>;
  private sockets = new Set<Socket>();
  local?: { host: string; port: number };

  constructor(private cfg: SshTunnelConfig) {}

  private async connectHop(ssh2: Ssh2, hop: SshHop, sock: Duplex | undefined): Promise<Client> {
    const client = new ssh2.Client();
    let keyProblem: string | undefined;
    const options: ConnectConfig = {
      host: hop.host,
      port: hop.port,
      username: hop.user,
      readyTimeout: this.cfg.connectTimeoutMs,
      keepaliveInterval: 30_000,
      ...(sock && { sock: sock as any }),
      hostVerifier: (key: Buffer) => {
        if (this.cfg.bypassHostVerification) return true;
        keyProblem = hostKeyProblem(hop.host, hop.port, key);
        return !keyProblem;
      },
    };
    const auth = hop.auth;
    if (auth.type === "password") {
      options.password = auth.password;
      // Servers that only offer keyboard-interactive get the same password.
      options.tryKeyboard = true;
      client.on("keyboard-interactive", (_n, _i, _l, prompts, finish) => finish(prompts.map(() => auth.password ?? "")));
    } else if (auth.type === "key") {
      options.privateKey = auth.keyPath ? readFileSync(auth.keyPath) : keyText(auth.keyValue ?? "");
      if (auth.passphrase) options.passphrase = auth.passphrase;
    } else {
      options.agent = agentPath();
      if (!options.agent) throw new SshError("SSH agent authentication needs SSH_AUTH_SOCK");
    }
    await new Promise<void>((resolve, reject) => {
      const fail = (err: Error) => {
        client.removeListener("ready", ok);
        const why = keyProblem ?? err.message;
        reject(new SshError(`SSH connection to ${hop.user}@${hop.host}:${hop.port} failed: ${why}`));
      };
      const ok = () => {
        client.removeListener("error", fail);
        // Database protocols send many small packets; Nagle's algorithm would hold each back.
        client.setNoDelay(true);
        resolve();
      };
      client.once("ready", ok);
      client.once("error", fail);
      try {
        client.connect(options);
      } catch (err) {
        fail(err as Error);
      }
    });
    return client;
  }

  /** The SSH connection, opened (or reopened after it dropped) on demand. */
  private connected(): Promise<Chain> {
    if (this.chain) return this.chain;
    const attempt = (async () => {
      const ssh2 = await loadSsh2();
      const chain: Chain = { clients: [], closed: false };
      try {
        let sock: Duplex | undefined;
        for (const [i, hop] of this.cfg.hops.entries()) {
          const client = await this.connectHop(ssh2, hop, sock);
          chain.clients.push(client);
          const next = this.cfg.hops[i + 1];
          if (next) {
            sock = await forward(client, next.host, next.port).catch((err) => {
              throw new SshError(`SSH jump server ${hop.host} could not reach ${next.host}:${next.port}: ${err.message}`);
            });
          }
        }
      } catch (err) {
        closeChain(chain);
        throw err;
      }
      const drop = () => {
        if (this.chain === attempt) this.chain = undefined;
        closeChain(chain);
      };
      for (const c of chain.clients) {
        // A dropped SSH connection is reopened by the next database connection.
        c.on("error", drop);
        c.on("close", drop);
      }
      return chain;
    })();
    this.chain = attempt;
    attempt.catch(() => {
      if (this.chain === attempt) this.chain = undefined;
    });
    return attempt;
  }

  private async channel(): Promise<Duplex> {
    const { host, port } = this.cfg.target;
    const chain = await this.connected();
    try {
      return await forward(chain.clients[chain.clients.length - 1], host, port);
    } catch (err) {
      throw new SshError(`the SSH server could not reach ${host}:${port}: ${(err as Error).message}`);
    }
  }

  /** Connects (or reconnects) and returns the local address to use instead of the database. */
  async open(): Promise<{ host: string; port: number }> {
    // Fails early with an SSH error rather than a confusing "connection closed" from the driver.
    await this.connected();
    if (this.local) return this.local;
    if (this.opening) return this.opening;
    const start = (async () => {
      // The first time, also check that the SSH server can reach the database.
      const probe = await this.channel();
      probe.destroy();
      const server = createServer((socket) => {
        this.sockets.add(socket);
        socket.on("close", () => this.sockets.delete(socket));
        socket.on("error", () => socket.destroy());
        socket.setNoDelay(true);
        socket.pause();
        this.channel().then(
          (stream) => {
            stream.on("error", () => socket.destroy());
            socket.on("close", () => stream.destroy());
            stream.on("close", () => socket.destroy());
            socket.pipe(stream).pipe(socket);
            socket.resume();
          },
          () => socket.destroy(),
        );
      });
      this.server = server;
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => resolve());
        });
        const addr = server.address();
        if (!addr || typeof addr === "string") throw new SshError("could not open a local port for the SSH tunnel");
        this.local = { host: "127.0.0.1", port: addr.port };
        return this.local;
      } catch (err) {
        if (this.server === server) this.server = undefined;
        server.close();
        throw err;
      }
    })();
    this.opening = start;
    const clear = () => {
      if (this.opening === start) this.opening = undefined;
    };
    start.then(clear, clear);
    return start;
  }

  async close(): Promise<void> {
    this.opening = undefined;
    for (const s of this.sockets) s.destroy();
    const server = this.server;
    this.server = undefined;
    this.local = undefined;
    const chain = this.chain;
    this.chain = undefined;
    await chain?.then(closeChain, () => {});
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** The tunnels of one driver, shared by all its pools and closed with it. */
export class SshTunnels {
  private tunnels = new Map<string, Tunnel>();

  /**
   * The connection as a driver should open it: unchanged without an SSH tunnel, otherwise
   * with host and port pointing at the local end of the tunnel. tlsServerName keeps the
   * real host name for TLS certificate checks.
   */
  async route(conn: DbeaverConnection, defaultPort: number): Promise<DbeaverConnection & { tlsServerName?: string }> {
    const cfg = sshTunnelConfig(conn, defaultPort);
    if (!cfg) return conn;
    const key = JSON.stringify(cfg);
    let tunnel = this.tunnels.get(key);
    if (!tunnel) {
      tunnel = new Tunnel(cfg);
      this.tunnels.set(key, tunnel);
    }
    const local = await tunnel.open();
    const host = cfg.target.host;
    return { ...conn, host: local.host, port: local.port, ...(!isIP(host) && { tlsServerName: host }) };
  }

  async close(): Promise<void> {
    const all = [...this.tunnels.values()];
    this.tunnels.clear();
    await Promise.allSettled(all.map((t) => t.close()));
  }
}
