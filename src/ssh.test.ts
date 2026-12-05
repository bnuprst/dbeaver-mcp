/**
 * SSH tunnels against in-process ssh2 servers, so they run without Docker:
 * password and key logins, a jump server, known_hosts checks, and the messages
 * for settings that cannot work. test/compose.yml's "ssh" service covers real
 * databases behind a real OpenSSH server (conformance tests, TEST_SSH).
 */
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type AddressInfo, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Duplex, PassThrough } from "node:stream";
import { TLSSocket } from "node:tls";
import ssh2 from "ssh2";
import { encryptCredentialsFile } from "./dbeaver/credentials.js";
import { loadWorkspace, parseDataSources, type DbeaverConnection, type NetworkHandler } from "./dbeaver/workspace.js";
import { MysqlDriver } from "./drivers/mysql.js";
import { checkKnownHosts, hostKeyProblem, networkUnsupportedReason, SshTunnels, sshTunnelConfig } from "./net/ssh.js";

const { Server, utils } = ssh2;

const dir = mkdtempSync(join(tmpdir(), "dbeaver-mcp-ssh-"));
const knownHosts = join(dir, "known_hosts");
process.env.DBEAVER_MCP_KNOWN_HOSTS = knownHosts;
// The in-process servers get fresh host keys each run; the host key tests turn this off.
process.env.DBEAVER_MCP_SSH_ACCEPT_UNKNOWN_HOSTS = "true";
after(() => rmSync(dir, { recursive: true, force: true }));

const hostKey = utils.generateKeyPairSync("ed25519");
const userKey = utils.generateKeyPairSync("ed25519", { passphrase: "key pass", cipher: "aes256-ctr", rounds: 16 });
const userKeyFile = join(dir, "id_ed25519");
writeFileSync(userKeyFile, userKey.private);

/** Raw public key blob, as a host key reaches known_hosts. */
function blob(publicKey: string): string {
  // "ssh-ed25519 AAAA... comment": the second field is the blob.
  return publicKey.trim().split(/\s+/)[1];
}

/** An SSH server that accepts user "u" with password "p" or userKey, and forwards to any address. */
function sshServer(): Promise<{ port: number; server: InstanceType<typeof Server>; forwards: string[] }> {
  const allowed = utils.parseKey(userKey.private, "key pass");
  if (allowed instanceof Error) throw allowed;
  const forwards: string[] = [];
  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on("authentication", (ctx) => {
      if (ctx.username !== "u") return ctx.reject();
      if (ctx.method === "password" && ctx.password === "p") return ctx.accept();
      if (ctx.method === "publickey" && ctx.key.data.equals(allowed.getPublicSSH())) {
        if (!ctx.signature) return ctx.accept();
        if (allowed.verify(ctx.blob!, ctx.signature, ctx.hashAlgo)) return ctx.accept();
      }
      ctx.reject(["password", "publickey"]);
    });
    client.on("ready", () => {
      client.on("tcpip", (accept, reject, info) => {
        forwards.push(`${info.destIP}:${info.destPort}`);
        const destHost = info.destIP === "db.example.com" ? "127.0.0.1" : info.destIP;
        const sock = createConnection(info.destPort, destHost);
        sock.once("error", () => reject?.());
        sock.once("connect", () => {
          const stream = accept();
          stream.pipe(sock).pipe(stream);
          stream.on("close", () => sock.destroy());
          sock.on("close", () => stream.destroy());
        });
      });
    });
    client.on("error", () => {});
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ port: (server.address() as AddressInfo).port, server, forwards })));
}

let echo: NetServer;
let echoPort: number;
let closedPort: number;
let bastion: Awaited<ReturnType<typeof sshServer>>;
let jump: Awaited<ReturnType<typeof sshServer>>;

before(async () => {
  echo = createServer((s) => s.pipe(s));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", () => resolve()));
  echoPort = (echo.address() as AddressInfo).port;
  // A port nothing listens on.
  const tmp = createServer();
  await new Promise<void>((resolve) => tmp.listen(0, "127.0.0.1", () => resolve()));
  closedPort = (tmp.address() as AddressInfo).port;
  await new Promise<void>((resolve) => tmp.close(() => resolve()));
  bastion = await sshServer();
  jump = await sshServer();
  writeFileSync(knownHosts, "");
});
after(() => {
  echo.close();
  bastion.server.close();
  jump.server.close();
});

