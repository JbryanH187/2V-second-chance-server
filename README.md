<a id="top"></a>

<div align="center">

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/banner.png">
  <img width="100%" alt="2V · Second Chance, servidor: la V se dibuja, su segundo trazo se enciende en brasa y aparece el lema «Lo bueno merece otra vida»" src="docs/assets/banner.webp">
</picture>

<h1>2V · Second Chance <sub>servidor</sub></h1>

<p><strong><em>Lo bueno merece otra vida, viejo.</em></strong><br/>
API de un marketplace de segunda mano: apartas sin carreras, buscas aunque escribas mal y todo arranca con un comando.</p>

<p>
<img src="https://img.shields.io/badge/Node-22-b9a48e?style=for-the-badge&labelColor=16100c" alt="Node 22">
<img src="https://img.shields.io/badge/Express-5%20%C2%B7%20TypeScript-b9a48e?style=for-the-badge&labelColor=16100c" alt="Express 5 y TypeScript">
<img src="https://img.shields.io/badge/PostgreSQL-16%20%C2%B7%20TypeORM-b9a48e?style=for-the-badge&labelColor=16100c" alt="PostgreSQL 16 y TypeORM">
<img src="https://img.shields.io/badge/tests-Vitest%20%C2%B7%20PostgreSQL%20real-b9a48e?style=for-the-badge&labelColor=16100c" alt="Tests con Vitest contra PostgreSQL real">
<img src="https://img.shields.io/badge/Docker-compose%20up%20----build-b9a48e?style=for-the-badge&labelColor=16100c" alt="Docker: compose up --build">
</p>

<p>
<a href="https://github.com/JbryanH187/2V-second-chance-client"><strong>Cliente (PWA)</strong></a> &bull;
<a href="#arranque"><strong>Arranque</strong></a> &bull;
<a href="docs/arquitectura.md"><strong>Arquitectura</strong></a> &bull;
<a href="docs/api.md"><strong>API</strong></a> &bull;
<a href="ADR.md"><strong>Decisiones (ADR)</strong></a> &bull;
<a href="docs/"><strong>Todos los docs</strong></a>
</p>

</div>

