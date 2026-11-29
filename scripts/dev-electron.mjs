#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const electron = require("electron");
const root = fileURLToPath(new URL("..", import.meta.url));
const url = process.env.AGENS_UI_DEV_URL || "http://127.0.0.1:5198";

const child = spawn(electron, ["electron/main.mjs"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, AGENS_UI_DEV_URL: url },
});
child.once("exit", (code) => process.exit(code ?? 0));
child.once("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