function conn(handler: Partial<NetworkHandler> & { properties: Record<string, string> }, host = "127.0.0.1", port?: number): DbeaverConnection {
  return {
    id: "c1",
    name: "Tunnelled",
    project: "General",
    provider: "postgresql",
    driver: "postgres-jdbc",
    host,
    port: port ?? echoPort,
    type: "dev",
    confirmExecute: false,
    readOnly: false,
    urlMode: false,
    driverProperties: {},
    providerProperties: {},
    authProperties: {},
    handlers: { ssh_tunnel: { enabled: true, ...handler } },
  };
}

const viaBastion = (extra: Record<string, string> = {}) => ({ host: "127.0.0.1", port: String(bastion.port), ...extra });

/** Sends a line through host:port and returns what comes back. */
function roundTrip(host: string, port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = createConnection(port, host, () => s.write(text));
    let got = "";
    s.on("data", (d) => {
      got += d.toString();
      if (got.length >= text.length) {
        s.end();
        resolve(got);
      }
    });
    s.on("error", reject);
  });
}

describe("SSH tunnels", () => {
  test("password login: the driver gets a local address that reaches the database", async () => {
    const tunnels = new SshTunnels();
    try {
      const c = conn({ properties: viaBastion(), user: "u", password: "p" });
      assert.equal(networkUnsupportedReason(c), undefined);
      const routed = await tunnels.route(c, 5432);
      assert.equal(routed.host, "127.0.0.1");
      assert.notEqual(routed.port, echoPort);
      assert.equal(await roundTrip(routed.host!, routed.port!, "hello"), "hello");
      // Several connections share one tunnel.
      assert.equal(await roundTrip(routed.host!, routed.port!, "again"), "again");
      assert.deepEqual((await tunnels.route(c, 5432)).port, routed.port);
      assert.ok(bastion.forwards.includes(`127.0.0.1:${echoPort}`));
    } finally {
      await tunnels.close();
    }
  });

  test("private key file with a passphrase, and the key saved in DBeaver (keyValue)", async () => {
    const tunnels = new SshTunnels();
    try {
      const byFile = conn({ properties: viaBastion({ authType: "PUBLIC_KEY", keyPath: userKeyFile }), user: "u", password: "key pass" });
      let routed = await tunnels.route(byFile, 5432);
      assert.equal(await roundTrip(routed.host!, routed.port!, "file"), "file");
      const byValue = conn({
        properties: viaBastion({ authType: "PUBLIC_KEY" }),
        user: "u",
        password: "key pass",
        secureProperties: { keyValue: Buffer.from(userKey.private).toString("base64") },
      });
      routed = await tunnels.route(byValue, 5432);
      assert.equal(await roundTrip(routed.host!, routed.port!, "value"), "value");
    } finally {
      await tunnels.close();
    }
  });

  test("a jump server is connected first, then the SSH server through it", async () => {
    const tunnels = new SshTunnels();
    try {
      const c = conn({
        properties: viaBastion({
          "jumpServer1.enabled": "true",
          "jumpServer1.host": "127.0.0.1",
          "jumpServer1.port": String(jump.port),
          "jumpServer1.name": "u",
          "jumpServer1.authType": "PASSWORD",
        }),
        user: "u",
        password: "p",
        secureProperties: { "jumpServer1.password": "p" },
      });
      assert.deepEqual(sshTunnelConfig(c, 5432)!.hops.map((h) => h.port), [jump.port, bastion.port]);
      const routed = await tunnels.route(c, 5432);
      assert.equal(await roundTrip(routed.host!, routed.port!, "jumped"), "jumped");
      assert.ok(jump.forwards.includes(`127.0.0.1:${bastion.port}`));
    } finally {
      await tunnels.close();
    }
  });

  test("errors name the SSH step that failed", async () => {
    const tunnels = new SshTunnels();
    try {
      await assert.rejects(tunnels.route(conn({ properties: viaBastion(), user: "u", password: "wrong" }), 5432), /SSH connection to u@127\.0\.0\.1:\d+ failed/);
      await assert.rejects(
        tunnels.route(conn({ properties: viaBastion(), user: "u", password: "p" }, "127.0.0.1", closedPort), 5432),
        /SSH server could not reach 127\.0\.0\.1:\d+/,
      );
    } finally {
      await tunnels.close();
    }
  });

  test("known_hosts: a changed host key is refused unless host verification is bypassed", async () => {
    const tunnels = new SshTunnels();
    const other = utils.generateKeyPairSync("ed25519");
    try {
      writeFileSync(knownHosts, `[127.0.0.1]:${bastion.port} ssh-ed25519 ${blob(other.public)}\n`);
      await assert.rejects(tunnels.route(conn({ properties: viaBastion(), user: "u", password: "p" }), 5432), /does not match .*known_hosts/);
      const bypass = conn({ properties: viaBastion({ bypassHostVerification: "true" }), user: "u", password: "p" });
      const routed = await tunnels.route(bypass, 5432);
      assert.equal(await roundTrip(routed.host!, routed.port!, "bypass"), "bypass");
      writeFileSync(knownHosts, `[127.0.0.1]:${bastion.port} ssh-ed25519 ${blob(hostKey.public)}\n`);
      const known = await tunnels.route(conn({ properties: viaBastion(), user: "u", password: "p" }), 5432);
      assert.equal(await roundTrip(known.host!, known.port!, "known"), "known");
    } finally {
      writeFileSync(knownHosts, "");
      await tunnels.close();
    }
  });

  test("concurrent route calls share one local tunnel listener", async () => {
    const tunnels = new SshTunnels();
    try {
      const c = conn({ properties: viaBastion(), user: "u", password: "p" });
      const results = await Promise.all([tunnels.route(c, 5432), tunnels.route(c, 5432), tunnels.route(c, 5432)]);
      assert.ok(results.every((r) => r.host === "127.0.0.1" && typeof r.port === "number" && r.port === results[0].port));
      assert.equal(await roundTrip(results[0].host!, results[0].port!, "concurrent"), "concurrent");
    } finally {
      await tunnels.close();
    }
  });

  test("MySQL over SSH tunnel verifies TLS hostname against the real database host, not 127.0.0.1", async () => {
    const derLen = (n: number) => {
      if (n < 128) return Buffer.from([n]);
      const bytes: number[] = [];
      for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
      return Buffer.from([0x80 | bytes.length, ...bytes]);
    };
    const derTag = (t: number, ...parts: Buffer[]) => {
      const b = Buffer.concat(parts);
      return Buffer.concat([Buffer.from([t]), derLen(b.length), b]);
    };
    const seq = (...p: Buffer[]) => derTag(0x30, ...p);
    const selfSignedCert = (dnsName: string) => {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
      const alg = seq(derTag(0x06, Buffer.from([0x2b, 0x65, 0x70])));
      const name = seq(derTag(0x31, seq(derTag(0x06, Buffer.from([0x55, 0x04, 0x03])), derTag(0x0c, Buffer.from(dnsName)))));
      const validity = seq(derTag(0x17, Buffer.from("240101000000Z")), derTag(0x17, Buffer.from("350101000000Z")));
      const san = seq(derTag(0x06, Buffer.from([0x55, 0x1d, 0x11])), derTag(0x04, seq(derTag(0x82, Buffer.from(dnsName)))));
      const bc = seq(derTag(0x06, Buffer.from([0x55, 0x1d, 0x13])), derTag(0x01, Buffer.from([0xff])), derTag(0x04, seq(derTag(0x01, Buffer.from([0xff])))));
      const tbs = seq(derTag(0xa0, derTag(0x02, Buffer.from([2]))), derTag(0x02, Buffer.from([1])), alg, name, validity, name, spki, derTag(0xa3, seq(bc, san)));
      const sig = sign(null, tbs, privateKey);
      const der = seq(tbs, alg, derTag(0x03, Buffer.concat([Buffer.from([0]), sig])));
      return {
        cert: `-----BEGIN CERTIFICATE-----\n${der.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`,
        key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
      };
    };

    // Minimal MySQL v10 initial handshake advertising CLIENT_LONG_PASSWORD | CLIENT_PROTOCOL_41 | CLIENT_SSL | CLIENT_SECURE_CONNECTION.
    const payload = Buffer.concat([
      Buffer.from([10]), // protocol 10
      Buffer.from("8.4.0\0"),
      Buffer.alloc(4), // connection id
      Buffer.from("12345678\0"), // auth plugin data part 1 (8 bytes + filler)
      Buffer.from([0x01, 0x8a]), // lower capability flags: 0x8a01
      Buffer.from([0x21, 0x02, 0x00, 0x00, 0x00, 0x00]), // charset, status, upper caps, auth len
      Buffer.alloc(10), // reserved
      Buffer.from("123456789012\0"), // auth plugin data part 2 (12 bytes + NUL)
    ]);
    const handshake = Buffer.concat([Buffer.from([payload.length & 0xff, (payload.length >> 8) & 0xff, 0, 0]), payload]);

    const startFakeMysqlTls = (cert: string, key: string) => {
      const seenSni: (string | undefined)[] = [];
      let tlsSucceeded = false;
      const srv = createServer((sock) => {
        sock.on("error", () => {});
        sock.write(handshake);
        // Read the exact MySQL SSLRequest packet (4-byte header + body) and unshift any coalesced TLS ClientHello bytes.
        let buf = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          if (buf.length < 4) return;
          const pktLen = 4 + (buf[0] | (buf[1] << 8) | (buf[2] << 16));
          if (buf.length < pktLen) return;
          sock.off("data", onData);
          const up = new PassThrough();
          if (buf.length > pktLen) up.write(buf.subarray(pktLen));
          sock.pipe(up);
          const tlsSock = new TLSSocket(Duplex.from({ readable: up, writable: sock }), { isServer: true, cert, key });
          tlsSock.on("error", () => {});
          tlsSock.once("secure", () => {
            tlsSucceeded = true;
            seenSni.push((tlsSock as any).servername);
            // Wait for the client's HandshakeResponse (seq 2), then reply with a MySQL ERR packet (seq 3).
            tlsSock.once("data", () => {
              const errBody = Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), Buffer.from("#28000TLS_OK_AUTH_STUB")]);
              tlsSock.write(Buffer.concat([Buffer.from([errBody.length, 0, 0, 3]), errBody]));
            });
          });
        };
        sock.on("data", onData);
      });
      return new Promise<{ port: number; close: () => Promise<void>; seenSni: (string | undefined)[]; succeeded: () => boolean }>((resolve) =>
        srv.listen(0, "127.0.0.1", () =>
          resolve({
            port: (srv.address() as AddressInfo).port,
            close: () => new Promise<void>((r) => srv.close(() => r())),
            seenSni,
            succeeded: () => tlsSucceeded,
          }),
        ),
      );
    };

    const wrong = selfSignedCert("wrong.example.com");
    const right = selfSignedCert("db.example.com");
    const wrongCa = join(dir, "wrong-ca.pem");
    const rightCa = join(dir, "right-ca.pem");
    writeFileSync(wrongCa, wrong.cert);
    writeFileSync(rightCa, right.cert);

    const wrongSrv = await startFakeMysqlTls(wrong.cert, wrong.key);
    const rightSrv = await startFakeMysqlTls(right.cert, right.key);
    const driver = new MysqlDriver();
    try {
      const makeMysqlConn = (id: string, port: number, ca: string): DbeaverConnection => ({
        ...conn({ properties: viaBastion(), user: "u", password: "p" }, "db.example.com", port),
        id,
        provider: "mysql",
        driver: "mysql8",
        driverProperties: { sslMode: "VERIFY_IDENTITY", "ssl.ca.cert": ca },
      });
      await assert.rejects(
        driver.probe(makeMysqlConn("m-wrong", wrongSrv.port, wrongCa), 5000),
        (err: any) => err?.code === "ERR_TLS_CERT_ALTNAME_INVALID" || /Hostname\/IP does not match certificate/i.test(String(err?.message)),
        "mismatched certificate must be rejected even through an SSH tunnel",
      );
      await assert.rejects(
        driver.probe(makeMysqlConn("m-right", rightSrv.port, rightCa), 5000),
        /TLS_OK_AUTH_STUB/,
        "matching certificate for db.example.com should pass TLS verification through the tunnel",
      );
      assert.equal(rightSrv.succeeded(), true);
      assert.deepEqual(rightSrv.seenSni, ["db.example.com"]);
    } finally {
      await driver.close();
      await wrongSrv.close();
      await rightSrv.close();
    }
  });
});

