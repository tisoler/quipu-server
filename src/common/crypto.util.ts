import * as crypto from 'crypto';

const ALGO = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const DEFAULT_KEY_ID = 'k1';
const HKDF_SALT = 'quipu-arca-v2';
const KEY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * Material de claves para cifrar secretos de ARCA.
 *
 * - `keys` permite rotar la clave maestra: los payloads `v2` llevan el id de
 *   la clave con la que se cifraron, así que se pueden leer los antiguos
 *   mientras se escribe con la nueva.
 * - `activeKeyId` es la clave con la que se cifra todo lo nuevo.
 */
export interface SecretKeyring {
  activeKeyId: string;
  keys: Map<string, string>;
}

/**
 * Construye el keyring desde variables de entorno (o cualquier getter, p. ej.
 * `ConfigService.get`). Variables:
 *
 * - `ARCA_MASTER_KEY`   (obligatoria) clave activa.
 * - `ARCA_MASTER_KEY_ID` (opcional) id de la clave activa. Default: `k1`.
 * - `ARCA_MASTER_KEYS`  (opcional) JSON `{"k0":"...","k1":"..."}` con claves
 *   antiguas para poder descifrar datos ya guardados durante una rotación.
 */
export function loadSecretKeyring(
  get: (name: string) => string | undefined,
): SecretKeyring {
  const activeKeyId = (get('ARCA_MASTER_KEY_ID') || DEFAULT_KEY_ID).trim();
  if (!KEY_ID_RE.test(activeKeyId)) {
    throw new Error(
      'ARCA_MASTER_KEY_ID inválido: usá solo letras, números, "_" o "-" (máx. 32).',
    );
  }

  const keys = new Map<string, string>();

  const rawKeys = get('ARCA_MASTER_KEYS');
  if (rawKeys) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawKeys);
    } catch {
      throw new Error('ARCA_MASTER_KEYS debe ser un JSON válido ({"id":"clave"}).');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('ARCA_MASTER_KEYS debe ser un objeto JSON ({"id":"clave"}).');
    }
    for (const [id, material] of Object.entries(parsed as Record<string, unknown>)) {
      if (!KEY_ID_RE.test(id)) {
        throw new Error(`ARCA_MASTER_KEYS: id de clave inválido "${id}".`);
      }
      if (typeof material !== 'string' || material.length === 0) {
        throw new Error(`ARCA_MASTER_KEYS: la clave "${id}" está vacía.`);
      }
      keys.set(id, material);
    }
  }

  const activeMaterial = get('ARCA_MASTER_KEY');
  if (!activeMaterial) {
    throw new Error('Falta ARCA_MASTER_KEY en la configuración del servidor.');
  }
  keys.set(activeKeyId, activeMaterial); // la activa siempre gana

  return { activeKeyId, keys };
}

/** Deriva la clave AES-256 con HKDF-SHA256 (a diferencia del `sha256` plano de v1). */
function deriveKeyV2(material: string, keyId: string): Buffer {
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(material, 'utf8'),
    Buffer.from(HKDF_SALT, 'utf8'),
    Buffer.from(`arca-secret:${keyId}`, 'utf8'),
    KEY_BYTES,
  );
  return Buffer.from(derived);
}

/** Derivación histórica (v1): no tiene salt ni contexto. Solo para descifrar. */
function deriveKeyV1(material: string): Buffer {
  return crypto.createHash('sha256').update(material).digest();
}

function cipherPayload(key: Buffer, plaintext: string): string {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [iv, authTag, encrypted].map((b) => b.toString('base64')).join('.');
}

function decipherPayload(
  key: Buffer,
  ivB64: string,
  authTagB64: string,
  dataB64: string,
): string {
  const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(authTagB64, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

/**
 * Cifra un secreto con AES-256-GCM.
 *
 * Formato v2: `v2.<keyId>.<iv>.<authTag>.<ciphertext>` (base64).
 */
export function encryptSecret(plaintext: string, keyring: SecretKeyring): string {
  const material = keyring.keys.get(keyring.activeKeyId);
  if (!material) {
    throw new Error(`No hay material para la clave activa "${keyring.activeKeyId}".`);
  }
  const key = deriveKeyV2(material, keyring.activeKeyId);
  return `v2.${keyring.activeKeyId}.${cipherPayload(key, plaintext)}`;
}

/**
 * Descifra un payload `v2` (con el id de clave indicado) o `v1` (legacy).
 *
 * Para `v1` no hay id de clave: se prueba cada clave del keyring y gana la que
 * pase la autenticación GCM. Así los datos viejos siguen funcionando durante
 * una rotación.
 */
export function decryptSecret(payload: string, keyring: SecretKeyring): string {
  if (typeof payload !== 'string' || payload.length === 0) {
    throw new Error('Secreto cifrado vacío.');
  }

  const parts = payload.split('.');

  if (parts[0] === 'v2') {
    if (parts.length !== 5) throw new Error('Payload v2 con formato inválido.');
    const [, keyId, ivB64, authTagB64, dataB64] = parts;
    const material = keyring.keys.get(keyId);
    if (!material) {
      throw new Error(
        `No se encontró la clave "${keyId}" para descifrar el secreto. Revisá ARCA_MASTER_KEYS.`,
      );
    }
    return decipherPayload(deriveKeyV2(material, keyId), ivB64, authTagB64, dataB64);
  }

  if (parts[0] === 'v1') {
    if (parts.length !== 4) throw new Error('Payload v1 con formato inválido.');
    const [, ivB64, authTagB64, dataB64] = parts;
    for (const material of keyring.keys.values()) {
      try {
        return decipherPayload(deriveKeyV1(material), ivB64, authTagB64, dataB64);
      } catch {
        // Clave incorrecta: GCM falla la autenticación. Probamos la siguiente.
      }
    }
    throw new Error(
      'No se pudo descifrar el secreto v1 con ninguna clave del keyring.',
    );
  }

  throw new Error('Formato de secreto cifrado no soportado.');
}

export function isEncryptedSecret(value: string): boolean {
  return typeof value === 'string' && /^v[12]\./.test(value);
}

/**
 * Lee un secreto que puede estar cifrado o en claro (datos históricos).
 * Útil para migrar columnas sin romper las filas viejas.
 */
export function readSecret(value: string, keyring: SecretKeyring): string {
  if (!isEncryptedSecret(value)) return value;
  return decryptSecret(value, keyring);
}
