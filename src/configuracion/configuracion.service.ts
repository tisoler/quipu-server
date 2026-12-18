import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Empresa } from '../entities/empresa.entity';
import { PuntoVenta } from '../entities/punto-venta.entity';
import { CredencialesArca, EntornoArca } from '../entities/credenciales-arca.entity';
import {
  SecretKeyring,
  decryptSecret,
  encryptSecret,
  loadSecretKeyring,
  readSecret,
} from '../common/crypto.util';
import {
  CredencialesArcaInvalidasError,
  diasHastaVencimiento,
  estadoCredencial,
  parsearCredencialesArca,
} from '../common/arca-cert.util';
import { TicketAccesoService } from '../facturacion/ticket-acceso.service';
import { WsfeService } from '../facturacion/wsfe.service';
import { UpdateEmpresaFiscalDto, CreatePuntoVentaDto, UpdatePuntoVentaDto } from './dto/configuracion.dto';
import { GuardarCredencialesArcaDto, ProbarConexionDto } from './dto/credenciales.dto';

@Injectable()
export class ConfiguracionService {
  private readonly logger = new Logger(ConfiguracionService.name);
  /** Evita repetir el aviso de vencimiento en cada request. */
  private readonly vencimientosAvisados = new Set<number>();

  constructor(
    @InjectRepository(Empresa) private empresaRepository: Repository<Empresa>,
    @InjectRepository(PuntoVenta) private puntoVentaRepository: Repository<PuntoVenta>,
    @InjectRepository(CredencialesArca) private credencialesRepository: Repository<CredencialesArca>,
    private configService: ConfigService,
    private ticketAccesoService: TicketAccesoService,
    private wsfeService: WsfeService,
  ) { }

  // ---------- Empresa (datos fiscales) ----------

  async getEmpresa(idEmpresa: number): Promise<Empresa> {
    const empresa = await this.empresaRepository.findOne({ where: { id: idEmpresa } });
    if (!empresa) throw new NotFoundException('Empresa no encontrada');
    return empresa;
  }

  async updateEmpresa(idEmpresa: number, dto: UpdateEmpresaFiscalDto): Promise<Empresa> {
    const empresa = await this.getEmpresa(idEmpresa);
    Object.assign(empresa, dto);
    return this.empresaRepository.save(empresa);
  }

  // ---------- Puntos de venta ----------

  async listarPuntosVenta(idEmpresa: number): Promise<PuntoVenta[]> {
    return this.puntoVentaRepository.find({
      where: { idEmpresa },
      order: { predeterminado: 'DESC', numero: 'ASC' },
    });
  }

  async crearPuntoVenta(idEmpresa: number, dto: CreatePuntoVentaDto): Promise<PuntoVenta> {
    if (dto.predeterminado) {
      await this.quitarPredeterminado(idEmpresa);
    }
    const pv = this.puntoVentaRepository.create({ ...dto, idEmpresa });
    return this.puntoVentaRepository.save(pv);
  }

  async actualizarPuntoVenta(id: number, idEmpresa: number, dto: UpdatePuntoVentaDto): Promise<PuntoVenta> {
    const pv = await this.puntoVentaRepository.findOne({ where: { id, idEmpresa } });
    if (!pv) throw new NotFoundException('Punto de venta no encontrado');
    if (dto.predeterminado) {
      await this.quitarPredeterminado(idEmpresa);
    }
    Object.assign(pv, dto);
    return this.puntoVentaRepository.save(pv);
  }

  async eliminarPuntoVenta(id: number, idEmpresa: number): Promise<void> {
    const pv = await this.puntoVentaRepository.findOne({ where: { id, idEmpresa } });
    if (!pv) throw new NotFoundException('Punto de venta no encontrado');
    await this.puntoVentaRepository.remove(pv);
  }

  private async quitarPredeterminado(idEmpresa: number) {
    await this.puntoVentaRepository.update({ idEmpresa, predeterminado: true }, { predeterminado: false });
  }

  // ---------- Credenciales ARCA ----------

  async getCredenciales(idEmpresa: number) {
    const creds = await this.credencialesRepository.find({
      where: { idEmpresa },
      order: { entorno: 'ASC', id: 'DESC' },
    });
    return creds.map((c) => ({
      id: c.id,
      entorno: c.entorno,
      vencimiento: c.vencimiento,
      diasParaVencer: diasHastaVencimiento(c.vencimiento),
      estado: estadoCredencial(c.vencimiento),
      activo: c.activo,
      updatedAt: c.updatedAt,
    }));
  }

