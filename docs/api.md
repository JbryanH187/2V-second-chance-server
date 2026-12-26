# La API en una página

[← Volver al README](../README.md) · Todas las rutas cuelgan de `/api`. Las que cambian algo usan JSON, `Authorization: Bearer <token>` y, donde se indica, `Idempotency-Key`.

## Entrar

```bash
curl -s -X POST localhost:3000/api/auth/login -H 'content-type: application/json' \
  -d '{"username":"comprador","password":"comprador"}'
# {"token":"…","user":{"id":"…","username":"comprador","displayName":"…","role":"user"}}
```

El token dura 8 horas. Los fallos de entrada cuentan para el límite de peticiones; los aciertos, no.

## Catálogo (público)

| Ruta | Qué hace |
|---|---|
| `GET /api/items` | Búsqueda con texto, filtros, orden y cursor. Trae `items`, `nextCursor`, `total` y `facets`. Si nada coincide tal cual, `didYouMean` dice qué se buscó en su lugar y `suggestions` da hasta 3 nombres cercanos |
| `GET /api/items/:id` | Detalle. Con sesión suma lo que solo ven los dos de un apartado: `conversationId` y `holdUntil` |
| `GET /api/featured` | Hasta 5 artículos publicados con foto elegida a mano |
| `GET /api/facets/brands` | Marcas, opcionalmente por categoría |
| `GET /api/health` | `{"status":"ok","db":"up"}` |

Filtros: `q`, `category`, `condition`, `brand`, `city`, `minPrice`, `maxPrice`, `sort` y los de ropa (`size`, `fit`, `sleeve`, `occasion`, `colorFamily`, `techFeatures`).

## Anuncios (con sesión)

| Ruta | Qué hace |
|---|---|
| `POST /api/items` | Crear (`Idempotency-Key` obligatoria) |
| `PATCH /api/items/:id` | Editar con `If-Match: <version>` e `Idempotency-Key` |
| `POST /api/items/:id/publish` · `/pause` | Cambiar entre borrador, publicado y pausado |
| `POST /api/items/:id/reserve` | **Apartar.** `200` con `conversationId` y `holdUntil`; `409` si ya no está |
| `POST /api/items/:id/cancel-reservation` | Soltar el apartado |
| `POST /api/items/:id/sell` | Marcarlo vendido (solo el dueño) |
| `DELETE /api/items/:id` | Borrar (solo borrador, publicado o pausado) |
| `GET /api/me/items` · `GET /api/me/reservations` | Mis anuncios (con cursor) y mis apartados |
| `POST /api/uploads` | Foto cruda (JPEG, PNG o WebP, hasta 4 MB) → `{ imagePath }`, servida en `/media/uploads/…` |

## Chat y citas (solo los dos del apartado; cualquier otra persona recibe `404`)

| Ruta | Qué hace |
|---|---|
| `GET /api/me/conversations` | Mis conversaciones (50 como máximo) con el último mensaje y lo no leído |
| `GET /api/conversations/:id?after=<id>` | Mensajes nuevos después de `after` y las citas |
| `POST /api/conversations/:id/messages` | `{"body":"…"}` (1 a 500 caracteres) |
| `POST /api/conversations/:id/meetings` | `{"place":"…","at":"<ISO con zona>"}`: futuro y hasta 7 días |
| `POST /api/conversations/:id/meetings/:messageId/accept` | Aceptar: `holdUntil` pasa a la cita más 2 h |

## Fotos

`GET /media/items/<archivo>.webp` (inmutables, con caché de un año), `GET /media/uploads/<uuid>.<ext>` y `GET /media/placeholder/<tipo>.svg`. Los nombres se validan antes de tocar el disco.

## Errores que vale la pena conocer

| Código | Cuerpo | Cuándo |
|---|---|---|
| `400` | `{"error":"validation_error","details":[{"path","message"}]}` | Datos inválidos |
| `401` | `{"error":"unauthorized"}` | Sin token, vencido o falso |
| `403` | `cannot_reserve_own_item`, `paused_by_admin`, `forbidden` | No te toca |
| `404` | `{"error":"not_found"}` | No existe, no es público, o no participas |
| `409` | `not_available`, `invalid_transition`, `version_conflict`, `conversation_closed`, `meeting_not_pending` | Perdiste una carrera o el estado cambió |
| `422` | — | La misma `Idempotency-Key` con otro cuerpo |
| `428` | `{"error":"precondition_required"}` | `PATCH` sin `If-Match` |
| `429` | `{"error":"too_many_requests"}` y `Retry-After` | Pasaste el límite de peticiones |
