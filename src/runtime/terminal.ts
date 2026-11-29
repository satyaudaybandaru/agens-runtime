import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";

import { randomId } from "../util/ids.js";
import { shellQuote } from "../util/command.js";
import type { SessionRecord } from "../types.js";
import type { DockerRuntime } from "./docker.js";
import { Client, type ClientChannel } from "ssh2";

interface TerminalOptions {
  docker: DockerRuntime;
  getSession: (ref: string) => SessionRecord | undefined;
  noteCommand: (sessionId: string, command: string) => void;
  sshTarget?: (session: SessionRecord) => { container: string; port: number | null; cwd: string };
}

interface TerminalSession {
  id: string;
  sessionId: string;
  client: Client;
  stream: ClientChannel;
  emitter: EventEmitter;
  buffer: Buffer[];
  bufferBytes: number;
  lineBuffer: string;
  recentOutput: string;
  escape: "none" | "pending" | "csi" | "ss3";
  closed: boolean;
  cols: number;
  rows: number;
}

export interface TerminalInfo {
  id: string;
  sessionId: string;
  cols: number;
  rows: number;
}

export interface TerminalAttachHandlers {
  onData: (chunk: Buffer) => void;
  onClose: () => void;
}

interface SshAuth {
  user: string;
  privateKey: string;
  publicKey: string;
}

const MAX_TERMINAL_BUFFER = 128 * 1024;
const MAX_RECENT_OUTPUT = 4096;
/** Must match the container port published by the session runtime. */
const SSH_CONTAINER_PORT = 2222;

function publishedSshPort(inspect: unknown): number | null {
  const bindings = (inspect as { NetworkSettings?: { Ports?: Record<string, Array<{ HostPort?: string }> | null> } } | null)
    ?.NetworkSettings?.Ports?.[`${SSH_CONTAINER_PORT}/tcp`];
  if (!Array.isArray(bindings)) return null;
  for (const binding of bindings) {
    const port = Number(binding?.HostPort);
    if (Number.isInteger(port) && port > 0) return port;
  }
  return null;
}

