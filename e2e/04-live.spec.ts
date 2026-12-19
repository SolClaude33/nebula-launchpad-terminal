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

  // Por defecto: layout Clásica (sin feed lateral), marco 1s y velas finas (centros 5-7 px incluso con pocas velas)
  await expect(page.getByRole("radiogroup", { name: "Distribución del Live" }).getByRole("radio", { name: "Clásica", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("region", { name: "Trades en vivo" })).toHaveCount(0);
  await expect(page.getByRole("radio", { name: "1s", exact: true })).toHaveAttribute("aria-checked", "true");
  const mcCanvas = page.getByRole("img", { name: "Gráfico de velas del market cap en vivo" });
  await expect.poll(async () => Number(await mcCanvas.getAttribute("data-bar-spacing") ?? "0")).toBeGreaterThanOrEqual(4.5);
  expect(Number(await mcCanvas.getAttribute("data-bar-spacing") ?? "0")).toBeLessThanOrEqual(7.2);

  // Instant Trade minimizado no tapa el gráfico
  const chart = page.getByRole("region", { name: "Gráfico", exact: true });
  const instant = page.getByRole("region", { name: "Instant Trade" });
  await expect(instant).toBeVisible();
  const chartBox = (await chart.boundingBox())!;
  const instantBox = (await instant.boundingBox())!;
  const overlapsChart = !(instantBox.x + instantBox.width <= chartBox.x || instantBox.x >= chartBox.x + chartBox.width || instantBox.y + instantBox.height <= chartBox.y || instantBox.y >= chartBox.y + chartBox.height);
  expect(overlapsChart).toBe(false);

  // Selector Precio + marco no predeterminado (5s) + zoom manual + Focus + Escape + redimensionado real:
  // el gráfico NO se desmonta y preserva métrica, marco, precisión de microprecios y zoom manual
  await page.getByRole("radiogroup", { name: "Unidad del gráfico" }).getByRole("radio", { name: "Precio", exact: true }).click();
  const priceCanvas = page.getByRole("img", { name: "Gráfico de velas del precio por token en vivo" });
  await expect(priceCanvas).toBeVisible();
  await expect.poll(async () => Number(await priceCanvas.getAttribute("data-precision") ?? "0")).toBeGreaterThanOrEqual(6);
  await expect(chart).toContainText(/\$0,0/);
  // Cabecera (TokenBar) y gráfico comparten el mismo orden de magnitud normalizado (mismo subíndice de ceros)
  const barPriceText = await page.getByRole("region", { name: "Resumen del token" }).innerText();
  const chartPriceText = await chart.innerText();
  const barMicro = /\$0,0([₀-₉]+)/.exec(barPriceText);
  const chartMicro = /\$0,0([₀-₉]+)/.exec(chartPriceText);
  expect(barMicro).not.toBeNull();
  expect(chartMicro).not.toBeNull();
  expect(barMicro![1]).toBe(chartMicro![1]);

  await page.getByRole("radio", { name: "5s", exact: true }).click();
  await expect(page.getByRole("radio", { name: "5s", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => priceCanvas.getAttribute("data-range")).not.toBeNull();
  const pBox = (await priceCanvas.boundingBox())!;
  await page.mouse.move(pBox.x + pBox.width * 0.5, pBox.y + pBox.height * 0.5);
  await page.mouse.wheel(0, 180);
  await page.mouse.down();
  await page.mouse.move(pBox.x + pBox.width * 0.65, pBox.y + pBox.height * 0.5, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByRole("button", { name: /Recentrar/ })).toBeVisible();
  const priceZoomedRange = await priceCanvas.getAttribute("data-range");

  // Focus maximiza el gráfico sin desmontarlo y Escape restaura Clásica conservando Precio, 5s y zoom manual
  await page.getByRole("radiogroup", { name: "Distribución del Live" }).getByRole("radio", { name: "Focus", exact: true }).click();
  await expect(page.getByRole("button", { name: /Salir de Focus/ })).toBeVisible();
  await expect(page.getByRole("region", { name: "Actividad" })).toHaveCount(0);
  await expect(page.getByRole("radiogroup", { name: "Unidad del gráfico" }).getByRole("radio", { name: "Precio", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("radio", { name: "5s", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("button", { name: /Recentrar/ })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Actividad" })).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Distribución del Live" }).getByRole("radio", { name: "Clásica", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("radiogroup", { name: "Unidad del gráfico" }).getByRole("radio", { name: "Precio", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("radio", { name: "5s", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("button", { name: /Recentrar/ })).toBeVisible();
  await expect.poll(() => priceCanvas.getAttribute("data-range")).toBe(priceZoomedRange);

  // Redimensionado real del separador lateral conserva el zoom manual sin recentrar
  const sideSepClassic = page.getByRole("separator", { name: "Redimensionar panel de operación" });
  await sideSepClassic.press("ArrowRight");
  await page.waitForTimeout(300);
  await expect(page.getByRole("button", { name: /Recentrar/ })).toBeVisible();
  await expect.poll(() => priceCanvas.getAttribute("data-range")).toBe(priceZoomedRange);
  await sideSepClassic.dblclick();

  // Volver a MCap para las pruebas de Pro y Recentrar
  await page.getByRole("radiogroup", { name: "Unidad del gráfico" }).getByRole("radio", { name: "MCap", exact: true }).click();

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

test("TradeErrorPanel · aísla cotizaciones entre orden A y B, descarta respuesta tardía y distingue fallo de red al consultar estado", async ({ page }) => {
  const { liveMint, liveHolders } = shared.get();
  await loginUi(page, `/t/${liveMint}`);
  const errPanel = page.getByRole("region", { name: "Incidencias de la última operación" });

  let orderCall = 0;
  let releaseQuoteA!: () => void;
  const quoteAGate = new Promise<void>((r) => (releaseQuoteA = r));
  let quoteCalls = 0;

  await page.route("**/api/trade", async (route) => {
    orderCall++;
    const body = route.request().postDataJSON();
    if (orderCall === 1) {
      return route.fulfill({
        status: 200,
        json: {
          id: body.id,
          mint: liveMint,
          side: "buy",
          status: "FAILED",
          slippagePct: 50,
          items: [
            {
              ord: 0,
              walletId: liveHolders[0],
              label: "Rápida 01",
              address: "11111111111111111111111111111111",
              status: "FAILED",
              amount: "50000000",
              result: null,
              signature: "5SigOrderA11111111111111111111111111111111111111",
              reason: "Slippage excedido (6002 · TooMuchSolRequired)",
              diagnostic: { code: "SLIPPAGE", programCode: 6002, expectedOut: "1000000000", limit: "75000000", slippagePct: 50, venue: "curve", marketCapLamports: "31000000000" },
            },
          ],
        },
      });
    }
    if (orderCall === 2) {
      return route.fulfill({
        status: 200,
        json: {
          id: body.id,
          mint: liveMint,
          side: "sell",
          status: "FAILED",
          slippagePct: 50,
          items: [
            {
              ord: 0,
              walletId: liveHolders[1],
              label: "Rápida 02",
              address: "22222222222222222222222222222222",
              status: "FAILED",
              amount: "500000000",
              result: null,
              signature: null,
              reason: "Slippage excedido (6003 · TooLittleSolReceived)",
              diagnostic: { code: "SLIPPAGE", programCode: 6003, expectedOut: "40000000", limit: "20000000", slippagePct: 50 },
            },
          ],
        },
      });
    }
    // Orden 3: creada como RUNNING pero el sondeo GET /api/trade/:id falla por red -> estado incierto
    return route.fulfill({
      status: 200,
      json: {
        id: body.id,
        mint: liveMint,
        side: "buy",
        status: "RUNNING",
        slippagePct: 50,
        items: [{ ord: 0, walletId: liveHolders[0], label: "Rápida 01", address: "11111111111111111111111111111111", status: "PENDING", amount: "50000000", result: null, signature: null, reason: null }],
      },
    });
  });

  await page.route("**/api/trade/*", async (route) => {
    if (route.request().url().endsWith("/quote")) {
      quoteCalls++;
      if (quoteCalls === 1) {
        await quoteAGate;
        return route.fulfill({
          status: 200,
          json: {
            venue: "curve",
            padFeeBps: 100,
            items: [{ walletId: liveHolders[0], label: "Rápida 01 (TARDÍA A)", ok: true, amountIn: "50000000", expectedOut: "999000000", limit: "75000000" }],
            costs: { volume: "50000000", network: "5000", priority: "0", rent: "0", padFee: "500000", jito: "0", total: "50005000" },
            maxBuyPerWallet: "1000000000",
            rentPerAccount: "2039280",
            feePerTx: "5000",
            tipPerTx: "0",
          },
        });
      }
      return route.continue();
    }
    // GET /api/trade/:id de la orden 3 falla con 503
    return route.fulfill({ status: 503, json: { message: "Sin conexión con el servidor local" } });
  });

  // 1) Orden A falla con 6002 -> aparece MC proyectado (pre-envío), código 6002 y botón Nueva cotización
  await page.getByRole("button", { name: /Comprar .* con cada wallet marcada/ }).first().click();
  await expect(errPanel).toBeVisible();
  await expect(errPanel).toContainText("6002 · SLIPPAGE");
  await expect(errPanel).toContainText("MC proyectado (pre-envío)");
  await errPanel.getByRole("button", { name: "Nueva cotización" }).click();

  // 2) Mientras la cotización de A está en vuelo, lanzamos Orden B (6003) -> se limpia A y luego soltamos la respuesta tardía de A
  await page.getByRole("button", { name: "Vender el 25 % con las wallets marcadas" }).click();
  await expect(errPanel).toContainText("6003 · SLIPPAGE");
  releaseQuoteA();
  await page.waitForTimeout(350);
  // La respuesta tardía de A NO debe aparecer bajo la orden B
  await expect(errPanel).not.toContainText("Rápida 01 (TARDÍA A)");

  // 3) Orden C falla por red al consultar estado -> estado incierto, sin botón Nueva cotización ni sugerencia de reenvío
  await page.getByRole("button", { name: /Comprar .* con cada wallet marcada/ }).first().click();
  await expect(errPanel).toContainText("estado incierto");
  await expect(errPanel.getByRole("button", { name: "Nueva cotización" })).toHaveCount(0);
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
    // Ticket toma automáticamente el slippage personal por lado (75,5 compra · 100 venta), permite override manual y volver a preferencias
    await expect(page.locator("#ticket-slip")).toHaveValue("75,5");
    await page.locator("#ticket-slip").fill("1,29");
    await expect(page.getByRole("button", { name: /Comprar con/ })).toBeDisabled();
    await page.locator("#ticket-slip").fill("12,5");
    await expect(page.getByText("Manual", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /Usar preferencias \(75,5 %\)/ }).click();
    await expect(page.locator("#ticket-slip")).toHaveValue("75,5");
    await page.getByRole("radio", { name: "Vender", exact: true }).click();
    await expect(page.locator("#ticket-slip")).toHaveValue("100");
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

test("Modo degen · «Nuke all» vende al primer clic; se recuerda al recargar y apagado vuelve a pedir confirmación", async ({ page }) => {
  const { liveMint, liveHolders } = shared.get();
  const a = await loginApi();
  const held = async () => ((await json(a, "GET", `/live/${liveMint}/position`)).items as { tokens: string }[]).reduce((n, i) => n + BigInt(i.tokens), 0n);
  const id = crypto.randomUUID();
  await json(a, "POST", "/trade", { id, mint: liveMint, side: "buy", walletIds: liveHolders, lamportsEach: "50000000", slippagePct: 50, mode: "parallel" });
  await expect.poll(async () => (await json(a, "GET", `/trade/${id}`)).status, { timeout: 90_000 }).toBe("COMPLETED");
  await expect.poll(held, { timeout: 30_000 }).toBeGreaterThan(0n);

  await page.setViewportSize({ width: 1280, height: 720 });
  await loginUi(page, `/t/${liveMint}`);
  const panel = page.getByRole("region", { name: "Instant Trade" });
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await panel.getByRole("button", { name: "Expandir panel" }).click();
  const degen = panel.getByRole("checkbox", { name: /Modo degen/ });
  await expect(degen).not.toBeChecked();
  await degen.check();
  await page.reload();
  await expect(degen).toBeChecked();
  await page.screenshot({ path: test.info().outputPath("degen-1280.png") });

  // apagado: el primer clic solo arma
  const orders: string[] = [];
  page.on("request", (r) => r.method() === "POST" && r.url().endsWith("/api/trade") && orders.push(r.url()));
  await degen.uncheck();
  await panel.getByRole("button", { name: "Nuke all" }).click();
  await expect(panel.getByRole("button", { name: /Seguro/ })).toBeVisible();
  expect(orders).toHaveLength(0);
  // encenderlo desarma lo pendiente sin vender; entonces basta un clic
  await degen.check();
  await expect(panel.getByRole("button", { name: /Seguro/ })).toHaveCount(0);
  expect(orders).toHaveLength(0);
  await panel.getByRole("button", { name: "Nuke all" }).click();
  await expect.poll(held, { timeout: 90_000 }).toBe(0n);
  expect(orders).toHaveLength(1);
  await degen.uncheck();
  await a.dispose();
});

test("El Live se abre con los datos que ya vienen en la página, y al volver atrás los pide de nuevo", async ({ page }) => {
  const { liveMint } = shared.get();
  const asked: string[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith(`/api/live/${liveMint}`)) asked.push(u.pathname.split("/").slice(4).join("/") + u.search);
  });
  const ready = async () => {
    await expect(page.getByRole("region", { name: "Resumen del token" })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole("table", { name: "Mis wallets en este token" }).getByRole("checkbox", { name: /^Marcar (?!todas)/ })).toHaveCount(3);
    await expect(page.getByRole("region", { name: "Gráfico" }).locator("canvas").first()).toBeVisible();
  };
  await loginUi(page, "/launches");
  await page.locator(`main a[href="/t/${liveMint}"]`).first().click();
  await ready();
  // la primera lectura completa no la hace el navegador: después solo pide novedades
  expect(asked).not.toContain("?after=0");
  // sigue en vivo
  await expect.poll(() => asked.some((x) => /^\?after=[1-9]/.test(x))).toBe(true);
  // atrás y adelante: el navegador puede restaurar la página de antes, así que sus datos no se reutilizan
  await page.goBack();
  await expect(page).toHaveURL(/\/launches$/);
  await page.goForward();
  await ready();
  // entrar por la dirección también
  asked.length = 0;
  await page.goto(`/t/${liveMint}`);
  await ready();
  expect(asked).not.toContain("?after=0");
});

test("Wallets del proyecto · el Live solo muestra las del token; se añaden y se quitan desde «Mis wallets»", async ({ page }) => {
  const { liveMint } = shared.get();
  const a = await loginApi();
  const [extra] = await makeWallets(a, "Suelta", 1);
  await page.setViewportSize({ width: 1280, height: 720 });
  await loginUi(page, `/t/${liveMint}`);
  const table = page.getByRole("table", { name: "Mis wallets en este token" });
  const boxes = table.getByRole("checkbox", { name: /^Marcar (?!todas)/ });
  await expect(boxes).toHaveCount(3, { timeout: 60_000 }); // dev + 2 del lanzamiento; las demás de la suite no salen
  await expect(table).not.toContainText(extra.label);

  const open = page.getByRole("button", { name: "Añadir wallets" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Wallets del proyecto" });
  await expect(dialog.getByRole("checkbox", { name: /DevLive/ })).toBeDisabled();
  await dialog.getByRole("searchbox", { name: "Buscar wallets" }).fill("Suelta");
  await expect(dialog.getByRole("listitem")).toHaveCount(1);
  await dialog.getByRole("checkbox", { name: new RegExp(extra.label) }).check();
  await dialog.getByRole("searchbox", { name: "Buscar wallets" }).fill("");
  await page.screenshot({ path: test.info().outputPath("proyecto-1280.png") });
  await dialog.getByRole("button", { name: "Guardar" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(table.getByRole("checkbox", { name: `Marcar ${extra.label}` })).toBeChecked();
  await expect(boxes).toHaveCount(4);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(1);

  // queda guardada en el servidor; al quitarla deja de salir también en el Instant Trade
  await page.reload();
  await expect(boxes).toHaveCount(4, { timeout: 60_000 });
  await page.screenshot({ path: test.info().outputPath("mis-wallets-1280.png") });
  await open.click();
  await dialog.getByRole("checkbox", { name: new RegExp(extra.label) }).uncheck();
  await dialog.getByRole("button", { name: "Guardar" }).click();
  await expect(boxes).toHaveCount(3);
  const panel = page.getByRole("region", { name: "Instant Trade" });
  await panel.getByRole("button", { name: "Expandir panel" }).click();
  await expect(panel.getByRole("list", { name: "Wallets del Instant Trade" }).getByRole("listitem")).toHaveCount(3);
  await a.dispose();
});

test("Instant Trade · resize libre con persistencia/aislamiento, plegado sin mutar selección y ajustes de trading reales", async ({ page }) => {
  const { liveMint } = shared.get();
  const a = await loginApi();
  const origSettings = await json<{ slippageBuyPct: number; slippageSellPct: number; priorityFeeSol: number; jitoTipSol: number }>(a, "GET", "/settings");

  try {
    await loginUi(page, `/t/${liveMint}`);
    const panel = page.getByRole("region", { name: "Instant Trade" });
    await expect(panel).toBeVisible({ timeout: 60_000 });

    // Interceptar órdenes de trade: ninguna operación accidental debe salir durante resize, drag, plegado o ajustes
    let interceptedTrades: { side: string; slippagePct: number; lamportsEach?: string; walletIds: string[] }[] = [];
    let allowTradeIntercept = true;
    await page.route("**/api/trade", async (route) => {
      if (!allowTradeIntercept) return route.continue();
      const body = route.request().postDataJSON();
      interceptedTrades.push({ side: body.side, slippagePct: body.slippagePct, lamportsEach: body.lamportsEach, walletIds: body.walletIds });
      await route.fulfill({
        status: 200,
        json: { id: body.id, mint: liveMint, side: body.side, status: "COMPLETED", slippagePct: body.slippagePct, items: [] },
      });
    });

    // 1) Ajustes desde posición custom minimizada abajo con GET /settings lento + errores de validación:
    // reencaja dinámicamente y mantiene Guardar y Cancelar visibles dentro del viewport
    const pillBox0 = (await panel.boundingBox())!;
    const vp = page.viewportSize()!;
    await page.mouse.move(pillBox0.x + 60, pillBox0.y + 18);
    await page.mouse.down();
    await page.mouse.move(vp.width - 360, vp.height - 60, { steps: 4 });
    await page.mouse.up();
    let delaySettingsGet = true;
    await page.route("**/api/settings", async (route) => {
      if (route.request().method() === "GET" && delaySettingsGet) {
        delaySettingsGet = false;
        await new Promise((r) => setTimeout(r, 350));
      }
      return route.continue();
    });
    await panel.getByRole("button", { name: "Ajustes de trading" }).click();
    const settingsRegion = panel.getByRole("region", { name: "Ajustes de trading del Instant Trade" });
    await expect(settingsRegion).toBeVisible();
    await expect(settingsRegion.locator('input[type="range"]')).toHaveCount(0);
    await expect(settingsRegion.getByLabel("Slippage compra (%)")).toBeVisible({ timeout: 10_000 });
    await settingsRegion.getByLabel("Slippage compra (%)").fill("101");
    await settingsRegion.getByLabel("Slippage venta (%)").fill("0");
    await settingsRegion.getByLabel("Priority fee (SOL)").fill("1e-5");
    await settingsRegion.getByLabel("Monto rápido 1, en SOL").fill("0x10");
    await settingsRegion.getByLabel("Monto rápido 2, en SOL").fill("0,0000000001");
    await expect(settingsRegion.getByRole("button", { name: "Guardar" })).toBeDisabled();
    await expect.poll(async () => {
      const saveB = await settingsRegion.getByRole("button", { name: "Guardar" }).boundingBox();
      const cancelB = await settingsRegion.getByRole("button", { name: "Cancelar" }).boundingBox();
      if (!saveB || !cancelB) return false;
      return saveB.y >= 0 && saveB.y + saveB.height <= vp.height && cancelB.y >= 0 && cancelB.y + cancelB.height <= vp.height;
    }).toBe(true);
    await settingsRegion.getByRole("button", { name: "Cancelar" }).click();
    await expect(settingsRegion).toBeHidden();
    await expect(panel.getByRole("button", { name: "Expandir panel" })).toBeVisible();
    await page.unroute("**/api/settings");

    // Restablecer posición por defecto (bottom-right) para probar crecimiento natural desde anclaje inicial
    await page.evaluate(() => {
      for (const k of Object.keys(localStorage)) {
        if (k.endsWith(".instant.v2") || k.endsWith(".appearance.v1")) localStorage.removeItem(k);
      }
    });
    await page.reload();
    await expect(panel).toBeVisible({ timeout: 60_000 });

    // 2) Expandir en su ubicación inicial (abajo a la derecha) y crecer DIRECTAMENTE sin arrastrar la cabecera antes:
    // tirador nw visible + arrastre arriba-izquierda + flechas de teclado + persistencia tras recarga
    await panel.getByRole("button", { name: "Expandir panel" }).click();
    await expect(panel).toHaveAttribute("data-resize-corner", "nw");
    const box0 = (await panel.boundingBox())!;
    const handle = panel.getByRole("separator", { name: "Redimensionar Instant Trade" });
    await expect(handle).toBeVisible();
    const hBox = (await handle.boundingBox())!;
    await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(hBox.x + hBox.width / 2 - 96, hBox.y + hBox.height / 2 - 64, { steps: 5 });
    await page.mouse.up();
    const boxAfterDrag = (await panel.boundingBox())!;
    expect(boxAfterDrag.width).toBeGreaterThan(box0.width + 60);
    expect(boxAfterDrag.height).toBeGreaterThan(box0.height + 40);
    await handle.focus();
    await handle.press("ArrowRight");
    await handle.press("ArrowDown");
    const box1 = (await panel.boundingBox())!;
    expect(box1.width).toBeGreaterThan(boxAfterDrag.width + 10);
    expect(box1.height).toBeGreaterThan(boxAfterDrag.height + 10);
    expect(interceptedTrades).toHaveLength(0);

    // Clave aislada por usuario y sin opacity/blur persistidos
    const storedEntry = await page.evaluate(() => {
      const k = Object.keys(localStorage).find((key) => key.endsWith(".instant.v2")) ?? null;
      return k ? { key: k, raw: localStorage.getItem(k) } : null;
    });
    expect(storedEntry).not.toBeNull();
    expect(storedEntry!.key).toMatch(/^nebula\.u\.[^.]+\.instant\.v2$/);
    expect(storedEntry!.raw).not.toContain("opacity");
    expect(storedEntry!.raw).not.toContain("blur");

    // 3) Plegar/desplegar wallets sin mutar useLive.picked ni ocultar Mis wallets; en alto automático no muta `h`
    const walletList = panel.getByRole("list", { name: "Wallets del Instant Trade" });
    await expect(walletList).toBeVisible();
    const devBtn = walletList.locator("button", { hasText: "dev" }).first();
    if ((await devBtn.getAttribute("aria-pressed")) !== "true") await devBtn.click();
    await expect(devBtn).toHaveAttribute("aria-pressed", "true");
    const pickedBefore = await page.getByRole("table", { name: "Mis wallets en este token" }).locator('input[type="checkbox"]:checked').count();
    expect(pickedBefore).toBeGreaterThan(0);

    const savedHBeforeCollapse = await panel.getAttribute("data-instant-h");
    const hBeforeCollapse = (await panel.boundingBox())!.height;
    const toggleWallets = panel.getByRole("button", { name: "Ocultar wallets" });
    await expect(toggleWallets).toHaveAttribute("aria-expanded", "true");
    await toggleWallets.click();
    await expect(walletList).toBeHidden();
    await expect(panel.getByRole("button", { name: "Mostrar wallets" })).toHaveAttribute("aria-expanded", "false");
    await expect(panel.getByText("dev incluida")).toBeVisible();
    await expect(page.getByRole("table", { name: "Mis wallets en este token" })).toBeVisible();
    expect(await page.getByRole("table", { name: "Mis wallets en este token" }).locator('input[type="checkbox"]:checked').count()).toBe(pickedBefore);
    expect((await panel.boundingBox())!.height).toBeLessThan(hBeforeCollapse - 40);
    // Flecha abajo en vista de alto automático NO modifica prefs.h
    const sideHandle = panel.getByRole("separator", { name: "Redimensionar Instant Trade" });
    await sideHandle.focus();
    await sideHandle.press("ArrowDown");
    expect(await panel.getAttribute("data-instant-h")).toBe(savedHBeforeCollapse);

    // Recarga: tamaño expandido, posición y wallets plegadas persisten para esta cuenta
    await page.reload();
    await expect(panel).toBeVisible({ timeout: 60_000 });
    await expect(panel.getByRole("button", { name: "Mostrar wallets" })).toHaveAttribute("aria-expanded", "false");
    expect(Math.abs((await panel.boundingBox())!.width - box1.width)).toBeLessThanOrEqual(4);
    await panel.getByRole("button", { name: "Mostrar wallets" }).click();
    await expect(walletList).toBeVisible();
    expect(Math.abs((await panel.boundingBox())!.height - box1.height)).toBeLessThanOrEqual(4);
    expect(interceptedTrades).toHaveLength(0);

    // 3b) Minimizar mientras Ajustes está abierto desde expandido: cierra Ajustes sin guardar y vuelve a píldora en un clic
    await panel.getByRole("button", { name: "Ajustes de trading" }).click();
    await expect(settingsRegion).toBeVisible();
    await settingsRegion.getByLabel("Slippage compra (%)").fill("22");
    await panel.getByRole("button", { name: "Minimizar panel" }).click();
    await expect(settingsRegion).toBeHidden();
    await expect(panel.getByRole("button", { name: "Expandir panel" })).toBeVisible();
    await panel.getByRole("button", { name: "Expandir panel" }).click();
    await expect(walletList).toBeVisible();

    // 4) Ajustes de trading funcionales: validación, error de guardado, fallo de refresco post-PUT (bloqueo global + recuperación) y aplicación
    await panel.getByRole("button", { name: "Ajustes de trading" }).click();
    await expect(settingsRegion).toBeVisible();
    const buySlipInput = settingsRegion.getByLabel("Slippage compra (%)");
    const prioInput = settingsRegion.getByLabel("Priority fee (SOL)");
    const preset1Input = settingsRegion.getByLabel("Monto rápido 1, en SOL");
    const saveBtn = settingsRegion.getByRole("button", { name: "Guardar" });

    // Validación: 101 % y hex/exponente bloquean Guardar; 100 % muestra aviso
    await buySlipInput.fill("101");
    await expect(saveBtn).toBeDisabled();
    await buySlipInput.fill("100");
    await expect(settingsRegion).toContainText(/hasta el doble/);

    // Fallo de guardado: mantiene edición, muestra error y no altera presets
    await buySlipInput.fill("37,5");
    await prioInput.fill("0,00025");
    await preset1Input.fill("0,07");

    let failPutOnce = true;
    let failStatusAfterPut = true;
    let releaseSlowPut: (() => void) | null = null;
    const slowPutGate = new Promise<void>((res) => {
      releaseSlowPut = res;
    });
    const capturedPuts: Record<string, unknown>[] = [];
    await page.route("**/api/settings", async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      if (failPutOnce) {
        failPutOnce = false;
        return route.fulfill({ status: 500, json: { code: "SAVE_FAILED", message: "Fallo simulado al guardar ajustes" } });
      }
      await slowPutGate;
      capturedPuts.push(route.request().postDataJSON());
      return route.continue();
    });
    await page.route("**/api/chain/status", async (route) => {
      if (capturedPuts.length > 0 && failStatusAfterPut) {
        return route.fulfill({ status: 503, json: { code: "OFFLINE", message: "Refresco caído temporalmente" } });
      }
      return route.continue();
    });

    await saveBtn.click();
    await expect(settingsRegion.getByRole("alert")).toContainText("Fallo simulado al guardar ajustes");
    await expect(buySlipInput).toHaveValue("37,5");
    await expect(preset1Input).toHaveValue("0,07");
    expect(interceptedTrades).toHaveLength(0);

    // PUT retenido >5 s (cruza un ciclo de sondeo de 5 s): Rápido y Mis wallets DEBEN seguir bloqueados durante todo el PUT
    const quickBuyBtn = page.getByRole("button", { name: /Comprar .* con cada wallet marcada/ }).first();
    const walletsTableBuyBtn = page.getByRole("table", { name: "Mis wallets en este token" }).getByRole("button", { name: /Comprar .* SOL/ }).first();
    await saveBtn.click();
    await expect(quickBuyBtn).toBeDisabled();
    await expect(walletsTableBuyBtn).toBeDisabled();
    await page.waitForTimeout(5300);
    await expect(quickBuyBtn).toBeDisabled();
    await expect(walletsTableBuyBtn).toBeDisabled();

    // Soltar PUT: escritura exitosa, pero falla el refresco de /chain/status -> NO afirma éxito y mantiene bloqueo en Rápido y Mis wallets
    releaseSlowPut!();
    await expect(settingsRegion.getByRole("alert")).toContainText(/no se pudo confirmar el estado del Live/);
    await expect(settingsRegion.getByRole("button", { name: "Reintentar sincronización" })).toBeVisible();
    await expect(quickBuyBtn).toBeDisabled();
    await expect(walletsTableBuyBtn).toBeDisabled();
    expect(capturedPuts).toHaveLength(1);
    expect(capturedPuts[0]).toEqual({ slippageBuyPct: 37.5, priorityFeeSol: 0.00025 });

    // Recuperación de /chain/status al pulsar Reintentar sincronización: confirma nuevos valores y rehabilita todas las acciones de un clic
    failStatusAfterPut = false;
    await settingsRegion.getByRole("button", { name: "Reintentar sincronización" }).click();
    await expect(settingsRegion).toBeHidden();
    await page.unroute("**/api/chain/status");
    expect(interceptedTrades).toHaveLength(0);

    // Nuevo preset compartido y nuevo slippage visibles inmediatamente y aplicados al pulsar compra
    const buyBtn = panel.getByRole("button", { name: "Comprar 0,07 SOL en cada wallet" });
    await expect(buyBtn).toBeVisible();
    await expect(buyBtn).toBeEnabled();
    await expect(quickBuyBtn).toBeEnabled();
    await expect(walletsTableBuyBtn).toBeEnabled();
    await expect(panel).toContainText("Slippage 37,5 % compra");
    await expect(page.getByRole("table", { name: "Mis wallets en este token" })).toContainText("0,07");
    await buyBtn.click();
    await expect.poll(() => interceptedTrades.length).toBe(1);
    expect(interceptedTrades[0]).toMatchObject({ side: "buy", slippagePct: 37.5, lamportsEach: "70000000" });

    // Restablecer estado limpio del panel (tamaño, preset, minimizado)
    allowTradeIntercept = false;
    await page.unroute("**/api/settings");
    await panel.getByRole("button", { name: "Ajustes de trading" }).click();
    await settingsRegion.getByLabel("Monto rápido 1, en SOL").fill("0,05");
    await settingsRegion.getByRole("button", { name: "Guardar" }).click();
    await expect(settingsRegion).toBeHidden();
    await handle.focus();
    await handle.press("Home");
    await panel.getByRole("button", { name: "Minimizar panel" }).click();
  } finally {
    await json(a, "PUT", "/settings", {
      slippageBuyPct: origSettings.slippageBuyPct,
      slippageSellPct: origSettings.slippageSellPct,
      priorityFeeSol: origSettings.priorityFeeSol,
      jitoTipSol: origSettings.jitoTipSol,
    });
    await a.dispose();
  }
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

test("v0.9 · informe persistente de ejecución exclusivo de admin en Live y Lanzamientos, oculto y 403 para usuario normal", async ({ page, browser }) => {
  const { liveMint } = shared.get();
  await loginUi(page, `/t/${liveMint}`);
  await expect(page.getByRole("region", { name: "Resumen del token" })).toContainText("$LIVE", { timeout: 25_000 });

  // 1) Admin: abrir pestaña «Informe» en Live Workspace y verificar datos conciliados por firma
  await page.getByRole("tab", { name: "Informe" }).click();
  const reportPanel = page.locator("#panel-report");
  await expect(reportPanel).toContainText("Lanzamiento $LIVE", { timeout: 15_000 });
  await expect(reportPanel).toContainText("Bruto compra:");
  await expect(reportPanel).toContainText("Fee red:");
  await expect(reportPanel).toContainText(/neutra|favorable|adversa|Conciliada/);

  // Expandir la primera fila de wallet para ver cotización previa, ejecución y tiempos (incluida Emisión)
  const firstWalletBtn = reportPanel.locator("table tbody button").first();
  await firstWalletBtn.click();
  await expect(firstWalletBtn).toHaveAttribute("aria-expanded", "true");
  await expect(reportPanel).toContainText("Cotización previa (intento enviado)");
  await expect(reportPanel).toContainText("Ejecución y costes por firma");
  await expect(reportPanel).toContainText("Tiempos, reintentos y motivo");
  await expect(reportPanel).toContainText("Emisión:");

  // Si hay una sección de Venta de E2E-12/13, desplegarla y verificar Bruto venta y conciliación
  const sellSectionBtn = reportPanel.locator("button", { hasText: /^Venta ·/ }).first();
  if ((await sellSectionBtn.count()) > 0) {
    await sellSectionBtn.click();
    await expect(sellSectionBtn).toHaveAttribute("aria-expanded", "true");
    await expect(reportPanel).toContainText("Bruto venta:");
  }

  // Refresco manual (con aborto seguro) sigue mostrando el informe actualizado
  await reportPanel.getByRole("button", { name: "Actualizar" }).click();
  await expect(reportPanel).toContainText("Lanzamiento $LIVE", { timeout: 15_000 });

  // Recargar la página y comprobar que el informe sigue consultable para el admin
  await page.reload();
  await expect(page.getByRole("region", { name: "Resumen del token" })).toContainText("$LIVE", { timeout: 25_000 });
  await page.getByRole("tab", { name: "Informe" }).click();
  await expect(page.locator("#panel-report")).toContainText("Lanzamiento $LIVE", { timeout: 15_000 });

  // 2) Admin: abrir /launches, comprobar versión v0.9.0 en barra lateral y desplegar «Informe» del lanzamiento $LIVE
  await page.goto("/launches");
  await expect(page.getByRole("complementary", { name: "Navegación principal" })).toContainText("v0.9.0");
  const liveRow = page.locator("li", { hasText: "$LIVE" }).first();
  await expect(liveRow).toBeVisible({ timeout: 15_000 });
  const toggleBtn = liveRow.getByRole("button", { name: "Informe" });
  await toggleBtn.click();
  await expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
  await expect(liveRow).toContainText("Informe de ejecución por firma", { timeout: 15_000 });
  await expect(liveRow).toContainText("Bruto compra:");
  await expect(liveRow).toContainText(/neutra|favorable|adversa|Conciliada/);

  // 3) Usuario normal: crear cuenta `role: user`, verificar ausencia total de UI y llamadas /report y 403 directo en API
  const a = await loginApi();
  const launchesList = await json(a, "GET", "/launches?all=1");
  const liveLaunchId = (launchesList.items as { id: string; symbol: string }[]).find((l) => l.symbol === "LIVE")!.id;
  const userName = `user-rep-${Date.now().toString(36).slice(-5)}`;
  const created = await json(a, "POST", "/admin/users", { username: userName, role: "user" });
  const tempPw = created.password as string;
  const userPw = "usuario-normal-pass-2026!";

  const userCtx = await browser.newContext({ baseURL: "http://127.0.0.1:4317", viewport: { width: 1280, height: 720 }, locale: "es-ES" });
  const userPage = await userCtx.newPage();
  const reportRequests: string[] = [];
  userPage.on("request", (req) => {
    if (req.url().includes("/report")) reportRequests.push(req.url());
  });
  try {
    await userPage.goto("/login");
    await userPage.getByLabel("Usuario").fill(userName);
    await userPage.locator("#password").fill(tempPw);
    await userPage.getByRole("button", { name: "Entrar" }).click();
    await userPage.waitForURL(/\/account\/password/, { timeout: 30_000 });
    await userPage.locator("#current").fill(tempPw);
    await userPage.locator("#pw").fill(userPw);
    await userPage.locator("#pw2").fill(userPw);
    await userPage.getByRole("button", { name: "Guardar y entrar" }).click();
    await userPage.waitForURL((u) => u.pathname === "/", { timeout: 30_000 });

    // En Live: operativa visible, pestaña «Informe» inexistente y cero peticiones a /report
    await userPage.goto(`/t/${liveMint}`);
    await expect(userPage.getByRole("region", { name: "Resumen del token" })).toContainText("$LIVE", { timeout: 25_000 });
    await expect(userPage.getByRole("tab", { name: "Mis wallets" })).toBeVisible();
    await expect(userPage.getByRole("tab", { name: "Informe" })).toHaveCount(0);
    expect(reportRequests).toEqual([]);

    // En /launches: sin botón «Informe» y cero peticiones a /report
    await userPage.goto("/launches");
    await expect(userPage.getByRole("heading", { name: "Lanzamientos" })).toBeVisible({ timeout: 15_000 });
    await expect(userPage.getByRole("button", { name: "Informe" })).toHaveCount(0);
    expect(reportRequests).toEqual([]);

    // Acceso directo a API de informes desde sesión normal -> 403
    expect((await userPage.request.get(`/api/live/${liveMint}/report`)).status()).toBe(403);
    expect((await userPage.request.get(`/api/launches/${liveLaunchId}/report`)).status()).toBe(403);
  } finally {
    await userCtx.close();
    await a.dispose();
  }
});
