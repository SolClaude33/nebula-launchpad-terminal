/**
 * Guarda pura para el ciclo de carga y refresco manual de informes admin:
 * aborta solicitudes anteriores, descarta respuestas obsoletas por secuencia o contexto
 * (usuario, rol admin, mint/lanzamiento) e impide aplicar datos tras revocar permisos o cambiar cuenta.
 */
export type AdminReportRequestToken = {
  seq: number;
  key: string;
  signal: AbortSignal;
};

export function createAdminReportGuard() {
  let seq = 0;
  let activeKey = "";
  let ctrl: AbortController | null = null;

  return {
    setContext(key: string) {
      activeKey = key;
      ctrl?.abort();
      ctrl = null;
      seq += 1;
    },
    begin(key: string): AdminReportRequestToken {
      ctrl?.abort();
      ctrl = new AbortController();
      seq += 1;
      return { seq, key, signal: ctrl.signal };
    },
    isCurrent(token: AdminReportRequestToken, liveAdminUserId: string | null, expectedUserId: string | null): boolean {
      if (token.signal.aborted) return false;
      if (seq !== token.seq || activeKey !== token.key) return false;
      if (!liveAdminUserId || !expectedUserId || liveAdminUserId !== expectedUserId) return false;
      return true;
    },
    abort() {
      ctrl?.abort();
      ctrl = null;
      seq += 1;
    },
  };
}
