import type { Metadata } from "next";
import { TrackerView } from "./tracker-view";

export const metadata: Metadata = { title: "Tracker" };

export default function TrackerPage() {
  return <TrackerView />;
}
