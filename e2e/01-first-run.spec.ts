// E2E-01 primer arranque (cuenta inicial con contraseña temporal) · E2E-02 cerrar sesión y entrar con espera tras un
// fallo · E2E-21 protección del backend
import { expect, test } from "@playwright/test";
import { createServer } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./harness";
import { api, json, PW, TEMP_PW, USER } from "./helpers";

test.describe.configure({ mode: "serial" });

test("E2E-01 · primer arranque: login con la contraseña temporal, cambio obligatorio, RPC local y en disco no hay nada legible", async ({ page }) => {
  await page.goto("/");
  await page.waitForURL(/\/login/);
  await page.locator("#username").fill(USER);
  await page.locator("#password").fill(TEMP_PW);
  await page.keyboard.press("Enter");
  // con la contraseña temporal solo se puede cambiarla
  await page.waitForURL(/\/account\/password/, { timeout: 30_000 });
  await page.locator("#current").fill(TEMP_PW);
  await page.locator("#pw").fill(PW);
  await page.locator("#pw2").fill("no coincide con la otra");
  await expect(page.getByRole("button", { name: "Guardar y entrar" })).toBeDisabled();
  await page.locator("#pw2").fill(PW);
  await page.getByRole("button", { name: "Guardar y entrar" }).click();
  await page.waitForURL((u) => u.pathname === "/", { timeout: 60_000 });
  // REQ-DASH-005: antes de crear la primera wallet ya se ve el Dashboard completo.
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "P&L", exact: true })).toContainText("0,00 SOL");
  const chart = page.getByRole("img", { name: /Rendimiento acumulado/ });
  await expect(chart).toBeVisible();
  await expect(chart).not.toContainText("0,000000001");
  await page.getByRole("radio", { name: "Por día" }).click();
  await expect(page.getByRole("img", { name: /P&L por intervalo/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Desglose del período" })).toBeVisible();
  await expect(page.getByText("Aún no hay lanzamientos.")).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Vista del calendario" })).toBeVisible();
  await expect(page.getByText("Crea un funder y deposita SOL")).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Cuenta: operador/ })).toBeVisible();

  const a = await api(); // entra con la contraseña nueva
  // la temporal ya no vale
  const old = await (await import("@playwright/test")).request.newContext({ baseURL: "http://127.0.0.1:4318", extraHTTPHeaders: { origin: "http://127.0.0.1:4317" } });
  expect((await old.post("/api/auth/login", { data: { username: USER, password: TEMP_PW } })).status()).toBe(401);
  // el RPC local se pone en Ajustes; en un validador local el WebSocket va en el puerto siguiente
  await json(a, "PUT", "/settings", { rpcPrimaryHttp: "http://127.0.0.1:8899", rpcPrimaryWs: "ws://127.0.0.1:8900" });
  expect(await json(a, "GET", "/settings")).toMatchObject({ rpcPrimaryHttp: "http://127.0.0.1:8899", rpcPrimaryWs: "ws://127.0.0.1:8900" });
  // una wallet y su clave: ni la contraseña ni la clave aparecen en los archivos de la base
  const w = (await json(a, "POST", "/wallets", { count: 1, labelPrefix: "Disco" })).wallets[0];
  const key = (await json(a, "POST", "/wallets/export", { ids: [w.id] })).keys[0].secretKey as string;
  for (const f of readdirSync(DATA_DIR).filter((f) => f.startsWith("nebula.sqlite"))) {
    const bytes = readFileSync(join(DATA_DIR, f));
    expect(bytes.includes(Buffer.from(PW)), f).toBe(false);
    expect(bytes.includes(Buffer.from(key)), f).toBe(false);
  }
  // el intento con la temporal cuenta como fallo: la cuenta espera 1 s antes del siguiente login
  await page.waitForTimeout(1_500);
});

test("E2E-02 · cerrar sesión desde la barra, contraseña errónea con espera y volver a entrar", async ({ page }) => {
  await page.goto("/login");
  await page.locator("#username").fill(USER);
  await page.locator("#password").fill(PW);
  await page.keyboard.press("Enter");
  await page.waitForURL((u) => u.pathname === "/", { timeout: 30_000 });
  await page.goto("/settings");
  await page.getByRole("button", { name: "Cerrar sesión" }).first().click();
  await page.waitForURL(/\/login/);
  // sin sesión, la API rechaza y las páginas llevan al login
  const anon = await (await import("@playwright/test")).request.newContext({ baseURL: "http://127.0.0.1:4318" });
  expect((await anon.get("/api/wallets")).status()).toBe(401);
  await page.goto("/wallets");
  await page.waitForURL(/\/login\?next=%2Fwallets/);
  await page.locator("#username").fill(USER);
  const field = page.locator("#password");
  await field.fill("contraseña-equivocada-123");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Usuario o contraseña incorrectos.")).toBeVisible();
  await expect(field).toBeDisabled(); // retardo creciente
  await expect(field).toBeEnabled({ timeout: 15_000 });
  await field.fill(PW);
  await page.keyboard.press("Enter");
  await page.waitForURL((u) => u.pathname === "/wallets", { timeout: 30_000 }); // vuelve a donde iba
});

test("E2E-21 · otra web abierta en el navegador no puede usar la API", async ({ page, context }) => {
  // con sesión abierta en el navegador
  await page.goto("/login");
  await page.locator("#username").fill(USER);
  await page.locator("#password").fill(PW);
  await page.keyboard.press("Enter");
  await page.waitForURL((u) => u.pathname === "/", { timeout: 30_000 });
  // Página de otro origen (127.0.0.1:4399) que intenta cerrar la sesión y leer wallets
  const evil = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><script>
      window.results = {};
      fetch("http://127.0.0.1:4318/api/auth/logout", { method: "POST", credentials: "include" }).then(r => window.results.logout = r.status, e => window.results.logout = "error");
      fetch("http://127.0.0.1:4317/api/wallets", { credentials: "include" }).then(r => window.results.wallets = r.status, e => window.results.wallets = "error");
    </script>`);
  });
  await new Promise<void>((r) => evil.listen(4399, "127.0.0.1", r));
  try {
    await page.goto("http://127.0.0.1:4399/");
    await expect.poll(() => page.evaluate(() => (window as unknown as { results: Record<string, unknown> }).results)).toMatchObject({ logout: expect.anything(), wallets: expect.anything() });
    const res = await page.evaluate(() => (window as unknown as { results: Record<string, unknown> }).results);
    // la petición «simple» sí llega al servidor, pero se rechaza (Origin ajeno) o el navegador no deja leerla
    expect(res.logout === 403 || res.logout === "error").toBe(true);
    expect(res.wallets === 401 || res.wallets === 403 || res.wallets === "error").toBe(true);
  } finally {
    evil.close();
  }
  // la sesión del navegador sigue viva
  const me = await context.request.get("http://127.0.0.1:4317/api/auth/me");
  expect(me.status()).toBe(200);
  // sin sesión, con Host ajeno o con Origin ajeno
  const a = await api();
  const anon = await (await import("@playwright/test")).request.newContext({ baseURL: "http://127.0.0.1:4318" });
  expect((await anon.get("/api/wallets")).status()).toBe(401);
  expect((await anon.get("/api/wallets", { headers: { host: "evil.example:4318" } })).status()).toBe(403);
  expect((await a.post("/api/auth/logout", { headers: { origin: "http://evil.example" } })).status()).toBe(403);
  expect((await json(a, "GET", "/auth/me")).user.username).toBe(USER);
});
