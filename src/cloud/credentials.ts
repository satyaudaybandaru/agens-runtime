import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface CloudUser {
  id: string;
  email?: string;
}

export interface CloudCredentials {
  version: 1;
  baseUrl: string;
  refreshToken: string;
  accessToken?: string;
  accessExpiresAt?: number;
  user?: CloudUser;
}

/** Credentials live in a 0600 file under the XDG config directory. */
export function credentialsPath(): string {
  if (process.env.AGENS_CLOUD_CREDENTIALS?.trim()) return process.env.AGENS_CLOUD_CREDENTIALS.trim();
  const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "agens", "cloud.json");
}

export function loadCredentials(): CloudCredentials | null {
  const path = credentialsPath();
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as CloudCredentials;
    if (!parsed?.refreshToken || !parsed?.baseUrl) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveCredentials(credentials: CloudCredentials): void {
  const path = credentialsPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // A filesystem without POSIX modes is fine.
  }
}

export function clearCredentials(): void {
  rmSync(credentialsPath(), { force: true });
}
