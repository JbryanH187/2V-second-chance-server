# Desarrollo y pruebas a mano

[← Volver al README](../README.md)

## Pruebas automáticas

```bash
npm ci
docker compose up -d db      # PostgreSQL; crea también relevo_test
npm run typecheck
npm test                     # la API usa PostgreSQL real
```

Los tests **reconstruyen el esquema de `relevo_test`** en cada corrida; no corras dos a la vez. El test contra RabbitMQ se omite si no hay broker (`docker compose --profile events up -d rabbitmq` y repites). Lo más importante que prueban:

| Prueba | Qué demuestra |
|---|---|
| `api/test/reservations.test.ts` | 10 compradores a la vez, 5 rondas: exactamente uno gana, nueve reciben `409` |
| `api/test/conversations-race.test.ts` | Reservar, cancelar, vender y aceptar una cita en carrera, sin ciclos de espera |
| `api/test/reservation-expiry.test.ts` y `reservation-sweep.test.ts` | El vencimiento por el worker y por el barrido, sin pisar a nadie |
| `api/test/events-relay.test.ts` y `events-rabbitmq.test.ts` | Entrega *at-least-once*, `SKIP LOCKED`, la DLQ |
| `api/test/search*.test.ts` | Búsqueda, tipeos, facetas y planes de consulta |
| `api/test/orm-usage.test.ts` | Falla si aparece SQL a mano que no esté justificado |

## Probar a mano

Contra `localhost:3000` (con `docker compose up`).

```bash
login() { curl -s -X POST localhost:3000/api/auth/login -H 'content-type: application/json' \
  -d "{\"username\":\"$1\",\"password\":\"$1\"}" | sed -E 's/.*"token":"([^"]+)".*/\1/'; }
VENDEDOR=$(login vendedor); COMPRADOR=$(login comprador); COMPRADOR2=$(login comprador2)
```

**La carrera.** El vendedor publica algo propio y dos compradores lo apartan a la vez:

```bash
ID=$(curl -s -X POST localhost:3000/api/items -H "Authorization: Bearer $VENDEDOR" \
  -H 'content-type: application/json' -H "Idempotency-Key: $(node -p "crypto.randomUUID()")" \
  -d '{"title":"iPhone 12 de prueba","category":"phones","brand":"Apple","model":"iPhone 12","condition":"good","priceCents":650000,"city":"Culiacán","status":"published"}' \
  | sed -E 's/.*"id":"([^"]+)".*/\1/')

curl -s -o /dev/null -w "comprador:  %{http_code}\n" -X POST localhost:3000/api/items/$ID/reserve -H "Authorization: Bearer $COMPRADOR" &
curl -s -o /dev/null -w "comprador2: %{http_code}\n" -X POST localhost:3000/api/items/$ID/reserve -H "Authorization: Bearer $COMPRADOR2" &
wait
# Uno imprime 200 y el otro 409. El dueño recibe 403 (cannot_reserve_own_item).
```

**Ver vencer un apartado:**

```bash
RESERVATION_TTL_MS=20000 docker compose --profile events up --build
# aparta algo: a los ~20 s vuelve a publicado, con un item.reservation_expired en outbox_events
```

**Sin conexión en la PWA:** abre <http://localhost:8090>, navega, pon DevTools → *Network* → **Offline** y aparece «Sin conexión · Mostrando lo último que viste». Con sesión, **Vender** → **Publicar** queda en *Pendientes* y se manda solo al volver la red.

## Medir

```bash
cd api
npx tsx src/search/explain.ts                                   # planes EXPLAIN (compose)
DATABASE_URL=postgres://relevo:relevo@localhost:5440/relevo_test npx tsx src/search/explain.ts --synthetic 50000
npx tsx src/search/bench.ts                                     # latencia de punta a punta (API en :3000)
```

## Semilla y fotos

`tools/README.md` explica cómo se descargan las fotos de Wikimedia Commons (con límite de peticiones, licencias aceptadas y créditos generados) y cómo se arma la semilla determinista.