test("checkKnownHosts: plain, hashed, wildcard, negated and revoked entries", () => {
  const key = Buffer.from(blob(hostKey.public), "base64");
  const b64 = key.toString("base64");
  const otherB64 = blob(utils.generateKeyPairSync("ed25519").public);
  const salt = Buffer.from("0123456789abcdefghij");
  const hashed = `|1|${salt.toString("base64")}|${createHmac("sha1", salt).update("db.example.com").digest("base64")}`;

  assert.equal(checkKnownHosts(`db.example.com ssh-ed25519 ${b64}`, "db.example.com", 22, key), "known");
  assert.equal(checkKnownHosts(`db.example.com ssh-ed25519 ${otherB64}`, "db.example.com", 22, key), "changed");
  assert.equal(checkKnownHosts(`other.example.com ssh-ed25519 ${otherB64}`, "db.example.com", 22, key), "unknown");
  assert.equal(checkKnownHosts(`[db.example.com]:2222 ssh-ed25519 ${b64}`, "db.example.com", 2222, key), "known");
  assert.equal(checkKnownHosts(`db.example.com ssh-ed25519 ${b64}`, "db.example.com", 2222, key), "unknown");
  assert.equal(checkKnownHosts(`${hashed} ssh-ed25519 ${b64}`, "db.example.com", 22, key), "known");
  assert.equal(checkKnownHosts(`*.example.com,!db.example.com ssh-ed25519 ${otherB64}`, "db.example.com", 22, key), "unknown");
  assert.equal(checkKnownHosts(`*.example.com ssh-ed25519 ${otherB64}`, "db.example.com", 22, key), "changed");
  assert.equal(checkKnownHosts(`@revoked * ssh-ed25519 ${b64}\ndb.example.com ssh-ed25519 ${b64}`, "db.example.com", 22, key), "revoked");
  // Revocation wins whichever line comes first.
  assert.equal(checkKnownHosts(`db.example.com ssh-ed25519 ${b64}\n@revoked * ssh-ed25519 ${b64}`, "db.example.com", 22, key), "revoked");
  // A host listed with several keys is known by any of them.
  assert.equal(checkKnownHosts(`db.example.com ssh-ed25519 ${otherB64}\ndb.example.com ssh-ed25519 ${b64}`, "db.example.com", 22, key), "known");
});

