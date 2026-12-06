// Setup de cada worktree nuevo de Orca (lo llama orca.yaml).
// 1) Copia .tools/ (Surfpool) desde la copia principal si falta; 2) pnpm install con el lockfile;
// 3) genera los tipos de rutas de Next.
// ORCA_ROOT_PATH = copia principal del repo; el directorio actual = el worktree nuevo.
import { cpSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = process.env.ORCA_ROOT_PATH;
const here = process.cwd();

if (root && resolve(root) !== resolve(here)) {
  const src = join(root, ".tools");
  const dst = join(here, ".tools");
  if (existsSync(src) && !existsSync(dst)) {
    cpSync(src, dst, { recursive: true });
    console.log("orca-setup: .tools copiado desde la copia principal");
  }
}

const run = (args) => spawnSync("pnpm", args, { stdio: "inherit", shell: true }).status ?? 1;

const install = run(["install", "--frozen-lockfile"]);
if (install !== 0) process.exit(install);

// Tipos de rutas de Next (LayoutProps, PageProps…): .next/ y next-env.d.ts están en .gitignore,
// así que un worktree nuevo no los tiene y `pnpm typecheck` fallaría hasta el primer dev/build.
process.exit(run(["--filter", "web", "exec", "next", "typegen"]));
