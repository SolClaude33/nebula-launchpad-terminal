// §8.6: presupuesto de JS inicial (≤ 300 KB gzip). Arranca el build de producción de la web (`next start`)
// y, en Edge, mide los bytes de JavaScript transferidos (comprimidos) en la carga inicial de cada ruta.
// Uso: `pnpm build && node scripts/js-budget.mjs`. API de prueba con cadena simulada y sesión real.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, request } from "@playwright/test";

const BUDGET = 300 * 1024;
const ROUTES = ["/login", "/account/password", "/", "/wallets", "/launch/new", "/relaunch", "/launches", "/fastlaunch", "/t/So11111111111111111111111111111111111111112", "/automations", "/rewards", "/settings", "/activity"];
const open = (p) => new Promise((r) => {
  const s = connect({ host: "127.0.0.1", port: p });
  s.once("connect", () => (s.destroy(), r(true)));
  s.once("error", () => r(false));
});

const port = 4417;
process.env.NEBULA_API_PORT = "4419";
process.env.NEBULA_PROFILE = "test";
delete process.env.NOX_PUBLIC_ORIGIN;
if (await open(port)) throw new Error(`El puerto ${port} está ocupado.`);
const origin = `http://127.0.0.1:${port}`;
const server = createRequire(new URL("../apps/server/package.json", import.meta.url));
const { tsImport } = server("tsx/esm/api");
const { buildApp } = await tsImport("../apps/server/src/app.ts", import.meta.url);
const dataDir = mkdtempSync(join(tmpdir(), "nebula-budget-"));
const admin = { username: "admin", password: randomBytes(24).toString("hex") };
const { app } = await buildApp({
  profile: "test", dataDir, publicOrigin: origin, masterKey: randomBytes(32), chainMode: "mock", logToStdout: false,
  bootstrapAdmin: { ...admin, mustChangePassword: false },
});
let web, browser;
const rows = [];
try {
  // El puerto interno debe coincidir con el Host admitido por la API.
  const apiPort = Number(process.env.NEBULA_API_PORT);
  await app.listen({ host: "127.0.0.1", port: apiPort });
  const env = { ...process.env, NEBULA_PROFILE: "test", NEBULA_DATA_DIR: dataDir, NOX_PUBLIC_ORIGIN: origin };
  delete env.NOX_MASTER_KEY;
  delete env.NOX_ADMIN_PASSWORD;
  delete env.NOX_ADMIN_USERNAME;
  web = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: new URL("../apps/web/", import.meta.url), stdio: ["ignore", "ignore", "inherit"], env, windowsHide: true,
  });
  for (let i = 0; i < 120 && web.exitCode === null && !(await open(port)); i++) await sleep(500);
  if (web.exitCode !== null || !(await open(port))) throw new Error("Next no arrancó");
  const api = await request.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
  const login = await api.post("/api/auth/login", { data: admin });
  if (!login.ok() || !(await api.get("/api/auth/me")).ok()) throw new Error(`Sesión de prueba inválida (login HTTP ${login.status()})`);
  const storageState = await api.storageState();
  await api.dispose();
  browser = await chromium.launch({ channel: "msedge" });
  for (const route of ROUTES) {
    const ctx = await browser.newContext({ storageState: route === "/login" ? undefined : storageState, extraHTTPHeaders: { "accept-encoding": "gzip" } });
    const page = await ctx.newPage();
    const seen = new Map();
    page.on("requestfinished", async (req) => {
      if (req.resourceType() !== "script") return;
      const s = await req.sizes().catch(() => null);
      if (s) seen.set(req.url(), s.responseBodySize);
    });
    const response = await page.goto(origin + route, { waitUntil: "load" });
    await page.waitForTimeout(800);
    const final = new URL(page.url());
    // /launch/new puede añadir ?draft= al crear el borrador.
    if (!response?.ok() || final.origin !== origin || final.pathname !== route || !seen.size) {
      throw new Error(`Medición inválida de ${route}: HTTP ${response?.status()}, destino ${final.pathname}, ${seen.size} scripts`);
    }
    const bytes = [...seen.values()].reduce((a, b) => a + b, 0);
    rows.push({ route, scripts: seen.size, kb: Math.round(bytes / 102.4) / 10 });
    await ctx.close();
  }
} finally {
  await browser?.close();
  if (web && web.exitCode === null && web.signalCode === null) {
    const exited = once(web, "exit");
    web.kill();
    await exited;
  }
  await app.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
}
const worst = Math.max(...rows.map((r) => r.kb));
console.log("| Ruta | Scripts | JS inicial (KB comprimido) |\n|---|---|---|");
for (const r of rows) console.log(`| ${r.route} | ${r.scripts} | ${r.kb.toLocaleString("es-ES")} |`);
console.log(`\nMáximo: ${worst.toLocaleString("es-ES")} KB de ${BUDGET / 1024} KB → ${worst * 1024 <= BUDGET ? "dentro del presupuesto" : "FUERA del presupuesto"}`);
process.exit(worst * 1024 <= BUDGET ? 0 : 1);
