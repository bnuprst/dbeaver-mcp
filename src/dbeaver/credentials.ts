import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

/**
 * DBeaver stores saved user names and passwords in
 * <project>/.dbeaver/credentials-config.json, encrypted with AES-128-CBC
 * and a fixed key that is the same in every DBeaver install. The first 16
 * bytes of the file are the IV. This is obfuscation, not protection, which
 * is why the README recommends a SELECT-only database user.
 */
const DBEAVER_KEY = Buffer.from("babb4a9f774ab853c96c2d653dfe544a", "hex");

export interface SavedCredentials {
  user?: string;
  password?: string;
}

/** connection id -> credentials */
export type CredentialsMap = Map<string, SavedCredentials>;

export function decryptCredentialsFile(data: Buffer): unknown {
  if (data.length < 32) throw new Error("credentials file is too short");
  const iv = data.subarray(0, 16);
  const decipher = createDecipheriv("aes-128-cbc", DBEAVER_KEY, iv);
  const plain = Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]);
  return JSON.parse(plain.toString("utf8"));
}

/** Used by tests to build a fake DBeaver workspace. */
export function encryptCredentialsFile(content: unknown): Buffer {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-128-cbc", DBEAVER_KEY, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(content), "utf8"), cipher.final()]);
  return Buffer.concat([iv, body]);
}

export function readCredentials(path: string, warn: (msg: string) => void): CredentialsMap {
  const result: CredentialsMap = new Map();
  if (!existsSync(path)) return result;
  let parsed: unknown;
  try {
    parsed = decryptCredentialsFile(readFileSync(path));
  } catch (err) {
    warn(`could not decrypt ${path}: ${(err as Error).message}`);
    return result;
  }
  if (!parsed || typeof parsed !== "object") return result;
  for (const [id, entry] of Object.entries(parsed as Record<string, any>)) {
    const conn = entry?.["#connection"];
    if (conn && typeof conn === "object") {
      result.set(id, {
        user: typeof conn.user === "string" ? conn.user : undefined,
        password: typeof conn.password === "string" ? conn.password : undefined,
      });
    }
  }
  return result;
}
