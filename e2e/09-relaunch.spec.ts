// Relanzar: la ventana `/relaunch` copia un token a un borrador nuevo (enlaces incluidos), aplica un perfil, obliga a
// revisar y lanza abriendo el Live en otra pestaña; y los scripts de la extensión encuentran el CA correcto en las filas
// de GMGN y Axiom (páginas de prueba con los atributos reales; las webs no se visitan).
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { json, loginApi, loginUi, makeWallets, PNG, shared } from "./helpers";

test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 480, height: 860 } });

const MINT = "EuXPtvZUygTLPRe8yhooqh7pCM8r9zxVmx3oiKg4pump";
const OTHER = "BxhRFAin3NykXQ8PmWsktSnLqBYo4TUKosg7byLspump";
const PAIR = "595qbnYgrnwHDSrCN9FbX2u8LQD8BKEaAgeEQfnTUUx8";

test.beforeAll(async () => {
  const a = await loginApi();
  const [dev] = await makeWallets(a, "RelDev", 1, { role: "dev" });
  const buyers = await makeWallets(a, "RelBuy", 3);
  await json(a, "POST", "/dev/airdrop", { walletIds: [dev.id, ...buyers.map((w) => w.id)], sol: 5 });
  await json(a, "POST", "/launches/alt", { payerWalletId: dev.id });
  const imageCid = (await json(a, "POST", "/launches/media", { fileB64: PNG, contentType: "image/png" })).cid;
  const { mint } = await json(a, "POST", "/launches/preflight", {
    draftId: `e2e-relaunch-${Date.now()}`, name: "Boreal", symbol: "BORE", imageCid, description: "El token original.", links: { x: "", telegram: "", web: "https://boreal.example" },
    devWalletId: dev.id, devBuyLamports: "50000000", mode: "manual", holders: [], slippagePct: 15, mayhem: false, feeMode: "creator",
  });
  const preset = `e2e-relaunch-${Date.now()}`;
  await json(a, "PUT", `/presets/${preset}`, { kind: "launch", name: "Relanzo rápido", data: { mode: "classic", feeMode: "creator", feeShares: [], devWalletId: dev.id, devBuy: "0,2", launchMode: "quick", amountMode: "fixed", fixedAmount: "0,1", slippage: "50", plan: [buyers[0].id, buyers[1].id], bundle: [], delaysMs: {}, amounts: {}, sells: {}, guardEnabled: false } });
  shared.set({ rel: { mint, preset, dev, buyers } });
});

async function open(page: Page) {
  const { mint } = shared.get().rel;
  await loginUi(page, `/relaunch?mint=${mint}`);
  await expect(page.locator("#name")).toHaveValue("Boreal");
  // la ventana no tiene barra de estado: ella misma pide el estado de la red (propinas de Jito, RPC)
  await expect(page.getByText("PRUEBAS", { exact: true })).toBeVisible();
}

test("copia el token con sus enlaces a un borrador nuevo, y recargar no lo vuelve a copiar", async ({ page }, info) => {
  let clones = 0;
  page.on("request", (r) => r.url().endsWith("/api/launches/clone") && clones++);
  await open(page);
  await expect(page.locator("#symbol")).toHaveValue("BORE");
  await expect(page.locator("#description")).toHaveValue("El token original.");
  await expect(page.locator("#web")).toHaveValue("https://boreal.example/");
  await expect(page.locator("#x")).toHaveValue("");
  await expect(page.getByText("Copiados del original: web.")).toBeVisible();
  await expect(page).toHaveURL(/&draft=/);
  const before = clones;
  await page.locator("#name").fill("Boreal Dos");
  // el autoguardado (500 ms) llega al servidor antes de recargar
  await page.waitForResponse((r) => r.url().includes("/api/drafts/") && r.request().method() === "PUT" && r.ok());
  await page.reload();
  await expect(page.locator("#name")).toHaveValue("Boreal Dos");
  expect(clones).toBe(before);
  // tras recargar se sigue sabiendo cuáles son del original, y se quitan de una vez
  await expect(page.getByText("Copiados del original: web.")).toBeVisible();
  await page.getByRole("button", { name: "Quitar enlaces" }).click();
  await expect(page.locator("#web")).toHaveValue("");
  await expect(page.getByText("Copiados del original")).toHaveCount(0);
  // sin desbordar a lo ancho en la ventana que abre la extensión
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: info.outputPath("relaunch-vacio.png"), fullPage: true });
});

