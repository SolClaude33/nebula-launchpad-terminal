import { Sidebar } from "@/components/shell/sidebar";
import { Topbar } from "@/components/shell/topbar";
import { StatusBar } from "@/components/shell/statusbar";
import { Toaster } from "@/components/toaster";
import { SessionGate } from "@/components/shell/session-gate";
import { primeSession } from "@/lib/prime";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await primeSession();
  return (
    <div className="app-backdrop min-h-[var(--vh100)]">
      <Sidebar />
      <div className="shell-anim flex min-h-[var(--vh100)] flex-col" style={{ paddingLeft: "var(--sidebar-w)", paddingBottom: "var(--status-h)" }}>
        <Topbar />
        <main className="flex-1">
          <SessionGate primed={session}>{children}</SessionGate>
        </main>
      </div>
      <StatusBar />
      <Toaster />
    </div>
  );
}
