-- 015: el certificado de ARCA pasa a guardarse cifrado.
--
-- No cambia tipos ni agrega columnas: la aplicación ahora escribe ambos
-- secretos con AES-256-GCM (formato v2.<keyId>.<iv>.<tag>.<ct>) y sigue
-- leyendo las filas históricas en claro / v1. Esta migración solo documenta
-- el nuevo contenido de las columnas.

COMMENT ON COLUMN credenciales_arca.certificado IS
  'Certificado X.509 PEM cifrado (v2.<keyId>.<iv>.<tag>.<ct>) o PEM en claro (legacy)';

COMMENT ON COLUMN credenciales_arca.clave_privada_cifrada IS
  'Clave privada RSA PEM cifrada (v2.<keyId>.<iv>.<tag>.<ct>)';
