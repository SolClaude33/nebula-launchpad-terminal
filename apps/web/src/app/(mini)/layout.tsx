import { RelaunchStart } from "@/components/launch/relaunch-start";
import { SessionGate } from "@/components/shell/session-gate";
import { primeSession } from "@/lib/prime";

/** Ventanas pequeñas (las que abre la extensión): la sesión de siempre, sin barra lateral ni barras superior e inferior. */
export default async function MiniLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="app-backdrop min-h-[var(--vh100)]">
      <RelaunchStart />
      <SessionGate primed={await primeSession()}>{children}</SessionGate>
    </main>
  );
}
