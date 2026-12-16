// E2E-06 IPFS fallido bloquea el lanzamiento · E2E-08 borrador y reanudación tras reiniciar la app ·
// E2E-09 lanzamiento programado tras un reinicio (y cancelar otro) · E2E-25 «Lanzar» abre el Live en el mismo clic
// (sin esperar al servidor), una comprobación que falla devuelve a Revisar y la venta programada de la dev se ejecuta
import { expect, test, type Page } from "@playwright/test";
import { restartApi } from "./harness";
import { json, makeWallets, PNG, shared, loginApi, loginUi } from "./helpers";

test.describe.configure({ mode: "serial" });

const PNG_FILE = { name: "logo.png", mimeType: "image/png", buffer: Buffer.from(PNG, "base64") };

async function step(page: Page, name: string) {
  await page.getByRole("navigation", { name: "Pasos del lanzamiento" }).getByRole("button", { name: new RegExp(name) }).click();
}

test.beforeAll(async () => {
  const a = await loginApi();
  const [dev] = await makeWallets(a, "DevL", 1, { role: "dev" });
  await json(a, "POST", "/dev/airdrop", { walletIds: [dev.id], sol: 5 });
  await json(a, "POST", "/launches/alt", { payerWalletId: dev.id });
  shared.set({ devL: dev });
});

test("REQ-LAUNCH-005 · con permiso, Token detecta el CA y enseña el token, pero solo «Clonar» copia los metadatos", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "http://127.0.0.1:4317" });
  await page.setViewportSize({ width: 1920, height: 1080 });
  const a = await loginApi();
  const imageCid = (await json(a, "POST", "/launches/media", { fileB64: PNG, contentType: "image/png" })).cid;
  // El clonador puede leer el prevuelo propio sin publicar el token.
  const { mint } = await json(a, "POST", "/launches/preflight", {
    draftId: `e2e-clone-${Date.now()}`, name: "Aurora", symbol: "AURA", imageCid,
    description: "Metadatos de prueba para el lanzamiento en Solana.", links: { x: "", telegram: "", web: "https://aurora.example" },
    devWalletId: shared.get().devL.id, devBuyLamports: "50000000", mode: "manual", holders: [], slippagePct: 15, mayhem: false, feeMode: "creator",
  });
  const requests: unknown[] = [];
  page.on("request", (req) => {
    if (req.url().endsWith("/api/launches/clone")) requests.push(req.postDataJSON());
  });
  shared.set({ cloneMint: mint });
  await loginUi(page);
  await page.evaluate((ca) => navigator.clipboard.writeText(`  ${ca}\n`), mint);
  await page.goto("/launch/new?new=1");
  const field = page.locator("#clone-mint");
  // detectar sí: el CA entra en el campo y debajo sale el token (nombre y ticker), aunque el borrador esté vacío
  await expect(field).toHaveValue(mint);
  await expect(page.getByText("$AURA", { exact: true })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  // aplicar no: los metadatos siguen vacíos y no se ha pedido la clonación
  await expect(page.locator("#name")).toHaveValue("");
  await expect(page.locator("#symbol")).toHaveValue("");
  expect(requests).toEqual([]);
  await page.screenshot({ path: info.outputPath("token-1920.png") });
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight)).toBe(720);
  await page.screenshot({ path: info.outputPath("token-1280.png") });
  await page.getByRole("button", { name: "Clonar", exact: true }).click();
  await expect(page.getByText(/Metadatos de \$AURA copiados/)).toBeVisible();
  await expect(page.locator("#name")).toHaveValue("Aurora");
  await expect(page.locator("#symbol")).toHaveValue("AURA");
  await expect(page.getByText("Guardado", { exact: true })).toBeVisible();
  expect(requests).toEqual([{ mint }]);
});

