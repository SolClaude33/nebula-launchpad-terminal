// E2E-25 panel de administrador con dos cuentas (docs/MULTIUSUARIO.md, bloque 4):
// - el admin crea una cuenta; esa entra con la temporal, la cambia y solo ve lo suyo; desactivarla la saca;
//   restablecerla le da el aviso;
// - dos pestañas del mismo navegador: cambiar de cuenta en una recarga la otra y su borrador no se mezcla;
// - los montos de los botones del Live son de cada cuenta en el mismo navegador.
import { expect, test, type Browser, type Page } from "@playwright/test";
import { api, json, loginUi, PW, shared, USER } from "./helpers";

test.describe.configure({ mode: "serial" });

const B_USER = `bruno${Date.now() % 100_000}`;
const B_PW = "otra contraseña de la suite e2e";
const ORIGIN = { origin: "http://127.0.0.1:4317" };

async function login(page: Page, user: string, pw: string) {
  await page.goto("/login");
  await page.locator("#username").fill(user);
  await page.locator("#password").fill(pw);
  await page.keyboard.press("Enter");
}

async function logoutUi(page: Page) {
  await page.goto("/settings");
  await page.getByRole("button", { name: "Cerrar sesión" }).first().click();
  await page.waitForURL(/\/login/);
}

/** Abre la temporal que acaba de dar el panel, la devuelve y cierra el aviso. */
async function takeTemp(page: Page) {
  const field = page.locator("#temp-pw");
  await expect(field).toBeVisible();
  const temp = await field.inputValue();
  expect(temp.length).toBeGreaterThanOrEqual(20);
  await page.getByRole("button", { name: "Hecho" }).click();
  await expect(field).toHaveCount(0);
  return temp;
}

const newPage = async (browser: Browser) => (await browser.newContext({ baseURL: "http://127.0.0.1:4317", viewport: { width: 1440, height: 900 } })).newPage();

test("E2E-25 · el admin crea una cuenta, esa solo ve lo suyo; desactivarla la saca y restablecerla le da el aviso", async ({ browser }) => {
  const admin = await newPage(browser);
  await loginUi(admin, "/admin");
  await expect(admin.getByRole("heading", { name: "Administración", level: 1 })).toBeVisible();
  await expect(admin.getByRole("link", { name: "Administración" })).toBeVisible();

  // una wallet del admin que la otra cuenta no debe ver
  const a = await api();
  const mine = (await json(a, "POST", "/wallets", { count: 1, labelPrefix: "Solo-del-admin" })).wallets.find((w: { label: string }) => w.label.startsWith("Solo-del-admin"));

  await admin.getByRole("button", { name: "Nueva cuenta" }).click();
  await admin.locator("#new-username").fill(B_USER);
  await admin.getByRole("button", { name: "Crear cuenta" }).click();
  const temp = await takeTemp(admin);
  const row = admin.getByRole("row", { name: new RegExp(B_USER) });
  await expect(row.getByText("contraseña temporal")).toBeVisible();

  // la otra cuenta, en otro navegador: con la temporal solo puede cambiarla
  const b = await newPage(browser);
  await login(b, B_USER, temp);
  await b.waitForURL(/\/account\/password/, { timeout: 30_000 });
  await expect(b.getByText("restablecida por el administrador")).toHaveCount(0);
  await b.locator("#current").fill(temp);
  await b.locator("#pw").fill(B_PW);
  await b.locator("#pw2").fill(B_PW);
  await b.getByRole("button", { name: "Guardar y entrar" }).click();
  await b.waitForURL((u) => u.pathname === "/", { timeout: 60_000 });
  await expect(b.getByRole("link", { name: new RegExp(`Cuenta: ${B_USER}`) })).toBeVisible();
  // sin enlace al panel, y la API le dice que no
  await expect(b.getByRole("link", { name: "Administración" })).toHaveCount(0);
  expect((await b.request.get("/api/admin/users")).status()).toBe(403);
  // nada del admin: ni en la lista de wallets ni por la API
  const listed = b.waitForResponse((r) => new URL(r.url()).pathname === "/api/wallets");
  await b.goto("/wallets");
  await listed;
  await expect(b.getByText("Solo-del-admin")).toHaveCount(0);
  const bw = await (await b.request.get("/api/wallets")).json();
  expect(JSON.stringify(bw)).not.toContain(mine.address);

  // el panel la ve con su sesión, sin direcciones
  await admin.getByRole("button", { name: "Actualizar" }).click();
  await expect(row.getByText("contraseña temporal")).toHaveCount(0);
  await expect(row.locator("td").nth(2)).toHaveText("1"); // sesiones
  await expect(admin.getByText(mine.address)).toHaveCount(0);

  // desactivarla la saca en su siguiente petición
  await admin.getByRole("button", { name: `Desactivar la cuenta ${B_USER}` }).click();
  await admin.getByRole("dialog").getByRole("button", { name: "Desactivar" }).click();
  await expect(row.getByText("desactivada")).toBeVisible();
  await b.goto("/wallets");
  await b.waitForURL(/\/login/, { timeout: 30_000 });
  await login(b, B_USER, B_PW);
  await expect(b.getByText("Usuario o contraseña incorrectos.")).toBeVisible();

  // reactivarla y restablecerle la contraseña: entra con la nueva temporal y ve el aviso
  await admin.getByRole("button", { name: `Reactivar la cuenta ${B_USER}` }).click();
  await admin.getByRole("dialog").getByRole("button", { name: "Reactivar" }).click();
  await expect(row.getByText("desactivada")).toHaveCount(0);
  await admin.getByRole("button", { name: `Restablecer la contraseña de ${B_USER}` }).click();
  await admin.getByRole("dialog").getByRole("button", { name: "Restablecer" }).click();
  const temp2 = await takeTemp(admin);
  await b.waitForTimeout(1_100); // el intento fallido de antes deja 1 s de espera
  await login(b, B_USER, temp2);
  await b.waitForURL(/\/account\/password/, { timeout: 30_000 });
  await expect(b.getByText("Tu contraseña fue restablecida por el administrador.")).toBeVisible();
  await b.locator("#current").fill(temp2);
  await b.locator("#pw").fill(B_PW);
  await b.locator("#pw2").fill(B_PW);
  await b.getByRole("button", { name: "Guardar y entrar" }).click();
  await b.waitForURL((u) => u.pathname === "/", { timeout: 60_000 });

  // el registro del sistema lo cuenta, sin las temporales
  await admin.getByRole("button", { name: "Actualizar" }).click();
  const log = admin.getByRole("region", { name: "Registro del sistema" });
  await expect(log.getByText(`Contraseña de ${B_USER} restablecida`, { exact: false })).toBeVisible();
  await expect(log.getByText(temp2)).toHaveCount(0);
  await admin.context().close();
  await b.context().close();
});

