import * as forge from 'node-forge';
import {
  CredencialesArcaInvalidasError,
  diasHastaVencimiento,
  esErrorCertificadoArca,
  estadoCredencial,
  extraerTextoError,
  parsearCredencialesArca,
} from './arca-cert.util';

function crearPar(notAfter = new Date(Date.now() + 365 * 86_400_000)) {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = notAfter;
  const attrs = [{ name: 'commonName', value: 'prueba.local' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());

  return {
    certPem: forge.pki.certificateToPem(cert),
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
    otroKeyPem: forge.pki.privateKeyToPem(forge.pki.rsa.generateKeyPair(1024).privateKey),
  };
}

describe('arca-cert.util', () => {
  jest.setTimeout(20_000);

  it('acepta un par certificado/clave que coincide', () => {
    const { certPem, keyPem } = crearPar();
    const parsed = parsearCredencialesArca(certPem, keyPem);

    expect(parsed.bits).toBe(1024);
    expect(parsed.vencimiento).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(parsed.advertencias.join(' ')).toMatch(/al menos 2048/);
  });

  it('rechaza una clave que no corresponde al certificado', () => {
    const { certPem, otroKeyPem } = crearPar();

    expect(() => parsearCredencialesArca(certPem, otroKeyPem)).toThrow(
      CredencialesArcaInvalidasError,
    );
    try {
      parsearCredencialesArca(certPem, otroKeyPem);
    } catch (e) {
      expect((e as CredencialesArcaInvalidasError).motivo).toBe('no_coinciden');
    }
  });

  it('rechaza un certificado inválido', () => {
    const { keyPem } = crearPar();
    expect(() => parsearCredencialesArca('no-es-un-cert', keyPem)).toThrow(
      /PEM X.509/,
    );
  });

  it('advierte si el certificado ya venció', () => {
    const { certPem, keyPem } = crearPar(new Date(Date.now() - 86_400_000));
    const parsed = parsearCredencialesArca(certPem, keyPem);
    expect(parsed.advertencias.join(' ')).toMatch(/ya está vencido/);
  });

  describe('vencimiento', () => {
    const ahora = new Date('2026-11-30T12:00:00Z');

    it('calcula los días restantes', () => {
      expect(diasHastaVencimiento('2026-12-03', ahora)).toBe(3);
      expect(diasHastaVencimiento('2026-11-29', ahora)).toBe(-1);
      expect(diasHastaVencimiento(null, ahora)).toBeNull();
      expect(diasHastaVencimiento('fecha-rara', ahora)).toBeNull();
    });

    it('clasifica el estado', () => {
      expect(estadoCredencial('2026-12-03', ahora)).toBe('por_vencer');
      expect(estadoCredencial('2027-06-01', ahora)).toBe('vigente');
      expect(estadoCredencial('2026-11-29', ahora)).toBe('vencido');
      expect(estadoCredencial(null, ahora)).toBe('sin_fecha');
    });
  });

  describe('errores de ARCA', () => {
    it('reconoce certificado vencido en el mensaje', () => {
      expect(esErrorCertificadoArca(new Error('El certificado ha expirado'))).toBe(true);
      expect(esErrorCertificadoArca(new Error('Certificado vencido'))).toBe(true);
    });

    it('reconoce el faultstring anidado del SOAP', () => {
      const error = {
        root: {
          Envelope: {
            Body: { Fault: { faultstring: 'El certificado no es válido' } },
          },
        },
      };
      expect(esErrorCertificadoArca(error)).toBe(true);
    });

    it('reconoce certificado revocado', () => {
      expect(esErrorCertificadoArca('Certificado revocado por la autoridad')).toBe(true);
    });

    it('NO confunde errores de red con certificado vencido', () => {
      expect(esErrorCertificadoArca(new Error('connect ECONNREFUSED 1.2.3.4:443'))).toBe(false);
      expect(esErrorCertificadoArca(new Error('timeout of 60000ms exceeded'))).toBe(false);
    });

    it('NO confunde el ticket ya emitido con un certificado vencido', () => {
      expect(
        esErrorCertificadoArca(
          new Error('coe.notAuthorized: El CEE ya posee un TA valido para el acceso'),
        ),
      ).toBe(false);
    });

    it('NO confunde falta de autorización del servicio con vencimiento', () => {
      expect(
        esErrorCertificadoArca(new Error('Certificado no autorizado para el servicio')),
      ).toBe(false);
    });

    it('extrae texto de distintas formas de error', () => {
      expect(extraerTextoError(new Error('boom'))).toContain('boom');
      expect(
        extraerTextoError({ Fault: { faultstring: 'fault de prueba' } }),
      ).toContain('fault de prueba');
    });
  });
});