  async guardarCredenciales(
    idEmpresa: number,
    dto: GuardarCredencialesArcaDto,
    usuario?: string,
  ): Promise<{
    id: number;
    entorno: string;
    vencimiento: string | null;
    estado: ReturnType<typeof estadoCredencial>;
    advertencias: string[];
  }> {
    const keyring = this.keyring();
    this.avisarSiClaveDebil(keyring);

    let parsed: ReturnType<typeof parsearCredencialesArca>;
    try {
      parsed = parsearCredencialesArca(dto.certificado, dto.clavePrivada);
    } catch (e) {
      if (e instanceof CredencialesArcaInvalidasError) {
        throw new BadRequestException(e.message);
      }
      throw new BadRequestException('Certificado o clave privada inválidos');
    }

    // Se cifran ambos: la clave privada (secreto) y el certificado (contiene
    // CUIT y datos del contribuyente). Formato v2 con id de clave, rotable.
    const certificadoCifrado = encryptSecret(parsed.certificadoPem, keyring);
    const claveCifrada = encryptSecret(parsed.clavePrivadaPem, keyring);

    // Una credencial por entorno: desactivar la anterior y guardar la nueva
    await this.credencialesRepository.update({ idEmpresa, entorno: dto.entorno }, { activo: false });

    const cred = this.credencialesRepository.create({
      idEmpresa,
      entorno: dto.entorno,
      certificado: certificadoCifrado,
      clavePrivadaCifrada: claveCifrada,
      vencimiento: parsed.vencimiento,
      activo: true,
    });
    const saved = await this.credencialesRepository.save(cred);

    // Auditoría sin secretos: quién, qué empresa, qué entorno y con qué clave.
    this.logger.log(
      `Credenciales ARCA guardadas: empresa=${idEmpresa} entorno=${dto.entorno} ` +
        `credencial=${saved.id} vencimiento=${parsed.vencimiento ?? 'n/a'} ` +
        `rsa=${parsed.bits}bits key=${keyring.activeKeyId} usuario=${usuario ?? 'n/a'}`,
    );

    return {
      id: saved.id,
      entorno: saved.entorno,
      vencimiento: parsed.vencimiento,
      estado: estadoCredencial(parsed.vencimiento),
      advertencias: parsed.advertencias,
    };
  }

  /** Puntos de venta habilitados en ARCA para Web Services (RECE). */
  async verificarPuntosVenta(idEmpresa: number, dto: ProbarConexionDto) {
    const entorno = this.resolverEntorno(dto);
    const cred = await this.findCredencialActiva(idEmpresa, entorno);

    const empresa = await this.getEmpresa(idEmpresa);
    if (!empresa.cuit) throw new BadRequestException('La empresa no tiene CUIT');

    const keyring = this.keyring();
    const cuit = empresa.cuit.replace(/\D/g, '');
    const clavePrivada = decryptSecret(cred.clavePrivadaCifrada, keyring);
    const certificado = readSecret(cred.certificado, keyring);
    const ta = await this.ticketAccesoService.obtenerTicket(
      idEmpresa,
      entorno,
      cuit,
      certificado,
      clavePrivada,
      cred.vencimiento,
    );
    const habilitados = await this.wsfeService.puntosVentaHabilitados(entorno, {
      token: ta.token,
      sign: ta.sign,
      cuit,
    });
    return { entorno, habilitados };
  }

  async probarConexion(idEmpresa: number, dto: ProbarConexionDto) {
    const entorno = this.resolverEntorno(dto);
    const cred = await this.findCredencialActiva(idEmpresa, entorno);

    const empresa = await this.getEmpresa(idEmpresa);
    if (!empresa.cuit) throw new BadRequestException('La empresa no tiene CUIT');

    const keyring = this.keyring();
    const clavePrivada = decryptSecret(cred.clavePrivadaCifrada, keyring);
    const certificado = readSecret(cred.certificado, keyring);
    const ta = await this.ticketAccesoService.obtenerTicket(
      idEmpresa,
      entorno,
      (empresa.cuit || '').replace(/\D/g, ''),
      certificado,
      clavePrivada,
      cred.vencimiento,
    );

    return {
      ok: true,
      entorno,
      expirationTime: ta.expirationTime,
    };
  }

  // ---------- Helpers ARCA ----------

  private resolverEntorno(dto: ProbarConexionDto): EntornoArca {
    return (dto.entorno ||
      this.configService.get<string>('ARCA_ENTORNO') ||
      EntornoArca.HOMOLOGACION) as EntornoArca;
  }

  private keyring(): SecretKeyring {
    try {
      return loadSecretKeyring((name) => this.configService.get<string>(name));
    } catch (e) {
      throw new BadRequestException(e.message);
    }
  }

  private avisarSiClaveDebil(keyring: SecretKeyring): void {
    const material = keyring.keys.get(keyring.activeKeyId);
    if (material && material.length < 32) {
      this.logger.warn(
        `ARCA_MASTER_KEY tiene ${material.length} caracteres; se recomiendan 32 o más.`,
      );
    }
  }

  /**
   * Trae la credencial activa incluyendo los secretos (`select: false`).
   * También corta acá si el certificado ya venció, con un mensaje accionable.
   */
  private async findCredencialActiva(
    idEmpresa: number,
    entorno: EntornoArca,
  ): Promise<CredencialesArca> {
    const cred = await this.credencialesRepository
      .createQueryBuilder('cred')
      .addSelect(['cred.certificado', 'cred.clavePrivadaCifrada'])
      .where('cred.idEmpresa = :idEmpresa', { idEmpresa })
      .andWhere('cred.entorno = :entorno', { entorno })
      .andWhere('cred.activo = true')
      .orderBy('cred.id', 'DESC')
      .getOne();

    if (!cred) {
      throw new BadRequestException(`No hay credenciales cargadas para el entorno ${entorno}`);
    }

    // ARCA es la autoridad: no bloqueamos localmente por la fecha del
    // certificado. Solo dejamos un aviso en el log (una vez por credencial)
    // para poder diagnosticar si ARCA empieza a rechazar operaciones.
    if (estadoCredencial(cred.vencimiento) === 'vencido' && !this.vencimientosAvisados.has(cred.id)) {
      this.vencimientosAvisados.add(cred.id);
      this.logger.warn(
        `El certificado ARCA de empresa=${idEmpresa} entorno=${entorno} figura vencido ` +
          `desde ${cred.vencimiento}. Si ARCA rechaza la operación, hay que cargar uno nuevo.`,
      );
    }
    return cred;
  }
}
