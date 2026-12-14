# Hosting y registro de usuarios

Estado: **decidido A2, sin aplicar** (2026-12-13). Nicol: «la A2 realmente es lo que necesito». Nox sigue siendo de un solo operador por instancia; lo que cambia es que deja de ser solo local. Plan concreto en «Plan de A2» al final.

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

**Hecho en Railway (2026-12-14):** proyecto `nox`, entorno `production`, servicio vacío `nox` (sin código ni despliegues) en `us-east4-eqdc4a` con 1 réplica, volumen montado en `/data` en esa región y variables `NEBULA_PROFILE=mainnet` y `NEBULA_DATA_DIR=/data`. La carpeta local está enlazada al proyecto con la CLI (`railway status`). Desde Git Bash, los comandos con rutas (`/data`) necesitan `MSYS_NO_PATHCONV=1`, o Git Bash las convierte en rutas de Windows.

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
