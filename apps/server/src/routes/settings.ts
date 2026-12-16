import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { JITO_MIN_TIP_SOL, PutSettingsBody, type ActivityDto, type SettingsDto } from "@nebula/shared";
import type { Ctx } from "../app";
import { audit, kvSet, logActivity } from "../db";
import { VaultError } from "../signer";
import { hasSecret, isUserSetting, remember, saveUserSettings, settingsFor, splitRpcKey, storedSettings, USER_SETTING_KEYS, type SecretName } from "../settings";
import { JITO_MIN_TIP_LAMPORTS } from "../chain/jito";
import { normalizeGrpcEndpoint, sameOrigin } from "../chain/grpc";
import { solToLamports } from "../chain/types";
import { testIpfsKey } from "../ipfs";
import { diagnostics } from "../diagnostics";
import { requireAdmin } from "../auth";
import type { SessionUser } from "@nebula/shared";

export const settingsRoutes =
  (ctx: Ctx): FastifyPluginAsync =>
  async (app) => {
    app.addHook("preHandler", async () => {
      if (!ctx.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    });

    // Multiusuario: el admin ve todo (con lo global); una cuenta normal, sus preferencias y lo que la interfaz
    // necesita saber de lo global (Jito activado, snipe anticipado permitido). Nunca URLs del RPC ni si hay claves.
    // El rol se mira en la base al leer, no en la foto de la sesión: un admin degradado mientras llegaba el cuerpo
    // de un PUT de preferencias no recibe la vista global.
    const read = (user: SessionUser, sessionId: string | null): SettingsDto => {
      const db = ctx.db();
      const s = settingsFor(db, user.id);
      if (user.role === "admin" && ctx.auth.adminSessionAlive(sessionId)) {
        return { ...s, ipfsKeySet: hasSecret(db, "ipfsKey"), rpcKeySet: hasSecret(db, "rpcKey"), rpcBackupKeySet: hasSecret(db, "rpcBackupKey"), grpcTokenSet: hasSecret(db, "grpcToken") };
      }
      return { ...Object.fromEntries(USER_SETTING_KEYS.map((k) => [k, s[k]])), jitoEnabled: s.jitoEnabled, snipeEarly: s.snipeEarly } as SettingsDto;
    };

    app.get("/settings", async (req) => read(req.user!, req.sessionId));

    // REQ-SET-002: los secretos van cifrados dentro de la bóveda, nunca a .env ni a texto plano.
    // Una URL de RPC con la credencial dentro se parte: la URL queda con {key} y la credencial va a la bóveda.
    app.put("/settings", async (req) => {
      const body = PutSettingsBody.parse(req.body);
      const db = ctx.db();
      const me = req.user!;
      // Preferencias de la cuenta (cualquiera) aparte de lo global (solo el admin): una cuenta normal que toca algo
      // global recibe 403 y no se guarda nada
      const prefs = Object.fromEntries(Object.entries(body).filter(([k]) => isUserSetting(k)));
      const { ipfsKey, rpcKey, rpcBackupKey, grpcToken, grpcExpectedOrigin, ...plain } = Object.fromEntries(Object.entries(body).filter(([k]) => !isUserSetting(k))) as typeof body;
      if (Object.keys(plain).length || ipfsKey !== undefined || rpcKey !== undefined || rpcBackupKey !== undefined || grpcToken !== undefined || grpcExpectedOrigin !== undefined) {
        requireAdmin(me);
        // la foto de la sesión es de cuando llegó la petición: tras leer el cuerpo se vuelve a mirar en la base
        ctx.auth.assertAdminSession(req.sessionId);
      }
      const secrets: [SecretName, string | undefined][] = [
        ["ipfsKey", ipfsKey?.trim()],
        ["rpcKey", rpcKey?.trim()],
        ["rpcBackupKey", rpcBackupKey?.trim()],
        ["grpcToken", grpcToken?.trim()],
      ];
      const setSecret = (name: SecretName, v: string | undefined) => secrets.splice(secrets.findIndex((s) => s[0] === name), 1, [name, v]);
      for (const [field, secret] of [
        ["rpcPrimaryHttp", "rpcKey"],
        ["rpcPrimaryWs", "rpcKey"],
        ["rpcBackupHttp", "rpcBackupKey"],
        ["rpcBackupWs", "rpcBackupKey"],
      ] as const) {
        const v = plain[field];
        if (v === undefined) continue;
        const s = splitRpcKey(v);
        plain[field] = s.url;
        if (s.key) {
          const cur = secrets.find((x) => x[0] === secret)![1];
          if (cur && cur !== s.key) throw Object.assign(new Error("La URL lleva una clave distinta de la indicada en el campo de clave."), { statusCode: 400 });
          setSecret(secret, s.key);
        }
      }
      const prevGrpcEndpoint = storedSettings(db).grpcEndpoint?.trim() || "";
      const curGrpcTok = secrets.find((x) => x[0] === "grpcToken")![1];
      if (grpcExpectedOrigin !== undefined && grpcExpectedOrigin.trim() !== prevGrpcEndpoint) {
        throw Object.assign(new Error("El endpoint gRPC cambió en otra pestaña. Recarga la página antes de guardar el token."), { statusCode: 409 });
      }
      if (curGrpcTok && plain.grpcEndpoint === undefined) {
        // Rotar o guardar un grpcToken exige vincularlo explícitamente a un origen (para que nunca se aplique sobre otro cambiado en paralelo)
        if (!prevGrpcEndpoint || grpcExpectedOrigin === undefined) {
          throw Object.assign(new Error("Indica el endpoint gRPC (o recarga la página) al guardar o rotar el token."), { statusCode: 409 });
        }
      }
      if (plain.grpcEndpoint !== undefined) {
        if (plain.grpcEndpoint === "") {
          // Al apagar gRPC se borra también el token anterior para que un nuevo destino posterior nunca lo herede
          if (curGrpcTok === undefined) setSecret("grpcToken", "");
        } else {
          const norm = normalizeGrpcEndpoint(plain.grpcEndpoint, ctx.profile, curGrpcTok);
          plain.grpcEndpoint = norm.url;
          if (norm.token) {
            if (curGrpcTok && curGrpcTok !== norm.token) throw Object.assign(new Error("La URL de gRPC lleva un token distinto del indicado en el campo de token."), { statusCode: 400 });
            setSecret("grpcToken", norm.token);
          } else if (curGrpcTok === undefined && !(prevGrpcEndpoint && sameOrigin(norm.url, prevGrpcEndpoint))) {
            // Exigir coincidencia positiva de origen para conservar un token guardado: A → apagado → B o A → B nunca hereda el secreto de A
            setSecret("grpcToken", "");
          }
        }
      }
      // F2 · bloque 5: con Jito activo, la propina tiene que llegar al mínimo que acepta Jito (1.000 lamports)
      const next = { ...settingsFor(db, me.id), ...plain, ...prefs };
      if (next.jitoEnabled && !(solToLamports(next.jitoTipSol) >= JITO_MIN_TIP_LAMPORTS)) throw Object.assign(new Error(`La propina de Jito tiene que ser al menos ${JITO_MIN_TIP_SOL.toLocaleString("es-ES", { maximumFractionDigits: 9 })} SOL (1.000 lamports).`), { statusCode: 400 });
      if (next.jitoBundleTipSol > 0 && solToLamports(next.jitoBundleTipSol) < JITO_MIN_TIP_LAMPORTS) throw Object.assign(new Error(`La propina del bundle de lanzamiento tiene que ser 0 (la misma que el resto) o al menos ${JITO_MIN_TIP_SOL.toLocaleString("es-ES", { maximumFractionDigits: 9 })} SOL.`), { statusCode: 400 });
      // Cifrar todos los secretos antes de abrir la transacción (si falla el cifrado, no se escribe nada en la base)
      const sealedSecrets: [SecretName, Buffer | null][] = [];
      const changedSecrets: string[] = [];
      for (const [name, value] of secrets) {
        if (value === undefined) continue;
        changedSecrets.push(name);
        if (value === "") sealedSecrets.push([name, null]);
        else {
          remember(value);
          sealedSecrets.push([name, ctx.vault.sealSecret(name, value)]);
        }
      }
      // REQ-LOG-001: se registran los nombres de lo que cambió, nunca los valores de los secretos
      const names = [...Object.keys(prefs), ...Object.keys(plain), ...changedSecrets.map((n) => `${n} (secreto)`)];
      const globalNames = names.filter((n) => !isUserSetting(n));
      db.transaction(() => {
        if (Object.keys(plain).length) kvSet(db, "settings", JSON.stringify({ ...storedSettings(db), ...plain }));
        if (Object.keys(prefs).length) saveUserSettings(db, me.id, prefs);
        for (const [name, cipher] of sealedSecrets) {
          if (cipher === null) db.prepare("DELETE FROM setting_secret WHERE name = ?").run(name);
          else db.prepare("INSERT INTO setting_secret(name, ciphertext) VALUES(?, ?) ON CONFLICT(name) DO UPDATE SET ciphertext = excluded.ciphertext").run(name, cipher);
        }
        logActivity(db, me.id, "settings.update", `Ajustes cambiados: ${names.join(", ")}`);
        if (globalNames.length) audit(db, me.id, "settings.global", `Ajustes globales cambiados: ${globalNames.join(", ")}`);
      })();
      // la priority fee y la propina se leen en cada envío (por cuenta): no hace falta reconectar
      if (Object.keys(plain).some((k) => k.startsWith("rpc") || k.startsWith("grpc")) || changedSecrets.some((n) => n.startsWith("rpc") || n.startsWith("grpc"))) {
        ctx.live.stopAll();
        ctx.chain.reload();
      }
      return read(me, req.sessionId);
    });

    // Comprueba la clave de Pinata guardada (o una nueva sin guardarla) contra su endpoint de autenticación
    app.post("/settings/ipfs/test", async (req) => {
      // Pinata es global: solo el admin la prueba (ni siquiera se dice a otra cuenta si hay una clave guardada)
      requireAdmin(req.user);
      ctx.auth.assertAdminSession(req.sessionId);
      const { key } = z.object({ key: z.string().max(2000).optional() }).parse(req.body ?? {});
      return testIpfsKey(ctx, key?.trim() || undefined);
    });

    // Comprueba la conexión de Yellowstone gRPC (guardada o nueva sin guardar), solo admin
    app.post("/settings/grpc/test", async (req) => {
      requireAdmin(req.user);
      ctx.auth.assertAdminSession(req.sessionId);
      const { endpoint, token } = z.object({ endpoint: z.string().max(500).optional(), token: z.string().max(500).optional() }).parse(req.body ?? {});
      return ctx.chain.testGrpc({ endpoint: endpoint?.trim(), token: token !== undefined ? token.trim() : undefined });
    });

    // REQ-LOG-001: diagnóstico con los secretos redactados (se descarga como JSON)
    // Multiusuario: el diagnóstico lleva datos de todas las cuentas; solo el admin (se reducirá a agregados en el bloque 2)
    app.get("/diagnostics", async (req, reply) => {
      requireAdmin(req.user);
      ctx.auth.assertAdminSession(req.sessionId);
      const name = `nebula-diagnostico-${ctx.profile}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
      return reply.header("content-type", "application/json; charset=utf-8").header("content-disposition", `attachment; filename="${name}"`).send(diagnostics(ctx, req.user!.id));
    });

    // §7.3 / multiusuario (revisión de Codex, punto 2): las copias automáticas diarias siguen en el volumen, pero la
    // API ya no las lista, ni las descarga, ni restaura: la base lleva las wallets de todos los usuarios.

    // REQ-LOG-001: registro de actividad local, paginado
    app.get("/activity", async (req) => {
      const { before, limit, kind } = z.object({ before: z.coerce.number().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), kind: z.string().max(40).optional() }).parse(req.query);
      const where: string[] = ["user_id = ?"];
      const args: (string | number)[] = [req.user!.id];
      if (before) where.push("id < ?"), args.push(before);
      if (kind) where.push("(kind = ? OR kind LIKE ?)"), args.push(kind, `${kind}.%`);
      const rows = ctx.db().prepare(`SELECT id, at, kind, detail FROM activity_log ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`).all(...args, limit) as ActivityDto[]; // owner: el primer filtro de where es user_id
      return { items: rows };
    });
  };
