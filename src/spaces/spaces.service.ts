import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

const PREFIJO_FACTURAS = 'quipu/facturas/';

/**
 * Subida de PDFs de facturas a DigitalOcean Spaces para compartirlos
 * por WhatsApp. La key es determinística por comprobante, así que
 * republicar sobrescribe el mismo objeto (idempotente, sin migración).
 */
@Injectable()
export class SpacesService {
  private readonly logger = new Logger(SpacesService.name);
  private readonly client: S3Client | null;
  private readonly bucket: string;
  private readonly publicBaseUrl: string;

  constructor(config: ConfigService) {
    const leer = (nombre: string): string => (config.get<string>(nombre) || '').trim();
    const endpoint = leer('DO_SPACES_ENDPOINT');
    const region = leer('DO_SPACES_REGION') || 'nyc3';
    const key = leer('DO_SPACES_KEY');
    const secret = leer('DO_SPACES_SECRET');
    this.bucket = leer('DO_SPACES_BUCKET');

    if (endpoint && key && secret && this.bucket) {
      this.client = new S3Client({
        endpoint,
        region,
        forcePathStyle: false,
        credentials: {
          accessKeyId: key,
          secretAccessKey: secret,
        },
      });
    } else {
      this.client = null;
    }

    // Docker Compose pasa las variables opcionales como "" y ?? no hace
    // fallback para strings vacíos: normalizamos y recién ahí aplicamos default.
    const publicUrl = leer('DO_SPACES_PUBLIC_URL');
    this.publicBaseUrl = (
      publicUrl || `https://${this.bucket}.${region}.digitaloceanspaces.com`
    ).replace(/\/+$/, '');
  }

  /** Sube el PDF de una factura con ACL público y devuelve la URL pública. */
  async subirFacturaPdf(idEmpresa: number, nombreArchivo: string, buffer: Buffer): Promise<string> {
    if (!this.client) {
      throw new BadRequestException(
        'Almacenamiento de PDFs no configurado (faltan variables DO_SPACES_*)',
      );
    }
    const key = `${PREFIJO_FACTURAS}${idEmpresa}/${nombreArchivo}`;
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: buffer,
          ContentType: 'application/pdf',
          ACL: 'public-read',
        }),
      );
    } catch (err: any) {
      const code = err?.Code || err?.code || err?.name || 'error desconocido';
      this.logger.error(`No se pudo publicar el PDF en Spaces (${key}): ${code}`, err?.stack);
      throw new BadRequestException(
        `No se pudo publicar el PDF para compartir (${code})`,
      );
    }
    this.logger.log(`PDF publicado: ${key}`);
    return `${this.publicBaseUrl}/${key}`;
  }
}
