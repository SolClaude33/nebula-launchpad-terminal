// REQ-LAUNCH-006: dirección de mint personalizada (vanity), generándola en local o importando su clave.
// - La búsqueda corre en worker_threads (vanity-worker.mjs) y se puede cancelar: el hilo principal sigue libre.
// - La clave encontrada o importada va directa a la bóveda (tabla mint_key) y se liga al borrador
//   (kv `vanityMint:<borrador>`). El dry-run la usa mientras el lanzamiento no se haya enviado nunca.
// - Nunca se reutiliza un mint gastado: se rechaza uno que ya exista en cadena o que use otro lanzamiento.
import { Worker } from "node:worker_threads";
import { availableParallelism } from "node:os";
import type { DB } from "./db";
import { kvGet, kvSet, logActivity } from "./db";
import { notFound } from "./owner";
import type { Vault } from "./signer";
import { parseSecret, VaultError } from "./signer";
import type { ChainManager } from "./chain-manager";
import { checkId, claimId } from "./client-ids";
import { generation, isActive } from "./active";

export const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Longitud total máxima (prefijo + sufijo): 5 caracteres ≈ 656 M intentos, ~1 h con 8 hilos. */
export const MAX_PATTERN = 5;
export const workerCount = () => Math.max(1, Math.min(8, availableParallelism() - 2));

/** Intentos esperados: por cada carácter, 58 / variantes válidas (1, o 2 sin distinguir mayúsculas). */
export function expectedAttempts(prefix: string, suffix: string, ci: boolean) {
  let n = 1;
  for (const c of prefix + suffix) {
    const variants = ci ? new Set([c.toLowerCase(), c.toUpperCase()].filter((v) => B58.includes(v))).size : B58.includes(c) ? 1 : 0;
    n *= 58 / Math.max(variants, 1);
  }
  return Math.round(n);
}

export function patternIssue(prefix: string, suffix: string, ci: boolean) {
  const all = prefix + suffix;
  if (!all) return "Indica un prefijo o un sufijo.";
  if (all.length > MAX_PATTERN) return `Como máximo ${MAX_PATTERN} caracteres entre prefijo y sufijo (cada uno más multiplica por ~58 el tiempo).`;
  for (const c of all) {
    const ok = ci ? B58.includes(c.toLowerCase()) || B58.includes(c.toUpperCase()) : B58.includes(c);
    if (!ok) return `«${c}» no existe en base58 (no se usan 0, O, I ni l).`;
  }
  // El primer carácter de una dirección de 32 bytes casi nunca es «1» (exigiría un byte inicial 0)
  if (prefix.startsWith("1")) return "Un prefijo que empieza por «1» es prácticamente imposible.";
  return null;
}

type Job = { userId: string; draftId: string; prefix: string; suffix: string; ci: boolean; status: "RUNNING" | "FOUND" | "CANCELLED" | "FAILED"; attempts: number; expected: number; startedAt: number; endedAt: number | null; address: string | null; error: string | null; workers: Worker[] };

/** Búsquedas a la vez: una por usuario y dos en total (cada una ocupa todos los hilos que le tocan). */
export const VANITY_PER_USER = 1;
export const VANITY_TOTAL = 2;

export class Vanity {
  /** Por `<usuario>:<borrador>`: el id del borrador lo elige el cliente. */
  private jobs = new Map<string, Job>();

  constructor(
    private db: () => DB,
    private vault: Vault,
    private chain: ChainManager,
    private log: (m: string) => void,
  ) {}

  private locked() {
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
  }

  /** El id del borrador no puede ser de otra cuenta (borrador o lanzamiento): 404 sin decir de quién. */
  private claim(userId: string, draftId: string, reserve = true) {
    // leer el estado no reserva el id (solo comprueba que no es de otra cuenta); escribir, sí
    (reserve ? claimId : checkId)(this.db(), "launch", draftId, userId, "Borrador no encontrado.");
    // owner: comprobación de que el id no es de otra cuenta
    const other = this.db().prepare("SELECT 1 FROM launch WHERE id = ? AND user_id != ? UNION ALL SELECT 1 FROM launch_draft WHERE id = ? AND user_id != ?").get(draftId, userId, draftId, userId);
    if (other) throw notFound("Borrador no encontrado.");
  }