test("REQ-LAUNCH-005 · con datos, el CA detectado no toca el borrador, un token sin metadatos avisa y «Clonar» pide confirmación", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "http://127.0.0.1:4317" });
  await loginUi(page);
  const { cloneMint: mint } = shared.get();
  const copyAndFocus = (ca: string) => page.evaluate(async (text) => {
    await navigator.clipboard.writeText(text);
    window.dispatchEvent(new Event("focus"));
  }, ca);
  let requests = 0;
  page.on("request", (req) => {
    if (req.url().endsWith("/api/launches/clone")) requests++;
  });
  await copyAndFocus("A".repeat(88));
  await page.goto("/launch/new?new=1&step=1");
  const name = page.locator("#name");
  const field = page.locator("#clone-mint");
  await name.fill("Mi borrador");
  // una dirección válida sin metadatos: se detecta y la vista previa dice que no hay token
  await copyAndFocus("11111111111111111111111111111111");
  await expect(field).toHaveValue("11111111111111111111111111111111");
  await expect(page.getByText("No se encontró ese token")).toBeVisible();
  // si el operador borra el campo, el mismo CA no vuelve a entrar al recuperar el foco
  await field.fill("");
  await copyAndFocus("11111111111111111111111111111111");
  await expect(field).toHaveValue("");
  await step(page, "Modo");
  await copyAndFocus(mint);
  await step(page, "Token");
  await expect(field).toHaveValue(mint);
  await expect(page.getByText("$AURA", { exact: true })).toBeVisible();
  await expect(name).toHaveValue("Mi borrador");
  expect(requests).toBe(0);
  // con datos, «Clonar» pide confirmación antes de sustituirlos
  page.once("dialog", (d) => void d.dismiss());
  await page.getByRole("button", { name: "Clonar", exact: true }).click();
  await expect(name).toHaveValue("Mi borrador");
  expect(requests).toBe(0);
  page.once("dialog", (d) => void d.accept());
  await page.getByRole("button", { name: "Clonar", exact: true }).click();
  await expect(name).toHaveValue("Aurora");
  expect(requests).toBe(1);
  await page.evaluate(() => navigator.clipboard.writeText(""));
});

test("REQ-LAUNCH-005 · solo pide permiso una vez por pestaña y solo lee en Token", async ({ page }) => {
  await loginUi(page);
  await page.addInitScript(() => {
    let reads = 0;
    Object.defineProperty(navigator, "permissions", { value: { query: async () => ({ state: "prompt" }) } });
    Object.defineProperty(navigator, "clipboard", { value: { readText: async () => {
      document.documentElement.dataset.reads = String(++reads);
      return "A".repeat(88);
    } } });
  });
  await page.goto("/launch/new?new=1&step=2");
  await expect(page.getByRole("navigation", { name: "Pasos del lanzamiento" })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("html")).not.toHaveAttribute("data-reads");
  await step(page, "Token");
  await expect(page.locator("html")).toHaveAttribute("data-reads", "1");
  await expect(page.locator("#clone-mint")).toHaveValue("");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await step(page, "Modo");
  await step(page, "Token");
  await expect(page.locator("#clone-mint")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-reads", "1");
  await page.reload();
  await step(page, "Token");
  await expect(page.locator("#clone-mint")).toBeVisible();
  await expect(page.locator("html")).not.toHaveAttribute("data-reads");
});

test("REQ-LAUNCH-005 · sin permiso, API o CA válido el campo queda vacío y enfocado", async ({ page, context }) => {
  await context.grantPermissions([], { origin: "http://127.0.0.1:4317" });
  let requests = 0;
  page.on("request", (req) => {
    if (req.url().endsWith("/api/launches/clone")) requests++;
  });
  await loginUi(page);
  await page.addInitScript(() => {
    let reads = 0;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: async () => {
      document.documentElement.dataset.reads = String(++reads);
      if (reads === 1) throw new DOMException("Denegado", "NotAllowedError");
      return "A".repeat(88);
    } } });
  });
  await page.goto("/launch/new?new=1");
  await expect(page.locator("#clone-mint")).toBeVisible();
  expect(await page.evaluate(async () => (await navigator.permissions.query({ name: "clipboard-read" as PermissionName })).state)).toBe("denied");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("html")).not.toHaveAttribute("data-reads");
  const field = page.locator("#clone-mint");
  const paste = page.getByRole("button", { name: "Pegar", exact: true });
  await paste.click();
  await expect(page.locator("html")).toHaveAttribute("data-reads", "1");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("");
  await paste.click();
  await expect(page.locator("html")).toHaveAttribute("data-reads", "2");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("");
  await field.evaluate((input) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "A".repeat(87));
    const event = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
    if (input.dispatchEvent(event)) throw new Error("El pegado nativo no se interceptó");
  });
  await expect(field).toHaveValue("");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await paste.click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("");
  await expect(field).toHaveAttribute("aria-invalid", "false");
  expect(requests).toBe(0);
});

