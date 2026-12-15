import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { API_PORT } from "@nebula/shared";
import { currentProfile, dataDir } from "@nebula/shared/node";
import { buildApp } from "./app";
import { parseMasterKey } from "./signer";
import { installOutputScrub } from "./settings";

// lo que las librerías escriban por la terminal también pasa por la redacción (REVIEW-F1 P3-14)
installOutputScrub();

const profile = currentProfile();
const dir = dataDir(profile);

/**
 * NOX_MASTER_KEY (32 bytes, base64 o hex) abre la bóveda. En mainnet es obligatoria y nunca se genera sola.
 * Solo en el perfil `test` (desarrollo local y E2E), si falta, se usa una clave local en <datos>/dev-master.key.
 */
function masterKey() {
  const fromEnv = process.env.NOX_MASTER_KEY;
  if (fromEnv) {
    const k = parseMasterKey(fromEnv);
    if (!k) fail("NOX_MASTER_KEY no es válida: tienen que ser 32 bytes en base64 o 64 caracteres hex.");
    return k!;
  }
  if (profile !== "test") fail("Falta NOX_MASTER_KEY. Genérala una vez (p. ej. `node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\"`) y guárdala en las variables del servidor.");
  const file = join(dir, "dev-master.key");
  mkdirSync(dir, { recursive: true });
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString("base64"), { mode: 0o600 });
  return parseMasterKey(readFileSync(file, "utf8"))!;
}

/** Admin inicial (solo si la base no tiene cuentas). En `test` hay uno de desarrollo; fuera de `test`, solo por variables. */
function bootstrapAdmin() {
  const username = process.env.NOX_ADMIN_USERNAME;
  const password = process.env.NOX_ADMIN_PASSWORD;
  if (username && password) return { username, password, mustChangePassword: true };
  if (profile === "test") return { username: "admin", password: "nox-dev-password", mustChangePassword: false };
  return null;
}

function fail(msg: string): never {
  process.stderr.write(`Nox: ${msg}\n`);
  process.exit(1);
}

let built: Awaited<ReturnType<typeof buildApp>>;
try {
  built = await buildApp({ profile, dataDir: dir, masterKey: masterKey(), publicOrigin: process.env.NOX_PUBLIC_ORIGIN ?? null, bootstrapAdmin: bootstrapAdmin() });
} catch (e) {
  fail((e as Error).message);
}
const { app, ctx } = built;
if (!ctx.auth.hasUsers()) app.log.warn("No hay ninguna cuenta. Define NOX_ADMIN_USERNAME y NOX_ADMIN_PASSWORD y reinicia para crear el admin.");

// §7.3: copia automática diaria de la base (las claves van cifradas con la clave maestra, que no está en el volumen)
ctx.backups.start();

// NFR-SEC-003: la API solo escucha en loopback; desde fuera solo se llega a través de la web (Next) del mismo contenedor
await app.listen({ host: "127.0.0.1", port: Number(process.env.NEBULA_API_PORT ?? API_PORT) });
app.log.info({ profile, dataDir: dir }, "Nox API lista");

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
