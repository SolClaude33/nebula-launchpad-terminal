---
name: launchpad-verify
description: Verifica un cambio de Nox / launchpad-terminal antes de darlo por terminado — typecheck, lint, tests, E2E y capturas a 1920×1080 y 1280×720 en el navegador de Orca — siempre en el perfil `test` con datos desechables, y termina con una tabla de resultados. Úsala al acabar una función o arreglo, o cuando Nicol pida «verifica» o «comprueba que funciona».
---

# Verificar launchpad-terminal

La app maneja bóvedas de wallets y puede lanzar tokens en mainnet. Esta verificación **nunca** toca datos reales.

## 0. Reglas de seguridad (no negociables)

- Solo el perfil `test`. Nunca `pnpm mainnet` ni `NEBULA_PROFILE=mainnet`.
- Nunca `~/.nebula`: todo servidor que arranques lleva `NEBULA_PROFILE=test` y `NEBULA_DATA_DIR` apuntando a una carpeta temporal nueva (fuera del repo). Un worktree **no** aísla los datos: sin esa variable usaría la bóveda real.
- Contraseña de bóveda solo desechable (p. ej. `verify-only-not-real-1`) y solo dentro de esa carpeta temporal. Nunca pedir ni usar la contraseña real de Nicol.
- No importar claves, no financiar wallets reales, no publicar ni hacer push.

## 1. Puertos libres

La app usa 4317 (web), 4318 (API), 4390 (control E2E) y 8899/8900 (Surfpool). Comprueba antes que estén libres; los worktrees comparten puertos. Si la copia principal u otro worktree tiene la app abierta, **para y avisa a Nicol**: no mates procesos ajenos.

```powershell
foreach($p in 4317,4318,4390){ if(Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue){ "OCUPADO $p" } }
```

## 2. Checks estáticos y unitarios

En la raíz del worktree, en este orden, anotando el resultado de cada uno:

1. `pnpm typecheck`
2. `pnpm lint`
3. `pnpm test` (hermético, con el mock)

## 3. E2E (aislado por diseño)

`pnpm test:e2e` ya usa el perfil `test` y una carpeta temporal (`scripts/e2e.mjs`). Con Surfpool recién arrancado la primera petición puede pasar de 20 s y tumbar `03-launch`, así que:

1. Arranca Surfpool en una terminal aparte (`pnpm surfpool`) y espera a que `getHealth` responda en 127.0.0.1:8899.
2. Lanza la suite completa (`pnpm test:e2e`) o, para un cambio acotado, solo los specs afectados **precedidos de `01-first-run`**, que es el que crea la bóveda de prueba (el lanzador vacía los datos en cada ejecución): `pnpm test:e2e e2e/01-first-run.spec.ts e2e/03-launch.spec.ts`.
3. Si `03-launch` cae en E2E-06 por `Timeout 20000ms` en `POST /launches/alt`, es el arranque en frío de Surfpool: repite `01` + `03` con Surfpool ya caliente antes de darlo por fallo real.

## 4. Capturas en el navegador de Orca

1. Carpeta temporal nueva: `$d = Join-Path $env:TEMP ("nebula-verify-" + [guid]::NewGuid())`.
2. Arranca la app en una terminal de Orca del worktree: `$env:NEBULA_PROFILE='test'; $env:NEBULA_DATA_DIR=$d; pnpm dev` (con Surfpool en marcha).
3. Abre `http://127.0.0.1:4317` en el navegador de Orca (`orca tab create --url … --json`; comandos en `orca skills get orca-cli --reference browser`), crea una bóveda desechable con la contraseña de prueba y recorre las pantallas tocadas por el cambio (como mínimo: Dashboard, asistente de lanzamiento, Live de un token si aplica, Wallets).
4. Para cada pantalla, captura a **1920×1080** (resolución de referencia; activa la escala de pantallas grandes) y a **1280×720** (densidad mínima). **El viewport se reinicia en cada navegación**, así que el orden es: `orca goto --page <id> --url …`, `orca wait --page <id> --load load`, `orca viewport --page <id> --width 1920 --height 1080 --json`, unos segundos de espera y `orca screenshot --page <id>`. Confirma el tamaño con `orca eval --page <id> --expression "innerWidth+'x'+innerHeight+' '+document.documentElement.scrollHeight"` (a 1920 debe dar `zoom` 1.14 en `html`; sin scroll de página el alto del documento es igual al de la ventana); abre cada PNG y compáralo con las reglas de diseño de `AGENTS.md` (sin scroll de página a 1280×720 en Live y Wallets, cabecera del asistente en una línea, etc.).
5. Revisa `orca console --page <id> --json` y `orca network --page <id> --json`.
6. Para la app y borra `$d` al terminar.

## 5. Informe

Termina siempre con esta tabla (y nada de «funciona» sin evidencia):

| Check | Resultado | Evidencia |
|---|---|---|
| typecheck | ✅ / ❌ / — | resumen o error |
| lint | | |
| test (mock) | | N/N |
| test:e2e | | specs y N/N |
| Capturas 1920×1080 | | rutas de los PNG, problemas vistos |
| Capturas 1280×720 | | |
| Consola / red | | errores o «limpio» |

Si algo falla, dilo tal cual con la salida relevante. No arregles en silencio: propón el arreglo o hazlo solo si era parte de la tarea, y vuelve a verificar lo afectado.