function sshString(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

function sshMpint(value: Buffer): Buffer {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start += 1;
  let body = value.subarray(start);
  if (body.length && (body[0]! & 0x80) !== 0) body = Buffer.concat([Buffer.from([0]), body]);
  return sshString(body);
}

function rsaPublicKeyLine(publicKeyPem: string): string {
  const jwk = createPublicKey(publicKeyPem).export({ format: "jwk" }) as { kty?: string; n?: string; e?: string };
  if (jwk.kty !== "RSA" || !jwk.n || !jwk.e) throw new Error("Could not export the SSH public key");
  const blob = Buffer.concat([
    sshString(Buffer.from("ssh-rsa")),
    sshMpint(Buffer.from(jwk.e, "base64url")),
    sshMpint(Buffer.from(jwk.n, "base64url")),
  ]);
  return `ssh-rsa ${blob.toString("base64")} agens-terminal`;
}

function generateSshKey(): { privateKey: string; publicKey: string } {
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  return {
    privateKey: pair.privateKey,
    publicKey: rsaPublicKeyLine(pair.publicKey),
  };
}

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function looksLikePasswordPrompt(value: string): boolean {
  const clean = stripAnsi(value).replace(/\r/g, "").split("\n").at(-1) ?? "";
  return /(?:password|passphrase)[^:?]{0,80}[:?]\s*$/i.test(clean)
    || /[\[(]sudo\][^\n]*password[^\n]*$/i.test(clean);
}

export class TerminalManager {
  private readonly options: TerminalOptions;
  private readonly terminals = new Map<string, TerminalSession>();
  private readonly sshAuths = new Map<string, SshAuth>();
  private readonly sshTasks = new Map<string, Promise<SshAuth>>();

  constructor(options: TerminalOptions) {
    this.options = options;
  }

  /**
   * Prepare SSH without waiting for it. Called when an environment starts so the
   * first Connect click can reuse a ready daemon, key, and privilege-separation user.
   */
  private async resolveTarget(session: SessionRecord): Promise<{ container: string; port: number | null; cwd: string }> {
    const target = this.targetFor(session);
    if (target.port || !session.projectContainer) return target;
    const inspect = await this.options.docker.inspectContainer(session.projectContainer).catch(() => null);
    return { ...target, port: publishedSshPort(inspect) };
  }

  async warm(session: SessionRecord, force = false): Promise<void> {
    const target = await this.resolveTarget(session);
    if (!target.port) return;
    try {
      await this.ensureSshAuth(session, force);
    } catch (error) {
      if (process.env.AGENS_DEBUG) {
        process.stderr.write(`[agens] SSH warmup for ${session.env} failed: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
  }

  private targetFor(session: SessionRecord): { container: string; port: number | null; cwd: string } {
    return this.options.sshTarget?.(session) ?? {
      container: session.container,
      port: session.sshPort ?? null,
      cwd: session.workspacePath ?? "/workspace",
    };
  }

  private async ensureSshAuth(session: SessionRecord, force = false): Promise<SshAuth> {
    const target = this.targetFor(session);
    const key = target.container;
    let cached = this.sshAuths.get(key);
    if (cached && !force) return cached;
    const existing = this.sshTasks.get(key);
    if (existing) {
      if (!force) return existing;
      await existing.catch(() => undefined);
      cached = this.sshAuths.get(key);
      if (cached) return cached;
    }
    // Reuse a key across stop/start so warmup only has to ensure sshd is running.
    const keys = cached
      ? { privateKey: cached.privateKey, publicKey: cached.publicKey }
      : generateSshKey();
    const task = (async () => {
      const user = await this.prepareSshd(session, keys.publicKey, target.container);
      const auth = { user, privateKey: keys.privateKey, publicKey: keys.publicKey };
      this.sshAuths.set(key, auth);
      return auth;
    })();
    this.sshTasks.set(key, task);
    try {
      return await task;
    } finally {
      if (this.sshTasks.get(key) === task) this.sshTasks.delete(key);
    }
  }

  private connectSsh(session: SessionRecord, auth: SshAuth, port: number): Promise<Client> {
    const client = new Client();
    return new Promise<Client>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        client.end();
        reject(new Error("Timed out connecting to the environment's SSH server."));
      }, 20_000);
      // Keep an error listener for the client's lifetime. ssh2 can emit a second
      // error while the first socket is being torn down; without a listener that
      // becomes an unhandled process-level error.
      client.on("error", (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.end();
        reject(error);
      });
      client.once("ready", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(client);
      });
      client.connect({
        host: "127.0.0.1",
        port,
        username: auth.user,
        privateKey: auth.privateKey,
        readyTimeout: 20_000,
        keepaliveInterval: 15_000,
        hostVerifier: () => true,
      });
    });
  }

  async open(ref: string, cols = 120, rows = 32): Promise<TerminalInfo> {
    const session = this.options.getSession(ref);
    if (!session) throw new Error(`No session found for "${ref}". Start the environment first.`);
    const target = await this.resolveTarget(session);
    if (!target.port) {
      throw new Error("This session has no SSH endpoint. Stop and start the environment once to create one.");
    }
    if (session.state === "stopped" || session.state === "stopping" || session.state === "error") {
      throw new Error("The environment is not running.");
    }

    const width = Math.max(20, Math.min(400, Math.trunc(cols)));
    const height = Math.max(5, Math.min(200, Math.trunc(rows)));

    const cachedAuth = this.sshAuths.get(target.container);
    let auth: SshAuth;
    try {
      auth = cachedAuth ?? await this.ensureSshAuth(session);
    } catch (error) {
      if (!(await this.options.docker.containerRunning(target.container).catch(() => false))) {
        throw new Error("The environment is not running.");
      }
      throw error;
    }
    let client: Client;
    try {
      client = await this.connectSsh(session, auth, target.port);
    } catch (first) {
      // sshd may still be starting, or may be re-executing after the SIGHUP
      // that reloads its config. A first click can land in that window.
      await new Promise((resolve) => setTimeout(resolve, 700));
      try {
        client = await this.connectSsh(session, auth, target.port);
      } catch (retryError) {
        if (!cachedAuth) throw retryError;
        // A cached key may be stale after a container was recreated outside agens.
        // Check the container only on failure; the healthy path has no extra docker call.
        if (!(await this.options.docker.containerRunning(target.container).catch(() => false))) {
          throw new Error("The environment is not running.");
        }
        this.sshAuths.delete(target.container);
        auth = await this.ensureSshAuth(session, true);
        try {
          client = await this.connectSsh(session, auth, target.port);
        } catch {
          throw first;
        }
      }
    }

    const shellCommand = `cd ${shellQuote(target.cwd)} 2>/dev/null || cd ~; if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi`;
    const stream = await new Promise<ClientChannel>((resolve, reject) => {
      client.exec(shellCommand, { pty: { term: "xterm-256color", cols: width, rows: height } }, (error, channel) => {
        if (error) reject(error);
        else resolve(channel);
      });
    }).catch((error) => {
      client.end();
      throw error;
    });

    const terminal: TerminalSession = {
      id: randomId("term"),
      sessionId: session.id,
      client,
      stream,
      emitter: new EventEmitter(),
      buffer: [],
      bufferBytes: 0,
      lineBuffer: "",
      recentOutput: "",
      escape: "none",
      closed: false,
      cols: width,
      rows: height,
    };
    this.terminals.set(terminal.id, terminal);

    const append = (chunk: Buffer) => {
      if (terminal.closed) return;
      terminal.buffer.push(chunk);
      terminal.bufferBytes += chunk.length;
      while (terminal.bufferBytes > MAX_TERMINAL_BUFFER && terminal.buffer.length > 1) {
        terminal.bufferBytes -= terminal.buffer.shift()!.length;
      }
      terminal.recentOutput = `${terminal.recentOutput}${chunk.toString("utf8")}`.slice(-MAX_RECENT_OUTPUT);
      terminal.emitter.emit("data", chunk);
    };

    stream.on("data", (chunk: Buffer) => append(chunk));
    (stream as { stderr?: NodeJS.ReadableStream }).stderr?.on("data", (chunk: Buffer) => append(chunk));
    stream.on("close", () => this.finish(terminal));
    client.on("error", (error) => {
      if (terminal.closed) return;
      append(Buffer.from(`\r\n[SSH error: ${error.message}]\r\n`));
      this.finish(terminal);
    });
    client.on("close", () => this.finish(terminal));

    return { id: terminal.id, sessionId: terminal.sessionId, cols: terminal.cols, rows: terminal.rows };
  }

  private async ensureSshd(session: SessionRecord, container: string): Promise<void> {
    // The desktop UI and the MCP/CLI process can prepare SSH for the same
    // container at the same time. Both used to run apt-get, and the loser hit
    // the apt lists lock held by the winner. Serialize installation inside the
    // container so the second process waits, re-checks, and reuses the result.
    const install = [
      "set -e",
      "have_sshd() {",
      "  (command -v /usr/sbin/sshd >/dev/null 2>&1 || command -v sshd >/dev/null 2>&1) && command -v ssh-keygen >/dev/null 2>&1",
      "}",
      "if have_sshd; then exit 0; fi",
      "if command -v flock >/dev/null 2>&1; then",
      "  exec 9>/run/agens-ssh-install.lock",
      "  flock -w 300 9 || { echo 'Timed out waiting for another agens process to finish installing SSH.' >&2; exit 1; }",
      "  if have_sshd; then exit 0; fi",
      "else",
      "  SSH_LOCK=/run/agens-ssh-install.lock.d",
      "  while ! mkdir \"$SSH_LOCK\" 2>/dev/null; do sleep 1; done",
      "  trap 'rmdir \"$SSH_LOCK\" 2>/dev/null || true' EXIT",
      "  if have_sshd; then exit 0; fi",
      "fi",
      "if command -v apt-get >/dev/null 2>&1; then",
      "  # Project containers mask /etc/shadow and /etc/gshadow, so openssh-server's",
      "  # postinst cannot create the privilege-separation user with adduser. Add the",
      "  # minimal passwd/group entries first; password auth is disabled anyway.",
      "  if ! getent passwd sshd >/dev/null 2>&1; then",
      "    if getent group sshd >/dev/null 2>&1; then",
      "      SSHD_GID=$(getent group sshd | cut -d: -f3)",
      "    else",
      "      SSHD_GID=997",
      "      while getent group \"$SSHD_GID\" >/dev/null 2>&1; do SSHD_GID=$((SSHD_GID-1)); done",
      "      printf 'sshd:x:%s:\\n' \"$SSHD_GID\" >> /etc/group",
      "    fi",
      "    SSHD_UID=997",
      "    while getent passwd \"$SSHD_UID\" >/dev/null 2>&1; do SSHD_UID=$((SSHD_UID-1)); done",
      "    printf 'sshd:x:%s:%s:Privilege separation:/run/sshd:/usr/sbin/nologin\\n' \"$SSHD_UID\" \"$SSHD_GID\" >> /etc/passwd",
      "  fi",
      "  apt-get update",
      "  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 install -y --no-install-recommends openssh-server openssh-client",
      "elif command -v apk >/dev/null 2>&1; then",
      "  apk add --no-cache openssh",
      "elif command -v dnf >/dev/null 2>&1; then",
      "  dnf install -y openssh-server openssh-clients",
      "elif command -v yum >/dev/null 2>&1; then",
      "  yum install -y openssh-server openssh-clients",
      "elif command -v microdnf >/dev/null 2>&1; then",
      "  microdnf install -y openssh-server openssh-clients",
      "else",
      "  echo 'No supported package manager found; install openssh-server in the image to use SSH.' >&2",
      "  exit 127",
      "fi",
    ].join("\n");
    const result = await this.options.docker.execShell(container, install, { user: "root", timeoutMs: 8 * 60_000 });
    if (result.code !== 0) {
      // Package post-install scripts can fail on images that mask account files
      // or run their own service manager. If sshd and ssh-keygen still landed,
      // continue: prepareSshd creates the privilege-separation user, writes its
      // own config, and starts the daemon itself.
      const probe = await this.options.docker.execShell(
        container,
        "(command -v /usr/sbin/sshd >/dev/null 2>&1 || command -v sshd >/dev/null 2>&1) && command -v ssh-keygen >/dev/null 2>&1",
        { user: "root", timeoutMs: 15_000 },
      ).catch(() => null);
      if (probe?.code !== 0) {
        throw new Error(`SSH is not installed in ${container}, and agens could not install it: ${(result.stderr || result.stdout).trim()}`);
      }
      if (process.env.AGENS_DEBUG) {
        process.stderr.write(`[agens] SSH package configuration failed in ${container}, but sshd is present; continuing with managed sshd. ${(result.stderr || result.stdout).trim()}\n`);
      }
    }
  }

  private async prepareSshd(session: SessionRecord, publicKey: string, container: string): Promise<string> {
    await this.ensureSshd(session, container);
    const isProject = session.projectContainer === container;
    const preferred = isProject ? "root" : ((session.sshUser || "lab").trim() || "lab");
    const probe = await this.options.docker.execShell(
      container,
      `id -u ${shellQuote(preferred)} >/dev/null 2>&1 && printf '%s' ${shellQuote(preferred)} || true`,
      { user: "root", timeoutMs: 15_000 },
    );
    let user = probe.stdout.trim() === preferred ? preferred : "";
    if (!isProject && !user) {
      // Images often run the workspace as a numeric UID. Use the username that
      // owns that UID when it exists, so files stay owned by the agent's user.
      const fallback = await this.options.docker.execShell(
        container,
        "getent passwd 1000 2>/dev/null | cut -d: -f1",
        { user: "root", timeoutMs: 15_000 },
      );
      const candidate = fallback.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
      if (candidate && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(candidate)) user = candidate;
    }
    if (!user) user = "root";
    const home = user === "root" ? "/root" : `/home/${user}`;
    // Project containers mask /home and /root. Keep SSH state in /run instead.
    const sshDir = isProject ? "/run/agens-ssh" : `${home}/.ssh`;
    const authorized = `${sshDir}/authorized_keys`;
    const authorizedKeysFile = isProject ? authorized : ".ssh/authorized_keys";
    const script = [
      "set -e",
      "mkdir -p /run/sshd",
      // OpenSSH with UsePAM=no refuses a locked account before it looks at
      // authorized_keys. Many images ship ubuntu/root with "!" or "*" in
      // /etc/shadow. Give such an account an unknown random hash so key auth is
      // allowed; PasswordAuthentication stays off. Project containers mask
      // /etc/shadow, so this is best-effort there and root is normally unlocked.
      "if getent shadow " + shellQuote(user) + " 2>/dev/null | cut -d: -f2 | grep -q '^[!*]'; then",
      "  RANDOM_PASSWORD=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \\n')",
      "  printf '%s:%s\\n' " + shellQuote(user) + " \"$RANDOM_PASSWORD\" | chpasswd 2>/dev/null || true",
      "fi",
      `if ! install -d -m 0700 -o ${shellQuote(user)} -g ${shellQuote(user)} ${shellQuote(sshDir)} 2>/dev/null; then`,
      `  mkdir -p ${shellQuote(sshDir)}`,
      `  chown ${shellQuote(user)}:${shellQuote(user)} ${shellQuote(sshDir)} 2>/dev/null || true`,
      `  chmod 0700 ${shellQuote(sshDir)}`,
      "fi",
      `touch ${shellQuote(authorized)}`,
      `grep -qF ${shellQuote(publicKey)} ${shellQuote(authorized)} 2>/dev/null || printf '%s\\n' ${shellQuote(publicKey)} >> ${shellQuote(authorized)}`,
      `chown ${shellQuote(user)}:${shellQuote(user)} ${shellQuote(authorized)} 2>/dev/null || true`,
      `chmod 0600 ${shellQuote(authorized)}`,
      "SSHD=\"$(command -v /usr/sbin/sshd || command -v sshd || true)\"",
      "if [ -z \"$SSHD\" ]; then echo 'sshd is not installed in this image' >&2; exit 127; fi",
      // Some images ship the sshd binary without the package's privilege-separation
      // account. Project containers mask /etc/gshadow and /etc/shadow, so useradd
      // cannot write them; add the minimal passwd/group entries directly. Password
      // authentication is disabled, so no shadow entry is needed.
      "if ! id -u sshd >/dev/null 2>&1; then",
      "  if getent group sshd >/dev/null 2>&1; then",
      "    GID=$(getent group sshd | cut -d: -f3)",
      "  else",
      "    GID=997",
      "    while getent group \"$GID\" >/dev/null 2>&1; do GID=$((GID-1)); done",
      "    printf 'sshd:x:%s:\\n' \"$GID\" >> /etc/group",
      "  fi",
      "  UID=997",
      "  while getent passwd \"$UID\" >/dev/null 2>&1; do UID=$((UID-1)); done",
      "  printf 'sshd:x:%s:%s:Privilege separation:/run/sshd:/usr/sbin/nologin\\n' \"$UID\" \"$GID\" >> /etc/passwd",
      "fi",
      "if ! id -u sshd >/dev/null 2>&1; then echo 'Could not create the sshd privilege-separation user.' >&2; exit 1; fi",
      "ssh-keygen -A",
      // The container is published on a fixed SSH port. Use a dedicated config so
      // an image sshd_config that listens on 22 cannot make the endpoint unreachable.
      "SSHD_CONFIG=/run/agens-sshd-config",
      "cat > \"$SSHD_CONFIG\" <<'EOF'",
      `Port ${SSH_CONTAINER_PORT}`,
      `PidFile /run/sshd-${SSH_CONTAINER_PORT}.pid`,
      "HostKey /etc/ssh/ssh_host_rsa_key",
      "HostKey /etc/ssh/ssh_host_ecdsa_key",
      "HostKey /etc/ssh/ssh_host_ed25519_key",
      "PermitRootLogin prohibit-password",
      "PasswordAuthentication no",
      "UsePAM no",
      `AuthorizedKeysFile ${authorizedKeysFile}`,
      "UseDNS no",
      "EOF",
      "port_open() {",
      `  hex=$(printf '%04X' ${SSH_CONTAINER_PORT})`,
      "  if awk -v port=\":$hex\" '$2 ~ port \"$\" && $4 == \"0A\" {found=1} END {exit !found}' /proc/net/tcp 2>/dev/null; then return 0; fi",
      "  awk -v port=\":$hex\" '$2 ~ port \"$\" && $4 == \"0A\" {found=1} END {exit !found}' /proc/net/tcp6 2>/dev/null",
      "}",
      `if [ -s /run/sshd-${SSH_CONTAINER_PORT}.pid ] && kill -0 "$(cat /run/sshd-${SSH_CONTAINER_PORT}.pid)" 2>/dev/null; then`,
      `  kill -HUP "$(cat /run/sshd-${SSH_CONTAINER_PORT}.pid)" 2>/dev/null || true`,
      "elif port_open; then",
      "  :",
      "else",
      `  rm -f /run/sshd-${SSH_CONTAINER_PORT}.pid`,
      `  "$SSHD" -f "$SSHD_CONFIG" -e || { port_open || exit 1; }`,
      "fi",
      "printf '%s' \"$?\"",
    ].join("\n");
    const result = await this.options.docker.execShell(container, script, { user: "root", timeoutMs: 30_000 });
    if (result.code !== 0) {
      throw new Error(`Could not start SSH in ${container}: ${(result.stderr || result.stdout).trim()}`);
    }
    return user;
  }

  attach(id: string, handlers: TerminalAttachHandlers): (() => void) | null {
    const terminal = this.terminals.get(id);
    if (!terminal) return null;
    for (const chunk of terminal.buffer) handlers.onData(chunk);
    terminal.emitter.on("data", handlers.onData);
    terminal.emitter.once("close", handlers.onClose);
    return () => {
      terminal.emitter.off("data", handlers.onData);
      terminal.emitter.off("close", handlers.onClose);
    };
  }

  info(id: string): TerminalInfo | null {
    const terminal = this.terminals.get(id);
    if (!terminal) return null;
    return { id: terminal.id, sessionId: terminal.sessionId, cols: terminal.cols, rows: terminal.rows };
  }

  input(id: string, data: Buffer): boolean {
    const terminal = this.terminals.get(id);
    if (!terminal || terminal.closed) return false;
    terminal.stream.write(data);
    this.trackInput(terminal, data.toString("utf8"));
    return true;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const terminal = this.terminals.get(id);
    if (!terminal || terminal.closed) return false;
    terminal.cols = Math.max(20, Math.min(400, Math.trunc(cols)));
    terminal.rows = Math.max(5, Math.min(200, Math.trunc(rows)));
    terminal.stream.setWindow?.(terminal.rows, terminal.cols, 0, 0);
    return true;
  }

  close(id: string): void {
    const terminal = this.terminals.get(id);
    if (!terminal) return;
    this.finish(terminal);
  }

  closeSession(sessionId: string): void {
    for (const terminal of [...this.terminals.values()]) {
      if (terminal.sessionId === sessionId) this.finish(terminal);
    }
  }

  closeAll(): void {
    for (const terminal of [...this.terminals.values()]) this.finish(terminal);
  }

  private trackInput(terminal: TerminalSession, data: string): void {
    for (const char of data) {
      if (terminal.escape === "pending") {
        if (char === "[") terminal.escape = "csi";
        else if (char === "O") terminal.escape = "ss3";
        else terminal.escape = "none";
        continue;
      }
      if (terminal.escape === "csi") {
        if (char >= "@" && char <= "~") terminal.escape = "none";
        continue;
      }
      if (terminal.escape === "ss3") {
        terminal.escape = "none";
        continue;
      }
      if (char === "\u001b") {
        terminal.escape = "pending";
        continue;
      }
      if (char === "\r" || char === "\n") {
        this.commitCommand(terminal);
        continue;
      }
      if (char === "\u007f" || char === "\b") {
        if (terminal.lineBuffer.length) terminal.lineBuffer = terminal.lineBuffer.slice(0, -1);
        continue;
      }
      if (char === "\u0003") {
        terminal.lineBuffer = "";
        continue;
      }
      if (char >= " " && char !== "\u007f") {
        terminal.lineBuffer = `${terminal.lineBuffer}${char}`.slice(-2000);
      }
    }
  }

  private commitCommand(terminal: TerminalSession): void {
    const command = terminal.lineBuffer.trim();
    terminal.lineBuffer = "";
    if (!command) return;
    if (looksLikePasswordPrompt(terminal.recentOutput)) return;
    this.options.noteCommand(terminal.sessionId, command.slice(0, 2000));
  }

  private finish(terminal: TerminalSession): void {
    if (terminal.closed) return;
    terminal.closed = true;
    this.terminals.delete(terminal.id);
    try {
      terminal.stream.end();
    } catch {
      // The stream may already be closed.
    }
    try {
      terminal.client.end();
    } catch {
      // The client may already be closed.
    }
    terminal.emitter.emit("close");
    terminal.emitter.removeAllListeners();
  }
}
