# Hosting y registro de usuarios

## Railway multiusuario

**Bloque 5 preparado en local el 2026-12-14.** Nicol eligió la opción B con cuentas por invitación. El [plan multiusuario](MULTIUSUARIO.md) sustituye a A2. El despliegue requiere autorización de Nicol. Los bloques 1 a 4 (cuentas, aislamiento, motores por cuenta y panel de admin) ya están integrados y revisados en local; dar acceso a otras personas sigue esperando al primer despliegue y a su comprobación.

**Cambio de cuenta de Railway (2026-12-15).** Nicol cambió de cuenta de Railway. Lo creado el 2026-12-14 (proyecto `nox`, servicio, volumen y variables) se queda en la cuenta antigua y **no se usa**: hay que rehacerlo en la nueva antes del primer despliegue. Nada de lo de la cuenta antigua tenía código, datos ni secretos, así que no hay nada que migrar. Pasos, cuando Nicol lo autorice:

1. `railway login` con la cuenta nueva y `railway whoami` para confirmarla. En la carpeta del repositorio, `railway unlink` (si sigue enlazada al proyecto antiguo) y `railway init` para crear el proyecto `nox`.
2. Un servicio `nox` en el entorno `production`, región US East (`us-east4-eqdc4a`), 1 réplica (ya la fija `railway.json`).
3. Un volumen montado en `/data` en esa misma región. Desde Git Bash, los comandos con rutas necesitan `MSYS_NO_PATHCONV=1`.
4. Las variables de la tabla de abajo. `NOX_MASTER_KEY` se genera nueva (32 bytes aleatorios) y se guarda aparte; nunca se pega en el chat ni en notas. `NOX_PUBLIC_ORIGIN` se pone cuando exista el dominio del servicio.
5. Opcional: dar de baja el proyecto `nox` de la cuenta antigua para no confundirlos.

**Hecho en la cuenta nueva (2026-12-15, autorizado por Nicol):** proyecto `nox` en el workspace de la cuenta nueva, servicio `nox` en `production`, región `us-east4-eqdc4a` con 1 réplica, volumen en `/data` (5 GB, en la misma región) y dominio `https://nox-production-0484761d.up.railway.app`. Variables: las de la tabla de abajo; `NOX_MASTER_KEY` y la contraseña inicial del admin se generaron en local con `crypto.randomBytes` y se pasaron a Railway por la entrada estándar, sin mostrarse en ningún sitio: se leen en el panel de Railway. Primer despliegue con `railway up` (sin GitHub). Comprobado desde fuera: `/api/health` 200 con `mainnet`, `/` redirige a `/login`, CSP con nonce y `upgrade-insecure-requests`, HTTP pasa a HTTPS y un login con un Origin ajeno da 403.

Lo que salió distinto de lo previsto:
- **`railway.json` ya no vale en servicios nuevos**: Railway lo considera obsoleto (Config as Code) y lo ignora; la API rechaza enlazarlo. El comando de build, el de arranque (`node scripts/start-prod.mjs`), el healthcheck (`/api/health`, 120 s) y la política de reinicio (5 reintentos) están puestos **en el propio servicio**. `railway.json` se queda como referencia de esos valores; el sustituto de Railway es `.railway/railway.ts` (Infrastructure as Code), sin migrar todavía.
- **Región:** la cuenta nueva ponía Ámsterdam por defecto y el plan Hobby solo despliega en una región; el primer intento falló por tener dos. El volumen, creado entonces en Ámsterdam, se borró (estaba vacío) y se creó otra vez en US East.

El servicio `nox` en `production`, US East, usa la raíz del monorepo, una réplica y un volumen en `/data`. Mantenerlo activo para que funcionen los motores. Solo Next recibe tráfico de internet. El borde de Railway termina TLS.

### Variables del servicio

| Variable | Configuración |
| --- | --- |
| `NEBULA_PROFILE` | `mainnet` (hay que ponerla de nuevo en la cuenta nueva). El perfil `test` queda reservado a pruebas locales. |
| `NEBULA_DATA_DIR` | `/data` (también de nuevo). SQLite abre `/data/mainnet/nebula.sqlite` con WAL. |
| `RAILPACK_NODE_VERSION` | `24.20.0`, la versión local verificada. El campo `packageManager` fija pnpm 10.23.0. |
| `NOX_PUBLIC_ORIGIN` | El origen HTTPS exacto del dominio de Railway o del dominio propio, sin ruta, usuario, consulta ni fragmento. |
| `NOX_MASTER_KEY` | Secreto estable de 32 bytes aleatorios, en base64 o hexadecimal. Guardar una copia segura aparte del volumen. Perderlo impide abrir las claves cifradas. |
| `NOX_ADMIN_USERNAME` y `NOX_ADMIN_PASSWORD` | Solo para la primera cuenta en una base nueva. Usar una contraseña temporal aleatoria de al menos 12 caracteres. Tras cambiarla y comprobar el acceso, retirar ambas variables en una ventana sin operaciones. |

