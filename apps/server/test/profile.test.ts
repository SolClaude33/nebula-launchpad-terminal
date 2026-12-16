// Perfil del Dashboard: nombre visible y avatar, de cada cuenta. El tipo del avatar sale de la firma del archivo.
import { afterEach, describe, expect, it } from "vitest";
import { makeApp } from "./helpers";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const apps: Awaited<ReturnType<typeof makeApp>>[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.app.close();
});

describe("Perfil de la cuenta", () => {
  it("guarda el nombre y el avatar de cada cuenta por separado", async () => {
    const env = await makeApp();
    apps.push(env);
    const { call: a } = env;
    const { call: b } = await env.asNewUser("bruno");

    const p0 = (await a("GET", "/api/profile")).json;
    expect(p0.displayName).toBe("");
    expect(p0.avatarVersion).toBeNull();
    expect((await a("PUT", "/api/profile", { displayName: "  Nox   Admin " })).json.displayName).toBe("Nox Admin");

    const up = await a("PUT", "/api/profile/avatar", { fileB64: PNG.toString("base64") });
    expect(up.status).toBe(200);
    expect(up.json.avatarVersion).toBeGreaterThan(0);
    const img = await a("GET", "/api/profile/avatar");
    expect(img.status).toBe(200);
    expect(img.headers["content-type"]).toBe("image/png");
    expect(Buffer.compare(img.raw, PNG)).toBe(0);

    // la otra cuenta no ve nada de esto
    expect((await b("GET", "/api/profile")).json).toMatchObject({ username: "bruno", displayName: "", avatarVersion: null });
    expect((await b("GET", "/api/profile/avatar")).status).toBe(404);

    // quitar el avatar conserva el nombre
    expect((await a("DELETE", "/api/profile/avatar")).json).toMatchObject({ displayName: "Nox Admin", avatarVersion: null });
    expect((await a("GET", "/api/profile/avatar")).status).toBe(404);
  });

  it("rechaza lo que no es imagen, lo que pasa de 512 KB y los nombres con controles o demasiado largos", async () => {
    const env = await makeApp();
    apps.push(env);
    const { call } = env;
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect((await call("PUT", "/api/profile/avatar", { fileB64: svg.toString("base64") })).status).toBe(400);
    const big = Buffer.concat([PNG, Buffer.alloc(512 * 1024)]);
    expect((await call("PUT", "/api/profile/avatar", { fileB64: big.toString("base64") })).status).toBe(400);
    expect((await call("PUT", "/api/profile", { displayName: "a‮b" })).status).toBe(400);
    expect((await call("PUT", "/api/profile", { displayName: "x".repeat(33) })).status).toBe(400);
    expect((await call("GET", "/api/profile/avatar")).status).toBe(404);
  });
});
