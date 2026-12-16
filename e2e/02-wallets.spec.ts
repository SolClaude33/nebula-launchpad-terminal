// E2E-03 crear y organizar wallets · E2E-17 exportar una clave con reconfirmación, registro y logs limpios
import { expect, test } from "@playwright/test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./harness";
import { api, json, loginUi } from "./helpers";

test.describe.configure({ mode: "serial" });

test("E2E-03 · crear 10 wallets en una carpeta, rol Holder, filtrar y copiar direcciones", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "http://127.0.0.1:4317" });
  await loginUi(page, "/wallets");
  // carpeta nueva
  await page.getByRole("button", { name: "Nueva carpeta" }).click();
  await page.getByLabel("Nombre de la carpeta").fill("Lote E2E");
  await page.getByLabel("Nombre de la carpeta").blur();
  await expect(page.getByRole("navigation", { name: "Carpetas" }).getByText("Lote E2E")).toBeVisible();
  // 10 wallets dentro de la carpeta
  await page.getByRole("button", { name: "Crear", exact: true }).click();
  const dlg = page.getByRole("dialog", { name: "Crear wallets" });
  await dlg.getByRole("textbox").first().fill("10");
  await dlg.getByPlaceholder("Wallet").fill("Lote");
  await dlg.locator("select").nth(1).selectOption({ label: "Lote E2E" });
  await dlg.getByRole("button", { name: "Crear 10" }).click();
  await expect(dlg).toBeHidden();
  // filtrar por la carpeta, seleccionar todas y asignar el rol holder
  await page.getByRole("navigation", { name: "Carpetas" }).getByText("Lote E2E").click();
  await expect(page.getByText(/10 visibles/)).toBeVisible();
  const selectAll = page.getByLabel("Seleccionar todas las visibles");
  const rename = page.getByRole("button", { name: "Renombrar", exact: true });
  await expect(rename).toBeDisabled();
  const before = await selectAll.boundingBox();
  const single = page.getByRole("checkbox", { name: /^Seleccionar Lote/ }).first();
  await single.check();
  await expect(rename).toBeEnabled();
  expect((await selectAll.boundingBox())?.y).toBe(before?.y);
  await single.uncheck();
  await selectAll.check();
  await expect(page.getByText(/10 seleccionadas/)).toBeVisible();
  expect((await selectAll.boundingBox())?.y).toBe(before?.y);
  await page.getByRole("button", { name: "Rol" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "holder", exact: true }).click();
  // filtro por rol en «Todas»
  await page.getByRole("navigation", { name: "Carpetas" }).getByText("Todas").click();
  await page.getByLabel("Filtrar por rol").selectOption("holder");
  await expect(page.getByText(/10 visibles/)).toBeVisible();
  await page.getByLabel("Seleccionar todas las visibles").uncheck().catch(() => {});
  await page.getByRole("button", { name: "Copiar direcciones" }).click();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  const lines = clip.split(/\r?\n/).filter(Boolean); // el portapapeles de Windows devuelve \r\n
  expect(lines).toHaveLength(10);
  const a = await api();
  const ws = (await json(a, "GET", "/wallets")).wallets as { address: string; role: string | null; label: string; folderIds: string[] }[];
  const lote = ws.filter((w) => w.label.startsWith("Lote"));
  expect(lote).toHaveLength(10);
  expect(lote.every((w) => w.role === "holder" && w.folderIds.length === 1)).toBe(true);
  expect(new Set(lines)).toEqual(new Set(lote.map((w) => w.address)));
});

test("Crear funder abre el formulario de una sola wallet", async ({ page }) => {
  await loginUi(page, "/wallets?folder=funders");
  await page.getByRole("button", { name: "Crear", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Crear funder" });
  await expect(dialog.getByLabel("Cantidad")).toHaveCount(0);
  await dialog.getByPlaceholder("Funder").fill("Tesorería E2E");
  await dialog.getByRole("button", { name: "Crear funder", exact: true }).click();
  await expect(dialog).toBeHidden();
  const a = await api();
  const wallets = (await json(a, "GET", "/wallets")).wallets as { label: string; kind: string }[];
  expect(wallets.filter((wallet) => wallet.kind === "funder" && wallet.label.startsWith("Tesorería E2E"))).toHaveLength(1);
});

test("E2E-17 · exportar una clave (sin volver a pedir la contraseña) queda en la actividad y no aparece en ningún log", async ({ page }) => {
  await loginUi(page, "/wallets");
  await page.getByLabel("Filtrar por rol").selectOption("holder");
  // seleccionar la primera wallet de la tabla
  await page.getByRole("row").first().getByRole("checkbox").check();
  await page.getByRole("button", { name: "Exportar" }).click();
  // la clave se muestra tapada y con temporizador
  const reveal = page.getByRole("dialog");
  await reveal.getByRole("button", { name: "Mostrar claves" }).click();
  const key = (await reveal.locator("code").first().textContent())?.trim() ?? "";
  expect(key).toMatch(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
  await reveal.getByRole("button", { name: "Cerrar y olvidar" }).click();
  // registro de actividad
  await page.goto("/activity");
  await expect(page.getByText(/Exportadas 1 claves/).first()).toBeVisible();
  // escaneo de logs: la clave no aparece
  for (const f of readdirSync(join(DATA_DIR, "logs"))) expect(readFileSync(join(DATA_DIR, "logs", f), "utf8")).not.toContain(key);
});
