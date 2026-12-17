// E2E-11 Instant Trade con atajos, dev y «Nuke all» (órdenes reales contra Surfpool) · E2E-23 el Dashboard muestra el P&L de la API
import { expect, test } from "@playwright/test";
import { json, makeWallets, seedLaunch, shared, loginApi, loginUi } from "./helpers";

test.describe.configure({ mode: "serial" });

const tradeCount = async () => ((await json(await loginApi(), "GET", "/activity?kind=trade&limit=200")).items as { kind: string }[]).filter((x) => x.kind === "trade.buy").length;

test.beforeAll(async () => {
  test.setTimeout(300_000);
  const a = await loginApi();
  await json(a, "POST", "/folders", { name: "Instant E2E" });
  const folder = ((await json(a, "GET", "/folders")).folders as { id: string; name: string }[]).find((f) => f.name === "Instant E2E")!;
  const [dev] = await makeWallets(a, "DevLive", 1, { role: "dev" });
  const holders = await makeWallets(a, "Rápida", 2, { role: "trading", folderId: folder.id });
  await json(a, "POST", "/dev/airdrop", { walletIds: [dev.id], sol: 3 });
  await json(a, "POST", "/dev/airdrop", { walletIds: holders.map((h) => h.id), sol: 2 });
  const { mint } = await seedLaunch(a, { symbol: "LIVE", dev, holders, devBuySol: 0.3, holderSol: 0.1 });
  shared.set({ liveMint: mint, liveFolder: folder.id, liveHolders: holders.map((h) => h.id), liveDev: dev.id });
});

