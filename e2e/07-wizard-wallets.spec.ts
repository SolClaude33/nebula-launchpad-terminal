// Las wallets creadas o importadas fuera del asistente (otra pantalla, otra pestaña) aparecen en su paso Wallets
// sin recargar la página: la lista se vuelve a pedir al volver a la ventana y al volver al asistente.
import { expect, test } from "@playwright/test";
import { loginApi, loginUi, makeWallets } from "./helpers";

test("el paso Wallets del asistente ve las wallets nuevas sin recargar", async ({ page }) => {
  await loginUi(page, "/launch/new?step=3");
  const manage = page.getByRole("link", { name: "Gestionar wallets" });
  await expect(manage).toBeVisible();
  const search = page.getByPlaceholder("Buscar por nombre o dirección");
  const a = await loginApi();

  // creada con el asistente abierto (otra pestaña): aparece al volver a la ventana
  const [w1] = await makeWallets(a, `Fresca A ${Date.now()} `, 1);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await search.fill(w1.label);
  await expect(page.getByText(w1.label, { exact: true })).toBeVisible();

  // creada mientras se está en Wallets: aparece al volver al asistente por la navegación de la app
  await manage.click();
  await page.waitForURL((u) => u.pathname === "/wallets");
  const [w2] = await makeWallets(a, `Fresca B ${Date.now()} `, 1);
  await page.goBack();
  await expect(manage).toBeVisible();
  await search.fill(w2.label);
  await expect(page.getByText(w2.label, { exact: true })).toBeVisible();
});

