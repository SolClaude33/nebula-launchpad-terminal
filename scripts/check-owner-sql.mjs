// Multiusuario (docs/MULTIUSUARIO.md): toda consulta SQL del servidor que toque una tabla con dueño tiene que
// filtrar o escribir `user_id`. Si no hace falta (la fila ya llegó filtrada, la busca un id que acaba de
// comprobarse, o es una tarea del sistema que recorre todo), se marca en la misma línea o en la anterior con un
// comentario `// owner: <motivo>`. Uso: node scripts/check-owner-sql.mjs  (sale con 1 si hay alguna sin marcar).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const SRC = join(ROOT, "apps", "server", "src");
const TABLES = ["wallet", "folder", "task", "mint_key", "operation", "address_book", "launch", "launch_draft", "preset", "tracked", "trade_order", "claim", "reclaim", "activity_log", "tx", "project_wallet"];
const STMT = new RegExp(`\\b(FROM|JOIN|INTO|UPDATE|DELETE\\s+FROM)\\s+(${TABLES.join("|")})\\b(?!_)`, "i");

const files = [];
(function walk(dir) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (p.endsWith(".ts")) files.push(p);
  }
})(SRC);

const problems = [];
for (const file of files) {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  // dentro de db.ts solo cuentan las funciones, no el texto de las migraciones
  const migEnd = file.endsWith("db.ts") ? lines.findIndex((l) => l.startsWith("export const MULTIUSER_MIGRATION")) : -1;
  for (let i = 0; i < lines.length; i++) {
    if (i < migEnd) continue;
    const m = STMT.exec(lines[i]);
    if (!m) continue;
    // la sentencia puede seguir en las líneas siguientes (SQL en varias líneas): hasta que se cierre la cadena
    let text = lines[i];
    for (let j = i + 1; j < Math.min(lines.length, i + 8) && !/["`]\s*\)/.test(lines[j - 1]); j++) text += `\n${lines[j]}`;
    const marked = /\/\/\s*owner:/.test(lines[i]) || /\/\/\s*owner:/.test(lines[i - 1] ?? "");
    if (!/\buser_id\b/.test(text) && !marked) problems.push(`${relative(ROOT, file)}:${i + 1}  ${m[1].toUpperCase()} ${m[2]}  ${lines[i].trim().slice(0, 120)}`);
  }
}

if (problems.length) {
  console.log(`${problems.length} consultas sobre tablas con dueño sin user_id ni «// owner:»:\n`);
  console.log(problems.join("\n"));
  process.exit(1);
}
console.log("Todas las consultas sobre tablas con dueño filtran por user_id o están justificadas.");