test("E2E-25 · dos pestañas: cambiar de cuenta en una recarga la otra y lo que se escribió en ella no acaba en la otra cuenta", async ({ browser }) => {
  // un borrador nuevo, aún sin guardar: su primer autoguardado con la cookie de otra cuenta lo crearía en esa cuenta
  const tab1 = await newPage(browser);
  await loginUi(tab1, "/launch/new?new=1&step=2");
  await expect(tab1.locator("#name")).toBeVisible();
  const a = await api();

  // en otra pestaña del mismo navegador se cambia a la otra cuenta
  const tab2 = await tab1.context().newPage();
  await logoutUi(tab2);
  await login(tab2, B_USER, B_PW);
  await tab2.waitForURL((u) => u.pathname === "/", { timeout: 30_000 });

  // la primera pestaña sigue creyendo ser el admin: su autoguardado no se envía y se recarga ya como la otra cuenta
  const name = `Escrito como A ${Date.now() % 10_000}`;
  const saved = tab1.waitForResponse((r) => /\/api\/drafts\//.test(new URL(r.url()).pathname) && r.request().method() === "PUT");
  await tab1.locator("#name").fill(name);
  expect((await saved).status()).toBe(409);
  await expect(tab1.getByRole("link", { name: new RegExp(`Cuenta: ${B_USER}`) })).toBeVisible({ timeout: 20_000 });
  expect(JSON.stringify(await (await tab2.request.get("/api/drafts")).json())).not.toContain(name);
  expect(JSON.stringify(await json(a, "GET", "/drafts"))).not.toContain(name);
  await tab1.context().close();
});

test("E2E-25 · los montos de los botones del Live son de cada cuenta en el mismo navegador", async ({ browser }) => {
  const mint = shared.get().liveMint as string | undefined;
  test.skip(!mint, "Necesita el token de 04-live (corre la suite completa o 01 + 04 + 06)");
  const page = await newPage(browser);
  const first = page.getByRole("textbox", { name: "Monto de compra 1, en SOL" });
  const edit = async () => {
    await page.goto(`/t/${mint}`);
    await page.getByRole("button", { name: /Montos de los botones/ }).click();
    await expect(first).toBeVisible();
  };

  await loginUi(page, "/");
  await edit();
  await first.fill("0,07");
  await page.getByRole("button", { name: /Listo/ }).click();

  // la otra cuenta, en el mismo navegador, necesita una wallet para ver la tabla
  await logoutUi(page);
  await login(page, B_USER, B_PW);
  await page.waitForURL((u) => u.pathname === "/", { timeout: 30_000 });
  const r = await page.request.post("/api/wallets", { data: { count: 1, labelPrefix: "B" }, headers: ORIGIN });
  expect(r.ok(), await r.text()).toBe(true);
  await edit();
  await expect(first).toHaveValue("0,05");

  // y de vuelta al admin, sigue su valor
  await logoutUi(page);
  await login(page, USER, PW);
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30_000 });
  await edit();
  await expect(first).toHaveValue("0,07");
  await page.context().close();
});
