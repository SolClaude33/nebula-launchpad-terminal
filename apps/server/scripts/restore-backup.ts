// Uso desde la raíz: pnpm --filter server exec tsx scripts/restore-backup.ts <copia> <directorio-nuevo>
// Usar rutas absolutas. Con el servicio parado, revisar los trabajos pendientes antes de abrir la base restaurada.
import { restoreBackup } from "../src/backups";

const [source, destination] = process.argv.slice(2);
if (!source || !destination) throw new Error("Indica el archivo de copia y un directorio nuevo para la restauración.");
await restoreBackup(source, destination);
console.log("Copia restaurada sin sesiones. Revisa los trabajos pendientes antes de iniciar el servicio.");