test("hostKeyProblem: unknown hosts are refused unless allowed; an unreadable known_hosts is an error", () => {
  const key = Buffer.from(blob(hostKey.public), "base64");
  const saved = { ...process.env };
  try {
    writeFileSync(knownHosts, "");
    delete process.env.DBEAVER_MCP_SSH_ACCEPT_UNKNOWN_HOSTS;
    assert.match(String(hostKeyProblem("db.example.com", 22, key)), /not listed in .*DBEAVER_MCP_SSH_ACCEPT_UNKNOWN_HOSTS/);
    process.env.DBEAVER_MCP_SSH_ACCEPT_UNKNOWN_HOSTS = "true";
    assert.equal(hostKeyProblem("db.example.com", 22, key), undefined);
    writeFileSync(knownHosts, `@revoked db.example.com ssh-ed25519 ${key.toString("base64")}\n`);
    assert.match(String(hostKeyProblem("db.example.com", 22, key)), /revoked/, "revoked even when unknown hosts are allowed");
    // A directory cannot be read as a file.
    process.env.DBEAVER_MCP_KNOWN_HOSTS = dir;
    assert.match(String(hostKeyProblem("db.example.com", 22, key)), /cannot read/);
    process.env.DBEAVER_MCP_KNOWN_HOSTS = join(dir, "missing");
    assert.equal(hostKeyProblem("db.example.com", 22, key), undefined, "a missing file only lists no hosts");
  } finally {
    process.env.DBEAVER_MCP_KNOWN_HOSTS = saved.DBEAVER_MCP_KNOWN_HOSTS;
    process.env.DBEAVER_MCP_SSH_ACCEPT_UNKNOWN_HOSTS = saved.DBEAVER_MCP_SSH_ACCEPT_UNKNOWN_HOSTS;
    writeFileSync(knownHosts, "");
  }
});

