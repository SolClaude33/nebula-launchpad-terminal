// Proceso principal del servicio. Los dos hijos son Node directamente, sin shell ni gestores intermedios.
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

function port(name, fallback) {
  const raw = process.env[name] ?? fallback;
  if (!/^[1-9]\d{0,4}$/.test(raw) || Number(raw) > 65535) throw new Error(`Puerto inválido en ${name}`);
  return raw;
}

const webPort = port("PORT", "8080");
const apiPort = port("NEBULA_API_PORT", "4318");
if (webPort === apiPort) throw new Error("PORT y NEBULA_API_PORT deben ser distintos");
const profile = process.env.NEBULA_PROFILE;
if (profile !== "mainnet" && profile !== "test") throw new Error("Define NEBULA_PROFILE explícitamente");
if (process.env.RAILWAY_ENVIRONMENT_ID && profile !== "mainnet") throw new Error("El administrador de test es solo para pruebas locales");
if (!process.env.NEBULA_DATA_DIR) throw new Error("Falta NEBULA_DATA_DIR para los datos persistentes");
if (!process.env.NOX_PUBLIC_ORIGIN || (profile === "mainnet" && !process.env.NOX_PUBLIC_ORIGIN.startsWith("https://"))) {
  throw new Error("Define NOX_PUBLIC_ORIGIN con el origen público (HTTPS obligatorio en mainnet)");
}

const env = { ...process.env, NODE_ENV: "production", NEBULA_API_PORT: apiPort };
const children = new Set();
let stopping = false;

function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
  }, 8000).unref();
}

process.on("SIGTERM", () => stop(0));
process.on("SIGINT", () => stop(0));

function start(app, args, childEnv) {
  const child = spawn(process.execPath, args, {
    cwd: new URL(`../apps/${app}/`, import.meta.url),
    stdio: "inherit",
    env: childEnv,
  });
  children.add(child);
  child.once("error", (error) => {
    console.error(`Nox: error en ${app} (${error.code})`);
    stop(1);
  });
  child.once("exit", (code, signal) => {
    children.delete(child);
    if (stopping) return;
    console.error(`Nox: ${app} terminó inesperadamente (${signal ?? code})`);
    stop(1);
  });
}

start("server", ["--import", "tsx", "src/main.ts"], env);
const deadline = Date.now() + 90_000;
while (!stopping) {
  if (Date.now() >= deadline) {
    console.error("Nox: la API no estuvo lista en 90 segundos");
    stop(1);
    break;
  }
  try {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/health`, { signal: AbortSignal.timeout(1500), redirect: "error" });
    const health = await res.json();
    if (res.ok && health.ok && health.profile === profile) break;
  } catch {
    // La API aún está abriendo la base y comprobando la clave.
  }
  await sleep(250);
}

if (!stopping) {
  delete env.NOX_MASTER_KEY;
  delete env.NOX_ADMIN_USERNAME;
  delete env.NOX_ADMIN_PASSWORD;
  start("web", ["node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0", "--port", webPort], env);
}