test("Repartir · valida el total y muestra wallet e id verificado al revisar", async ({ page }) => {
  await loginUi(page, "/launch/new?new=1");
  await page.route("**/api/fee-shares/github/octocat", (r) => r.fulfill({ json: { login: "octocat", id: "583231" } }));
  await page.getByRole("radio", { name: /Repartir/ }).click();
  const editor = page.getByRole("dialog", { name: "Repartir comisiones" });
  await editor.getByLabel("Dirección 1").fill(shared.get().devL.address);
  await editor.getByLabel("Porcentaje 1").fill("62,5");
  const save = editor.getByRole("button", { name: "Guardar reparto" });
  await expect(save).toBeDisabled();
  await editor.getByText("Añadir destinatario").click();
  await editor.getByLabel("Destino 2").selectOption("github");
  await editor.getByLabel("GitHub 2").fill("octocat");
  await expect(save).toBeDisabled();
  await editor.getByText("Comprobar", { exact: true }).click();
  await expect(editor.getByText("Total 100 %")).toBeVisible();
  await save.click();
  await step(page, "Revisar y lanzar");
  const list = page.getByRole("list", { name: "Destinatarios del reparto" });
  await expect(list).toContainText(shared.get().devL.address);
  await expect(list).toContainText("@octocat · ID 583231");
  await expect(list).toContainText("37.5 %");
});

test("E2E-06 · si la subida a IPFS falla, «Lanzar» está deshabilitado con el motivo; volver a subir lo habilita", async ({ page }) => {
  await loginUi(page, "/launch/new?new=1");
  await step(page, "Token");
  await page.locator("#name").fill("Ipfs Roto");
  await page.locator("#symbol").fill("IPFS");
  // fallo forzado de la subida (la API local responde 502 como si Pinata hubiera caído)
  await page.route("**/api/launches/media", (r) => r.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ code: "IPFS_UNAVAILABLE", message: "Pinata no responde (fallo simulado)" }) }));
  await page.locator('input[type="file"]').setInputFiles(PNG_FILE);
  await expect(page.getByText(/fallo simulado/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Volver a subir/ })).toBeVisible();
  // en «Revisar y lanzar» la lista da el motivo y el botón está deshabilitado
  await step(page, "Revisar y lanzar");
  await expect(page.getByText("La subida falló. Vuelve a subir.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Lanzar", exact: true })).toBeDisabled();
  await page.unroute("**/api/launches/media");
  await step(page, "Token");
  await page.getByRole("button", { name: /Volver a subir/ }).click();
  await expect(page.getByText(/Subida/).first()).toBeVisible();
  await step(page, "Revisar y lanzar");
  await expect(page.getByText("La subida falló. Vuelve a subir.")).toBeHidden();
});