test("network settings that cannot be used are reported up front", () => {
  const base = { properties: viaBastion(), user: "u" };
  assert.match(String(networkUnsupportedReason(conn({ ...base }))), /SSH tunnel password is not saved/);
  assert.match(String(networkUnsupportedReason(conn({ properties: { port: "22" }, password: "p" }))), /SSH tunnel has no host/);
  const missingKey = conn({ properties: viaBastion({ authType: "PUBLIC_KEY", keyPath: join(dir, "nope") }) });
  assert.match(String(networkUnsupportedReason(missingKey)), /private key file .* does not exist/);
  assert.match(String(networkUnsupportedReason(conn({ properties: viaBastion({ authType: "PUBLIC_KEY" }) }))), /none is configured/);
  const proxy = { ...conn({ ...base, password: "p" }), handlers: { socks_proxy: { enabled: true, properties: {} } } };
  assert.match(String(networkUnsupportedReason(proxy)), /proxy/);
  // remoteHost/remotePort override the database address as the SSH server sees it.
  const remote = sshTunnelConfig(conn({ properties: viaBastion({ remoteHost: "10.0.0.5", remotePort: "6543" }), password: "p" }), 5432);
  assert.deepEqual(remote?.target, { host: "10.0.0.5", port: 6543 });
});

