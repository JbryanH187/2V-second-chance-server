# Antes de ponerlo en internet

[← Volver al README](../README.md)

El `docker-compose.yml` de este repo es para **desarrollo y demostración**: valores por defecto públicos, la base publicada en `localhost:5440` y RabbitMQ con `guest` / `guest`. Si lo vas a exponer, esto es lo que cambia, todo con variables que la API ya lee.

| Qué | Por qué | Cómo |
|---|---|---|
| **`JWT_SECRET` propio** | El valor por defecto es público: cualquiera podría firmar un token. Con `NODE_ENV=production` y sin uno propio, la API arranca pero lo advierte en el arranque | `JWT_SECRET=<cadena larga y aleatoria> docker compose up` |
| **`ADMIN_PASSWORD`** | Sin ella, la contraseña de `admin` es `admin`. Con ella, solo `admin` tiene contraseña propia (hasta 72 bytes, el límite de bcrypt); los otros tres usuarios de muestra siguen igual al usuario | Variable de la API; sembrar otra vez actualiza el hash. Nunca se imprime |
| **`TRUST_PROXY`** | Los límites de peticiones usan la IP del cliente. Sin esta variable se usa la del socket y `X-Forwarded-For` se ignora, a propósito. Detrás de proxies propios, pon **cuántos** hay, contados desde la API (`true` y las listas se rechazan: dejarían que el cliente escriba su propia IP) | `TRUST_PROXY=2` con, por ejemplo, un proxy inverso y nginx |
| **Contraseña de la base** | `relevo` / `relevo` es de desarrollo | `POSTGRES_PASSWORD`, y no publiques `DB_PORT` hacia fuera |
| **Datos de muestra** | Son 4 usuarios y 1,000 artículos | `SEED_ON_START=false` si ya tienes datos propios |
| **Límites de peticiones** | Los valores por defecto son generosos a propósito (una demo la prueban varias personas detrás de una IP) | `RATE_LOGIN_MAX`, `RATE_UPLOADS_MAX`, `RATE_MESSAGES_MAX`, `RATE_PROPOSALS_MAX`, `RATE_LISTINGS_MAX` |
| **Fotos subidas** | Viven en el volumen `uploads` y sobreviven a un `--build` | Respáldalo como cualquier otro dato |
| **RabbitMQ** | `guest` solo funciona desde `localhost` y es de desarrollo | Si usas el perfil `events` fuera de tu máquina, dale credenciales propias a `RABBITMQ_URL` |

## Lo que hay que saber

- **Un solo proceso de API.** Los contadores de los límites viven en memoria. Con varias instancias, cada una contaría aparte y el tope real sería `N × máximo`; ahí haría falta un almacén compartido. Está dicho en el [ADR](../ADR.md#límites-de-peticiones).
- **HTTPS lo pones tú.** La API y el nginx del cliente hablan HTTP; el cifrado lo termina lo que pongas delante.
- **`nginx` del cliente** acepta cuerpos de hasta 5 MB en `/api/` (las fotos suben por `POST /api/uploads` con un tope de 4 MB en la API).
- **Qué no cubre.** Un atacante con muchas IP, las lecturas del catálogo (no tienen tope) ni un tope compartido entre instancias. Para una demo detrás de otra capa de acceso es suficiente; para tráfico hostil, no.
- **Un reinicio no pierde reservas.** El plazo (`hold_until`) vive en la base; al arrancar, el barrido libera lo que ya venció.