test("un perfil rellena las wallets, se recuerda, y Revisar avisa si se llama igual que el original", async ({ page }, info) => {
  const { preset, buyers } = shared.get().rel;
  await open(page);
  await page.getByRole("button", { name: /Faltan? \d/ }).click();
  await expect(page.getByText("Elige la wallet dev.")).toBeVisible();
  await page.getByLabel("Perfil de lanzamiento", { exact: true }).last().selectOption(preset);
  await expect(page.locator("#devBuy")).toHaveValue("0,2");
  await expect(page.getByRole("group", { name: `Papel de ${buyers[0].label}` }).getByRole("button", { name: "Snipe" })).toHaveAttribute("aria-pressed", "true");
  // tocar una fila no cambia las demás
  await page.getByLabel(`Compra de ${buyers[0].label} en SOL`).fill("0,3");
  await expect(page.getByLabel(`Compra de ${buyers[1].label} en SOL`)).toHaveValue("0,1");
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(axe.violations.filter((v) => ["serious", "critical"].includes(v.impact ?? "")), JSON.stringify(axe.violations.map((v) => [v.id, v.nodes[0]?.html]))).toEqual([]);
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  await page.screenshot({ path: info.outputPath("relaunch-editar.png") });
  await page.getByRole("button", { name: "Revisar" }).click();
  await expect(page.getByText("Se llama igual que el token original.")).toBeVisible();
  await expect(page.getByText("Enlaces del original: web.")).toBeVisible();
  await expect(page.getByText("boreal.example", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("relaunch-revisar.png") });
  await page.getByRole("button", { name: "Editar" }).click();
  await page.locator("#name").fill("Austral");
  await page.getByRole("button", { name: "Revisar" }).click();
  await expect(page.getByRole("heading", { name: "Austral" })).toBeVisible();
  await expect(page.getByText("Se llama igual que el token original.")).toHaveCount(0);
  // otra ventana en el mismo navegador: el último perfil entra solo
  await page.goto(`/relaunch?mint=${shared.get().rel.mint}`);
  await expect(page.locator("#devBuy")).toHaveValue("0,2");
});

test("mientras se copia el token ya se elige perfil; si falla, se reintenta sin perderlo y sin copiar de más", async ({ page }) => {
  await loginUi(page, "/relaunch");
  let clones = 0;
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/api/launches/clone", async (r) => {
    clones++;
    if (clones > 1) return r.continue();
    await held;
    await r.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ code: "ERROR", message: "Fallo al copiar." }) });
  });
  await page.goto(`/relaunch?mint=${shared.get().rel.mint}`);
  await page.getByLabel("Perfil de lanzamiento", { exact: true }).last().selectOption(shared.get().rel.preset);
  await page.locator("#devBuy").fill("0,25");
  await expect(page.getByRole("button", { name: "Copiando el token…" })).toBeDisabled();
  const before = (await page.getByRole("region", { name: "Token", exact: true }).boundingBox())!.height;
  release();
  await expect(page.getByText("Fallo al copiar.")).toBeVisible();
  await page.getByRole("button", { name: "Reintentar" }).click();
  await expect(page.locator("#name")).toHaveValue("Boreal");
  await expect(page.locator("#devBuy")).toHaveValue("0,25");
  await expect(page).toHaveURL(/&draft=/);
  expect(clones).toBe(2);
  // el hueco mide lo mismo que los campos: al llegar los datos, lo de debajo no se mueve
  await expect.poll(async () => Math.abs((await page.getByRole("region", { name: "Token", exact: true }).boundingBox())!.height - before)).toBeLessThanOrEqual(2);
});

test("«Abrir en el asistente» sigue con el mismo borrador y esta ventana deja de editarlo", async ({ page, context }) => {
  await open(page);
  await page.locator("#name").fill("Boreal Tres");
  // que el navegador se niegue a cerrarla es el caso que importa
  await page.evaluate(() => void (window.close = () => {}));
  const tab = context.waitForEvent("page");
  await page.getByRole("button", { name: "Abrir en el asistente" }).click();
  const wizard = await tab;
  await expect(wizard.locator("#name")).toHaveValue("Boreal Tres");
  await expect(page.getByText("Sigue en el asistente")).toBeVisible();
  await expect(page.locator("#name")).toHaveCount(0);
});

