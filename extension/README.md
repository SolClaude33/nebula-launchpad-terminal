# Extensión de Nox

Pone un botón «Nox» en cada token de Solana de GMGN Trenches y Axiom Pulse. Al pulsarlo se abre una ventana pequeña de Nox (`/relaunch?mint=<CA>`) con los datos del token copiados a un borrador nuevo.

## Instalar (Chrome o Edge)

Quien solo la usa la descarga en Nox, en «FastLaunch». Desde el código:

1. Abre `chrome://extensions` (o `edge://extensions`) y activa «Modo de desarrollador».
2. «Cargar descomprimida» y elige esta carpeta, `extension/`.
3. Recarga las pestañas de GMGN y Axiom que ya tuvieras abiertas.
4. El icono de la extensión dice cuántos tokens reconoce en la pestaña, deja relanzar pegando un CA y guarda la dirección de tu Nox (por defecto, la de producción; en local, `http://127.0.0.1:4317`).

Hay que tener la sesión de Nox abierta en ese navegador. Si no, la ventana pide entrar y sigue donde estaba.

## Qué hace y qué no

- Solo lee el CA que la página ya lleva en la fila y abre una ventana. No llama a las API de GMGN, Axiom ni Nox, y no ve wallets, claves ni sesiones.
- Permisos: las dos webs donde pone el botón y `storage` (la dirección de Nox y qué ventana es de cada token).
- Todo lo demás (copiar, elegir, revisar, lanzar) ocurre en Nox, con su sesión y su propia revisión.

## Archivos

- `detect.js`: qué filas son tokens y cuál es su CA. Es lo único que hay que tocar si una web cambia su diseño. GMGN: atributos `data-trenches-token-address` y `data-trenches-token-chain` (comprobados el 2026-12-19). Axiom: el CA sale de los enlaces a Pump.fun o a la búsqueda en X; `/meme/<dirección>` es la del par y no se usa.
- `content.js`: el botón. `background.js`: la ventana. `popup.*`: el menú. `shared.js`: validaciones.

Pruebas: `e2e/09-relaunch.spec.ts` (páginas de prueba, sin visitar las webs).