test("en Wallets se configura delay en ms y venta programada en números para Dev y Snipe", async ({ page }, info) => {
  const a = await loginApi();
  const tag = Date.now();
  const [dev, bundle, snipe] = await makeWallets(a, `WizW ${tag} `, 3);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await loginUi(page, "/launch/new?new=1&step=3");

  const search = page.getByPlaceholder("Buscar por nombre o dirección");
  await search.fill(`WizW ${tag}`);

  // Asignar Dev: los campos de venta en ms ya están visibles y escribir activa la casilla sola
  await page.getByRole("radiogroup", { name: `Papel de ${dev.label}` }).getByRole("radio", { name: "Dev", exact: true }).click();
  await page.getByLabel(`Milisegundos hasta la venta de ${dev.label}`).fill("5000");
  await expect(page.getByRole("checkbox", { name: `Venta programada de ${dev.label}` })).toBeChecked();
  await page.getByLabel(`Porcentaje de venta de ${dev.label}`).fill("50");

  // Asignar Bundle sin venta activa: la casilla sigue sin marcar, pero los campos en ms ya están visibles
  await page.getByRole("radiogroup", { name: `Papel de ${bundle.label}` }).getByRole("radio", { name: "Bundle", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: `Venta programada de ${bundle.label}` })).not.toBeChecked();
  await expect(page.getByLabel(`Milisegundos hasta la venta de ${bundle.label}`)).toBeVisible();

  // Asignar Snipe, escribir delay en ms (pasa solo a modo Pro) y programar venta por market cap (75 K$, 80 %)
  await page.getByRole("radiogroup", { name: `Papel de ${snipe.label}` }).getByRole("radio", { name: "Snipe", exact: true }).click();
  await page.getByLabel(`Delay antes de la compra de ${snipe.label}, en ms`).fill("1500");
  await page.getByRole("radiogroup", { name: `Tipo de venta de ${snipe.label}` }).getByRole("radio", { name: "K$", exact: true }).click();
  await page.getByLabel(`Market cap en miles de USD para la venta de ${snipe.label}`).fill("75");
  await expect(page.getByRole("checkbox", { name: `Venta programada de ${snipe.label}` })).toBeChecked();
  await page.getByLabel(`Porcentaje de venta de ${snipe.label}`).fill("80");

  // Se refleja en el catálogo lateral y no hay desborde horizontal a 1920×1080 ni 1280×720
  const catalog = page.getByRole("complementary", { name: "Catálogo del lanzamiento" });
  await expect(catalog).toContainText("50% · 5 s");
  await expect(catalog).toContainText("80% · $75K");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  await page.screenshot({ path: info.outputPath("wallets-1920.png") });
  await page.setViewportSize({ width: 1280, height: 720 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  await page.screenshot({ path: info.outputPath("wallets-1280.png") });

  // Y pasa intacto al paso Parámetros (en modo Pro, con la espera y ambas ventas)
  await page.getByRole("navigation", { name: "Pasos del lanzamiento" }).getByRole("button", { name: /Parámetros/ }).click();
  await expect(page.locator("#slippage")).toHaveValue("50");
  await page.getByRole("radio", { name: "Tabla", exact: true }).click();
  await expect(page.getByLabel(`Espera antes de la compra de ${snipe.label}`)).toHaveValue("1500");
  await expect(page.getByLabel(`Milisegundos desde la creación hasta la venta de ${dev.label}`)).toHaveValue("5000");
  await expect(page.getByLabel(`Porcentaje que vende ${dev.label}`)).toHaveValue("50");
  await expect(page.getByLabel(`Market cap, en miles de USD, al que vende ${snipe.label}`)).toHaveValue("75");
  await expect(page.getByLabel(`Porcentaje que vende ${snipe.label}`)).toHaveValue("80");

  // Simulación del plan con datos reales: Por operación, Reproducir/Pausar y Maximizar en <dialog> modal accesible
  await page.getByRole("radio", { name: "Gráfico", exact: true }).click();
  await expect(page.getByText("Simulación · sin otros compradores")).toBeVisible();
  await page.getByRole("radiogroup", { name: "Eje de la simulación" }).getByRole("radio", { name: "Por operación", exact: true }).click();
  await expect(page.getByRole("radiogroup", { name: "Eje de la simulación" }).getByRole("radio", { name: "Por operación", exact: true })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("button", { name: "Reproducir simulación" }).click();
  await page.getByRole("button", { name: "Pausar simulación" }).click().catch(() => {});
  await page.getByRole("button", { name: "Maximizar gráfico simulado" }).click();
  const simDialog = page.getByRole("dialog", { name: /Gráfico simulado|Simulación/ });
  await expect(simDialog).toBeVisible();
  // Escape cierra solo el modal y NO cierra el asistente
  await page.keyboard.press("Escape");
  await expect(simDialog).toBeHidden();
  await expect(page).toHaveURL(/\/launch\/new/);

  // Modo compacto comparte estado/prevuelo y «Corregir» hace fallback a Guiado si el campo no está montado
  await page.getByRole("radiogroup", { name: "Formato del asistente" }).getByRole("radio", { name: "Compacto", exact: true }).click();
  await expect(page.getByRole("complementary", { name: "Prevuelo y costes" })).toBeVisible();
  await expect(page.locator("#slippage")).toHaveValue("50");
  await page.getByRole("radiogroup", { name: "Formato del asistente" }).getByRole("radio", { name: "Guiado", exact: true }).click();

  // Regresión de edición múltiple: proteger la dev, preservar rango exacto para no seleccionadas y evitar ventas latentes
  await page.getByRole("navigation", { name: "Pasos del lanzamiento" }).getByRole("button", { name: /Wallets/ }).click();
  await search.fill(`WizW ${tag}`);
  await expect(page.getByRole("checkbox", { name: `${dev.label} protegida por ser dev` })).toBeDisabled();
  await page.getByRole("radiogroup", { name: "Compra por wallet" }).getByRole("radio", { name: "Rango", exact: true }).click();
  await page.locator("#rangeMin").fill("0,1");
  await page.getByLabel("Máximo, en SOL").fill("0,9");
  await page.getByRole("checkbox", { name: `Seleccionar ${snipe.label} para edición múltiple` }).check();
  const bulk = page.getByRole("region", { name: "Edición múltiple de wallets" });
  await expect(bulk).toBeVisible();
  await bulk.getByLabel("Monto SOL para edición múltiple").fill("0,45");
  await bulk.getByRole("button", { name: "Aplicar monto" }).click();
  // Bundle (no seleccionada) conserva su valor del rango (0,1), no fixedAmount (0,2)
  await expect(page.getByLabel(`SOL que compra ${bundle.label}`)).toHaveValue("0,1");
  await expect(page.getByLabel(`SOL que compra ${snipe.label}`)).toHaveValue("0,45");
  // Quitar papel a snipe (tenía venta activa) y volver a añadirlo a Snipe no revive su venta
  await bulk.getByRole("button", { name: "Quitar papel" }).click();
  await bulk.getByRole("button", { name: "A Snipe" }).click();
  await expect(page.getByRole("checkbox", { name: `Venta programada de ${snipe.label}` })).not.toBeChecked();

  // Cambiar la wallet dev desde el selector desactiva devSell para que no pase a la nueva dev
  await expect(page.getByRole("checkbox", { name: `Venta programada de ${dev.label}` })).toBeChecked();
  await page.getByRole("radiogroup", { name: `Papel de ${snipe.label}` }).getByRole("radio", { name: "Dev" }).click();
  await expect(page.getByRole("checkbox", { name: `Venta programada de ${snipe.label}` })).not.toBeChecked();

  // Pie de la barra lateral identifica v0.8.0
  await expect(page.getByRole("complementary", { name: "Navegación principal" })).toContainText("v0.9.0");
});