test("si la petición falla, lo dicen el Live y la ventana, y no se lanza nada", async ({ page, context }) => {
  await open(page);
  await page.getByLabel("Perfil de lanzamiento", { exact: true }).last().selectOption(shared.get().rel.preset);
  await page.route("**/api/launches/launch", async (r) => {
    await new Promise((res) => setTimeout(res, 3000));
    await r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ code: "X", message: "Fallo de prueba." }) });
  });
  await page.getByRole("button", { name: "Revisar" }).click();
  const tab = context.waitForEvent("page");
  await page.getByRole("button", { name: "Lanzar $BORE" }).click();
  const live = await tab;
  await expect(live.getByRole("heading", { name: "$BORE no se lanzó" })).toBeVisible({ timeout: 60_000 });
  await expect(live.getByText("Fallo de prueba.")).toBeVisible();
  await expect(page.getByText("Fallo de prueba.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Lanzar $BORE" })).toBeEnabled();
});

test("Lanzar abre el Live en otra pestaña y el token queda operable", async ({ page, context }) => {
  const a = await loginApi();
  await open(page);
  await page.getByLabel("Perfil de lanzamiento", { exact: true }).last().selectOption(shared.get().rel.preset);
  await page.locator("#name").fill("Austral");
  await page.locator("#symbol").fill("AUST");
  // la dirección lleva el borrador en cuanto se guarda, sin frenar la ventana
  await expect(page).toHaveURL(/&draft=/);
  const draft = new URL(page.url()).searchParams.get("draft")!;
  await page.getByRole("button", { name: "Revisar" }).click();
  const tab = context.waitForEvent("page");
  await page.getByRole("button", { name: "Lanzar $AUST" }).click();
  const live = await tab;
  await live.setViewportSize({ width: 1280, height: 720 });
  await live.waitForURL(new RegExp(`/t/.+\\?launch=${draft}`));
  await expect(live.getByRole("region", { name: "Resumen del token" })).toBeVisible({ timeout: 90_000 });
  await expect.poll(async () => (await json(a, "GET", `/launches/${draft}`)).status, { timeout: 120_000 }).toBe("DONE");
  const v = await json(a, "GET", `/launches/${draft}`);
  expect(v.symbol).toBe("AUST");
  expect(v.buys.filter((b: { status: string }) => b.status === "OK")).toHaveLength(2);
  // la ventana se cierra sola; si el navegador no deja, dice que ya está en marcha
  if (!page.isClosed()) await expect(page.getByText("$AUST está en marcha")).toBeVisible();
});

// ── Extensión ──────────────────────────────────────────────
const EXT = join(process.cwd(), "extension");
/** Los scripts de contenido tal cual, con un `chrome` de prueba que apunta lo que piden. */
async function withExtension(page: Page, url: string, body: string) {
  await page.route("**/*", (r) => r.fulfill({ contentType: "text/html", body: `<!doctype html><meta charset="utf-8"><body style="margin:0">${body}</body>` }));
  await page.goto(url);
  await page.evaluate(() => {
    const w = window as unknown as { sent: unknown[]; chrome: unknown };
    w.sent = [];
    w.chrome = { runtime: { sendMessage: async (m: unknown) => void w.sent.push(m), onMessage: { addListener: () => {} } } };
  });
  for (const f of ["shared.js", "detect.js", "content.js"]) await page.addScriptTag({ content: readFileSync(join(EXT, f), "utf8") });
}
const sent = (page: Page) => page.evaluate(() => (window as unknown as { sent: { type: string; mint: string }[] }).sent);
const gmgnRow = (mint: string, chain = "sol") => `<div class="row" data-trenches-token-address="${mint}" data-trenches-token-chain="${chain}" onclick="document.title='navegó'" style="position:relative;height:144px;overflow:hidden"><a href="https://pump.fun/coin/${mint}">p</a><div style="position:absolute;right:8px;bottom:12px"><button style="width:80px;height:32px">Buy</button></div></div>`;

