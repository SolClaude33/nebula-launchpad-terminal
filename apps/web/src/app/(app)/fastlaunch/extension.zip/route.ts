import { EXTENSION_FOLDER, EXTENSION_VERSION, extensionZip } from "@/lib/extension-zip";

// Se genera una vez, al compilar. El proxy ya exige sesión para llegar aquí, como en cualquier página.
export const dynamic = "force-static";

export function GET() {
  return new Response(new Uint8Array(extensionZip()), {
    headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${EXTENSION_FOLDER}-${EXTENSION_VERSION}.zip"` },
  });
}
