import * as crypto from 'crypto';
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  loadSecretKeyring,
  readSecret,
} from './crypto.util';

const MASTER = 'clave-de-prueba-con-mas-de-32-caracteres-123';
const NUEVA = 'otra-clave-de-prueba-con-mas-de-32-caracteres';

function keyring(env: Record<string, string | undefined>) {
  return loadSecretKeyring((name) => env[name]);
}

/** Cifrado con el esquema histórico v1 (sha256 plano), solo para el test. */
function legacyEncrypt(plaintext: string, material: string): string {
  const key = crypto.createHash('sha256').update(material).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${data.toString('base64')}`;
}

describe('crypto.util', () => {
  it('cifra y descifra con formato v2 versionado', () => {
    const kr = keyring({ ARCA_MASTER_KEY: MASTER });
    const payload = encryptSecret('mi secreto', kr);

    expect(payload.startsWith('v2.k1.')).toBe(true);
    expect(isEncryptedSecret(payload)).toBe(true);
    expect(decryptSecret(payload, kr)).toBe('mi secreto');
  });

  it('usa un IV distinto en cada cifrado', () => {
    const kr = keyring({ ARCA_MASTER_KEY: MASTER });
    expect(encryptSecret('igual', kr)).not.toBe(encryptSecret('igual', kr));
  });

  it('detecta payload manipulado', () => {
    const kr = keyring({ ARCA_MASTER_KEY: MASTER });
    const payload = encryptSecret('integridad', kr);
    const parts = payload.split('.');
    const raw = Buffer.from(parts[4], 'base64');
    raw[0] ^= 0xff;
    parts[4] = raw.toString('base64');

    expect(() => decryptSecret(parts.join('.'), kr)).toThrow();
  });

  it('sigue descifrando payloads v1 históricos', () => {
    const kr = keyring({ ARCA_MASTER_KEY: MASTER });
    expect(decryptSecret(legacyEncrypt('viejo', MASTER), kr)).toBe('viejo');
  });

  it('rota claves sin perder los datos viejos', () => {
    const viejo = keyring({ ARCA_MASTER_KEY: MASTER });
    const payloadViejo = encryptSecret('dato viejo', viejo);

    const rotado = keyring({
      ARCA_MASTER_KEY: NUEVA,
      ARCA_MASTER_KEY_ID: 'k2',
      ARCA_MASTER_KEYS: JSON.stringify({ k1: MASTER }),
    });

    expect(decryptSecret(payloadViejo, rotado)).toBe('dato viejo');
    const payloadNuevo = encryptSecret('dato nuevo', rotado);
    expect(payloadNuevo.startsWith('v2.k2.')).toBe(true);
    expect(decryptSecret(payloadNuevo, rotado)).toBe('dato nuevo');
  });

  it('falla con un mensaje claro si falta la clave del payload', () => {
    const conK2 = keyring({ ARCA_MASTER_KEY: MASTER, ARCA_MASTER_KEY_ID: 'k2' });
    const payload = encryptSecret('secreto', conK2);
    const soloK1 = keyring({ ARCA_MASTER_KEY: MASTER });

    expect(() => decryptSecret(payload, soloK1)).toThrow(/No se encontró la clave "k2"/);
  });

  it('lee datos históricos en claro sin romper', () => {
    const kr = keyring({ ARCA_MASTER_KEY: MASTER });
    expect(readSecret('-----BEGIN CERTIFICATE-----', kr)).toBe(
      '-----BEGIN CERTIFICATE-----',
    );
    expect(readSecret(encryptSecret('x', kr), kr)).toBe('x');
  });

  it('valida la configuración del keyring', () => {
    expect(() => keyring({})).toThrow(/Falta ARCA_MASTER_KEY/);
    expect(() =>
      keyring({ ARCA_MASTER_KEY: MASTER, ARCA_MASTER_KEYS: 'no-json' }),
    ).toThrow(/JSON válido/);
    expect(() =>
      keyring({ ARCA_MASTER_KEY: MASTER, ARCA_MASTER_KEY_ID: 'id con espacios' }),
    ).toThrow(/ARCA_MASTER_KEY_ID inválido/);
  });
});
