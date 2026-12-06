// Setup de cada worktree nuevo de Orca (lo llama orca.yaml).
// 1) Copia .tools/ (Surfpool) desde la copia principal si falta; 2) pnpm install con el lockfile.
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

const r = spawnSync("pnpm", ["install", "--frozen-lockfile"], { stdio: "inherit", shell: true });
process.exit(r.status ?? 1);
