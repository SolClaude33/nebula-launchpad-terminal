import { Sidebar } from "@/components/shell/sidebar";
import { Topbar } from "@/components/shell/topbar";
import { StatusBar } from "@/components/shell/statusbar";
import { Toaster } from "@/components/toaster";
import { VaultGate } from "@/components/shell/vault-gate";
import { ProfileBanner } from "@/components/shell/profile-banner";

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="app-backdrop min-h-[var(--vh100)]">
      <Sidebar />
      <div className="shell-anim flex min-h-[var(--vh100)] flex-col" style={{ paddingLeft: "var(--sidebar-w)", paddingBottom: "var(--status-h)" }}>
        <ProfileBanner />
        <Topbar />
        <main className="flex-1">
          <VaultGate>{children}</VaultGate>
        </main>
      </div>
      <StatusBar />
      <Toaster />
    </div>
  );
}
