// Bundles the built SDK the way an application would and runs it in Chromium.
// Needs CHROME_BIN: npm run test:browser
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { build, type Plugin, preview } from "vite";
import wasmPlugin from "vite-plugin-wasm";

// Its types describe the module, but under NodeNext the default import is the function itself.
const wasm = wasmPlugin as unknown as () => Plugin;
const chrome = process.env.CHROME_BIN;
if (!chrome) throw new Error("CHROME_BIN is not set");

const root = import.meta.dirname;
const work = fs.mkdtempSync(path.join(os.tmpdir(), "shielded-pool-browser-"));
const publicDir = path.join(work, "public");
const outDir = path.join(work, "dist");

// The directories an application serves for contractKeys.
const artifacts = path.resolve(
  createRequire(import.meta.url).resolve(
    "@shieldedpools/contracts/artifacts/compiler/contract-manifest.json",
  ),
  "../..",
);
for (const dir of ["compiler", "keys", "zkir"]) {
  fs.cpSync(path.join(artifacts, dir), path.join(publicDir, "zk", dir), { recursive: true });
}

// A swap that rewrites the manifest too, so only the SDK's pinned hash can catch it.
fs.cpSync(path.join(publicDir, "zk"), path.join(publicDir, "zk-tampered"), { recursive: true });
fs.appendFileSync(path.join(publicDir, "zk-tampered/compiler/contract-manifest.json"), " ");

const config = {
  root,
  publicDir,
  configFile: false as const,
  logLevel: "warn" as const,
  plugins: [wasm()],
  resolve: { alias: { "@shieldedpools/sdk": path.resolve(root, "../../dist/index.js") } },
  build: { outDir, target: "esnext", chunkSizeWarningLimit: 100_000 },
};
await build(config);
// The page posts its result here. Chrome's virtual time doesn't wait for WebAssembly to compile, so
// --virtual-time-budget can run out before the SDK has loaded.
let report!: (body: string) => void;
let giveUp!: (reason: Error) => void;
const result = new Promise<string>((resolve, reject) => {
  report = resolve;
  giveUp = reject;
});
const receiver: Plugin = {
  name: "result",
  configurePreviewServer: ({ middlewares }) => {
    middlewares.use("/result", (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        response.end();
        report(Buffer.concat(chunks).toString("utf8"));
      });
    });
  },
};
const server = await preview({
  ...config,
  plugins: [...config.plugins, receiver],
  preview: { host: "127.0.0.1", port: 0 },
});
const { port } = server.httpServer.address() as AddressInfo;

const browser = spawn(
  chrome,
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    `--user-data-dir=${path.join(work, "profile")}`,
    `http://127.0.0.1:${port}/`,
  ],
  { stdio: "ignore" },
);
const exited = new Promise((resolve) => browser.once("close", resolve));
browser.once("error", giveUp);
browser.once("exit", (code) => giveUp(new Error(`Chromium exited with ${code} before the page reported`)));
const timer = setTimeout(() => giveUp(new Error("The page never reported its result")), 120_000);
let page: Record<string, unknown>;
try {
  page = JSON.parse(await result) as Record<string, unknown>;
} finally {
  clearTimeout(timer);
  if (browser.pid !== undefined && browser.kill()) await exited;
  await server.close();
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

assert.equal(page.error, undefined, String(page.error));
assert.match(String(page.color), /^[0-9a-f]{64}$/);
assert.equal(page.coinKey, "00".repeat(32));
assert.ok(Number(page.proverKeyBytes) > 1_000_000);
assert.ok(Number(page.verifierKeyBytes) > 1_000);
assert.ok(Number(page.zkirBytes) > 100);
assert.notEqual(page.tampered, "accepted");
console.log("browser check passed:", JSON.stringify(page));
process.exit(0);