test("E2E-08 · rellenar a medias, cerrar con Esc, reiniciar la app y reanudar desde Borradores sin perder nada", async ({ page }) => {
  await loginUi(page, "/launch/new?new=1");
  await step(page, "Token");
  await page.locator("#name").fill("Medio Hecho");
  await page.locator("#symbol").fill("HALF");
  await page.locator("#description").fill("Borrador que sobrevive a un reinicio");
  await page.locator("#x").fill("https://x.com/medio_hecho");
  await expect(page.getByText("Guardado", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.waitForURL(/\/launches\/drafts/);
  await expect(page.getByText("Medio Hecho")).toBeVisible();

  await restartApi(); // reiniciar el servidor: la sesión sigue valiendo
  await loginUi(page, "/launches/drafts");
  const card = page.getByRole("listitem").filter({ hasText: "Medio Hecho" });
  await card.getByRole("button", { name: "Continuar" }).click();
  await page.waitForURL(/\/launch\/new\?draft=/);
  await step(page, "Token");
  await expect(page.locator("#name")).toHaveValue("Medio Hecho");
  await expect(page.locator("#symbol")).toHaveValue("HALF");
  await expect(page.locator("#description")).toHaveValue("Borrador que sobrevive a un reinicio");
  await expect(page.locator("#x")).toHaveValue("https://x.com/medio_hecho");
});

test("E2E-09 · programado a su hora: se reinicia el servidor y se lanza solo; otro se cancela", async ({ page }) => {
  test.setTimeout(420_000);
  const dev = shared.get().devL;
  await loginUi(page, "/launch/new?new=1");
  await page.getByRole("radio", { name: /Holder Rewards/ }).click();
  await expect(page.getByRole("radio", { name: /Holder Rewards/ })).toBeChecked();
  await expect(page.locator("#feeAck")).toHaveCount(0);
  await step(page, "Token");
  await page.locator("#name").fill("Reloj Programado");
  await page.locator("#symbol").fill("CLOCK");
  await page.locator('input[type="file"]').setInputFiles(PNG_FILE);
  await expect(page.getByText(/Subida/).first()).toBeVisible();
  await step(page, "Modo");
  await page.getByRole("radio", { name: /Manual/ }).click();
  await step(page, "Wallets");
  await page.getByRole("radiogroup", { name: `Papel de ${dev.label}` }).getByRole("radio", { name: "Dev", exact: true }).click();
  await page.locator("#devBuy").fill("0,05"); // los montos se ponen en el mismo paso Wallets
  await step(page, "Revisar y lanzar");
  await expect(page.getByText("Listo para lanzar")).toBeVisible();
  await page.getByRole("button", { name: "Programar para más tarde" }).click();
  // la hora del campo es de minutos: el siguiente minuto con al menos 40 s de margen
  const at = new Date(Math.ceil((Date.now() + 40_000) / 60_000) * 60_000);
  const p = (n: number) => String(n).padStart(2, "0");
  await page.locator("#launch-at").fill(`${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}T${p(at.getHours())}:${p(at.getMinutes())}`);
  await page.getByRole("button", { name: "Programar", exact: true }).click();
  await expect(page.getByText("Programado", { exact: true })).toBeVisible({ timeout: 90_000 });

  // un segundo programado, por la API, que se cancela desde Lanzamientos > asistente
  const a = await loginApi();
  const imageCid = (await json(a, "POST", "/launches/media", { fileB64: PNG, contentType: "image/png" })).cid;
  const other = `e2e-cancel-${Date.now()}`;
  await json(a, "PUT", `/drafts/${other}`, { draftId: other, name: "Cancelado", symbol: "NOPE" });
  await json(a, "POST", "/launches/preflight", { draftId: other, name: "Cancelado", symbol: "NOPE", description: "", imageCid, links: { x: "", telegram: "", web: "" }, devWalletId: dev.id, devBuyLamports: "50000000", mode: "manual", holders: [], slippagePct: 15, mayhem: false, feeMode: "creator" });
  await json(a, "POST", `/launches/${other}/schedule`, { at: Date.now() + 10 * 60_000 });

  await restartApi(); // reinicio antes de la hora
  await loginUi(page, "/launches");
  await expect(page.getByRole("listitem").filter({ hasText: "$CLOCK" }).getByText("Programado", { exact: true })).toBeVisible();
  // cancelar el otro desde su borrador en el asistente
  await page.goto(`/launch/new?draft=${other}`);
  await step(page, "Revisar y lanzar");
  await page.getByRole("button", { name: "Cancelar la programación" }).click();
  await expect(page.getByRole("button", { name: "Programar para más tarde" })).toBeVisible();
  // a su hora se lanza solo (sin tocar nada)
  await page.goto("/launches");
  await expect(page.getByRole("listitem").filter({ hasText: "$CLOCK" }).getByText("Lanzado", { exact: true })).toBeVisible({ timeout: Math.max(60_000, at.getTime() - Date.now() + 120_000) });
  await expect(page.getByRole("listitem").filter({ hasText: "$NOPE" })).toHaveCount(0);
  const drafts = (await json(await loginApi(), "GET", "/drafts")).items.map((d: { id: string }) => d.id);
  expect(drafts).toContain(other);
});

test("E2E-25 · «Lanzar» abre el Live del token sin esperar al servidor; si la comprobación encuentra algo no se envía nada y se vuelve a Revisar; la venta programada de la dev sale sola", async ({ page }) => {
  test.setTimeout(300_000);
  const dev = shared.get().devL;
  const a = await loginApi();
  const cid = (await json(a, "POST", "/launches/media", { fileB64: PNG, contentType: "image/png" })).cid;
  const id = `e2e-jump-${Date.now()}`;
  // un borrador completo (Manual: solo la dev, que además vende sola el 50 % a los 3 s)
  await json(a, "PUT", `/drafts/${id}`, {
    draftId: id,
    name: "Salto Al Live",
    symbol: "JUMP",
    description: "",
    image: { name: "logo.png", size: 70, type: "image/png", url: `data:image/png;base64,${PNG}` },
    upload: { status: "done", progress: 100, cid },
    links: { x: "", telegram: "", web: "" },
    mode: "classic",
    feeMode: "creator",
    devWalletId: dev.id,
    devBuy: "0,1",
    launchMode: "manual",
    amountMode: "fixed",
    fixedAmount: "0,1",
    rangeMin: "0,1",
    rangeMax: "0,2",
    slippage: "25",
    plan: [],
    bundle: [],
    delaysMs: {},
    amounts: {},
    sells: {},
    devSell: { on: true, by: "time", ms: "3000", mcK: "50", pct: "50" },
    feeAck: false, // borrador antiguo, incluso con la casilla pendiente
    review: ["feeAck"],
    guardEnabled: false,
    guardSol: "1",
    guardSec: "30",
    guardWhitelist: "",
  });
  await loginUi(page, `/launch/new?draft=${id}&step=5`);
  // abre directamente en «Revisar» (?step=5), con la venta de la dev a la vista
  await expect(page.getByRole("heading", { name: "Salto Al Live" })).toBeVisible();
  await expect(page.getByText(/vende el 50 % en T\+3 s/).first()).toBeVisible();
  const launch = page.getByRole("button", { name: "Lanzar", exact: true });
  await expect(launch).toBeEnabled({ timeout: 30_000 });
  const { mint } = await json<{ mint: string }>(a, "POST", `/launches/${id}/reserve`);

  // 1) La comprobación encuentra algo (respuesta del servidor simulada): se está ya en el Live, que dice qué falló
  await page.route("**/api/launches/launch", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id, status: "PREPARED", pausedFrom: null, mint, createSignature: null, error: null, name: "Salto Al Live", symbol: "JUMP", mode: "manual", preflight: { ok: false, at: Date.now(), checks: [{ label: "Crear token + dev buy (una sola transacción)", kind: "simulated", ok: false, reason: "Fallo simulado de la comprobación" }] }, buys: [], sells: [], schedule: null }) }),
  );
  await launch.click();
  await page.waitForURL(new RegExp(`/t/${mint}\\?launch=`), { timeout: 60_000 });
  await expect(page.getByRole("heading", { name: "$JUMP no se lanzó" })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Fallo simulado de la comprobación")).toBeVisible();
  // no se preparó ni se envió nada
  expect((await a.fetch(`/api/launches/${id}`)).status()).toBe(404);
  await page.getByRole("link", { name: "Volver a Revisar" }).click();
  await page.waitForURL(/\/launch\/new\?draft=.*step=5/);
  // el borrador sigue intacto y se puede volver a lanzar
  await expect(page.getByRole("heading", { name: "Salto Al Live" })).toBeVisible();
  await expect(page.getByText(/vende el 50 % en T\+3 s/).first()).toBeVisible();
  await page.unroute("**/api/launches/launch");

  // 2) De verdad, con la petición retenida: la pantalla cambia igual, sin ninguna respuesta del servidor
  let release: () => void = () => {};
  const gate = new Promise<void>((ok) => (release = ok));
  let sent = 0;
  await page.route("**/api/launches/launch", async (r) => {
    sent++;
    await gate;
    await r.continue();
  });
  await expect(launch).toBeEnabled({ timeout: 30_000 });
  await launch.dblclick(); // un doble clic no lanza dos veces
  await page.waitForURL(new RegExp(`/t/${mint}\\?launch=`), { timeout: 60_000 });
  await expect(page.getByRole("heading", { name: /Lanzando \$JUMP/ })).toBeVisible({ timeout: 60_000 });
  expect((await a.fetch(`/api/launches/${id}`)).status()).toBe(404); // el servidor aún no ha recibido nada
  expect(sent).toBe(1);
  release();
  // en cuanto el token existe, el Live queda operable sin recargar
  await expect(page.getByRole("complementary", { name: "Operar" })).toBeVisible({ timeout: 120_000 });
  await expect(page.locator(".qcell-buy").first()).toBeEnabled();
  expect(page.url()).toContain(`/t/${mint}?launch=`);
  // la venta programada de la dev sale sola a su hora
  await expect(page.getByRole("region", { name: "Lanzamiento en curso" })).toContainText("vendió", { timeout: 90_000 });
  const v = await json(a, "GET", `/launches/${id}`);
  expect(v).toMatchObject({ status: "DONE", mint });
  expect(v.sells).toHaveLength(1);
  expect(v.sells[0]).toMatchObject({ role: "dev", status: "OK", pct: 50 });
  // volver atrás al asistente no permite lanzar otra vez: enseña el lanzamiento hecho
  await page.goto(`/launch/new?draft=${id}&step=5`);
  await expect(page.getByRole("link", { name: /Abrir en Live/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Lanzar", exact: true })).toHaveCount(0);
});
