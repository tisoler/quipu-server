import * as forge from 'node-forge';

export type MotivoCredencialInvalida =
  | 'certificado_invalido'
  | 'clave_invalida'
  | 'no_coinciden';

export class CredencialesArcaInvalidasError extends Error {
  constructor(
    public readonly motivo: MotivoCredencialInvalida,
    message: string,
  ) {
    super(message);
    this.name = 'CredencialesArcaInvalidasError';
  }
}

export interface CredencialesArcaParseadas {
  certificadoPem: string;
  clavePrivadaPem: string;
  /** Fecha de vencimiento en formato YYYY-MM-DD. */
  vencimiento: string | null;
  /** Tamaño del módulo RSA en bits. */
  bits: number;
  advertencias: string[];
}

/**
 * Parsea certificado y clave, y verifica que **se correspondan entre sí**.
 *
 * Sin esta comprobación se podía guardar un par desparejado: la carga pasaba y
 * el error recién aparecía al firmar contra ARCA, con un mensaje opaco.
 */
export function parsearCredencialesArca(
  certificadoPem: string,
  clavePrivadaPem: string,
): CredencialesArcaParseadas {
  let cert: forge.pki.Certificate;
  try {
    cert = forge.pki.certificateFromPem(certificadoPem);
  } catch {
    throw new CredencialesArcaInvalidasError(
      'certificado_invalido',
      'El certificado no es un PEM X.509 válido.',
    );
  }

  let privateKey: forge.pki.rsa.PrivateKey;
  try {
    privateKey = forge.pki.privateKeyFromPem(clavePrivadaPem) as forge.pki.rsa.PrivateKey;
  } catch {
    throw new CredencialesArcaInvalidasError(
      'clave_invalida',
      'La clave privada no es un PEM RSA válido.',
    );
  }

  const publicKey = cert.publicKey as forge.pki.rsa.PublicKey;
  if (
    !publicKey?.n ||
    !privateKey?.n ||
    publicKey.n.compareTo(privateKey.n) !== 0
  ) {
    throw new CredencialesArcaInvalidasError(
      'no_coinciden',
      'La clave privada no corresponde al certificado. Verificá que subiste el par correcto.',
    );
  }

  const bits = privateKey.n.bitLength();
  const advertencias: string[] = [];
  if (bits < 2048) {
    advertencias.push(
      `La clave RSA es de ${bits} bits. ARCA y las buenas prácticas exigen al menos 2048.`,
    );
  }

  const vencimiento = cert.validity?.notAfter
    ? new Date(cert.validity.notAfter).toISOString().slice(0, 10)
    : null;

  if (vencimiento && estaVencida(vencimiento)) {
    advertencias.push(
      `El certificado ya está vencido (${vencimiento}). ARCA va a rechazar las operaciones.`,
    );
  }

  return {
    certificadoPem,
    clavePrivadaPem,
    vencimiento,
    bits,
    advertencias,
  };
}

const DIA_MS = 86_400_000;

/**
 * Días de calendario hasta el vencimiento (negativo si ya venció).
 *
 * Se comparan fechas UTC, no milisegundos: el certificado vale hasta el final
 * del día indicado, así que el mismo día del vencimiento da `0` (no vencido) y
 * el día siguiente da `-1`.
 */
export function diasHastaVencimiento(
  vencimiento: string | null | undefined,
  ahora: Date = new Date(),
): number | null {
  if (!vencimiento) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(vencimiento);
  if (!match) return null;
  const [, y, m, d] = match;
  const finDia = Date.UTC(Number(y), Number(m) - 1, Number(d));
  const hoyDia = Date.UTC(
    ahora.getUTCFullYear(),
    ahora.getUTCMonth(),
    ahora.getUTCDate(),
  );
  return Math.round((finDia - hoyDia) / DIA_MS);
}

export type EstadoCredencial = 'vigente' | 'por_vencer' | 'vencido' | 'sin_fecha';

export function estadoCredencial(
  vencimiento: string | null | undefined,
  ahora: Date = new Date(),
): EstadoCredencial {
  const dias = diasHastaVencimiento(vencimiento, ahora);
  if (dias === null) return 'sin_fecha';
  if (dias < 0) return 'vencido';
  if (dias <= 30) return 'por_vencer';
  return 'vigente';
}

export function estaVencida(
  vencimiento: string | null | undefined,
  ahora: Date = new Date(),
): boolean {
  return estadoCredencial(vencimiento, ahora) === 'vencido';
}

/**
 * Extrae texto útil de errores de SOAP, axios o `Error` para diagnóstico.
 * No incluye secretos: solo mensajes/fault strings.
 */
export function extraerTextoError(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error;

  const e = error as any;
  const partes: string[] = [];
  if (e.message) partes.push(String(e.message));
  if (e.Fault?.faultstring) partes.push(String(e.Fault.faultstring));
  if (e.root?.Envelope?.Body?.Fault?.faultstring) {
    partes.push(String(e.root.Envelope.Body.Fault.faultstring));
  }
  if (e.detail) partes.push(String(e.detail));
  try {
    partes.push(JSON.stringify(error).slice(0, 4000));
  } catch {
    // error circular: ignoramos
  }
  return partes.filter(Boolean).join(' | ');
}

/**
 * Detecta rechazos de ARCA por certificado vencido, revocado o inválido.
 *
 * Es conservador: exige que el texto mencione el certificado **y** el
 * problema. Errores de red o de autorización no se confunden con esto.
 */
export function esErrorCertificadoArca(error: unknown): boolean {
  const texto = extraerTextoError(error);
  if (!texto) return false;
  if (/alreadyauthenticated|ya posee un ta/i.test(texto)) return false;

  const mencionaCertificado = /certificad|cms|\bcert\b/i.test(texto);
  const mencionaProblema =
    /expirad|vencid|revocad|revoked|expired|no es v[aá]lid|inv[aá]lid|not valid|invalid/i.test(
      texto,
    );
  return mencionaCertificado && mencionaProblema;
}