test("DBeaver files: tunnel secrets come from credentials-config.json, also for network profiles", () => {
  const ws = mkdtempSync(join(dir, "ws-"));
  const meta = join(ws, "General", ".dbeaver");
  mkdirSync(meta, { recursive: true });
  const tunnel = { type: "TUNNEL", enabled: true, "save-password": true, properties: { host: "bastion", port: 22, authType: "PASSWORD" } };
  writeFileSync(
    join(meta, "data-sources.json"),
    JSON.stringify({
      "network-profiles": { corp: { name: "corp", handlers: { ssh_tunnel: tunnel } } },
      connections: {
        direct: { provider: "postgresql", driver: "postgres-jdbc", name: "Direct", configuration: { host: "db", port: "5432", handlers: { ssh_tunnel: tunnel } } },
        profiled: { provider: "mysql", driver: "mysql8", name: "Profiled", configuration: { host: "db", port: "3306", "config-profile": "corp" } },
      },
    }),
  );
  writeFileSync(
    join(meta, "credentials-config.json"),
    encryptCredentialsFile({
      direct: { "#connection": { user: "app", password: "x" }, "network/ssh_tunnel": { user: "jump", password: "secret", "jumpServer1.password": "j" } },
      "profile:corp": { "network/ssh_tunnel/profile/corp": { user: "corp-user", password: "corp-pass" } },
    }),
  );
  const { connections } = loadWorkspace(ws);
  const direct = connections.find((c) => c.id === "direct")!;
  assert.equal(direct.handlers.ssh_tunnel.user, "jump");
  assert.equal(direct.handlers.ssh_tunnel.password, "secret");
  assert.deepEqual(direct.handlers.ssh_tunnel.secureProperties, { "jumpServer1.password": "j" });
  assert.equal(direct.password, "x");
  const profiled = connections.find((c) => c.id === "profiled")!;
  assert.equal(profiled.handlers.ssh_tunnel.enabled, true);
  assert.equal(profiled.handlers.ssh_tunnel.user, "corp-user");
  assert.equal(profiled.handlers.ssh_tunnel.password, "corp-pass");
  assert.deepEqual(sshTunnelConfig(profiled, 3306)?.target, { host: "db", port: 3306 });
  // Unencrypted configs keep the handler login in data-sources.json.
  const plain = parseDataSources(
    { connections: { p: { configuration: { host: "db", handlers: { ssh_tunnel: { ...tunnel, user: "plain", password: "pw" } } } } } },
    "General",
    new Map(),
  );
  assert.equal(plain[0].handlers.ssh_tunnel.user, "plain");
  assert.equal(plain[0].handlers.ssh_tunnel.password, "pw");
});
