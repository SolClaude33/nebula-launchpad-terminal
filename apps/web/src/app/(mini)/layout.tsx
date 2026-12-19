import { RelaunchStart } from "@/components/launch/relaunch-start";
import { SessionGate } from "@/components/shell/session-gate";

/** Ventanas pequeñas (las que abre la extensión): la sesión de siempre, sin barra lateral ni barras superior e inferior. */
export default function MiniLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="app-backdrop min-h-[var(--vh100)]">
      <RelaunchStart />
      <SessionGate>{children}</SessionGate>
    </main>
  );
}
