import "server-only";

// La extensión de Chrome (`extension/` en la raíz del repo) empaquetada por el propio Nox: se genera al compilar, así
// que lo que se descarga es siempre la versión de este despliegue. ZIP mínimo (deflate, sin ZIP64) con `node:zlib`:
// son unos pocos archivos de texto e iconos, no merece una dependencia.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import manifest from "../../../../extension/manifest.json";

const DIR = join(/* turbopackIgnore: true */ process.cwd(), "..", "..", "extension");
/** Nombre del ZIP y, por tanto, de la carpeta que crea «Extraer todo». Sin versión: al actualizar, la ruta no cambia. */
export const EXTENSION_FOLDER = "nox-extension";

export const EXTENSION_VERSION = manifest.version;

function files() {
  // el README es para quien toca el código; los pasos de instalación están en la página
  return readdirSync(DIR, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && f.name !== "README.md")
    .map((f) => join(f.parentPath, f.name))
    .sort()
    // en la raíz del ZIP: con una carpeta dentro, Windows deja dos anidadas y la de fuera no tiene manifiesto
    .map((path) => ({ name: path.slice(DIR.length + 1).replaceAll("\\", "/"), bytes: readFileSync(path) }));
}

export function extensionZip() {
  const body: Buffer[] = [];
  const index: Buffer[] = [];
  let offset = 0;
  const list = files();
  for (const f of list) {
    const name = Buffer.from(f.name, "utf8");
    const data = deflateRawSync(f.bytes, { level: 9 });
    // común a las dos cabeceras: versión 2.0, nombres UTF-8, deflate y fecha fija (1980-01-01: mismo código, mismo ZIP)
    const meta = Buffer.alloc(26);
    meta.writeUInt16LE(20, 0);
    meta.writeUInt16LE(0x0800, 2);
    meta.writeUInt16LE(8, 4);
    meta.writeUInt16LE(0, 6);
    meta.writeUInt16LE(0x21, 8);
    meta.writeUInt32LE(crc32(f.bytes), 10);
    meta.writeUInt32LE(data.length, 14);
    meta.writeUInt32LE(f.bytes.length, 18);
    meta.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from("504b0304", "hex"), meta, name, data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    index.push(Buffer.concat([Buffer.from("504b01021400", "hex"), meta, tail, name]));
    body.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(list.length, 8);
  end.writeUInt16LE(list.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, central, end]);
}