Railway asigna `PORT`. Dejar `NEBULA_API_PORT` sin definir usa 4318. Si se cambia, elegir un puerto distinto al de Next. Mantener desactivada la poda de dependencias de desarrollo de Railpack (`RAILPACK_PRUNE_DEPS` sin activar), porque la API usa `tsx`. Las credenciales del RPC y de Pinata se configuran desde la aplicación.

### Compilación y arranque

1. [Railpack](https://railpack.com/languages/node/) reconoce el workspace de pnpm. `railway.json` instala con lockfile congelado y conserva `tsx`. `pnpm --filter server check:runtime` abre una SQLite en memoria y espera a libsodium. Así el build comprueba los binarios en el sistema de destino. `better-sqlite3` incluye precompilados Linux y ya se usa `libsodium-wrappers-sumo`. `pnpm build` compila Next y necesita acceso a Google Fonts.
2. `node scripts/start-prod.mjs` (equivalente local, `pnpm start:prod`) lanza Fastify en loopback y espera hasta 90 segundos por `GET /api/health`. Luego lanza Next en `0.0.0.0:$PORT` sin pasarle la clave maestra ni las credenciales iniciales. Al recibir SIGTERM detiene ambos procesos. Si uno sale por su cuenta, detiene al otro y termina con código 1. Railway reintenta hasta cinco veces.
3. El [healthcheck de Railway](https://docs.railway.com/deployments/healthchecks) tiene 120 segundos y pasa por Next y Fastify. Next permite el Host `healthcheck.railway.app` solo para `GET /api/health`. La comprobación se ejecuta al desplegar y acredita la disponibilidad de la API, sin comprobar el RPC.

### Solicitudes y sesiones

Next valida el Host antes de servir páginas, recursos o API. Reescribe `/api/*` a `127.0.0.1:NEBULA_API_PORT` en tiempo de ejecución. Fastify acepta ese Host interno y el público. Las mutaciones, incluido el login, requieren el Origin público exacto. HTTPS activa `Secure` en la cookie y `upgrade-insecure-requests` en la CSP. HTTP con origen configurado solo se admite en el perfil de prueba.

La única entrada pública prevista es el [proxy de Railway](https://docs.railway.com/networking/public-networking/specs-and-limits), que fija `X-Real-IP`. En la reescritura HTTP de Next 16.4.5 se conserva `X-Forwarded-For`. Por eso Next descarta la cadena entrante y, con HTTPS público, pone en su lugar la única IP válida de `X-Real-IP`. La API solo la usa desde loopback. Sin ese dato, con varias IP o en local, usa la dirección del socket. No exponer Next directamente ni interponer otra pasarela sin revisar esta cadena.

### Comprobación tras el primer despliegue autorizado

- Verificar el dominio, el 200 de salud, la redirección a `/login`, el cambio de contraseña inicial, la cookie segura y el rechazo de un Origin local. Comprobar con dos clientes la IP que identifica cada sesión, sin volcar cookies al log.
- Programar copias del volumen y comprobar una restauración fuera de línea. Invalidar sesiones y revisar tareas antes de reabrir. Mantener la clave maestra separada de las copias.
- En una ventana sin operaciones, verificar que un nuevo arranque conserva la cuenta en `/data/mainnet`. No desplegar durante lanzamientos ni ventas programadas.

<details>
<summary>Antecedentes históricos de A2, sustituidos por el plan multiusuario</summary>

Contexto original: Nicol quiere añadir registro de usuarios y alojar Nox en Vercel si es posible. Hoy Nox es una herramienta **privada, local y de un solo operador** (`AGENTS.md`); esa premisa no se cambia en `AGENTS.md` hasta que Nicol decida la pregunta de abajo.

## La pregunta que decide todo: ¿quién se registra?

**A. Solo Nicol (o unas pocas personas de confianza), desde cualquier sitio.**
- No hace falta registro público: una cuenta (o unas pocas) con login fuerte.
- Dos formas:
  - **A1. Seguir en local y entrar por VPN** (Tailscale o similar) desde otros dispositivos. Casi sin cambios de código.
  - **A2. Una instancia en un servidor propio** (VPS) con TLS, login con passkey o 2FA y la bóveda igual que ahora. Una instancia por persona si son varias: cada una con sus datos y su bóveda, sin mezclar nada.
- El modelo de seguridad actual se mantiene casi entero. Cambio pequeño o mediano.

**B. Terceros con sus propias wallets (registro abierto, tipo SaaS).**
- Nox pasa a ser una **plataforma custodia multiusuario**: el servidor guarda y usa las claves privadas de otras personas.
- Trabajo grande (backend, datos y dinero):
  - Un `user_id` en las 30 tablas de `db.ts` y en cada consulta, ruta y motor (`live`, `trading`, `launches`, `automations`, `rewards`, `reclaim`…), con tests que prueben que un usuario nunca ve ni toca lo de otro.
  - Una bóveda por usuario. Las automatizaciones, los lanzamientos programados y las ventas programadas solo pueden correr mientras la bóveda de ese usuario esté abierta en memoria del servidor.
  - Cupos compartidos: todos los usuarios gastan el mismo Shyft (100 peticiones/s en Build) y la misma IP frente a Jito (1 envío/s por región sin UUID).
  - Registro, recuperación de cuenta, 2FA, límites por usuario, auditoría, copias de seguridad cifradas y respuesta ante incidentes.
- **Riesgo legal y regulatorio:** custodiar claves de terceros y ofrecer al público lanzamientos con bundle y snipe puede tener obligaciones según el país, y roza la exclusión del §2.3 (`AGENTS.md`: nada que haga pasar actividad coordinada por orgánica). Conviene consultarlo antes de construirlo.
- Según el workflow, B necesitaría una pasada de diseño y que Codex revise el plan antes de implementar nada.

**Recomendación: A**, salvo que Nicol confirme que quiere B.

## ¿Vercel?

**Vercel puede alojar la web (`apps/web`, Next.js), pero no el servidor (`apps/server`).** Motivos concretos:

- **Base de datos:** SQLite con `better-sqlite3` escribe un archivo. En Vercel el disco es efímero: los datos se perderían.
- **Procesos que no paran:** el servidor tiene ~11 bucles y workers que necesitan un proceso siempre vivo: el indexer del Live (WebSocket + sondeo de 2 s), la mirada de 100 ms de las ventas programadas, las automatizaciones, los lanzamientos programados que se lanzan tras un reinicio, los reenvíos del sender, el sondeo de 150 ms del bundle y el mint vanity en `worker_threads` (minutos de CPU). En Vercel cada petición vive poco y entre peticiones no corre nada.
- **La bóveda:** `signer.ts` guarda la clave de la bóveda (DEK) en memoria mientras está abierta. Sin proceso persistente habría que repetir Argon2id en cada petición o pasar a un KMS: un rediseño del núcleo de seguridad.
- **Jito:** el cupo de 1 envío/s es por IP. Las IP de salida de Vercel son compartidas y cambian.

### Opciones de hosting

1. **Todo en un servidor persistente** (recomendado): un VPS o una PaaS con disco persistente (p. ej. Hetzner, DigitalOcean, Fly.io con volumen, Railway o Render con disco). Web y API en la misma máquina, SQLite en el volumen, sin cambiar la arquitectura. Elegir la región cerca de Shyft y Jito (Nueva York, Fráncfort o Ámsterdam): la latencia del snipe puede incluso mejorar respecto a casa.
2. **Partido:** web en Vercel + API en un servidor persistente. Es posible, pero obliga a rehacer la reescritura `/api`, los controles de Host y Origin, la CSP y el token de sesión en `<meta>` (pasaría a cookie entre dominios), sin ganar nada para una herramienta de un solo operador.

## Lo que hay que cambiar para salir de local (opción A2)

**Aviso: nunca exponer el servidor actual a internet tal como está.** Hoy su defensa principal es que solo escucha en loopback, y guarda wallets calientes.

- Login real delante de todo: passkey (WebAuthn) o contraseña + TOTP, con sesión en cookie `HttpOnly`/`Secure`/`SameSite=Strict` y retardo creciente (ya existe para la contraseña de la bóveda).
- TLS (proxy inverso tipo Caddy) y Host/Origin exactos del dominio, en lugar de los de loopback (`ALLOWED_HOSTS` en `app.ts`, `src/proxy.ts`).
- La API sin abrir al exterior: solo la web (o el proxy) habla con ella.
- Bloqueo automático activado por defecto al estar en un servidor (hoy está en 0 por decisión de Nicol, pensando en local).
- Copias de seguridad cifradas del volumen y del archivo de la bóveda, fuera de la máquina.
- Secretos del servidor (Pinata, Shyft) siguen en la bóveda; nada en variables de entorno de la plataforma.
- Revisar `docs/SMOKE-MAINNET.md` y los E2E para el despliegue.

## Plan de A2

**Forma:** un VPS por operador, con web y API en la misma máquina y SQLite en su disco. Delante, Caddy con TLS automático para el dominio; la API sigue escuchando solo en loopback dentro del VPS y únicamente la web (vía la reescritura `/api`) habla con ella. Procesos gestionados por systemd (o Docker Compose), con reinicio automático; al reiniciar, la bóveda queda bloqueada hasta que el operador la abra (comportamiento actual).

**Proveedor elegido: Railway** (Nicol, 2026-12-14), región US East (Virginia). Un solo servicio que arranca web y API juntas con un volumen para `~/.nebula` (la API sigue en loopback dentro del contenedor). Hobby si Jito va con UUID; Pro solo si hiciera falta la IP de salida fija. Cada despliegue reinicia y bloquea la bóveda: no desplegar con lanzamientos o ventas programadas en marcha. Copias: las programadas del volumen de Railway, además de la copia cifrada de `backups.ts`. Despliegue con `railway up` o desde GitHub, cuando Nicol lo pida. Sustituye a Caddy y systemd del texto de abajo.

**Hecho en Railway (2026-12-14), en la cuenta antigua y sin uso desde el cambio de cuenta del 2026-12-15:** proyecto `nox`, entorno `production`, servicio vacío `nox` (sin código ni despliegues) en `us-east4-eqdc4a` con 1 réplica, volumen montado en `/data` en esa región y variables `NEBULA_PROFILE=mainnet` y `NEBULA_DATA_DIR=/data`. La carpeta local está enlazada al proyecto con la CLI (`railway status`). Desde Git Bash, los comandos con rutas (`/data`) necesitan `MSYS_NO_PATHCONV=1`, o Git Bash las convierte en rutas de Windows.

**Jito con UUID (bloque nuevo, pequeño):** campo «UUID de Jito» en Ajustes, guardado en la bóveda, enviado en las peticiones al Block Engine. Con UUID el límite va por clave y no por IP, así que la IP compartida de Railway deja de importar. Nicol lo pide a Jito.

**Proveedor y región (propuesta inicial, antes de elegir Railway):** un VPS sencillo de 2–4 vCPU y 4–8 GB (el vanity agradece CPU), en la costa este de EE. UU. (Virginia o Nueva York) o en Fráncfort/Ámsterdam, que son regiones de Shyft y del Block Engine de Jito. Ejemplos: Hetzner (Ashburn, Virginia), DigitalOcean (Nueva York), Vultr (Nueva Jersey). Lo elige Nicol.

**Bloques de trabajo** (cada uno con `launchpad-verify` antes de darlo por hecho):
1. **Login del operador** delante de toda la app: passkey (WebAuthn) como método principal y contraseña + TOTP de respaldo; sesión en cookie `HttpOnly`, `Secure`, `SameSite=Strict`; retardo creciente compartido con la bóveda; cerrar sesión bloquea también la bóveda. El login es independiente de la contraseña de la bóveda (dos factores distintos para mover fondos).
2. **Modo «servidor»** (`NEBULA_HOST_MODE` o similar; en local todo sigue igual): Host y Origin exactos del dominio configurado, CSP para ese origen, `ALLOWED_HOSTS` de `app.ts` y `src/proxy.ts` leyendo la configuración, bloqueo automático activado por defecto (p. ej. 30 min), y la creación de la bóveda (`/setup`) solo tras el login.
3. **Despliegue:** `pnpm build` en el VPS, servicios de systemd para API y web, Caddy, cortafuegos (solo 443 y SSH con clave), actualizaciones de seguridad automáticas.
4. **Copias de seguridad:** copia cifrada diaria de `~/.nebula/mainnet` (base y bóveda) fuera del VPS, usando el mecanismo de `backups.ts`, y una prueba de restauración.
5. **Verificación:** E2E en local con el modo servidor activado (login, Host/Origin incorrectos rechazados) y prueba de humo en el VPS con poco SOL (`docs/SMOKE-MAINNET.md` ampliado).

**Si después hay otra persona:** su propio VPS (o su propia instancia con su usuario del sistema, su carpeta de datos y su puerto), nunca datos compartidos.

**Pendiente de Nicol:** proveedor y región, dominio (o subdominio) y si de momento es solo para él. Publicación y despliegue solo cuando lo pida.

</details>
