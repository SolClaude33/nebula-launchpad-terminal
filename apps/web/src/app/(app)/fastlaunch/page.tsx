import type { Metadata } from "next";
import { EXTENSION_FOLDER, EXTENSION_VERSION } from "@/lib/extension-zip";
import { FastLaunchView } from "./fastlaunch-view";

export const metadata: Metadata = { title: "FastLaunch" };

export default function FastLaunchPage() {
  return <FastLaunchView version={EXTENSION_VERSION} folder={EXTENSION_FOLDER} />;
}
