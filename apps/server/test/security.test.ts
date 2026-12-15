import { afterEach, describe, expect, it } from "vitest";
import { networkInterfaces } from "node:os";
import { connect } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { b58encode } from "../src/base58";
import { HOST, makeApp, ORIGIN, PW } from "./helpers";
import { logActivity } from "../src/db";

type App = Awaited<ReturnType<typeof makeApp>>;
const apps: App[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.app.close();
});

describe("NFR-SEC-003 · E2E-21 protección de la API local", () => {
  it("rechaza sin sesión, con Host ajeno (DNS rebinding) y con Origin ajeno", async () => {
    const a = await makeApp();
    apps.push(a);
    const cookie = a.ctx.cookie;
    const inj = (headers: Record<string, string>, method: "GET" | "POST" = "GET", url = "/api/auth/me") => a.app.inject({ method, url, headers }).then((r) => r.statusCode);
    expect(await inj({ host: "127.0.0.1:4318" })).toBe(401);
    expect(await inj({ host: "127.0.0.1:4318", cookie: "nox_session=" + "x".repeat(43) })).toBe(401);
    expect(await inj({ host: "evil.example:4318", cookie })).toBe(403);
    expect(await inj({ host: "127.0.0.1:4318", origin: "https://evil.example", cookie })).toBe(403);
    expect(await inj({ host: "127.0.0.1:4318", cookie }, "POST", "/api/auth/logout")).toBe(403); // mutación sin Origin
    expect(await inj({ host: "127.0.0.1:4318", cookie })).toBe(200);
  });

  it("solo escucha en loopback: la IP de la red local no responde", async () => {
    const a = await makeApp();
    apps.push(a);
    await a.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (a.app.server.address() as { port: number }).port;
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((i) => i && i.family === "IPv4" && !i.internal)?.address;
    expect(lan, "no hay interfaz de red externa para probar").toBeTruthy();
    const result = await new Promise<string>((res) => {
      const s = connect({ host: lan!, port, timeout: 1500 });
      s.on("connect", () => (s.destroy(), res("open")));
      s.on("error", (e: NodeJS.ErrnoException) => res(e.code ?? "error"));
      s.on("timeout", () => (s.destroy(), res("timeout")));
    });
    expect(result).not.toBe("open");
  });
});

describe("NFR-SEC-004 · E2E-17 nada secreto en los logs", () => {
  it("tras exportar claves y fallar contraseñas, el log no contiene claves, contraseñas ni la sesión", async () => {
    const a = await makeApp();
    apps.push(a);
    const ids = (await a.call("POST", "/api/wallets", { count: 2 })).json.created;
    await a.request(null, "POST", "/api/auth/login", { username: "admin", password: "contraseña-mala-xyz" });
    const keys = (await a.call("POST", "/api/wallets/export", { ids })).json.keys as { secretKey: string }[];
    await a.call("PUT", "/api/settings", { rpcKey: "helius-api-key-confidencial" });
    // Aunque alguien intente registrar secretos por error, la redacción los tapa
    a.app.log.info({ password: PW, keys, body: { secretKey: keys[0].secretKey } }, "intento de registrar secretos");
    const log = readFileSync(join(a.dataDir, "logs", "nebula.log"), "utf8");
    expect(log.length).toBeGreaterThan(0);
    for (const k of keys) expect(log).not.toContain(k.secretKey);
    for (const s of [PW, "contraseña-mala-xyz", "helius-api-key-confidencial", a.ctx.cookie.split("=")[1]]) expect(log).not.toContain(s);
    expect(log).toContain("[redactado]");
    const activity = (await a.call("GET", "/api/activity")).json.items as { kind: string }[];
    expect(activity.some((i) => i.kind === "wallets.export")).toBe(true);
  });
});

