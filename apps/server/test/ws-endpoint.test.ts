import { describe, expect, it } from "vitest";
import { wsFor } from "../src/chain-manager";

describe("wsFor", () => {
  it("descarta el WS local por defecto cuando el HTTP es remoto (web3.js deriva el wss del HTTP)", () => {
    expect(wsFor({ http: "https://rpc.example.com/?api_key=k", ws: "ws://127.0.0.1:8900" })).toEqual({ http: "https://rpc.example.com/?api_key=k" });
  });
  it("respeta un WS remoto configurado y el par local del perfil de pruebas", () => {
    expect(wsFor({ http: "https://rpc.example.com", ws: "wss://ws.example.com" })).toEqual({ http: "https://rpc.example.com", ws: "wss://ws.example.com" });
    expect(wsFor({ http: "http://127.0.0.1:8899", ws: "ws://127.0.0.1:8900" })).toEqual({ http: "http://127.0.0.1:8899", ws: "ws://127.0.0.1:8900" });
    expect(wsFor({ http: "https://rpc.example.com" })).toEqual({ http: "https://rpc.example.com" });
  });
});
