import type { Metadata } from "next";
import { WalletsView } from "@/components/wallets/wallets-view";

export const metadata: Metadata = { title: "Wallets" };

// `?folder=funders` abre la lista de funders; `?fund=1` abre «Fund wallets» (paleta y enlaces del asistente).
export default async function WalletsPage({ searchParams }: { searchParams: Promise<{ folder?: string; fund?: string }> }) {
  const q = await searchParams;
  return <WalletsView initialFolder={q.folder === "funders" ? "funders" : "all"} openFund={q.fund === "1"} />;
}