**2V · Second Chance** es un lugar para comprar y vender cosas buenas que ya tuvieron una vida. Este repositorio es el **servidor**: API, base de datos, eventos y datos de muestra. La app que se ve en el teléfono es el [cliente](https://github.com/JbryanH187/2V-second-chance-client); este repo la construye y la sirve junto con la API cuando levantas todo.

<div align="center">
<img width="100%" alt="Cuatro pantallas de la app en teléfono: inicio, búsqueda con un error de tipeo, un artículo y un artículo apartado con su cita acordada" src="docs/assets/phones-1.webp">
</div>

## Cómo está armado el jale

El navegador solo habla con **un origen**: nginx (la imagen del cliente) sirve la app y le pasa `/api` y `/media` a la API. La API guarda todo en PostgreSQL y, en la misma transacción, deja un renglón en `outbox_events`. De ahí en adelante, RabbitMQ es opcional.

```mermaid
%%{init: {"theme":"base","fontFamily":"Helvetica, Arial, sans-serif","themeVariables":{"background":"#231913","primaryColor":"#231913","primaryTextColor":"#f0e2d0","primaryBorderColor":"#8a7461","lineColor":"#8a7461","secondaryColor":"#3a2b21","tertiaryColor":"#231913","tertiaryTextColor":"#f0e2d0","textColor":"#8a7461","fontFamily":"Helvetica, Arial, sans-serif","fontSize":"15px","edgeLabelBackground":"#231913","labelBackground":"#231913","noteBkgColor":"#3a2b21","noteTextColor":"#f0e2d0","noteBorderColor":"#8a7461","actorBkg":"#231913","actorTextColor":"#f0e2d0","actorBorder":"#8a7461","actorLineColor":"#8a7461","signalColor":"#8a7461","signalTextColor":"#8a7461","labelBoxBkgColor":"#231913","labelBoxBorderColor":"#8a7461","labelTextColor":"#f0e2d0","loopTextColor":"#8a7461","activationBkgColor":"#3a2b21","activationBorderColor":"#8a7461","stateBkg":"#231913","stateLabelColor":"#f0e2d0","altBackground":"#231913","compositeBackground":"#231913","labelColor":"#f0e2d0","transitionColor":"#8a7461","transitionLabelColor":"#f0e2d0","rowOdd":"#231913","rowEven":"#2c2018","attributeBackgroundColorOdd":"#231913","attributeBackgroundColorEven":"#2c2018"},"flowchart":{"curve":"basis","padding":10},"sequence":{"mirrorActors":false,"wrap":true,"width":96,"actorMargin":18,"boxMargin":6,"messageMargin":26,"noteMargin":8,"diagramMarginX":8}}}%%
flowchart TB
  tel["Teléfono<br/>PWA del cliente"] -->|"/api y /media"| web["nginx<br/>imagen del cliente"]
  web --> api["API Express<br/>con barrido cada 15 s"]
  api -->|"TypeORM"| pg[("PostgreSQL 16")]
  pg -.->|"outbox_events"| ev["events<br/>relay y worker"]
  ev <-.->|"perfil events"| mq{{"RabbitMQ"}}
  classDef lit fill:#ff7a30,stroke:#ff7a30,color:#16100c,font-weight:bold
  class api lit
```

> La API también barre cada 15 s lo que ya pasó de su `hold_until`. Por eso **las reservas vencen aunque no levantes RabbitMQ**: el perfil `events` solo suma el aviso por el broker.

### Dos plebes, una sola cámara

Ana y Beto aprietan **Apartar** en el mismo instante. Gana una, y la otra se entera al instante.

```mermaid
%%{init: {"theme":"base","fontFamily":"Helvetica, Arial, sans-serif","themeVariables":{"background":"#231913","primaryColor":"#231913","primaryTextColor":"#f0e2d0","primaryBorderColor":"#8a7461","lineColor":"#8a7461","secondaryColor":"#3a2b21","tertiaryColor":"#231913","tertiaryTextColor":"#f0e2d0","textColor":"#8a7461","fontFamily":"Helvetica, Arial, sans-serif","fontSize":"15px","edgeLabelBackground":"#231913","labelBackground":"#231913","noteBkgColor":"#3a2b21","noteTextColor":"#f0e2d0","noteBorderColor":"#8a7461","actorBkg":"#231913","actorTextColor":"#f0e2d0","actorBorder":"#8a7461","actorLineColor":"#8a7461","signalColor":"#8a7461","signalTextColor":"#8a7461","labelBoxBkgColor":"#231913","labelBoxBorderColor":"#8a7461","labelTextColor":"#f0e2d0","loopTextColor":"#8a7461","activationBkgColor":"#3a2b21","activationBorderColor":"#8a7461","stateBkg":"#231913","stateLabelColor":"#f0e2d0","altBackground":"#231913","compositeBackground":"#231913","labelColor":"#f0e2d0","transitionColor":"#8a7461","transitionLabelColor":"#f0e2d0","rowOdd":"#231913","rowEven":"#2c2018","attributeBackgroundColorOdd":"#231913","attributeBackgroundColorEven":"#2c2018"},"flowchart":{"curve":"basis","padding":10},"sequence":{"mirrorActors":false,"wrap":true,"width":96,"actorMargin":18,"boxMargin":6,"messageMargin":26,"noteMargin":8,"diagramMarginX":8}}}%%
sequenceDiagram
  participant A as Ana
  participant B as Beto
  participant API
  participant PG as Postgres
  A->>API: apartar
  B->>API: apartar
  API->>PG: UPDATE si<br/>está publicado
  API->>PG: UPDATE si<br/>está publicado
  Note over PG: una fila, un candado
  PG-->>API: 1 fila
  API-->>A: 200 y chat
  Note over PG: ya no es publicado
  PG-->>API: 0 filas
  API-->>B: 409
```

No hay lectura previa ni candado en memoria: es **un solo `UPDATE` condicionado al estado**. PostgreSQL serializa las dos escrituras sobre la misma fila y la segunda vuelve a evaluar el `WHERE` ya con la fila confirmada. El porqué (y lo que se descartó) está en el [ADR](ADR.md#1-concurrencia-el-update-condicional-es-el-candado), y la prueba, en `api/test/reservations.test.ts`: 10 compradores a la vez, 5 rondas seguidas, exactamente uno gana y nueve reciben `409`.

### La vida de un artículo

```mermaid
%%{init: {"theme":"base","fontFamily":"Helvetica, Arial, sans-serif","themeVariables":{"background":"#231913","primaryColor":"#231913","primaryTextColor":"#f0e2d0","primaryBorderColor":"#8a7461","lineColor":"#8a7461","secondaryColor":"#3a2b21","tertiaryColor":"#231913","tertiaryTextColor":"#f0e2d0","textColor":"#8a7461","fontFamily":"Helvetica, Arial, sans-serif","fontSize":"15px","edgeLabelBackground":"#231913","labelBackground":"#231913","noteBkgColor":"#3a2b21","noteTextColor":"#f0e2d0","noteBorderColor":"#8a7461","actorBkg":"#231913","actorTextColor":"#f0e2d0","actorBorder":"#8a7461","actorLineColor":"#8a7461","signalColor":"#8a7461","signalTextColor":"#8a7461","labelBoxBkgColor":"#231913","labelBoxBorderColor":"#8a7461","labelTextColor":"#f0e2d0","loopTextColor":"#8a7461","activationBkgColor":"#3a2b21","activationBorderColor":"#8a7461","stateBkg":"#231913","stateLabelColor":"#f0e2d0","altBackground":"#231913","compositeBackground":"#231913","labelColor":"#f0e2d0","transitionColor":"#8a7461","transitionLabelColor":"#f0e2d0","rowOdd":"#231913","rowEven":"#2c2018","attributeBackgroundColorOdd":"#231913","attributeBackgroundColorEven":"#2c2018"},"flowchart":{"curve":"basis","padding":10},"sequence":{"mirrorActors":false,"wrap":true,"width":96,"actorMargin":18,"boxMargin":6,"messageMargin":26,"noteMargin":8,"diagramMarginX":8}}}%%
flowchart TB
  b(["borrador"]) -->|"publicar"| p(["publicado"])
  p -->|"apartar"| a(["apartado"])
  a -->|"vender"| v(["vendido"])
  a -->|"cancela o vence"| p
  p -->|"pausar"| z(["pausado"])
  z -->|"publicar"| p
  p -.->|"admin pausa"| za(["pausado<br/>por admin"])
  za -.->|"solo admin"| p
  b ~~~ z
  v ~~~ za
  classDef lit fill:#ff7a30,stroke:#ff7a30,color:#16100c,font-weight:bold
  class a lit
```

Lo que pausa un administrador solo lo vuelve a publicar un administrador; al dueño le responde `403 paused_by_admin`. Vender y cancelar bloquean la fila antes de cambiarla. Detalle de cada transición en [docs/arquitectura.md](docs/arquitectura.md#la-vida-de-un-artículo).

### Apartas, platican, se ven… y si no, se suelta

```mermaid
%%{init: {"theme":"base","fontFamily":"Helvetica, Arial, sans-serif","themeVariables":{"background":"#231913","primaryColor":"#231913","primaryTextColor":"#f0e2d0","primaryBorderColor":"#8a7461","lineColor":"#8a7461","secondaryColor":"#3a2b21","tertiaryColor":"#231913","tertiaryTextColor":"#f0e2d0","textColor":"#8a7461","fontFamily":"Helvetica, Arial, sans-serif","fontSize":"15px","edgeLabelBackground":"#231913","labelBackground":"#231913","noteBkgColor":"#3a2b21","noteTextColor":"#f0e2d0","noteBorderColor":"#8a7461","actorBkg":"#231913","actorTextColor":"#f0e2d0","actorBorder":"#8a7461","actorLineColor":"#8a7461","signalColor":"#8a7461","signalTextColor":"#8a7461","labelBoxBkgColor":"#231913","labelBoxBorderColor":"#8a7461","labelTextColor":"#f0e2d0","loopTextColor":"#8a7461","activationBkgColor":"#3a2b21","activationBorderColor":"#8a7461","stateBkg":"#231913","stateLabelColor":"#f0e2d0","altBackground":"#231913","compositeBackground":"#231913","labelColor":"#f0e2d0","transitionColor":"#8a7461","transitionLabelColor":"#f0e2d0","rowOdd":"#231913","rowEven":"#2c2018","attributeBackgroundColorOdd":"#231913","attributeBackgroundColorEven":"#2c2018"},"flowchart":{"curve":"basis","padding":10},"sequence":{"mirrorActors":false,"wrap":true,"width":96,"actorMargin":18,"boxMargin":6,"messageMargin":26,"noteMargin":8,"diagramMarginX":8}}}%%
sequenceDiagram
  participant C as Comprador
  participant API
  participant PG as Postgres
  participant EV as events
  C->>API: apartar
  API->>PG: artículo, chat<br/>y outbox
  API-->>C: 200, 15 minutos
  C->>API: mensajes y cita<br/>(se lee cada 4 s)
  API->>PG: cita aceptada:<br/>hold_until + 2 h
  EV->>PG: lee el outbox
  Note over PG,EV: con RabbitMQ, el aviso<br/>llega al vencer el TTL
  EV->>PG: UPDATE guardado:<br/>vuelve a publicado
  Note over API,PG: sin events, lo hace<br/>el barrido de la API
```

Sin cita acordada, el apartado dura 15 minutos (`RESERVATION_TTL_MS`). Con una cita aceptada, el plazo pasa a **la hora de la cita más 2 horas**. El vencimiento es idempotente y no pisa nada: si el apartado se canceló, se vendió o se volvió a apartar, el `UPDATE` no toca ninguna fila.

El modelo de datos está en [docs/datos.md](docs/datos.md).

<div align="center">
<img width="100%" alt="Cuatro pantallas más: chat con una cita aceptada, vender, instalar la PWA y el tema día arena" src="docs/assets/phones-2.webp">
</div>

<div align="center">
<img width="100%" alt="La portada en una pantalla de escritorio: «Lo bueno merece otra vida» sobre una cámara, con la navegación arriba a la derecha" src="docs/assets/desktop.webp">
</div>

<a id="arranque"></a>

## Ámonos recio

Necesitas Docker. Nada más: no hay archivos de entorno que crear (los valores por defecto viven en `docker-compose.yml`).

```bash
git clone https://github.com/JbryanH187/2V-second-chance-server.git
cd 2V-second-chance-server
docker compose up --build
```

El primer arranque migra la base y siembra **4 usuarios y 1,000 artículos** (750 de electrónica y hogar, 250 de ropa); los siguientes no tocan los datos. El servicio `web` se construye desde el [repositorio del cliente](https://github.com/JbryanH187/2V-second-chance-client) con un contexto Git de Compose.

**Y ya quedó. Abre <http://localhost:8090>.**

| Qué | Dónde |
|---|---|
| Web (PWA) | <http://localhost:8090> |
| API | <http://localhost:3000> (`/api/health`, `/api/items`) |
| PostgreSQL | `localhost:5440` (bases `relevo` y `relevo_test`) |

¿Ocupas otros puertos? `WEB_PORT=9000 API_PORT=3100 DB_PORT=5450 docker compose up --build`.
¿Quieres probar un cambio del cliente sin subirlo? Apunta el contexto a tu carpeta: `WEB_CONTEXT=../2V-second-chance-client docker compose up --build`.

### Usuarios de muestra

La contraseña es igual al usuario. Es **solo para la demo**. Si publicas esto en otro lado, ponle contraseña propia a `admin` con `ADMIN_PASSWORD` y define tu `JWT_SECRET`.

| Usuario | Rol | Para probar |
|---|---|---|
| `admin` | admin | Pausar cualquier anuncio (moderación) |
| `vendedor` | usuario | Dueño de la mayoría de los anuncios: crear, editar, pausar y vender. `403` si reserva uno propio o edita uno ajeno |
| `comprador` | usuario | Apartar y cancelar |
| `comprador2` | usuario | La carrera: dos compradores apartan lo mismo, uno gana y el otro recibe `409` |

### Perfil `events` (opcional)

```bash
docker compose --profile events up --build
RESERVATION_TTL_MS=20000 docker compose --profile events up --build   # para ver vencer un apartado en una demo
```

Suma `rabbitmq` (UI en <http://localhost:15672>, `guest` / `guest`, solo desarrollo) y `events` (relay del outbox y worker de vencimientos). El núcleo (`db`, `api`, `web`) no depende de ellos.

## Variables de entorno

Pa’ moverle a gusto. Cada una tiene un valor por defecto de desarrollo y se puede sobreescribir al invocar `docker compose`.

<details>
<summary><strong>Ver las variables</strong></summary>

| Variable | Por defecto | Dónde se usa |
|---|---|---|
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | `relevo` / `relevo` / `relevo` | Compose: `db` y la `DATABASE_URL` de `api` y `events` |
| `DB_PORT` · `API_PORT` · `WEB_PORT` | `5440` · `3000` · `8090` | Compose: puertos publicados |
| `WEB_CONTEXT` | el repo público del cliente | Compose: de dónde se construye `web` (URL Git o carpeta) |
| `JWT_SECRET` | `dev-only-secret` | API. Con `NODE_ENV=production` y sin uno propio, arranca pero **imprime una advertencia**: cualquiera podría falsificar tokens |
| `ADMIN_PASSWORD` | sin definir: la contraseña de `admin` es `admin` | Siembra de usuarios: contraseña propia **solo** para `admin` (máx. 72 bytes). Cambiarla y sembrar otra vez actualiza el hash; nunca se imprime |
| `SEED_ON_START` | `true` | API al arrancar: `false` desactiva la semilla |
| `RESERVATION_TTL_MS` | `900000` | API y `events`: vida de un apartado sin cita acordada |
| `RESERVATION_SWEEP_MS` | `15000` | API: cada cuánto barre lo vencido; `0` apaga el barrido |
| `TRUST_PROXY` | sin definir (apagado) | API: cuántos *proxies* propios hay delante, contados desde el socket. Apagado, la IP es la del socket y `X-Forwarded-For` se ignora. No acepta `true` ni listas |
| `RATE_LOGIN_MAX` | `30` por 15 min | Intentos de entrar **fallidos** por IP |
| `RATE_UPLOADS_MAX` | `40` por hora | Fotos subidas por usuario |
| `RATE_MESSAGES_MAX` | `60` por minuto | Mensajes de chat por usuario |
| `RATE_PROPOSALS_MAX` | `20` por 10 min | Propuestas de lugar y hora por usuario |
| `RATE_LISTINGS_MAX` | `60` por hora | Anuncios nuevos por usuario |
| `RABBITMQ_PORT` / `RABBITMQ_UI_PORT` | `5672` / `15672` | Compose: puertos de RabbitMQ |
| `EVENTS_POLL_MS` / `EVENTS_BATCH_SIZE` | `500` / `100` | `events`: intervalo y tamaño de lote del relay |
| `EVENTS_MAX_ATTEMPTS` / `EVENTS_RETRY_BASE_MS` | `5` / `1000` | `events`: reintentos antes de la DLQ y espera base |
| `DATABASE_URL` | `postgres://relevo:relevo@localhost:5440/relevo` | API, `events`, migraciones y scripts (fuera de compose) |
| `TEST_DATABASE_URL` | `postgres://relevo:relevo@localhost:5440/relevo_test` | Tests de la API |
| `ASSETS_DIR` | `<repo>/assets` | API: carpeta de `/media` |

</details>

## Desarrollo

Node 22 y Docker. Los tests usan **PostgreSQL real**, no mocks.

```bash
npm ci
docker compose up -d db        # PostgreSQL; el primer arranque crea también relevo_test
npm run typecheck
npm test
npm run migrate -w api         # aplica las migraciones a relevo
npm run seed:users -w api      # upsert de los 4 usuarios de muestra
npm run seed:items -w api      # reemplaza los artículos de muestra por los 1,000 deterministas
npm run dev -w api             # API en :3000 con recarga
npm run events -w api          # relay y worker (necesita RabbitMQ)
```

- Los tests **reconstruyen el esquema de `relevo_test`** en cada corrida. **No corras dos corridas de vitest a la vez**: se pisan en esa base.
- El test contra RabbitMQ se **omite** si no hay broker en `localhost:5672`. Un «omitido» no es un «verde».

Más en [docs/desarrollo.md](docs/desarrollo.md): cómo probar a mano la carrera, la búsqueda con tipeo y el vencimiento con `curl`.

## Escríbelo como te salga

Que no te agüite la ortografía: la búsqueda perdona.

```bash
curl "localhost:3000/api/items?q=samsumg&limit=1"            # encuentra Samsung
curl "localhost:3000/api/items?q=nentendl%20swich&limit=1"   # didYouMean: Nintendo Switch
curl "localhost:3000/api/items?category=clothing&size=M,L&sleeve=long&occasion=sea"
```

Primero busca literal (con apodos como `ps5` y palabras de categoría), después corrige contra los nombres que sí están a la venta y, al final, usa trigramas. Los números de modelo **nunca** se corrigen solos: un iPhone 13 no es un 14 mal escrito. Pagina con cursor, sin `OFFSET`, y cada petición hace 6 consultas (página, total y 4 facetas).

| Medida (PostgreSQL 16 del compose, sin ajustar) | Resultado |
|---|---|
| Latencia de punta a punta, 50 peticiones, 1,000 artículos | feed p50 4.5 / p95 8.0 ms · texto 5.8 / 8.6 · con tipeo 10.4 / 11.3 |
| Página del feed con 50,000 filas | 4 *buffers*, 0.1 ms |
| Peor caso medido (palabra muy común, 50,000 filas) | 11 ms texto · 52 ms con tipeo |

Los planes completos están en [docs/performance.md](docs/performance.md).

## Dónde quedó cada cosa

| Ruta | Contenido |
|---|---|
| `api/` | API Express: `src/items`, `src/search`, `src/conversations`, `src/auth`, `src/events` (relay y worker), `src/db` (entidades y migraciones), `src/seed`, `test/` |
| `assets/` | Fotos WebP de Wikimedia Commons (`/media/items`) y siluetas de apoyo |
| `tools/` | Catálogos JSON de la semilla y el script que descarga las fotos ([`tools/README.md`](tools/README.md)) |
| `infra/` | El SQL que crea `relevo_test` al primer arranque de la base |
| `docs/` | Arquitectura, datos, API, desarrollo, [antes de ponerlo en internet](docs/produccion.md) y [rendimiento](docs/performance.md) |
| `ADR.md` · `CREDITS.md` | Decisiones y créditos de las fotos |

## Licencias de las fotos

Las fotos vienen de Wikimedia Commons con licencias libres (CC0, dominio público, CC BY y CC BY-SA). Autor, licencia y fuente de cada una están en [`CREDITS.md`](CREDITS.md). Representan el **modelo**, no la unidad exacta que se vende. La app nunca dibuja siluetas: un artículo sin foto se muestra con su nombre en tipografía.

## Nombre

La app se llama **2V · Second Chance** (*segunda vida*: la V dibuja la idea, un trazo es la primera vida y el otro, encendido, la segunda). *relevo* queda como nombre interno de paquetes, base de datos y carpetas.

---

<div align="center"><sub><strong>Hecho a lo sinaloense: con calma, con ganas y sin hacerle al cuento.</strong><br/>¿Algo no te quedó claro? Abre un <em>issue</em> y lo platicamos.</sub></div>
