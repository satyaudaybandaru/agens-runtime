#!/usr/bin/env node
import { existsSync } from "node:fs";

const entry = new URL("../dist/cli.js", import.meta.url);
if (!existsSync(entry)) {
  console.error("agens: the CLI is not built yet. Run `npm install && npm run build` in the agens directory, or use `npm run dev -- <args>` during development.");
  process.exit(1);
}

const { main } = await import(entry.href);
main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
