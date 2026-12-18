# Credenciales ARCA: almacenamiento y operación

Documento operativo para el certificado y la clave privada que cada empresa
carga para operar con ARCA (ex AFIP) por Web Services.

## Qué se guarda y cómo

En `credenciales_arca` se guardan dos secretos por empresa y entorno:

| Columna | Contenido | Cifrado |
|---|---|---|
| `certificado` | Certificado X.509 en PEM | Sí (v2) |
| `clave_privada_cifrada` | Clave privada RSA en PEM | Sí (v2) |

- Algoritmo: **AES-256-GCM** con IV aleatorio de 12 bytes y auth tag.
- Derivación de clave: **HKDF-SHA256** con salt y contexto (`arca-secret:<keyId>`).
- Formato: `v2.<keyId>.<iv>.<authTag>.<ciphertext>` (todo base64).
- El `keyId` viaja en el payload, así se puede rotar la clave maestra sin
  re-cifrar todo de golpe.

Las filas históricas siguen funcionando:

- `v1.*` (formato anterior, `sha256(masterKey)`): se descifra con cualquiera de
  las claves del keyring.
- Certificados guardados en claro antes de este cambio: se leen tal cual y se
  cifran la próxima vez que se carguen las credenciales.

## Variables de entorno

```env
# Obligatoria. Clave activa (32+ caracteres aleatorios).
ARCA_MASTER_KEY=...

# Opcional. Id de la clave activa. Default: k1.
ARCA_MASTER_KEY_ID=k1

# Opcional. Claves anteriores para descifrar datos viejos durante una rotación.
ARCA_MASTER_KEYS={"k0":"...","k1":"..."}
```

Generar una clave nueva:

```bash
openssl rand -base64 48
```

> Por ahora la clave vive en el `.env` del servidor; no hace falta un gestor de
> secretos para este cambio. Cuando haya uno disponible, migrarla. Lo
> importante es que **no** vaya al repositorio, que no se comparta por chat y
> que tenga un backup separado del backup de la base.

## Rotación de la clave maestra

1. Generar la clave nueva y elegir un id nuevo (`k2`).
2. Configurar en el servidor:
   ```env
   ARCA_MASTER_KEY=<clave nueva>
   ARCA_MASTER_KEY_ID=k2
   ARCA_MASTER_KEYS={"k1":"<clave vieja>"}
   ```
3. Reiniciar la API. Lo nuevo se cifra con `k2`; lo viejo se sigue leyendo con
   `k1`.
4. Re-cargar las credenciales de cada empresa desde Configuración (eso las
   re-cifra con `k2`), o dejarlo para la próxima carga.
5. Cuando ya no queden payloads `v1`/`v2.k1`, quitar `ARCA_MASTER_KEYS`.

## Vencimiento

- Al cargar se valida el par certificado/clave y se guarda `vencimiento`.
- `GET /api/configuracion/arca` devuelve `diasParaVencer` y `estado`
  (`vigente`, `por_vencer`, `vencido`, `sin_fecha`).
- **No se bloquea la operación localmente**: ARCA es la autoridad. Si ARCA
  acepta el certificado, Quipu sigue operando; si lo rechaza, se ve el error
  de ARCA.
- Cuando el certificado figura vencido, el backend deja un `warn` en el log
  (una vez por credencial) para diagnóstico.
- El aviso a 30/15 días es **informativo**: se puede mostrar en la UI usando
  `estado`/`diasParaVencer`. No implica pedirle al usuario que rote el
  certificado si ARCA no lo exige.
- No requiere cron, mail ni infraestructura nueva.

## Si ARCA rechaza el certificado

- El backend detecta los rechazos de WSAA por certificado vencido, revocado o
  inválido (analizando el fault), y también el caso en que la fecha guardada ya
  pasó.
- En ese caso devuelve HTTP 400 con un mensaje accionable:
  “ARCA rechazó el certificado: … Renovalo en ARCA (administrador de relaciones
  de clave) y cargalo en Configuración → Credenciales ARCA.”
- El detalle técnico del fault queda en el log, no en la respuesta.
- No se bloquea antes de llamar a ARCA: si ARCA acepta el certificado, la
  operación sigue normalmente.

## Si se filtra una clave o un certificado

1. Revocar el certificado en ARCA (administrador de relaciones de clave del
   contribuyente).
2. Generar un par nuevo y cargarlo en Configuración.
3. Rotar `ARCA_MASTER_KEY` si lo filtrado pudo incluir la clave maestra.
4. Revisar logs de acceso a la API y a la base.

## Buenas prácticas pendientes (operativas)

- Mover `ARCA_MASTER_KEY` a un secret manager (no al `.env` del host).
- Rate limit específico en `POST /api/configuracion/arca`.
- Tabla de auditoría persistente (hoy hay log estructurado sin secretos).
- Alertas de vencimiento automáticas.

## Notas de despliegue

- No hay migración destructiva: las columnas siguen siendo `TEXT`.
- La migración `015_arca_certificado_cifrado.sql` solo actualiza comentarios.
- Los logs nunca incluyen certificado, clave ni ciphertext; solo empresa,
  entorno, id de credencial, vencimiento, bits de RSA y `keyId`.
