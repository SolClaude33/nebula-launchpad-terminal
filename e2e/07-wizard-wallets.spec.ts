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