describe("REQ-LOG-001 · Exportar diagnóstico", () => {
  it("el archivo trae estado y actividad, pero ni el log técnico (es de todas las cuentas) ni claves de wallets ni secretos de Ajustes ni el token", async () => {
    const a = await makeApp();
    apps.push(a);
    const ids = (await a.call("POST", "/api/wallets", { count: 2 })).json.created;
    const keys = (await a.call("POST", "/api/wallets/export", { ids })).json.keys as { secretKey: string }[];
    const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwaW5hdGEifQ.c2VjcmV0by1kZS1waW5hdGE";
    await a.call("PUT", "/api/settings", { ipfsKey: JWT, rpcPrimaryHttp: "http://127.0.0.1:8899/?api-key=clave-rpc-confidencial-77" });
    // el log técnico no sale en el archivo: una línea marcada que sí está en el log no aparece
    a.app.log.warn("marca-del-log-tecnico-4471");
    // Peor caso: un secreto escrito en un texto que sí se exporta (la actividad del admin), no en un campo con nombre
    logActivity(a.ctx.db(), a.ctx.uid, "test.leak", `depuración accidental ${keys[0].secretKey} ${JWT} https://x.example/?api-key=otra-credencial-99`);
    logActivity(a.ctx.db(), a.ctx.uid, "test.leak", `array accidental [${Array.from({ length: 64 }, (_, i) => i).join(",")}]`);
    const r = await a.app.inject({ method: "GET", url: "/api/diagnostics", headers: { host: HOST, origin: ORIGIN, cookie: a.ctx.cookie } });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-disposition"]).toMatch(/attachment; filename="nebula-diagnostico-test-/);
    const text = r.body;
    let d: any;
    try {
      d = JSON.parse(text);
    } catch (e) {
      const m = /line (\d+)/.exec(String(e));
      throw new Error(`JSON roto: ${text.split(String.fromCharCode(10))[Number(m?.[1] ?? 1) - 1]}`);
    }
    expect(d).toMatchObject({ kind: "nebula-diagnostico", profile: "test" });
    expect(d.settings.secretsSet).toMatchObject({ ipfsKey: true, rpcKey: true });
    expect(d.settings.rpcPrimaryHttp).toBe("http://127.0.0.1:8899/?api-key={key}");
    expect(d.activity.some((x: { kind: string }) => x.kind === "wallets.export")).toBe(true);
    expect(d.log).toBeUndefined();
    expect(text).not.toContain("marca-del-log-tecnico-4471");
    for (const k of keys) expect(text).not.toContain(k.secretKey);
    for (const s of [PW, JWT, "clave-rpc-confidencial-77", "otra-credencial-99", a.ctx.cookie.split("=")[1], "0,1,2,3,4,5,6,7,8,9,10"]) expect(text).not.toContain(s);
    expect(text).toContain("[clave-redactada]");
    // queda en el registro de actividad
    expect((await a.call("GET", "/api/activity?kind=diagnostics")).json.items[0].kind).toBe("diagnostics.export");
    // solo el admin: una cuenta normal recibe 403
    expect((await (await a.asNewUser("ana")).call("GET", "/api/diagnostics")).status).toBe(403);
    // con la bóveda cerrada (parada de emergencia) no se exporta
    a.ctx.vault.lock("manual");
    expect((await a.app.inject({ method: "GET", url: "/api/diagnostics", headers: { host: HOST, origin: ORIGIN, cookie: a.ctx.cookie } })).statusCode).toBe(423);
  });

  it("REVIEW-F1 P3-12: también redacta claves de 32 bytes, claves de API y URLs con la clave en cualquier sitio, sin perder las direcciones propias", async () => {
    const a = await makeApp();
    apps.push(a);
    const [w] = (await a.call("POST", "/api/wallets", { count: 1 })).json.created as string[];
    const address = ((await a.call("GET", "/api/wallets")).json.wallets as { id: string; address: string }[]).find((x) => x.id === w)!.address;
    const seed = b58encode(randomBytes(32)); // semilla de 32 bytes: mismo formato que una dirección
    const stranger = b58encode(randomBytes(32)); // dirección ajena que la app no conoce
    const leaks = [
      seed,
      "sk_live_9f8e7d6c5b4a3928", // "apiKey": …
      "hdr-0a1b2c3d4e5f6a7b8c9d", // x-api-key: …
      "k3y0123456789abcdef", // segmento de la ruta
      "a1b2c3d4e5f6g7h8i9", // subdominio
      "9f8e7d6c5b4a39281706", // parámetro con otro nombre
    ];
    const note = (s: string) => logActivity(a.ctx.db(), a.ctx.uid, "test.leak", s);
    note(`semilla accidental ${seed} y dirección propia ${address}`);
    note(`array de 32 [${Array.from({ length: 32 }, (_, i) => 200 + (i % 50)).join(",")}]`);
    note(`config {"apiKey":"${leaks[1]}"} x-api-key: ${leaks[2]}`);
    note(`rpc https://mainnet.example-rpc.com/v2/${leaks[3]} ws wss://${leaks[4]}.rpc.example.com/ y https://rpc.example.com/?x-credencial=${leaks[5]}&net=main`);
    note(`comprador externo ${stranger}`);
    const text = (await a.app.inject({ method: "GET", url: "/api/diagnostics", headers: { host: HOST, origin: ORIGIN, cookie: a.ctx.cookie } })).body;
    expect(() => JSON.parse(text)).not.toThrow();
    for (const s of leaks) expect(text, s).not.toContain(s);
    expect(text).not.toContain("200,201,202,203");
    // la dirección propia se conserva entera; la ajena se acorta (reconocible, pero no reconstruible)
    expect(text).toContain(address);
    expect(text).not.toContain(stranger);
    expect(text).toContain(`${stranger.slice(0, 4)}…${stranger.slice(-4)}`);
  });
});