  /** Borrador que ya se lanzó (o se está lanzando): su mint no se puede cambiar. */
  private launchedDraft(userId: string, draftId: string) {
    const r = this.db().prepare("SELECT status FROM launch WHERE id = ? AND user_id = ?").get(draftId, userId) as { status: string } | undefined;
    // owner: clave derivada de un id de borrador ya comprobado con claim()
    const sent = this.db().prepare("SELECT 1 FROM tx WHERE idempotency_key = ?").get(`launch:${draftId}:create`);
    return !!sent || (!!r && r.status !== "PREPARED" && r.status !== "FAILED");
  }

  bound(userId: string, draftId: string) {
    return (JSON.parse(kvGet(this.db(), `vanityMint:${userId}:${draftId}`) ?? "null") as { address: string } | null)?.address ?? null;
  }

  status(userId: string, draftId: string) {
    this.claim(userId, draftId, false);
    const j = this.jobs.get(`${userId}:${draftId}`);
    const elapsed = j ? ((j.endedAt ?? Date.now()) - j.startedAt) / 1000 : 0;
    return {
      bound: this.bound(userId, draftId),
      job: j ? { prefix: j.prefix, suffix: j.suffix, ci: j.ci, status: j.status, attempts: j.attempts, expected: j.expected, ratePerSec: elapsed > 0 ? Math.round(j.attempts / elapsed) : 0, elapsedSec: Math.round(elapsed), address: j.address, error: j.error } : null,
      workers: workerCount(),
    };
  }

  private assertEditable(userId: string, draftId: string) {
    this.claim(userId, draftId);
    if (this.launchedDraft(userId, draftId)) throw Object.assign(new Error("Este lanzamiento ya se envió: su mint no se puede cambiar."), { statusCode: 409 });
  }

  /** Comprueba que el mint no esté gastado ni en uso y lo liga al borrador (la clave ya está en la bóveda). */
  /** `still`: lo que tiene que seguir siendo cierto tras mirar la cadena (búsqueda no cancelada, cuenta activa). */
  private async bind(userId: string, draftId: string, address: string, still: () => boolean) {
    // owner: un mint no puede estar en dos lanzamientos, sean de quien sean
    const other = this.db().prepare("SELECT id FROM launch WHERE mint = ? AND id != ?").get(address, draftId);
    if (other) throw Object.assign(new Error("Ese mint ya lo usa otro lanzamiento."), { statusCode: 409 });
    if (await this.chain.get().reader.accountExists(address)) throw Object.assign(new Error("Ese mint ya existe en la cadena: no se puede volver a crear."), { statusCode: 409 });
    // la cancelaron o desactivaron la cuenta mientras se miraba la cadena: no se liga nada
    if (!still()) throw Object.assign(new Error("La búsqueda se canceló: el mint no se liga al borrador."), { statusCode: 409 });
    kvSet(this.db(), `vanityMint:${userId}:${draftId}`, JSON.stringify({ address }));
  }

  start(userId: string, draftId: string, p: { prefix: string; suffix: string; ci: boolean }) {
    this.locked();
    this.assertEditable(userId, draftId);
    const issue = patternIssue(p.prefix, p.suffix, p.ci);
    if (issue) throw Object.assign(new Error(issue), { statusCode: 400 });
    const key = `${userId}:${draftId}`;
    if (this.jobs.get(key)?.status === "RUNNING") throw Object.assign(new Error("Ya hay una búsqueda en marcha para este borrador."), { statusCode: 409 });
    const running = [...this.jobs.values()].filter((j) => j.status === "RUNNING");
    if (running.filter((j) => j.userId === userId).length >= VANITY_PER_USER) throw Object.assign(new Error("Ya tienes una búsqueda de mint vanity en marcha: espera a que termine o cancélala."), { statusCode: 429, code: "LIMIT" });
    if (running.length >= VANITY_TOTAL) throw Object.assign(new Error("Ahora mismo hay demasiadas búsquedas de mint vanity en el servidor. Prueba en unos minutos."), { statusCode: 429, code: "LIMIT" });
    const gen = generation(userId);
    const job: Job = { userId, draftId, ...p, status: "RUNNING", attempts: 0, expected: expectedAttempts(p.prefix, p.suffix, p.ci), startedAt: Date.now(), endedAt: null, address: null, error: null, workers: [] };
    this.jobs.set(key, job);
    const stop = (status: Job["status"], error: string | null = null) => {
      if (job.status !== "RUNNING") return;
      job.status = status;
      job.error = error;
      job.endedAt = Date.now();
      for (const w of job.workers) void w.terminate();
    };
    let finishing = false;
    for (let i = 0; i < workerCount(); i++) {
      const w = new Worker(new URL("./vanity-worker.mjs", import.meta.url), { workerData: p });
      job.workers.push(w);
      w.on("message", (m: { attempts: number; found?: { seed: string; pub: string } }) => {
        if (finishing) return;
        job.attempts += m.attempts;
        if (!m.found || job.status !== "RUNNING") return;
        // Se paran los hilos ya, pero el estado sigue RUNNING hasta que el mint está sellado y ligado: así quien
        // sondea nunca ve FOUND sin dirección
        finishing = true;
        for (const x of job.workers) void x.terminate();
        const sk = Buffer.concat([Buffer.from(m.found.seed, "hex"), Buffer.from(m.found.pub, "hex")]);
        void (async () => {
          try {
            const address = await this.vault.importMintKey(userId, sk);
            await this.bind(userId, draftId, address, () => job.status === "RUNNING" && isActive(this.db(), userId, gen));
            job.address = address;
            stop("FOUND");
            logActivity(this.db(), userId, "launch.vanity", `Mint vanity encontrado tras ${job.attempts.toLocaleString("es-ES")} intentos: ${address}`);
          } catch (e) {
            stop("FAILED", (e as Error).message);
          } finally {
            sk.fill(0);
          }
        })();
      });
      w.on("error", (e) => {
        if (finishing) return;
        this.log(`Vanity: un hilo falló: ${e.message}`);
        stop("FAILED", e.message);
      });
    }
    return this.status(userId, draftId);
  }