test("extensión · GMGN: un botón por token de Solana, junto a los suyos, con el CA de la fila en ese momento", async ({ page }) => {
  await withExtension(page, "https://gmgn.ai/trenches?chain=sol", gmgnRow(MINT) + gmgnRow("0x1111111111111111111111111111111111111111", "bsc"));
  const button = page.locator("nox-relaunch");
  await expect(button).toHaveCount(1);
  const [mine, buy] = [await button.boundingBox(), await page.getByRole("button", { name: "Buy" }).first().boundingBox()];
  expect(mine!.x + mine!.width).toBeLessThanOrEqual(buy!.x);
  await button.click();
  // la lista reutiliza la fila para otro token
  await page.evaluate((m) => document.querySelector(".row")!.setAttribute("data-trenches-token-address", m), OTHER);
  await button.click();
  expect(await sent(page)).toEqual([{ type: "relaunch", mint: MINT }, { type: "relaunch", mint: OTHER }]);
  // el clic no llega a la fila, y la página no puede pulsarlo por su cuenta
  expect(await page.title()).toBe("");
  await page.evaluate(() => (document.querySelector("nox-relaunch") as HTMLElement).click());
  expect(await sent(page)).toHaveLength(2);
});

test("extensión · Axiom: usa el CA de Pump.fun o de la búsqueda en X, nunca la dirección del par", async ({ page }) => {
  const row = (links: string) => `<div style="height:116px">${links}</div>`;
  await withExtension(
    page,
    "https://axiom.trade/pulse?chain=sol",
    `<div>${row(`<a href="/meme/${PAIR}">t</a><a href="https://pump.fun/coin/${MINT}">p</a>`)}${row(`<a href="/meme/${PAIR}">t</a><a href="https://x.com/search?q=${OTHER}&f=live">x</a>`)}${row(`<a href="/meme/${PAIR}">solo el par</a>`)}</div>`,
  );
  const buttons = page.locator("nox-relaunch");
  await expect(buttons).toHaveCount(2);
  await buttons.nth(0).click();
  await buttons.nth(1).click();
  expect((await sent(page)).map((m) => m.mint)).toEqual([MINT, OTHER]);
});

test("FastLaunch descarga la extensión completa de este despliegue, solo con sesión, y abre la ventana sin instalarla", async ({ page, context }, info) => {
  expect((await page.request.get("/fastlaunch/extension.zip", { maxRedirects: 0 })).status()).toBe(307);
  await page.setViewportSize({ width: 1280, height: 720 });
  await loginUi(page, "/");
  await page.getByRole("complementary", { name: "Navegación principal" }).getByRole("link", { name: "FastLaunch" }).click();
  await expect(page.getByRole("heading", { name: "FastLaunch", level: 1 })).toBeVisible();
  const version = JSON.parse(readFileSync(join(EXT, "manifest.json"), "utf8")).version;
  await expect(page.getByText(`Versión ${version}`)).toBeVisible();
  await page.screenshot({ path: info.outputPath("fastlaunch-1280.png") });
  const wait = page.waitForEvent("download");
  await page.getByRole("link", { name: "Descargar extensión" }).click();
  const file = await wait;
  expect(file.suggestedFilename()).toBe("nox-extension.zip");
  const zip = readFileSync(await file.path());
  const got: Record<string, Buffer> = {};
  for (let at = 0; zip.readUInt32LE(at) === 0x04034b50; ) {
    const size = zip.readUInt32LE(at + 18);
    const start = at + 30 + zip.readUInt16LE(at + 26);
    const name = zip.subarray(at + 30, start).toString("utf8");
    got[name] = inflateRawSync(zip.subarray(start, start + size));
    expect(crc32(got[name])).toBe(zip.readUInt32LE(at + 14));
    at = start + size;
  }
  const want = readdirSync(EXT, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name !== "README.md").map((f) => join(f.parentPath, f.name).slice(EXT.length + 1).replaceAll("\\", "/"));
  // sin carpeta dentro: la que crea «Extraer todo» en Windows ya es la que se carga en Chrome
  expect(Object.keys(got).sort()).toEqual(want.sort());
  for (const f of want) expect(got[f].equals(readFileSync(join(EXT, f)))).toBe(true);
  const pop = context.waitForEvent("page");
  await page.getByRole("button", { name: "Abrir ventana" }).click();
  await expect((await pop).getByLabel("Dirección del token (CA)")).toBeVisible();
});