test("Live · layout Clásica por defecto, Pro con anchos persistentes, Focus y zoom sin recentrado", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await loginUi(page, `/t/${shared.get().liveMint}`);
  const ring = page.getByRole("img", { name: /Progreso hacia la graduación/ });
  await expect(ring).toBeVisible();
  expect(await ring.evaluate((svg) => svg.parentElement!.textContent)).toBe("");
  await expect.poll(() => ring.evaluate((svg) => {
    const rect = svg.getBoundingClientRect();
    return svg.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  })).toBe(true);

  // Por defecto: layout Clásica (sin feed lateral) y marco 1s (lanzamiento nuevo < 20 min)
  await expect(page.getByRole("radiogroup", { name: "Distribución del Live" }).getByRole("radio", { name: "Clásica", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("region", { name: "Trades en vivo" })).toHaveCount(0);
  await expect(page.getByRole("radio", { name: "1s", exact: true })).toHaveAttribute("aria-checked", "true");

  // Instant Trade minimizado no tapa el gráfico
  const chart = page.getByRole("region", { name: "Gráfico", exact: true });
  const instant = page.getByRole("region", { name: "Instant Trade" });
  await expect(instant).toBeVisible();
  const chartBox = (await chart.boundingBox())!;
  const instantBox = (await instant.boundingBox())!;
  const overlapsChart = !(instantBox.x + instantBox.width <= chartBox.x || instantBox.x >= chartBox.x + chartBox.width || instantBox.y + instantBox.height <= chartBox.y || instantBox.y >= chartBox.y + chartBox.height);
  expect(overlapsChart).toBe(false);

  // Selector MCap / Precio funciona y conserva unidades
  await page.getByRole("radiogroup", { name: "Unidad del gráfico" }).getByRole("radio", { name: "Precio", exact: true }).click();
  await expect(page.getByRole("img", { name: "Gráfico de velas del precio por token en vivo" })).toBeVisible();
  await page.getByRole("radiogroup", { name: "Unidad del gráfico" }).getByRole("radio", { name: "MCap", exact: true }).click();

  // Focus maximiza el gráfico y Escape restaura Clásica
  await page.getByRole("radiogroup", { name: "Distribución del Live" }).getByRole("radio", { name: "Focus", exact: true }).click();
  await expect(page.getByRole("button", { name: /Salir de Focus/ })).toBeVisible();
  await expect(page.getByRole("region", { name: "Actividad" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Actividad" })).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Distribución del Live" }).getByRole("radio", { name: "Clásica", exact: true })).toHaveAttribute("aria-checked", "true");

  // Cambiar a Pro muestra el feed lateral y ambos separadores con anchos persistentes por cuenta
  await page.getByRole("radiogroup", { name: "Distribución del Live" }).getByRole("radio", { name: "Pro", exact: true }).click();
  await expect(page.getByRole("region", { name: "Trades en vivo" })).toBeVisible();
  await page.getByRole("radio", { name: "Todo", exact: true }).click();
  const chartWidth = async () => (await chart.boundingBox())!.width;
  const before = await chartWidth();
  const trades = page.getByRole("separator", { name: "Redimensionar gráfico y trades" });
  const side = page.getByRole("separator", { name: "Redimensionar panel de operación" });
  const bar = (await trades.boundingBox())!;
  await page.mouse.move(bar.x + 4, bar.y + 25);
  await page.mouse.down();
  await page.mouse.move(bar.x + 44, bar.y + 25, { steps: 4 });
  await page.mouse.up();
  await expect.poll(chartWidth).toBe(before + 40);
  await side.press("ArrowRight");
  await expect.poll(chartWidth).toBe(before + 56);
  await page.reload();
  await expect(chart).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Distribución del Live" }).getByRole("radio", { name: "Pro", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect.poll(chartWidth).toBe(before + 56);
  await side.press("Home");
  await trades.press("Home");
  await page.getByRole("tab", { name: "Ticket", exact: true }).click();
  for (const panel of [page.getByRole("region", { name: "Trades en vivo" }), page.getByRole("tabpanel", { name: "Ticket" })]) {
    await expect(panel).toBeVisible();
    expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await side.dblclick();
  await trades.dblclick();
  await expect.poll(chartWidth).toBe(before);

  // El gráfico no se recentra solo tras hacer zoom o arrastrar, incluso mientras avanza el reloj o cambia de tamaño
  const canvas = page.getByRole("img", { name: "Gráfico de velas del market cap en vivo" });
  const box = (await canvas.boundingBox())!;
  await expect.poll(() => canvas.getAttribute("data-range")).not.toBeNull();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await page.mouse.wheel(0, -240);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.5, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByRole("button", { name: /Recentrar/ })).toBeVisible();
  const lockedRange = await canvas.getAttribute("data-range");
  await page.waitForTimeout(3_500);
  expect(await canvas.getAttribute("data-range")).toBe(lockedRange);
  await page.getByRole("button", { name: /Recentrar/ }).click();
  await expect(page.getByRole("button", { name: /Recentrar/ })).toBeHidden();

  // Restaurar Clásica para los tests posteriores
  await page.getByRole("radiogroup", { name: "Distribución del Live" }).getByRole("radio", { name: "Clásica", exact: true }).click();
});

test("Slippage · guarda 100 %, rechaza valores superiores y envía el valor de cada lado desde el Live", async ({ page }) => {
  const a = await loginApi();
  const { slippageBuyPct, slippageSellPct } = await json(a, "GET", "/settings");
  try {
    await loginUi(page, "/settings");
    const save = page.getByRole("region", { name: /Slippage y|Slippage,/ }).getByRole("button", { name: "Guardar" });
    await expect(page.locator("#slip-buy")).toHaveValue("50");
    await expect(page.locator("#slip-sell")).toHaveValue("50");
    await page.locator("#slip-buy").fill("75,5");
    await page.locator("#slip-sell").fill("100,1");
    await expect(save).toBeDisabled();
    await page.locator("#slip-sell").fill("100");
    await expect(page.getByText(/puedes vender sin mínimo/)).toBeVisible();
    await save.click();
    await expect(page.getByText("Trading guardado")).toBeVisible();
    expect((await json(a, "GET", "/chain/status")).slippage).toEqual({ buy: 75.5, sell: 100 });
    const sent: [string, number][] = [];
    await page.route("**/api/trade", (route) => {
      const body = route.request().postDataJSON();
      sent.push([body.side, body.slippagePct]);
      return route.fulfill({ status: 409, json: { message: "Orden interceptada en la prueba" } });
    });
    await page.goto("/t/" + shared.get().liveMint);
    await page.getByRole("tab", { name: "Ticket", exact: true }).click();
    await expect(page.locator("#ticket-slip")).toHaveValue("50");
    await page.getByRole("radio", { name: "Vender", exact: true }).click();
    await expect(page.locator("#ticket-slip")).toHaveValue("50");
    await page.getByRole("tab", { name: "Rápido", exact: true }).click();
    await page.getByRole("button", { name: /Comprar .* con cada wallet marcada/ }).first().click();
    await page.getByRole("button", { name: "Vender el 25 % con las wallets marcadas" }).click();
    const panel = page.getByRole("region", { name: "Instant Trade" });
    await panel.getByRole("button", { name: "Expandir panel" }).click();
    await panel.getByRole("button", { name: "Vender el 25 % de cada wallet" }).click();
    await expect.poll(() => sent).toEqual([["buy", 75.5], ["sell", 100], ["sell", 100]]);
  } finally {
    await json(a, "PUT", "/settings", { slippageBuyPct, slippageSellPct });
    await a.dispose();
  }
});

test("E2E-11 · Instant Trade: lista de wallets por clic (sin atajos de teclado) compra y actualiza el P&L", async ({ page }) => {
  const { liveMint, liveHolders } = shared.get();
  await loginUi(page, `/t/${liveMint}`);
  const panel = page.getByRole("region", { name: "Instant Trade" });
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await panel.getByRole("button", { name: "Expandir panel" }).click();
  // Sin atajos de teclado ni indicador «armado»/«seguro»
  await expect(panel.getByText("armado")).toHaveCount(0);
  await expect(panel.getByText("seguro")).toHaveCount(0);
  const walletList = panel.getByRole("list", { name: "Wallets del Instant Trade" });
  await expect(walletList).toBeVisible();
  // Desmarcar todas y seleccionar las dos wallets «Rápida» con clic (clic de nuevo deselecciona y vuelve a seleccionar)
  await panel.getByRole("button", { name: "Ninguna", exact: true }).click();
  const w1 = walletList.getByRole("button", { name: /Rápida 0?1/ });
  const w2 = walletList.getByRole("button", { name: /Rápida 0?2/ });
  await w1.click();
  await expect(w1).toHaveAttribute("aria-pressed", "true");
  await w1.click();
  await expect(w1).toHaveAttribute("aria-pressed", "false");
  await w1.click();
  await w2.click();
  await expect(w1).toHaveAttribute("aria-pressed", "true");
  await expect(w2).toHaveAttribute("aria-pressed", "true");

  const before = await tradeCount();
  const balances = async () => {
    const a = await loginApi();
    const pos = await json(a, "GET", `/live/${liveMint}/position`);
    return Object.fromEntries((pos.items as { walletId: string; tokens: string }[]).filter((i) => liveHolders.includes(i.walletId)).map((i) => [i.walletId, BigInt(i.tokens)]));
  };
  const b0 = await balances();

  // Espacio + Q ya no dispara ninguna compra
  await page.locator("main").click({ position: { x: 5, y: 5 } });
  await page.keyboard.down("Space");
  await page.keyboard.press("q");
  await page.keyboard.up("Space");
  await page.waitForTimeout(1_500);
  expect(await tradeCount()).toBe(before);

  // Clic en el botón de compra rápida de 0,05 SOL
  await panel.getByRole("button", { name: "Comprar 0,05 SOL en cada wallet" }).click();
  await expect.poll(tradeCount, { timeout: 90_000 }).toBe(before + 1);
  await expect.poll(async () => {
    const b1 = await balances();
    return liveHolders.every((id: string) => b1[id] > b0[id]);
  }, { timeout: 90_000 }).toBe(true);
  // el P&L de la selección refleja la nueva posición
  await expect(panel.getByText(/P&L/).first()).toContainText(/SOL/);
  // la orden fue del Instant Trade y por 0,05 SOL
  const last = ((await json(await loginApi(), "GET", "/activity?kind=trade&limit=5")).items as { kind: string; detail: string }[]).find((x) => x.kind === "trade.buy")!;
  expect(last.detail).toMatch(/Instant Trade|instant/i);
  expect(last.detail).toContain("0.05 SOL por wallet");
});

test("E2E-11b · Instant Trade: «25 %» de Dev solo vende la dev; «Nuke all» pide un segundo clic y vende todo", async ({ page }) => {
  const { liveMint, liveHolders, liveDev } = shared.get();
  const tokens = async () => {
    const pos = await json(await loginApi(), "GET", `/live/${liveMint}/position`);
    return Object.fromEntries((pos.items as { walletId: string; tokens: string }[]).map((i) => [i.walletId, BigInt(i.tokens)]));
  };
  const sells = async () => ((await json(await loginApi(), "GET", "/activity?kind=trade&limit=200")).items as { kind: string }[]).filter((x) => x.kind === "trade.sell").length;
  await loginUi(page, `/t/${liveMint}`);
  const panel = page.getByRole("region", { name: "Instant Trade" });
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await panel.getByRole("button", { name: "Expandir panel" }).click();
  const t0 = await tokens();
  expect(t0[liveDev]).toBeGreaterThan(0n);

  await panel.getByRole("button", { name: "Vender el 25 % de la dev" }).click();
  await expect.poll(async () => (await tokens())[liveDev], { timeout: 90_000 }).toBeLessThan(t0[liveDev]);
  const t1 = await tokens();
  for (const id of liveHolders) expect(t1[id]).toBe(t0[id]);
  // ~75 % de lo que tenía (la venta es del saldo de ese momento)
  expect(Number(t1[liveDev]) / Number(t0[liveDev])).toBeCloseTo(0.75, 1);

  // un clic arma, no vende
  const before = await sells();
  await panel.getByRole("button", { name: "Nuke all" }).click();
  await expect(panel.getByRole("button", { name: /Seguro/ })).toBeVisible();
  await page.waitForTimeout(1_500);
  expect(await sells()).toBe(before);
  await panel.getByRole("button", { name: /Seguro/ }).click();
  await expect.poll(async () => Object.values(await tokens()).every((v) => v === 0n), { timeout: 90_000 }).toBe(true);
});

test("E2E-23 · el Dashboard enseña los mismos trades y P&L que calcula la API", async ({ page }) => {
  const a = await loginApi();
  const d = await json(a, "GET", `/dashboard?period=all&tz=${new Date().getTimezoneOffset()}`);
  expect(d.totals.trades).toBeGreaterThan(0);
  await loginUi(page, "/");
  await page.getByRole("tab", { name: "Todo" }).click();
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  const row = page.getByText("Trades propios").locator("..");
  await expect(row).toContainText(String(d.totals.trades));
  const sol = (d.totals.pnlLamports / 1e9).toLocaleString("es-ES", { minimumFractionDigits: 2, maximumFractionDigits: Math.abs(d.totals.pnlLamports / 1e9) >= 100 ? 2 : 4 });
  await expect(page.getByText("P&L del período").locator("..")).toContainText(sol);
  await page.getByRole("tab", { name: "Mejor P&L" }).click();
  await expect(page.getByRole("region", { name: "Mejores lanzamientos" })).toContainText("$LIVE");
});