  private stopJob(j: { status: string; endedAt?: number | null; workers: { terminate(): unknown }[] }) {
    if (j.status !== "RUNNING") return;
    j.status = "CANCELLED";
    j.endedAt = Date.now();
    for (const w of j.workers) void w.terminate();
  }

  cancel(userId: string, draftId: string) {
    const j = this.jobs.get(`${userId}:${draftId}`);
    if (j) this.stopJob(j);
    return this.status(userId, draftId);
  }

  /**
   * Para todas las búsquedas (al bloquear o cerrar); con `userId`, solo las de esa cuenta (al desactivarla). Para
   * los trabajos directamente, sin mirar el borrador: el de un borrador ya borrado también se para.
   */
  /** Búsquedas en marcha en todo el servidor (el panel de admin). */
  runningCount() {
    return [...this.jobs.values()].filter((j) => j.status === "RUNNING").length;
  }

  cancelAll(userId?: string) {
    for (const j of [...this.jobs.values()]) if (!userId || j.userId === userId) this.stopJob(j);
  }

  async importKey(userId: string, draftId: string, secret: string) {
    this.locked();
    const gen = generation(userId);
    this.assertEditable(userId, draftId);
    const parsed = await parseSecret(secret);
    if ("error" in parsed) throw Object.assign(new Error(`Clave no válida: ${parsed.error}`), { statusCode: 400 });
    // owner: una clave de wallet nunca se usa como mint, y una dirección que ya es de otra cuenta (wallet o mint)
    // da el mismo 409 sin decir de quién ni de qué tipo; se mira antes de preguntar a la cadena
    const used = this.db().prepare("SELECT user_id, 'wallet' AS kind FROM wallet WHERE address = ? UNION ALL SELECT user_id, 'mint' AS kind FROM mint_key WHERE address = ?").get(parsed.address, parsed.address) as { user_id: string; kind: string } | undefined;
    if (used && used.user_id !== userId) {
      parsed.sk.fill(0);
      throw Object.assign(new Error("Esa clave ya está en uso."), { statusCode: 409, code: "KEY_IN_USE" });
    }
    if (used?.kind === "wallet") {
      parsed.sk.fill(0);
      throw Object.assign(new Error("Esa clave es de una wallet de la bóveda, no de un mint."), { statusCode: 400 });
    }
    if (await this.chain.get().reader.accountExists(parsed.address)) {
      parsed.sk.fill(0);
      throw Object.assign(new Error("Ese mint ya existe en la cadena: no se puede volver a crear."), { statusCode: 409 });
    }
    const address = await this.vault.importMintKey(userId, parsed.sk);
    await this.bind(userId, draftId, address, () => isActive(this.db(), userId, gen));
    logActivity(this.db(), userId, "launch.vanity", `Mint importado para el borrador: ${address}`);
    return this.status(userId, draftId);
  }

  /** Vuelve a un mint aleatorio (la clave vanity se queda en la bóveda, sin usar). */
  unbind(userId: string, draftId: string) {
    this.assertEditable(userId, draftId);
    kvSet(this.db(), `vanityMint:${userId}:${draftId}`, "null");
    return this.status(userId, draftId);
  }
}
