#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = `${root}/bin/agens.mjs`;

function run(args, { input, timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timeout: ${args.join(" ")}\n${stdout}\n${stderr}`));
    }, timeout);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

function mcpSession() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "mcp"], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    let buffer = "";
    let id = 1;
    const waiting = new Map();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        const waiter = waiting.get(message.id);
        if (waiter) {
          waiting.delete(message.id);
          waiter(message);
        }
      }
    });
    const request = (method, params = {}) => new Promise((done, fail) => {
      const requestId = id++;
      const timer = setTimeout(() => fail(new Error(`MCP timeout: ${method}`)), 30_000);
      waiting.set(requestId, (message) => {
        clearTimeout(timer);
        done(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
    });
    (async () => {
      const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } });
      if (!init.result?.serverInfo?.name) throw new Error("MCP initialize failed");
      const tools = await request("tools/list");
      if (!Array.isArray(tools.result?.tools) || tools.result.tools.length < 10) throw new Error("MCP tools/list failed");
      if (!tools.result.tools.some((tool) => tool.name === "agens_inbox")) throw new Error("MCP tools/list is missing agens_inbox");
      const resources = await request("resources/list");
      if (!Array.isArray(resources.result?.resources)) throw new Error("MCP resources/list failed");
      child.kill("SIGTERM");
      resolve({ init, tools, resources });
    })().catch((error) => {
      child.kill("SIGKILL");
      reject(error);
    });
  });
}

const doctor = await run(["doctor", "--json"]);
if (doctor.code !== 0) throw new Error(`doctor failed:\n${doctor.stderr}`);
const doctorJson = JSON.parse(doctor.stdout);
if (!doctorJson.docker?.available) {
  console.log("smoke: Docker is not available; skipping runtime smoke");
} else {
  console.log(`smoke: Docker ${doctorJson.docker.serverVersion}`);
}
const list = await run(["list", "--json"]);
if (list.code !== 0) throw new Error(`list failed:\n${list.stderr}`);
JSON.parse(list.stdout);

const mcp = await mcpSession();
console.log(`smoke: MCP ${mcp.init.result.serverInfo.name} exposes ${mcp.tools.result.tools.length} tools and ${mcp.resources.result.resources.length} inbox resource(s)`);

const environment = process.env.AGENS_SMOKE_ENV;
if (environment) {
  console.log(`smoke: starting ${environment}`);
  const start = await run(["start", environment, "--no-viewer"], { timeout: 240_000 });
  if (start.code !== 0) throw new Error(`start failed:\n${start.stdout}\n${start.stderr}`);
  const exec = await run(["exec", environment, "--", "sh", "-lc", "echo agens-smoke && pwd"], { timeout: 120_000 });
  if (exec.code !== 0 || !exec.stdout.includes("agens-smoke")) throw new Error(`exec failed:\n${exec.stdout}\n${exec.stderr}`);
  const stop = await run(["stop", environment]);
  if (stop.code !== 0) throw new Error(`stop failed:\n${stop.stderr}`);
  console.log("smoke: runtime lifecycle ok");
}

if (!existsSync(doctorJson.home)) throw new Error("home directory was not created");
console.log("smoke: ok");
