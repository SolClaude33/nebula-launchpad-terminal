// Lo que comparten el servicio, la página y el menú de la extensión. Sin módulos: los scripts de contenido no los admiten.
/* exported NOX */
const NOX = {
  DEFAULT_ORIGIN: "https://nox-production-0484761d.up.railway.app",

  /** ¿Es una dirección de Solana? Base58 que decodifica a 32 bytes exactos (un enlace roto o una firma no pasan). */
  isMint(text) {
    if (typeof text !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return false;
    const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let n = 0n;
    for (const c of text) n = n * 58n + BigInt(ALPHABET.indexOf(c));
    const zeros = text.length - text.replace(/^1+/, "").length;
    const bytes = n === 0n ? 0 : Math.ceil(n.toString(16).length / 2);
    return zeros + bytes === 32;
  },

  /** Origen de Nox válido: https, o http solo en este equipo. `null` si no vale. */
  origin(text) {
    try {
      const u = new URL(String(text).trim());
      const local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
      if (u.username || u.password || (u.protocol !== "https:" && !(u.protocol === "http:" && local))) return null;
      return u.origin;
    } catch {
      return null;
    }
  },
};
globalThis.NOX = NOX;
