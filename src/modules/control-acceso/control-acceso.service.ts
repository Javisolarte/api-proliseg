import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import axios from 'axios';
import { SupabaseService } from '../supabase/supabase.service';
import { CreateDispositivoDto, CreatePersonaAccesoDto } from './dto/control-acceso.dto';
import { randomBytes, createHash } from 'crypto';
import * as dgram from 'dgram';
import { DevicePollerService } from './device-poller.service';
import { spawn } from 'child_process';
import { DahuaService } from './dahua.service';
import { DahuaSipService } from './dahua-sip.service';
import { normalizarFechaColombiaUTC, formatearHoraLocalHardwareColombia } from './timezone.helper';

@Injectable()
export class ControlAccesoService implements OnModuleInit {
  private readonly logger = new Logger(ControlAccesoService.name);

  private readonly proxyUrl = 'https://servidor.proliseg.com/dispositivos';
  private readonly apiKey = 'proliseg-acceso-2026';
  private digestChallengeCache = new Map<string, { realm: string; nonce: string; qop?: string; opaque?: string; ncCounter?: number }>();
  private deviceCodecCache = new Map<string, string>();
  private faceUploadFormatCache = new Map<string, string>();
  private userCreateFormatCache = new Map<string, any>();
  private lastChimeSilenceTime = new Map<string, number>();
  private pendingAnswerPromises = new Map<string, Promise<boolean>>();
  private activeTwoWaySessions = new Map<string, { sessionId: string; isOpen: boolean; openedAt: number }>();
  private vpsMtxUnavailableUntil = 0;
  private readonly audioTalkChannelId = 1;
  private readonly webrtcStreamCache = new Map<string, { result: any; expiresAt: number }>();
  private readonly calibratedDevices = new Set<string>();
  private permisosCountCache: { counts: Record<string, number>; expiresAt: number } | null = null;

  constructor(
    private readonly supabase: SupabaseService,
    private readonly devicePoller: DevicePollerService,
    private readonly dahuaService: DahuaService,
    private readonly dahuaSipService: DahuaSipService,
  ) { }

  async onModuleInit() {
    this.devicePoller.setControlPuertaFn((ip, doorId, command, options) =>
      this.controlPuerta(ip, doorId, command, options),
    );

    // Callback para limpiar visitantes temporales del hardware después de ingreso exitoso
    this.devicePoller.setEliminarVisitaHwFn((visita) =>
      this.eliminarVisitaDeHardware(visita),
    );

    this.logger.log('🚀 [MediaMTX] Iniciando sincronización de cámaras en 5 segundos...');
    // Ejecutar en segundo plano para no bloquear el arranque
    setTimeout(() => {
      this.syncMediaMtxPaths().catch(err => this.logger.error(err));
    }, 5000);
  }

  async cleanWebrtcIceServers() {
    const domain = 'servidor.proliseg.com';
    const apiAuth = { username: 'admin', password: 'proliseg1025' };

    const cleanTargetMtx = async (apiPrefix: string, label: string, isVps = false) => {
      if (isVps && Date.now() < this.vpsMtxUnavailableUntil) return;
      try {
        const response = await axios.get(`https://${domain}/${apiPrefix}/v3/config/global/get`, {
          auth: apiAuth,
          timeout: 2500,
        });

        const iceServers1 = response.data?.webrtcICEServers;
        const iceServers2 = response.data?.webrtcICEServers2;
        const needsCleaning =
          (Array.isArray(iceServers1) && iceServers1.length > 1) ||
          (Array.isArray(iceServers2) && iceServers2.length > 2);

        if (needsCleaning) {
          this.logger.warn(`🧹 [MediaMTX-${label} Watchdog] Detectada saturación en servidores ICE. Auto-purgando...`);
          await axios.patch(
            `https://${domain}/${apiPrefix}/v3/config/global/patch`,
            {
              webrtcICEServers: ['stun:stun.l.google.com:19302'],
              webrtcICEServers2: [
                {
                  url: 'stun:stun.l.google.com:19302',
                  username: '',
                  password: '',
                  clientOnly: false,
                },
              ],
            },
            { auth: apiAuth, timeout: 2500 },
          );
          this.logger.log(`✅ [MediaMTX-${label} Watchdog] Servidores ICE purgados y estabilizados.`);
        } else {
          this.logger.debug(`🛡️ [MediaMTX-${label} Watchdog] Servidores ICE verificados: limpios y óptimos.`);
        }
      } catch (error: any) {
        if (isVps) {
          this.vpsMtxUnavailableUntil = Date.now() + 10 * 60_000;
          this.logger.debug(`[MediaMTX-VPS Watchdog] Instancia VPS apagada/no activa (${error.message}), omitiendo por 10m.`);
        } else {
          this.logger.warn(`⚠️ [MediaMTX-${label} Watchdog] Error en verificación de ICE: ${error.message}`);
        }
      }
    };

    await Promise.allSettled([
      cleanTargetMtx('webrtc-edge-api', 'EDGE', false),
      cleanTargetMtx('webrtc-api', 'VPS', true),
    ]);
  }

  // Guardián automático cada 10 minutos para evitar saturación para siempre
  @Cron('*/10 * * * *')
  async handleCleanIceServersCron() {
    await this.cleanWebrtcIceServers();
  }

  async syncMediaMtxPaths() {
    try {
      // Limpiar automáticamente duplicados en servidores ICE de MediaMTX
      await this.cleanWebrtcIceServers();

      const { data: devices, error } = await this.supabase
        .getClient()
        .from('dispositivos_iot')
        .select('id')
        .in('estado', ['operativo', 'mantenimiento']);

      if (error) throw error;

      if (devices && devices.length > 0) {
        this.logger.log(`🔄 [MediaMTX] Sincronizando ${devices.length} dispositivos de video...`);
        for (const dev of devices) {
          try {
            await this.startVideoStream(dev.id);
          } catch (e) {
            this.logger.warn(`⚠️ [MediaMTX] Error al sincronizar cámara ${dev.id}: ${e.message}`);
          }
        }
        this.logger.log('✅ [MediaMTX] Sincronización de cámaras completada con éxito.');
      }
    } catch (error) {
      this.logger.error(`❌ [MediaMTX] Error crítico en sincronización inicial: ${error.message}`);
    }
  }

  /**
   * DATABASE METHODS (SUPABASE)
   */

  async findAllDispositivos() {
    const { data, error } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .select('*, puesto:puestos_trabajo(nombre)');
    if (error) throw error;

    const ids = (data || []).map((device: any) => device.id);
    if (!ids.length) return data || [];

    // Usar caché de conteos por 30s o una sola consulta agrupada para evitar 32 queries N+1
    let counts: Record<string, number> = {};
    if (this.permisosCountCache && this.permisosCountCache.expiresAt > Date.now()) {
      counts = this.permisosCountCache.counts;
    } else {
      try {
        const { data: permRows } = await this.supabase
          .getClient()
          .from('acceso_permisos_dispositivos')
          .select('dispositivo_id')
          .eq('activo', true)
          .limit(10000);
        for (const r of permRows || []) {
          if (r.dispositivo_id) {
            counts[r.dispositivo_id] = (counts[r.dispositivo_id] || 0) + 1;
          }
        }
        this.permisosCountCache = { counts, expiresAt: Date.now() + 30_000 };
      } catch {
        counts = {};
      }
    }

    return (data || []).map((device: any) => ({
      ...device,
      total_personas: counts[device.id] || 0,
    }));
  }

  async createDispositivo(dto: any) {
    const { mikrotik_ip, mikrotik_usuario, mikrotik_password, mikrotik_puerto, ...insertData } = dto;

    let finalIp = insertData.ip_direccion;
    let finalPort = insertData.puerto_servicio || 80;
    const originalHttpPort = insertData.puerto_servicio || insertData.configuracion_tecnica?.puerto || 80;
    const originalRtspPort = insertData.configuracion_tecnica?.puerto_rtsp || insertData.puerto_rtsp || 554;

    // Usar puertos_mapeados del frontend si existen, sino usar un objeto vacío
    let mappedPortsInfo = insertData.configuracion_tecnica?.puertos_mapeados || {};

    // IP local de la cámara para la regla NAT en MikroTik (ej. 192.168.1.150)
    const local_ip = insertData.ip_local || insertData.ip_direccion;

    if (mikrotik_ip && local_ip) {
      // Se escaneó vía MikroTik, mapear el reenvío de puertos NAT
      try {
        const lastOctet = local_ip.split('.').pop();
        const baseOffset = Number(lastOctet || '80');
        const marca = String(insertData.configuracion_tecnica?.marca || insertData.marca || '').toLowerCase();
        const isDahua = marca.includes('dahua');

        const mappedHttpPort = 10000 + baseOffset;
        const mappedSdkPort = 20000 + baseOffset;
        const mappedRtspPort = 30000 + baseOffset;
        const mappedSipPort = 50000 + baseOffset;
        const mappedRtpPort = 40000 + baseOffset;

        this.logger.log(`🔧 [NAT MAPPING] Creando reglas NAT en MikroTik ${mikrotik_ip} hacia ${local_ip} (Marca: ${isDahua ? 'Dahua' : 'Hikvision'})...`);

        // Mapear HTTP (80)
        const finalActivePort = await this.addMikrotikNatRule(
          mikrotik_ip, local_ip, mappedHttpPort, mikrotik_usuario, mikrotik_password, mikrotik_puerto, '80'
        );

        if (isDahua) {
          // ─── DAHUA ESPECÍFICO ───
          // 1. SDK Dahua (37777 TCP)
          await this.addMikrotikNatRule(
            mikrotik_ip, local_ip, mappedSdkPort, mikrotik_usuario, mikrotik_password, mikrotik_puerto, '37777', 'tcp'
          );
          // 2. RTSP TCP (554)
          await this.addMikrotikNatRule(
            mikrotik_ip, local_ip, mappedRtspPort, mikrotik_usuario, mikrotik_password, mikrotik_puerto, '554', 'tcp'
          );
          // 3. RTSP UDP (554)
          await this.addMikrotikNatRule(
            mikrotik_ip, local_ip, mappedRtspPort, mikrotik_usuario, mikrotik_password, mikrotik_puerto, '554', 'udp'
          );
          // 4. SIP Intercom (5060 TCP & UDP)
          await this.addMikrotikNatRule(
            mikrotik_ip, local_ip, mappedSipPort, mikrotik_usuario, mikrotik_password, mikrotik_puerto, '5060', 'tcp'
          );
          await this.addMikrotikNatRule(
            mikrotik_ip, local_ip, mappedSipPort, mikrotik_usuario, mikrotik_password, mikrotik_puerto, '5060', 'udp'
          );
          // 5. RTP Audio (15000 UDP)
          await this.addMikrotikNatRule(
            mikrotik_ip, local_ip, mappedRtpPort, mikrotik_usuario, mikrotik_password, mikrotik_puerto, '15000', 'udp'
          );
        } else {
          // ─── HIKVISION / GENÉRICO (Intacto) ───
          // Mapear SDK Hikvision (8000)
          await this.addMikrotikNatRule(
            mikrotik_ip, local_ip, mappedSdkPort, mikrotik_usuario, mikrotik_password, mikrotik_puerto, '8000'
          );
          // Mapear RTSP (554) - TCP
          await this.addMikrotikNatRule(
            mikrotik_ip, local_ip, mappedRtspPort, mikrotik_usuario, mikrotik_password, mikrotik_puerto, '554', 'tcp'
          );
          // Mapear RTSP (554) - UDP
          await this.addMikrotikNatRule(
            mikrotik_ip, local_ip, mappedRtspPort, mikrotik_usuario, mikrotik_password, mikrotik_puerto, '554', 'udp'
          );
        }

        // Actualizar detalles del dispositivo con la IP VPN del MikroTik donde se creó el NAT y el puerto mapeado HTTP principal
        finalIp = mikrotik_ip;
        finalPort = finalActivePort;

        // Actualizar mappedPortsInfo si el NAT fue exitoso
        mappedPortsInfo = {
          mapped_http: mappedHttpPort,
          mapped_sdk: mappedSdkPort,
          mapped_rtsp: mappedRtspPort,
          mapped_sip: isDahua ? mappedSipPort : undefined,
          mapped_rtp: isDahua ? mappedRtpPort : undefined,
          original_http: originalHttpPort,
          original_rtsp: originalRtspPort,
          original_sdk: isDahua ? 37777 : 8000,
          original_sip: isDahua ? 5060 : undefined,
          original_rtp: isDahua ? 15000 : undefined,
          original_ip: local_ip
        };
      } catch (err) {
        this.logger.error(`❌ [NAT MAPPING ERROR] Falló la creación de regla NAT: ${err.message}`);
      }
    }

    const payload = {
      nombre_identificador: insertData.nombre_identificador || insertData.nombre || 'Nuevo Dispositivo',
      puesto_id: insertData.puesto_id || null,
      ip_direccion: finalIp,
      sn_serie: insertData.sn_serie || insertData.sn_serial || 'UNKNOWN',
      credencial_usuario: insertData.dispositivo_usuario || 'admin',
      credencial_password: insertData.dispositivo_password || '',
      estado: insertData.estado || 'operativo',
      apertura_desde_app: insertData.apertura_desde_app ?? false,
      configuracion_tecnica: {
        marca: insertData.configuracion_tecnica?.marca || insertData.marca || 'Hikvision',
        modelo: insertData.configuracion_tecnica?.modelo || insertData.modelo || '',
        puerto: finalPort,
        puerto_http_original: originalHttpPort,
        puerto_rtsp: originalRtspPort,
        tipo: insertData.tipo || 'control_acceso',
        esta_online: true,
        puertos_mapeados: {
          ...mappedPortsInfo,
          original_http: mappedPortsInfo.original_http || originalHttpPort,
          original_rtsp: mappedPortsInfo.original_rtsp || originalRtspPort,
        }
      }
    };

    const { data, error } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .upsert([payload], { onConflict: 'sn_serie' })
      .select();

    if (error) {
      this.logger.error(`❌ [CREATE DISPOSITIVO ERROR] Error de base de datos al registrar: ${error.message} - Code: ${error.code}`);
      throw error;
    }
    await this.devicePoller.refreshDeviceList().catch(err => 
      this.logger.warn(`⚠️ [CACHE WARN] No se pudo refrescar el poller de dispositivos: ${err.message}`)
    );
    return data[0];
  }

  async updateDispositivo(id: string, dto: any) {
    const { data: current } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .select('configuracion_tecnica, credencial_password, apertura_desde_app, apertura_latitud, apertura_longitud, apertura_radio, apertura_automatica, apertura_auto_vehiculo_only, apertura_velocidad_minima')
      .eq('id', id)
      .maybeSingle();

    const currentConfig = current?.configuracion_tecnica || {};
    const incomingConfig = dto.configuracion_tecnica || {};

    const payload = {
      nombre_identificador: dto.nombre_identificador || dto.nombre,
      puesto_id: dto.puesto_id || null,
      ip_direccion: dto.ip_direccion || dto.ip,
      sn_serie: dto.sn_serie || dto.sn_serial,
      credencial_usuario: dto.dispositivo_usuario || dto.credencial_usuario || 'admin',
      credencial_password: dto.dispositivo_password || dto.credencial_password || current?.credencial_password || '',
      estado: dto.estado || 'operativo',
      apertura_desde_app: dto.apertura_desde_app ?? current?.apertura_desde_app ?? false,
      apertura_latitud: dto.apertura_latitud !== undefined ? dto.apertura_latitud : (current as any)?.apertura_latitud,
      apertura_longitud: dto.apertura_longitud !== undefined ? dto.apertura_longitud : (current as any)?.apertura_longitud,
      apertura_radio: dto.apertura_radio !== undefined ? dto.apertura_radio : (current as any)?.apertura_radio,
      apertura_automatica: dto.apertura_automatica !== undefined ? dto.apertura_automatica : (current as any)?.apertura_automatica,
      apertura_auto_vehiculo_only: dto.apertura_auto_vehiculo_only !== undefined ? dto.apertura_auto_vehiculo_only : (current as any)?.apertura_auto_vehiculo_only,
      apertura_velocidad_minima: dto.apertura_velocidad_minima !== undefined ? dto.apertura_velocidad_minima : (current as any)?.apertura_velocidad_minima,
      configuracion_tecnica: {
        ...currentConfig,
        ...incomingConfig,
        marca: incomingConfig?.marca || dto.marca || currentConfig?.marca || 'Hikvision',
        modelo: incomingConfig?.modelo || dto.modelo || currentConfig?.modelo || '',
        puerto: incomingConfig?.puerto || dto.puerto_servicio || dto.puerto || currentConfig?.puerto || 80,
        puerto_http_original: incomingConfig?.puerto_http_original || currentConfig?.puerto_http_original || dto.puerto_servicio || dto.puerto || 80,
        puerto_rtsp: incomingConfig?.puerto_rtsp || currentConfig?.puerto_rtsp || 554,
        tipo: dto.tipo || incomingConfig?.tipo || currentConfig?.tipo || 'control_acceso',
        esta_online: dto.esta_online ?? incomingConfig?.esta_online ?? currentConfig?.esta_online ?? true,
        puertos_mapeados: {
          ...(currentConfig?.puertos_mapeados || {}),
          ...(incomingConfig?.puertos_mapeados || {}),
          original_http: incomingConfig?.puertos_mapeados?.original_http
            || currentConfig?.puertos_mapeados?.original_http
            || incomingConfig?.puerto_http_original
            || currentConfig?.puerto_http_original
            || dto.puerto_servicio
            || dto.puerto
            || 80,
          original_rtsp: incomingConfig?.puertos_mapeados?.original_rtsp
            || currentConfig?.puertos_mapeados?.original_rtsp
            || incomingConfig?.puerto_rtsp
            || currentConfig?.puerto_rtsp
            || 554,
        }
      }
    };

    const { data, error } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .update(payload)
      .eq('id', id)
      .select();
    if (error) throw error;
    await this.devicePoller.refreshDeviceList().catch(err => 
      this.logger.warn(`⚠️ [CACHE WARN] No se pudo refrescar el poller de dispositivos: ${err.message}`)
    );
    return data[0];
  }

  async deleteDispositivo(id: string) {
    const { data, error } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .delete()
      .eq('id', id)
      .select();
    if (error) throw error;
    await this.devicePoller.refreshDeviceList().catch(err => 
      this.logger.warn(`⚠️ [CACHE WARN] No se pudo refrescar el poller de dispositivos: ${err.message}`)
    );
    return data[0];
  }

  async getEventosHistorial(opts: { dispositivoId?: string; limit?: number; desde?: string }) {
    let query = this.supabase
      .getClient()
      .from('dispositivos_eventos_historico')
      .select(`
        *,
        dispositivo:dispositivos_iot(nombre_identificador, ip_direccion),
        persona:personas_gestion_acceso(id, nombre_completo, documento_identidad, codigo_tarjeta, face_id_ref)
      `)
      .neq('tipo_evento', 'evento')
      .order('timestamp', { ascending: false })
      .limit(opts.limit || 50);

    if (opts.dispositivoId) query = query.eq('dispositivo_id', opts.dispositivoId);
    if (opts.desde) query = query.gte('timestamp', opts.desde);

    let { data, error } = await query;
    if (error) {
      this.logger.warn(`⚠️ [HISTORIAL] Error en query con join persona: ${error.message}. Reintentando con consulta base desacoplada...`);
      let fbQuery = this.supabase
        .getClient()
        .from('dispositivos_eventos_historico')
        .select(`
          *,
          dispositivo:dispositivos_iot(nombre_identificador, ip_direccion)
        `)
        .neq('tipo_evento', 'evento')
        .order('timestamp', { ascending: false })
        .limit(opts.limit || 50);
      if (opts.dispositivoId) fbQuery = fbQuery.eq('dispositivo_id', opts.dispositivoId);
      if (opts.desde) fbQuery = fbQuery.gte('timestamp', opts.desde);
      const { data: fbData, error: fbErr } = await fbQuery;
      if (fbErr) throw fbErr;
      data = fbData;
    }

    const rows = data || [];
    const unlinkedRows = rows.filter(row => !row.persona && (row.documento_persona || row.detalles_raw?.cardNo || row.detalles_raw?.CardNo || row.detalles_raw?.cardNumber || row.codigo_tarjeta));
    if (unlinkedRows.length > 0) {
      const docs = Array.from(new Set(unlinkedRows.map(r => r.documento_persona).filter(Boolean)));
      const cards = Array.from(new Set(unlinkedRows.map(r => r.detalles_raw?.cardNo || r.detalles_raw?.CardNo || r.detalles_raw?.cardNumber || r.codigo_tarjeta).filter(Boolean)));
      
      const admin = this.supabase.getSupabaseAdminClient();
      let matches: any[] = [];
      const conditions: string[] = [];
      if (docs.length > 0) conditions.push(`documento_identidad.in.("${docs.join('","')}")`);
      if (cards.length > 0) conditions.push(`codigo_tarjeta.in.("${cards.join('","')}")`);
      
      if (conditions.length > 0) {
        const { data: matchedPersonas } = await admin
          .from('personas_gestion_acceso')
          .select('id, nombre_completo, documento_identidad, codigo_tarjeta, face_id_ref')
          .or(conditions.join(','));
        matches = matchedPersonas || [];
      }
      
      for (const row of unlinkedRows) {
        const doc = row.documento_persona;
        const card = row.detalles_raw?.cardNo || row.detalles_raw?.CardNo || row.detalles_raw?.cardNumber || row.codigo_tarjeta;
        const matched = matches.find(p => 
          (doc && p.documento_identidad === doc) || 
          (card && p.codigo_tarjeta === card)
        );
        if (matched) {
          row.persona = matched;
        }
      }
    }

    return this.attachFotosPersonas(rows);
  }

  // ============================================================
  //  CONTROL DE PUERTAS — Motor multi-marca
  // ============================================================

  /**
   * Detecta la marca del dispositivo y ejecuta el comando adecuado.
   * @param ip       IP pública del dispositivo (ej: 10.8.0.2)
   * @param doorId   Número de puerta (1 = primera puerta, default)
   * @param command  abrir | cerrar | siempre-abierta | siempre-cerrada
   * @param options  usuario, contraseña y puerto mapeado opcionales
   */
  async controlPuerta(
    ip: string,
    doorId: number = 1,
    command: 'abrir' | 'cerrar' | 'siempre-abierta' | 'siempre-cerrada' | 'reiniciar',
    options?: { user?: string; pass?: string; port?: number; marca?: string; deviceId?: string; operator?: any }
  ): Promise<{ ok: boolean; mensaje: string; marca?: string; detalle?: any }> {
    this.logger.log(`🚪 [PUERTA] Comando "${command}" → IP ${ip} | Puerta ${doorId}`);
 
    // Detectar marca desde la base de datos si se provee deviceId
    let marca = options?.marca?.toLowerCase() || 'hikvision';
    let user = options?.user || 'admin';
    let pass = options?.pass || 'proliseg1025';
    let port = options?.port || 80;
    let targetIp = ip;
    let deviceConfig: any = null;
 
    let dev: any = null;
    if (options?.deviceId) {
      const { data } = await this.supabase
        .getClient()
        .from('dispositivos_iot')
        .select('*')
        .eq('id', options.deviceId)
        .maybeSingle();
      dev = data;

      if (dev) {
        deviceConfig = dev.configuracion_tecnica || {};
        targetIp = dev.ip_direccion || targetIp;
        user = dev.credencial_usuario || user;
        pass = dev.credencial_password || pass;
        marca = deviceConfig?.marca?.toLowerCase() || dev.marca?.toLowerCase() || marca;
        port = Number(deviceConfig?.puertos_mapeados?.mapped_http || deviceConfig?.puerto || port);
      }
    }

    if (!targetIp) {
      return { ok: false, mensaje: 'No hay IP o dispositivo destino para ejecutar el comando de puerta' };
    }

    const target = await this.resolveDoorNetworkTarget(targetIp, port, deviceConfig);

    const origIp = String(deviceConfig?.puertos_mapeados?.original_ip || dev?.ip_direccion || targetIp || ip || '');
    const marcaStr = String(
      options?.marca ||
      marca ||
      deviceConfig?.marca ||
      dev?.marca ||
      dev?.modelo ||
      dev?.nombre_identificador ||
      ''
    ).toLowerCase();

    const isHikvision =
      marcaStr.includes('hikvision') ||
      marcaStr.includes('hik') ||
      marcaStr.includes('ds-k') ||
      marcaStr.includes('ds-2cd') ||
      marcaStr.includes('ds-') ||
      origIp.includes('.78') ||
      origIp.includes('.79') ||
      String(targetIp).includes('.78') ||
      String(targetIp).includes('.79') ||
      target.port === 10078 ||
      target.port === 10079 ||
      port === 10078 ||
      port === 10079;

    const isDahua = !isHikvision && (
      marcaStr.includes('dahua') ||
      marcaStr.includes('asi32') ||
      marcaStr.includes('asi') ||
      marcaStr.includes('vto') ||
      ((origIp.startsWith('192.168.35.') || String(targetIp).startsWith('192.168.35.') || String(ip).startsWith('192.168.35.')) &&
       !origIp.includes('.78') && !origIp.includes('.79') && !String(targetIp).includes('.78') && !String(targetIp).includes('.79')) ||
      (port >= 10080 && port <= 10099) ||
      (target.port >= 10080 && target.port <= 10099)
    );

    try {
      let resultado: { ok: boolean; mensaje: string; marca?: string; detalle?: any };
      const targetDoorId = Number(deviceConfig?.numero_puerta ?? deviceConfig?.canal_puerta ?? doorId ?? 1);

      if (command === 'reiniciar') {
        resultado = await this.rebootDispositivoHardware(
          target.ip,
          target.port,
          user,
          pass,
          isDahua,
          isHikvision,
          options?.deviceId,
        );
      } else if (isDahua) {
        const resolvedSdkPort = this.resolveDahuaSdkPort(target.port, deviceConfig, target.via);
        resultado = await this.controlPuertaDahua(target.ip, target.port, targetDoorId, command, user, pass, resolvedSdkPort);
      } else if (isHikvision || marca.includes('hikvision') || marca.includes('hik')) {
        resultado = await this.controlPuertaHikvision(target.ip, target.port, targetDoorId, command, user, pass);
      } else {
        // Intento genérico: probamos Hikvision primero, luego Dahua
        try {
          const resultado = await this.controlPuertaHikvision(target.ip, target.port, targetDoorId, command, user, pass);
          return this.registrarResultadoPuerta(targetIp, targetDoorId, command, options?.deviceId, { ...resultado, marca: 'Hikvision (auto-detectado)' }, options?.operator);
        } catch {
          const resolvedSdkPort = this.resolveDahuaSdkPort(target.port, deviceConfig, target.via);
          const resultado = await this.controlPuertaDahua(target.ip, target.port, targetDoorId, command, user, pass, resolvedSdkPort);
          return this.registrarResultadoPuerta(targetIp, targetDoorId, command, options?.deviceId, { ...resultado, marca: 'Dahua (auto-detectado)' }, options?.operator);
        }
      }
 
      return this.registrarResultadoPuerta(targetIp, doorId, command, options?.deviceId, {
        ...resultado,
        detalle: {
          ...(resultado.detalle || {}),
          target: `${target.ip}:${target.port}`,
          via: target.via,
        },
      }, options?.operator);
    } catch (err) {
      this.logger.error(`❌ [PUERTA ERROR] ${err.message}`);
      return { ok: false, mensaje: `Error al ejecutar comando: ${err.message}` };
    }
  }

  /**
   * 🔄 Reinicio eléctrico seguro (SOLO REBOOT: apagar y encender, sin formatear ni borrar usuarios/configuración)
   * Soporta terminales Hikvision (PUT /ISAPI/System/reboot) y Dahua (GET /cgi-bin/magicBox.cgi?action=reboot)
   */
  private async rebootDispositivoHardware(
    ip: string,
    port: number,
    user: string,
    pass: string,
    isDahua: boolean,
    isHikvision: boolean,
    deviceId?: string,
  ): Promise<{ ok: boolean; mensaje: string; marca?: string; detalle?: any }> {
    this.logger.log(`🔄 [REBOOT SEGURO] Enviando orden de reinicio eléctrico (SOLO REBOOT) a ${ip}:${port}...`);

    const scheduleMediaMtxReconnect = () => {
      if (!deviceId) return;
      const streamName = `cam_${String(deviceId).substring(0, 8)}`;
      setTimeout(async () => {
        try {
          const apiAuth = { username: 'proliseg_vms', password: 'vms_password_2026' };
          await axios.delete(`https://servidor.proliseg.com/webrtc-api/v3/config/paths/delete/${streamName}`, { auth: apiAuth }).catch(() => {});
          await new Promise((r) => setTimeout(r, 2000));
          await this.startVideoStream(deviceId);
        } catch {}
      }, 42000);
    };

    const tryHikvisionReboot = async () => {
      const url = `http://${ip}:${port}/ISAPI/System/reboot`;
      const resp = await this.executeDigestAuthRequest('PUT', url, user, pass, null, 'text', 6000);
      scheduleMediaMtxReconnect();
      return {
        ok: true,
        marca: 'Hikvision',
        mensaje: `Reinicio eléctrico (reboot) enviado correctamente al terminal Hikvision (${ip}:${port}). El equipo tardará ~40 segundos en volver en línea.`,
        detalle: { endpoint: '/ISAPI/System/reboot', mode: 'SAFE_REBOOT_ONLY', response: String(resp?.data || 'OK').slice(0, 120) },
      };
    };

    const tryDahuaReboot = async () => {
      const res = await this.dahuaService.cgi(ip, port, user, pass, 'GET', '/cgi-bin/magicBox.cgi?action=reboot', undefined, 'text', undefined, 6000);
      scheduleMediaMtxReconnect();
      return {
        ok: true,
        marca: 'Dahua',
        mensaje: `Reinicio eléctrico (reboot) enviado correctamente al terminal Dahua (${ip}:${port}). El equipo tardará ~40 segundos en volver en línea.`,
        detalle: { endpoint: '/cgi-bin/magicBox.cgi?action=reboot', mode: 'SAFE_REBOOT_ONLY', response: String(res?.data || 'OK').trim() },
      };
    };

    if (isDahua) {
      try {
        return await tryDahuaReboot();
      } catch (errDahua: any) {
        try {
          return await tryHikvisionReboot();
        } catch {
          return { ok: false, marca: 'Dahua', mensaje: `No se pudo reiniciar el dispositivo Dahua (${ip}:${port}): ${errDahua.message}` };
        }
      }
    }

    try {
      return await tryHikvisionReboot();
    } catch (errHik: any) {
      try {
        return await tryDahuaReboot();
      } catch {
        return { ok: false, marca: isHikvision ? 'Hikvision' : 'Control Acceso', mensaje: `No se pudo reiniciar el dispositivo (${ip}:${port}): ${errHik.message}` };
      }
    }
  }

  async colgarLlamadaDispositivo(deviceId: string, operator?: any, skipHardware = false) {
    try {
      const { data: dev } = await this.supabase
        .getSupabaseAdminClient()
        .from('dispositivos_iot')
        .select('*')
        .eq('id', deviceId)
        .single();

      if (!dev) return { ok: false, mensaje: 'Dispositivo no encontrado' };

      // 1. Activar cooldown en el poller para evitar rebotes de eventos de timbre
      this.devicePoller.setCallCooldown(deviceId, 25000);

      // 2. Notificar inmediatamente a todos los clientes que la llamada finalizó
      this.devicePoller.saveAndEmit({
        dispositivo_id: deviceId,
        tipo_evento: 'llamada_finalizada',
        nombre_dispositivo: dev.nombre_identificador,
        nombre_persona: operator?.email || 'Operador',
        documento_persona: 'LLAMADA_FINALIZADA',
        metodo_acceso: 'intercom',
        timestamp: new Date().toISOString(),
        detalles_raw: { operador: operator?.email || 'Operador', accion: 'colgar', edgeHandled: skipHardware }
      });

      if (skipHardware) {
        return { ok: true, sent: true, edgeHandled: true, mensaje: 'Estado de colgado sincronizado (hardware gestionado en Edge LAN)' };
      }

      const user = dev.credencial_usuario || 'admin';
      const pass = dev.credencial_password || '';
      const resolved = await this.resolveDoorNetworkTarget(
        dev.ip_direccion,
        dev.configuracion_tecnica?.puerto || 80,
        dev.configuracion_tecnica
      );

      const origIp = String(dev.configuracion_tecnica?.puertos_mapeados?.original_ip || dev.ip_direccion || resolved.ip || '');
      const marcaStr = String(
        dev.configuracion_tecnica?.marca || dev.configuracion_tecnica?.modelo || dev.nombre_identificador || ''
      ).toLowerCase();

      const isHikvision =
        marcaStr.includes('hikvision') ||
        marcaStr.includes('hik') ||
        marcaStr.includes('ds-k') ||
        marcaStr.includes('ds-2cd') ||
        origIp.includes('.78') ||
        origIp.includes('.79') ||
        String(resolved.ip).includes('.78') ||
        String(resolved.ip).includes('.79') ||
        Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_rtsp) === 30078 ||
        Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_rtsp) === 30079 ||
        Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_sdk) === 20078 ||
        Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_sdk) === 20079;

      const isDahua = !isHikvision && (
        marcaStr.includes('dahua') ||
        marcaStr.includes('dh') ||
        marcaStr.includes('asi32') ||
        marcaStr.includes('asi') ||
        marcaStr.includes('vto') ||
        ((origIp.startsWith('192.168.35.') || String(dev.ip_direccion).startsWith('192.168.35.')) &&
         !origIp.includes('.78') && !origIp.includes('.79')) ||
        (Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_sdk) >= 20080 && Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_sdk) <= 20099)
      );

      let sent = false;
      if (isDahua) {
        this.logger.log(`📞 [INTERCOM] Enviando señal de colgar a Dahua ${dev.nombre_identificador}...`);
        const endpoints = [
          '/cgi-bin/intercom.cgi?action=hangUp',
          '/cgi-bin/console.cgi?action=hangUp',
          '/cgi-bin/vto.cgi?action=hangUp',
          '/cgi-bin/intercom.cgi?action=cancel',
          '/cgi-bin/intercom.cgi?action=reject',
          '/cgi-bin/intercom.cgi?action=hangUp&channel=1',
          '/cgi-bin/intercom.cgi?action=hangUp&channel=0'
        ];
        for (const ep of endpoints) {
          try {
            await this.dahuaService.cgi(resolved.ip, resolved.port, user, pass, 'GET', ep, undefined, 'text', undefined, 2000);
            sent = true;
            this.logger.log(`📞 [INTERCOM] Dahua llamada colgada vía ${ep} en ${dev.nombre_identificador}`);
            break;
          } catch {}
        }
        try {
          await this.dahuaService.rpcCall(resolved.ip, resolved.port, user, pass, 'VoipTalk.hangUp', {});
          sent = true;
          this.logger.log(`📞 [INTERCOM] Dahua VoipTalk.hangUp RPC exitoso en ${dev.nombre_identificador}`);
        } catch {}
      } else {
        const base = `http://${resolved.ip}:${resolved.port}`;
        const deviceHost = `${resolved.ip}:${resolved.port}`;
        this.logger.log(`📞 [INTERCOM] Enviando señal de colgar y cierre de audio a Hikvision ${dev.nombre_identificador} (${base})...`);

        this.activeTwoWaySessions.delete(deviceHost);

        const hangUpPayload = JSON.stringify({ CallSignal: { cmdType: 'hangUp' } });

        // Enviar en paralelo cierre de audio y señal de colgado para que el equipo anuncie "La llamada ha terminado"
        await Promise.allSettled([
          this.devicePoller.executeDigestRequest(
            'PUT',
            `${base}/ISAPI/System/TwoWayAudio/channels/${this.audioTalkChannelId}/close`,
            user,
            pass,
            null,
            'application/xml',
            1500
          ),
          this.devicePoller.executeDigestRequest(
            'PUT',
            `${base}/ISAPI/VideoIntercom/callSignal?format=json`,
            user,
            pass,
            hangUpPayload,
            'application/json',
            1500
          ),
          this.devicePoller.executeDigestRequest(
            'PUT',
            `${base}/ISAPI/VideoIntercom/callSignal?format=json&channelType=ezviz`,
            user,
            pass,
            hangUpPayload,
            'application/json',
            1200
          )
        ]);
        sent = true;
      }
      return { ok: true, sent, mensaje: 'Señal de colgar enviada al hardware' };
    } catch (err: any) {
      this.logger.warn(`Error al colgar llamada en hardware: ${err.message}`);
      return { ok: false, mensaje: err.message };
    }
  }

  /**
   * Rechaza una llamada de citófono entrante (equivalente al botón rojo mientras timbra).
   * Corta el timbre en el terminal exterior y en todas las pantallas/apps.
   */
  async rechazarTimbreHardware(deviceId: string): Promise<boolean> {
    const res = await this.colgarLlamadaDispositivo(deviceId);
    return res.ok;
  }

  /**
   * Silencia el timbre en el hardware físico de citofonía exterior (Hikvision y Dahua).
   * Corta de inmediato el tono de timbrado ('tuuu... tuuu...') en el altavoz exterior.
   */
  async silenciarTimbreHardware(deviceId: string): Promise<boolean> {
    return this.contestarTimbreHardware(deviceId);
  }

  /**
   * Contesta formalmente la llamada y silencia el timbre en el hardware físico (Hikvision y Dahua).
   * Corta de inmediato el tono de timbrado ('tuuu... tuuu...') en el altavoz exterior
   * enviando 'cancel' o 'hangUp' para que la conversación y verificación de voz sean limpias y sin interrupciones.
   */
  private extractTwoWaySessionId(raw: any): string {
    if (!raw) return '';
    if (typeof raw === 'object') {
      const candidate =
        raw?.sessionId ??
        raw?.TwoWayAudioSession?.sessionId ??
        raw?.data?.sessionId ??
        raw?.data?.TwoWayAudioSession?.sessionId;
      if (candidate !== undefined && candidate !== null) {
        return String(candidate).trim();
      }
    }
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
    const xmlMatch = text.match(/<sessionId>([^<]+)<\/sessionId>/i);
    if (xmlMatch?.[1]) return xmlMatch[1].trim();
    const jsonMatch = text.match(/"sessionId"\s*:\s*"?([^",}\s]+)"?/i);
    if (jsonMatch?.[1]) return jsonMatch[1].trim();
    return '';
  }

  async contestarTimbreHardware(deviceId: string): Promise<boolean> {
    const inFlight = this.pendingAnswerPromises.get(deviceId);
    if (inFlight) {
      this.logger.debug(`[INTERCOM] Reutilizando contestación en curso (single-flight) para ${deviceId}`);
      return inFlight;
    }

    const now = Date.now();
    const last = this.lastChimeSilenceTime.get(deviceId) || 0;
    if (now - last < 3500) {
      this.logger.debug(`[INTERCOM] Silenciamiento de hardware para ${deviceId} ya confirmado hace ${now - last}ms, omitiendo duplicado.`);
      return true;
    }

    const promise = (async (): Promise<boolean> => {
      try {
        this.lastChimeSilenceTime.set(deviceId, Date.now());

        const { data: dev } = await this.supabase
          .getSupabaseAdminClient()
          .from('dispositivos_iot')
          .select('*')
          .eq('id', deviceId)
          .single();

        if (!dev) return false;

        // Cooldown de 30s en poller para que no se sigan emitiendo eventos de timbrado
        this.devicePoller.setCallCooldown(deviceId, 30000);

        const user = dev.credencial_usuario || 'admin';
        const pass = dev.credencial_password || '';
        const resolved = await this.resolveDoorNetworkTarget(
          dev.ip_direccion,
          dev.configuracion_tecnica?.puerto || 80,
          dev.configuracion_tecnica
        );

        const origIp = String(dev.configuracion_tecnica?.puertos_mapeados?.original_ip || dev.ip_direccion || resolved.ip || '');
        const marcaStr = String(
          dev.configuracion_tecnica?.marca || dev.configuracion_tecnica?.modelo || dev.nombre_identificador || ''
        ).toLowerCase();

        const isHikvision =
          marcaStr.includes('hikvision') ||
          marcaStr.includes('hik') ||
          marcaStr.includes('ds-k') ||
          marcaStr.includes('ds-2cd') ||
          origIp.includes('.78') ||
          origIp.includes('.79') ||
          String(resolved.ip).includes('.78') ||
          String(resolved.ip).includes('.79') ||
          Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_rtsp) === 30078 ||
          Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_rtsp) === 30079 ||
          Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_sdk) === 20078 ||
          Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_sdk) === 20079;

        const isDahua = !isHikvision && (
          marcaStr.includes('dahua') ||
          marcaStr.includes('dh') ||
          marcaStr.includes('asi32') ||
          marcaStr.includes('asi') ||
          marcaStr.includes('vto') ||
          ((origIp.startsWith('192.168.35.') || String(dev.ip_direccion).startsWith('192.168.35.')) &&
           !origIp.includes('.78') && !origIp.includes('.79')) ||
          (Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_sdk) >= 20080 && Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_sdk) <= 20099)
        );

        if (isDahua) {
          let dahuaSent = false;
          const answerEndpoints = [
            '/cgi-bin/intercom.cgi?action=answer',
            '/cgi-bin/console.cgi?action=answer',
            '/cgi-bin/vto.cgi?action=answer'
          ];
          for (const ep of answerEndpoints) {
            try {
              await this.dahuaService.cgi(resolved.ip, resolved.port, user, pass, 'GET', ep, undefined, 'text', undefined, 1800);
              dahuaSent = true;
              this.logger.log(`📞 [INTERCOM] Dahua llamada contestada vía ${ep} en ${dev.nombre_identificador}`);
              break;
            } catch {}
          }
          this.dahuaService.rpcCall(resolved.ip, resolved.port, user, pass, 'VoipTalk.answer', {}).catch(() => {});
          return dahuaSent;
        }

        // Hikvision Door Station / Terminal de Acceso Facial:
        const base = `http://${resolved.ip}:${resolved.port}`;
        const deviceHost = `${resolved.ip}:${resolved.port}`;
        let hikSent = false;

        const answerPayload = JSON.stringify({
          CallSignal: {
            cmdType: 'answer'
          }
        });

        // Paso 1: Enviar señal de "answer" (calienta también digestChallengeCache del servicio de audio)
        try {
          await this.executeDigestAuth(
            'PUT',
            `${base}/ISAPI/VideoIntercom/callSignal?format=json`,
            user,
            pass,
            answerPayload,
            'text',
            2000,
            { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          );
          hikSent = true;
          this.logger.log(`📞 [INTERCOM] Llamada contestada con "answer" en ${dev.nombre_identificador}`);
        } catch (err: any) {
          this.logger.warn(`Error enviando answer a ${dev.nombre_identificador}: ${err.message}`);
        }

        // Paso 2: Abrir TwoWayAudio de inmediato y cachear estado abierto + sessionId
        try {
          const audioFormat = this.deviceCodecCache.get(deviceHost) || 'mulaw';
          const openPayload = `<?xml version="1.0" encoding="UTF-8"?>
<TwoWayAudioChannel version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
  <id>${this.audioTalkChannelId}</id>
  <audioCompressionType>${audioFormat === 'alaw' ? 'G.711alaw' : 'G.711ulaw'}</audioCompressionType>
</TwoWayAudioChannel>`;

          const openRes = await this.executeDigestAuth(
            'PUT',
            `${base}/ISAPI/System/TwoWayAudio/channels/${this.audioTalkChannelId}/open`,
            user,
            pass,
            openPayload,
            'text',
            2200,
            { 'Content-Type': 'application/xml', 'Accept': 'application/xml' },
          );
          const sessId = this.extractTwoWaySessionId(openRes);
          this.activeTwoWaySessions.set(deviceHost, { sessionId: sessId, isOpen: true, openedAt: Date.now() });
          this.logger.log(
            `📞 [INTERCOM] TwoWayAudio canal ${this.audioTalkChannelId} listo${sessId ? ` (sessionId: ${sessId})` : ''} en ${dev.nombre_identificador}`,
          );
        } catch (audioErr: any) {
          this.logger.warn(`📞 [INTERCOM] Aviso al abrir TwoWayAudio canal ${this.audioTalkChannelId} en ${dev.nombre_identificador}: ${audioErr.message}`);
        }

        // Paso 3 (No bloqueante): Confirmar 'answer' en canal ezviz en segundo plano para silenciar Hik-Connect móvil
        this.executeDigestAuth(
          'PUT',
          `${base}/ISAPI/VideoIntercom/callSignal?format=json&channelType=ezviz`,
          user,
          pass,
          answerPayload,
          'text',
          1500,
          { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        ).catch(() => {});

        return hikSent;
      } catch (err: any) {
        this.logger.warn(`No se pudo cortar/silenciar timbre en hardware: ${err.message}`);
        return false;
      } finally {
        this.pendingAnswerPromises.delete(deviceId);
      }
    })();

    this.pendingAnswerPromises.set(deviceId, promise);
    return promise;
  }

  async contestarLlamadaDispositivo(deviceId: string, operator?: any, skipHardware = false) {
    try {
      const { data: dev } = await this.supabase
        .getSupabaseAdminClient()
        .from('dispositivos_iot')
        .select('*')
        .eq('id', deviceId)
        .single();

      if (!dev) return { ok: false, mensaje: 'Dispositivo no encontrado' };

      // 1. Activar cooldown en el poller para que no se sigan emitiendo eventos de timbrado
      this.devicePoller.setCallCooldown(deviceId, 25000);

      // 2. Notificar inmediatamente a todos los clientes que la llamada fue atendida
      this.devicePoller.saveAndEmit({
        dispositivo_id: deviceId,
        tipo_evento: 'llamada_contestada',
        nombre_dispositivo: dev.nombre_identificador,
        nombre_persona: operator?.email || 'Operador',
        documento_persona: 'LLAMADA_CONTESTADA',
        metodo_acceso: 'intercom',
        timestamp: new Date().toISOString(),
        detalles_raw: { operador: operator?.email || 'Operador', accion: 'contestar' }
      });

      if (skipHardware) {
        return { ok: true, sent: true, edgeHandled: true, mensaje: 'Llamada sincronizada (hardware gestionado en Edge LAN)' };
      }
      this.logger.log(`📞 [INTERCOM] Contestando y silenciando timbre físico de ${dev.nombre_identificador}...`);
      const sent = await this.contestarTimbreHardware(deviceId);

      return { ok: true, sent, mensaje: 'Llamada contestada y timbre silenciado en hardware' };
    } catch (err: any) {
      this.logger.warn(`Error al contestar llamada en hardware: ${err.message}`);
      return { ok: false, mensaje: err.message };
    }
  }

  private async resolveDoorNetworkTarget(ip: string, configuredPort: number, config: any = {}) {
    const mappedHttp = Number(config?.puertos_mapeados?.mapped_http || 0);
    const originalHttp = Number(
      config?.puertos_mapeados?.original_http
      || config?.puerto_http_original
      || configuredPort
      || 80
    );

    if (this.isVpnIp(ip)) {
      return { ip, port: mappedHttp || originalHttp || 80, via: 'vpn' };
    }

    if (this.isPrivateIp(ip)) {
      const { data: servers } = await this.supabase
        .getClient()
        .from('control_acceso_servidores_mikrotik')
        .select('ip_publica')
        .limit(1);

      const publicIp = servers?.[0]?.ip_publica;
      if (publicIp) {
        const lastOctet = Number(ip.split('.').pop() || '80');
        return { ip: publicIp, port: mappedHttp || 10000 + lastOctet, via: 'mikrotik-nat' };
      }
    }

    return { ip, port: Number(configuredPort || 80), via: 'directo' };
  }

  private async resolveAudioNetworkTarget(targetIp: string, deviceId?: string) {
    const [rawHost, rawPort] = this.splitHostPort(targetIp);
    let host = rawHost || targetIp;
    let port = Number(rawPort || 0) || 80;
    let user = 'admin';
    let pass = '';
    let config: any = {};

    let dev: any = null;

    if (deviceId && deviceId !== 'undefined') {
      const { data } = await this.supabase
        .getSupabaseAdminClient()
        .from('dispositivos_iot')
        .select('*')
        .eq('id', deviceId)
        .maybeSingle();
      dev = data;
    }

    // Si no se encontró el dispositivo por ID (o no se envió), buscar por IP y puerto
    if (!dev && host) {
      const { data: devices } = await this.supabase
        .getSupabaseAdminClient()
        .from('dispositivos_iot')
        .select('ip_direccion, credencial_usuario, credencial_password, configuracion_tecnica')
        .eq('ip_direccion', host);

      if (devices && devices.length > 0) {
        // Encontrar el dispositivo que coincida con el puerto configurado
        dev = devices.find(d => {
          const p = Number(d.configuracion_tecnica?.puerto || 80);
          return p === port;
        }) || devices[0];
      }
    }

    // En producción algunos dispositivos se guardan con IP VPN/NAT y la IP LAN queda
    // en configuracion_tecnica.puertos_mapeados.original_ip.
    if (!dev && host) {
      const { data: devicesByOriginalIp } = await this.supabase
        .getSupabaseAdminClient()
        .from('dispositivos_iot')
        .select('id, nombre_identificador, ip_direccion, credencial_usuario, credencial_password, configuracion_tecnica')
        .contains('configuracion_tecnica', { puertos_mapeados: { original_ip: host } })
        .limit(1);

      dev = devicesByOriginalIp?.[0] || null;
    }

    if (dev) {
      host = dev.ip_direccion || host;
      user = dev.credencial_usuario || user;
      pass = dev.credencial_password || pass;
      config = dev.configuracion_tecnica || {};
      port = Number(config?.puerto || port || 80);
    }

    const resolved = await this.resolveDoorNetworkTarget(host, port, config);

    const origIp = String(config?.puertos_mapeados?.original_ip || dev?.ip_direccion || host || '');
    const marcaStr = String(
      dev?.marca || dev?.configuracion_tecnica?.marca || dev?.modelo || dev?.nombre_identificador || ''
    ).toLowerCase();
    const isHikvision =
      marcaStr.includes('hikvision') ||
      marcaStr.includes('hik') ||
      marcaStr.includes('ds-k') ||
      marcaStr.includes('ds-2cd') ||
      marcaStr.includes('ds-');

    const isDahua = !isHikvision && (
      marcaStr.includes('dahua') ||
      marcaStr.includes('asi32') ||
      marcaStr.includes('asi') ||
      marcaStr.includes('vto') ||
      ((origIp.startsWith('192.168.35.') || String(host).startsWith('192.168.35.')) &&
       !origIp.includes('.78') && !origIp.includes('.79') && !String(host).includes('.78') && !String(host).includes('.79')) ||
      (port >= 10080 && port <= 10099) ||
      (resolved.port >= 10080 && resolved.port <= 10099)
    );
    // Resolver puertos mapeados para audio Dahua.
    const mapped = config?.puertos_mapeados || {};
    const rtspPort = Number(
      mapped?.mapped_rtsp || config?.puerto_rtsp || mapped?.original_rtsp || 554
    );
    const sdkPort = isDahua ? this.resolveDahuaSdkPort(resolved.port, config, resolved.via) : undefined;
    const sipPort = isDahua
      ? Number(mapped?.mapped_sip || (resolved.port >= 10000 ? 50000 + (resolved.port % 10000) : 5060))
      : undefined;
    const rtpPort = isDahua
      ? Number(mapped?.mapped_rtp || (resolved.port >= 10000 ? 40000 + (resolved.port % 10000) : 15000))
      : undefined;
    return {
      host: resolved.ip,
      port: resolved.port,
      via: resolved.via,
      user,
      pass,
      isDahua,
      rtspPort,
      sdkPort,
      sipPort,
      rtpPort,
      localIp: origIp,
      deviceId: dev?.id || (deviceId && deviceId !== 'undefined' ? deviceId : undefined),
    };
  }

  private resolveDahuaSdkPort(httpPort: number, config: any = {}, via = 'directo'): number {
    const mapped = config?.puertos_mapeados || {};
    const mappedSdk = Number(mapped?.mapped_sdk || 0);
    const originalSdk = Number(mapped?.original_sdk || config?.puerto_sdk || 37777);
    const configuredPort = Number(config?.puerto || 0);

    if (mappedSdk && (via !== 'directo' || configuredPort >= 10000 || httpPort >= 10000)) {
      return mappedSdk;
    }

    if (httpPort >= 10000) {
      return 20000 + (httpPort % 10000);
    }

    return originalSdk || 37777;
  }

  private splitHostPort(value: string): [string, string | undefined] {
    if (!value) return ['', undefined];
    const normalized = value.trim();
    const match = normalized.match(/^(.+):(\d+)$/);
    if (match) {
      return [match[1], match[2]];
    }
    return [normalized, undefined];
  }

  private async ensureDigestChallenge(url: string, user: string, pass: string): Promise<void> {
    const host = new URL(url).host;
    if (this.digestChallengeCache.has(host)) return;

    if (url.includes('/cgi-bin/')) {
      return this.ensureDahuaDigestChallengeHost(host, user, pass);
    }

    try {
      await this.executeDigestAuthRequest(
        'GET',
        `http://${host}/ISAPI/System/deviceInfo`,
        user,
        pass,
        null,
        'json',
        5000,
      );
    } catch {
      await this.ensureDahuaDigestChallengeHost(host, user, pass);
    }
  }

  private getFfmpegBinary(): string {
    const fs = require('fs');
    try {
      const staticPath = require('ffmpeg-static');
      if (staticPath && typeof staticPath === 'string' && fs.existsSync(staticPath)) {
        return staticPath;
      }
    } catch {}

    const commonPaths = [
      '/usr/bin/ffmpeg',
      '/usr/local/bin/ffmpeg',
      '/bin/ffmpeg',
      '/app/ffmpeg',
    ];
    for (const p of commonPaths) {
      try {
        if (fs.existsSync(p)) return p;
      } catch {}
    }

    return 'ffmpeg';
  }

  private async ensureDahuaDigestChallengeHost(host: string, user: string, pass: string): Promise<void> {
    if (this.digestChallengeCache.has(host)) return;

    try {
      await axios.get(`http://${host}/cgi-bin/global.cgi?action=getCurrentTime`, { timeout: 4000 });
    } catch (err) {
      if (err.response && err.response.headers && err.response.headers['www-authenticate']) {
        const header = err.response.headers['www-authenticate'];
        const realmMatch = header.match(/realm="([^"]+)"/);
        const nonceMatch = header.match(/nonce="([^"]+)"/);
        const qopMatch = header.match(/qop="([^"]+)"/);
        const opaqueMatch = header.match(/opaque="([^"]+)"/);
        if (realmMatch && nonceMatch) {
          this.digestChallengeCache.set(host, {
            realm: realmMatch[1],
            nonce: nonceMatch[1],
            qop: qopMatch ? qopMatch[1] : undefined,
            opaque: opaqueMatch ? opaqueMatch[1] : undefined,
          });
          this.logger.log(`🔑 [DAHUA DIGEST] Nonce obtenido para ${host}: ${nonceMatch[1]}`);
        }
      }
    }
  }

  private cacheDigestFromHeader(host: string, wwwAuthHeader?: string): boolean {
    if (!wwwAuthHeader || !wwwAuthHeader.includes('Digest')) return false;
    const realmMatch = wwwAuthHeader.match(/realm="([^"]+)"/);
    const nonceMatch = wwwAuthHeader.match(/nonce="([^"]+)"/);
    if (!realmMatch || !nonceMatch) return false;

    const qopMatch = wwwAuthHeader.match(/qop="([^"]+)"/);
    const opaqueMatch = wwwAuthHeader.match(/opaque="([^"]+)"/);
    const qopRaw = qopMatch ? qopMatch[1] : '';
    const qopOptions = qopRaw.split(',').map((s: string) => s.trim()).filter(Boolean);
    const qop = qopOptions.includes('auth') ? 'auth' : (qopOptions[0] || undefined);

    this.digestChallengeCache.set(host, {
      realm: realmMatch[1],
      nonce: nonceMatch[1],
      qop,
      opaque: opaqueMatch ? opaqueMatch[1] : undefined,
      ncCounter: 0,
    });
    return true;
  }

  private mulawToAlawFast(mulawBuf: Buffer): Buffer {
    const out = Buffer.allocUnsafe(mulawBuf.length);
    const segEnd = [0x1f, 0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff];
    for (let i = 0; i < mulawBuf.length; i++) {
      const u = (~mulawBuf[i]) & 0xff;
      let t = ((u & 0x0f) << 3) + 0x84;
      t <<= (u & 0x70) >> 4;
      let pcm = (u & 0x80) ? (0x84 - t) : (t - 0x84);
      let mask = 0xd5;
      if (pcm < 0) {
        pcm = -pcm - 1;
        mask = 0x55;
      }
      let seg = 7;
      const scaled = pcm >> 3;
      for (let s = 0; s < 8; s++) {
        if (scaled <= segEnd[s]) {
          seg = s;
          break;
        }
      }
      const aval = (seg << 4) | ((seg < 2 ? (pcm >> 4) : (pcm >> (seg + 3))) & 0x0f);
      out[i] = aval ^ mask;
    }
    return out;
  }

  private buildDigestAuthHeader(method: string, url: string, user: string, pass: string): string | null {
    const host = new URL(url).host;
    const cached = this.digestChallengeCache.get(host);
    if (!cached) return null;

    const { realm, nonce, qop, opaque } = cached;
    const nextNc = (cached.ncCounter || 0) + 1;
    cached.ncCounter = nextNc;
    const nc = nextNc.toString(16).padStart(8, '0');
    const cnonce = randomBytes(4).toString('hex');
    const uri = new URL(url).pathname + (new URL(url).search || '');

    const ha1 = createHash('md5').update(`${user}:${realm}:${pass}`).digest('hex');
    const ha2 = createHash('md5').update(`${method}:${uri}`).digest('hex');
    let responseHash = '';

    if (qop === 'auth') {
      responseHash = createHash('md5').update(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`).digest('hex');
    } else {
      responseHash = createHash('md5').update(`${ha1}:${nonce}:${ha2}`).digest('hex');
    }

    let authStr = `Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${responseHash}"`;
    if (qop === 'auth') {
      authStr += `, qop="${qop}", nc=${nc}, cnonce="${cnonce}"`;
    }
    if (opaque) {
      authStr += `, opaque="${opaque}"`;
    }
    return authStr;
  }

  async relayAudioToDevice(
    audioStream: NodeJS.ReadableStream,
    targetIp: string,
    deviceId?: string,
    operator?: any,
    onReady?: () => void,
    audioFormatInput?: string,
  ): Promise<any> {
    const target = await this.resolveAudioNetworkTarget(targetIp, deviceId);
    const baseIsapi = `http://${target.host}:${target.port}/ISAPI/System/TwoWayAudio/channels/${this.audioTalkChannelId}`;

    this.logger.log(`🎙️ [AUDIO-IN] Target resolved: host=${target.host}:${target.port}, user=${target.user}, passLength=${target.pass?.length || 0}, isDahua=${target.isDahua}, fmt=${audioFormatInput || 'webm'}`);

    // Contestar/silenciar timbre físico con deduplicación single-flight (sin pausas artificiales si ya fue contestado)
    const effectiveDeviceId = (deviceId && deviceId !== 'undefined' ? deviceId : undefined) || (target as any).deviceId;
    if (effectiveDeviceId) {
      const lastSilence = this.lastChimeSilenceTime.get(effectiveDeviceId) || 0;
      const wasRecentlySilenced = !this.pendingAnswerPromises.has(effectiveDeviceId) && (Date.now() - lastSilence < 3500);
      try {
        await this.contestarTimbreHardware(effectiveDeviceId);
        if (!wasRecentlySilenced) {
          await new Promise(r => setTimeout(r, 60));
        }
      } catch (err: any) {
        this.logger.debug(`[AUDIO-IN] Contestar/silenciar timbre error: ${err?.message}`);
      }
    }

    if (target.isDahua) {
      return this.relayAudioToDeviceDahua(audioStream, target, deviceId, operator, audioFormatInput, onReady);
    }

    let clientDisconnected = false;
    (audioStream as any).on('close', () => {
      clientDisconnected = true;
    });
    (audioStream as any).on('end', () => {
      clientDisconnected = true;
    });

    const deviceHost = `${target.host}:${target.port}`;
    const isapiHeaders = {
      'Content-Type': 'application/xml',
      'Accept': 'application/xml',
    };

    // 1. Detectar codec soportado por el dispositivo (usando caché para comunicación inmediata)
    let audioFormat = 'mulaw'; // default G.711 μ-law
    const cachedCodec = this.deviceCodecCache.get(deviceHost);
    if (cachedCodec) {
      audioFormat = cachedCodec;
    } else {
      try {
        const capResult = await this.executeDigestAuth(
          'GET', baseIsapi, target.user, target.pass, null, 'text', 3500, isapiHeaders
        );
        const capText = typeof capResult === 'string' ? capResult : JSON.stringify(capResult);
        if (/G\.711alaw|alaw/i.test(capText) && !/G\.711ulaw|ulaw/i.test(capText)) {
          audioFormat = 'alaw';
        }
        this.deviceCodecCache.set(deviceHost, audioFormat);
        this.logger.log(`[AUDIO-IN] Codec de dispositivo detectado y cacheado: G.711 ${audioFormat}`);
      } catch {
        this.deviceCodecCache.set(deviceHost, audioFormat);
      }
    }

    const openTwoWayChannel = async (forceCloseFirst: boolean): Promise<string | null> => {
      if (forceCloseFirst) {
        try {
          await this.executeDigestAuth('PUT', `${baseIsapi}/close`, target.user, target.pass, '', 'text', 3000, isapiHeaders);
        } catch {}
      }
      const openPayload = `<?xml version="1.0" encoding="UTF-8"?>
<TwoWayAudioChannel version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
  <id>${this.audioTalkChannelId}</id>
  <audioCompressionType>${audioFormat === 'alaw' ? 'G.711alaw' : 'G.711ulaw'}</audioCompressionType>
</TwoWayAudioChannel>`;

      let openAttempts = 0;
      const maxOpenAttempts = 3;
      while (openAttempts < maxOpenAttempts) {
        openAttempts++;
        try {
          this.logger.log(`🎙️ [AUDIO-IN] Abriendo canal de audio (intento ${openAttempts}/${maxOpenAttempts}) en ${deviceHost}`);
          const openResult = await this.executeDigestAuth('PUT', `${baseIsapi}/open`, target.user, target.pass, openPayload, 'text', 4000, isapiHeaders);
          const extracted = this.extractTwoWaySessionId(openResult);
          this.activeTwoWaySessions.set(deviceHost, { sessionId: extracted, isOpen: true, openedAt: Date.now() });
          this.logger.log(`✅ [AUDIO-IN] Canal de audio abierto${extracted ? ` (sessionId: ${extracted})` : ''}`);
          return extracted || null;
        } catch (openErr: any) {
          const isBusy = /403|busy|occupied|400|deviceState/i.test(openErr?.message || '');
          if (openAttempts < maxOpenAttempts && isBusy) {
            this.logger.warn(`⚠️ [AUDIO-IN] Canal ocupado en ${deviceHost}, cerrando y reintentando en 250ms...`);
            try {
              await this.executeDigestAuth('PUT', `${baseIsapi}/close`, target.user, target.pass, '', 'text', 2000, isapiHeaders);
            } catch {}
            await new Promise(r => setTimeout(r, 250));
          } else {
            this.logger.error(`❌ [AUDIO-IN] FALLO al abrir canal de audio: ${openErr.message}`);
            throw new Error(`No se pudo abrir el canal de audio en el dispositivo: ${openErr.message}`);
          }
        }
      }
      return null;
    };

    // 2. Reutilizar sesión TwoWayAudio recién abierta por contestarTimbreHardware (sin cerrar ni reabrir en vano)
    const activeSession = this.activeTwoWaySessions.get(deviceHost);
    let sessionId: string | null = null;
    let reusedPreOpenedSession = false;
    const isFresh = activeSession && activeSession.isOpen && (Date.now() - activeSession.openedAt < 25000);

    if (isFresh) {
      sessionId = activeSession.sessionId || null;
      reusedPreOpenedSession = true;
      this.logger.log(`⚡ [AUDIO-IN] Reutilizando canal TwoWayAudio activo${sessionId ? ` (sessionId: ${sessionId})` : ''} en ${deviceHost}`);
    } else {
      sessionId = await openTwoWayChannel(true);
    }

    let deviceUrl = sessionId
      ? `${baseIsapi}/audioData?sessionId=${sessionId}`
      : `${baseIsapi}/audioData`;

    // 3. Asegurar Digest Challenge (0ms si ya está en caché gracias a contestar/open)
    await this.ensureDigestChallenge(deviceUrl, target.user, target.pass);
    let currentAuthHeader = this.buildDigestAuthHeader('PUT', deviceUrl, target.user, target.pass);
    if (!currentAuthHeader) {
      await this.ensureDigestChallenge(`http://${deviceHost}/ISAPI/System/deviceInfo`, target.user, target.pass);
      currentAuthHeader = this.buildDigestAuthHeader('PUT', deviceUrl, target.user, target.pass);
      if (!currentAuthHeader) {
        throw new Error('No se pudo construir la autenticación Digest para audio bidireccional');
      }
    }

    const isRawMulaw = audioFormatInput === 'raw_pcm_mulaw';
    this.logger.log(`[AUDIO-IN] Streaming voz -> ${deviceHost} (${target.via}, mode=${isRawMulaw ? 'DIRECT_G711' : 'FFMPEG_WEBM'})`);

    return new Promise((resolve, reject) => {
      let req: any = null;
      let ffmpeg: any = null;
      let settled = false;
      let authRetries = 0;
      let sessionReopenRetries = 0;
      const recentG711Chunks: Buffer[] = [];
      let recentG711Bytes = 0;

      const rememberChunk = (chunk: Buffer) => {
        recentG711Chunks.push(chunk);
        recentG711Bytes += chunk.length;
        while (recentG711Bytes > 6400 && recentG711Chunks.length > 1) {
          const removed = recentG711Chunks.shift()!;
          recentG711Bytes -= removed.length;
        }
      };

      const writeOutboundAudio = (rawChunk: Buffer) => {
        if (settled || !rawChunk?.length) return;
        const payload = (isRawMulaw && audioFormat === 'alaw')
          ? this.mulawToAlawFast(rawChunk)
          : rawChunk;
        rememberChunk(payload);
        if (req && !req.destroyed && req.writable) {
          try { req.write(payload); } catch {}
        }
      };

      const finalize = async (fn: (value?: any) => void, value?: any) => {
        if (settled) return;
        settled = true;
        this.activeTwoWaySessions.delete(deviceHost);
        try { (audioStream as any).destroy?.(); } catch {}
        if (ffmpeg) {
          try { ffmpeg.stdin?.destroy(); } catch {}
          try { ffmpeg.stdout?.destroy(); } catch {}
          try { ffmpeg.kill('SIGKILL'); } catch {}
        }
        try { req?.destroy(); } catch {}

        try {
          await this.executeDigestAuth('PUT', `${baseIsapi}/close`, target.user, target.pass, '', 'text', 3500, isapiHeaders);
          this.logger.log(`✅ [AUDIO-IN] Canal de audio cerrado en ${deviceHost}`);
        } catch (closeErr: any) {
          this.logger.debug(`[AUDIO-IN] Aviso al cerrar canal de audio: ${closeErr?.message}`);
        }

        fn(value);
      };

      const openPutAudioStream = (authHdr: string, replayRecent = false) => {
        if (settled) return;
        const parsedUrl = new URL(deviceUrl);
        const transport = parsedUrl.protocol === 'https:' ? require('https') : require('http');

        const activeReq: any = transport.request({
          method: 'PUT',
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
          path: parsedUrl.pathname + parsedUrl.search,
          headers: {
            'Authorization': authHdr,
            'Content-Type': 'application/octet-stream',
            'User-Agent': 'PROLISEG-ControlAcceso/1.0',
            'Content-Length': '99999999',
            'Connection': 'keep-alive',
          },
        }, (response: any) => {
          if (activeReq.__superseded || settled) {
            try { response.resume(); } catch {}
            return;
          }

          this.logger.log(`[AUDIO-IN] Dispositivo ${deviceHost} respondió PUT audioData con status ${response.statusCode}`);

          // Auto-recuperación instantánea en 401 sin cortar la llamada del operador
          if (response.statusCode === 401 && authRetries < 2 && !clientDisconnected) {
            authRetries++;
            activeReq.__superseded = true;
            const wwwAuth = response.headers?.['www-authenticate'];
            try { response.resume(); activeReq.destroy(); } catch {}
            const host = new URL(deviceUrl).host;
            if (!this.cacheDigestFromHeader(host, wwwAuth)) {
              this.digestChallengeCache.delete(host);
            }
            (async () => {
              try {
                if (!this.digestChallengeCache.has(host)) {
                  await this.ensureDigestChallenge(deviceUrl, target.user, target.pass);
                }
                const refreshedAuth = this.buildDigestAuthHeader('PUT', deviceUrl, target.user, target.pass);
                if (refreshedAuth && !settled) {
                  this.logger.log(`🔄 [AUDIO-IN] Nonce Digest renovado en caliente para ${deviceHost} (reintento #${authRetries})`);
                  openPutAudioStream(refreshedAuth, true);
                  return;
                }
              } catch {}
              finalize(reject, new Error('Autenticación Digest rechazada tras reintento en audioData'));
            })();
            return;
          }

          // Si la sesión pre-abierta caducó en hardware (400/403/404), reabrir canal una vez en caliente
          if (
            reusedPreOpenedSession &&
            sessionReopenRetries < 1 &&
            !clientDisconnected &&
            (response.statusCode === 400 || response.statusCode === 403 || response.statusCode === 404 || response.statusCode === 503)
          ) {
            sessionReopenRetries++;
            reusedPreOpenedSession = false;
            activeReq.__superseded = true;
            try { response.resume(); activeReq.destroy(); } catch {}
            (async () => {
              try {
                const newSess = await openTwoWayChannel(true);
                deviceUrl = newSess ? `${baseIsapi}/audioData?sessionId=${newSess}` : `${baseIsapi}/audioData`;
                const refreshedAuth = this.buildDigestAuthHeader('PUT', deviceUrl, target.user, target.pass);
                if (refreshedAuth && !settled) {
                  openPutAudioStream(refreshedAuth, true);
                  return;
                }
              } catch (reopenErr: any) {
                finalize(reject, reopenErr);
                return;
              }
            })();
            return;
          }

          let responseData = '';
          response.on('data', (chunk: Buffer) => {
            responseData += chunk.toString();
          });
          response.on('end', () => {
            if (activeReq.__superseded || settled) return;
            if (response.statusCode >= 200 && response.statusCode < 300) {
              finalize(resolve, {
                ok: true,
                mensaje: 'Audio transmitido al dispositivo',
                detalle: { target: deviceHost, via: target.via, status: response.statusCode },
                operador: operator || null,
              });
            } else {
              if (response.statusCode === 401) {
                this.digestChallengeCache.delete(new URL(deviceUrl).host);
              }
              finalize(reject, new Error(`El dispositivo respondió con estado ${response.statusCode}: ${responseData.substring(0, 200)}`));
            }
          });
        });

        activeReq.on('socket', (sock: any) => {
          try { sock.setNoDelay(true); } catch {}
        });

        activeReq.on('error', (err: any) => {
          if (activeReq.__superseded || settled) return;
          if (clientDisconnected || (audioStream as any).clientDisconnected || (audioStream as any).aborted) {
            finalize(resolve, {
              ok: true,
              mensaje: 'Transmisión finalizada',
              detalle: { target: deviceHost, via: target.via, status: 'closed' },
              operador: operator || null,
            });
            return;
          }
          this.logger.error(`❌ [AUDIO-IN] Error en conexión PUT audioData: ${err.message}`);
          finalize(reject, err);
        });

        req = activeReq;

        if (replayRecent && recentG711Chunks.length > 0) {
          for (const c of recentG711Chunks) {
            try { activeReq.write(c); } catch {}
          }
        }
      };

      if (!isRawMulaw) {
        ffmpeg = spawn(this.getFfmpegBinary(), [
          '-hide_banner',
          '-loglevel', 'warning',
          '-fflags', '+nobuffer+flush_packets',
          '-flags', 'low_delay',
          '-probesize', '256',
          '-analyzeduration', '0',
          '-f', 'webm',
          '-i', 'pipe:0',
          '-ac', '1',
          '-ar', '8000',
          '-c:a', audioFormat === 'alaw' ? 'pcm_alaw' : 'pcm_mulaw',
          '-af', 'highpass=f=180,lowpass=f=3500,acompressor=threshold=-18dB:ratio=3:attack=5:release=120,volume=1.5,alimiter=limit=0.93',
          '-f', audioFormat,
          '-flush_packets', '1',
          'pipe:1',
        ]);
      } else {
        this.logger.log(`⚡ [AUDIO-IN] Modo NATIVO Directo G.711 (${audioFormat}) activado (0ms FFmpeg Bypass)`);
      }

      openPutAudioStream(currentAuthHeader, false);

      if (isRawMulaw) {
        audioStream.on('data', (chunk: Buffer) => writeOutboundAudio(chunk));
        audioStream.on('end', () => {
          if (!settled) {
            finalize(resolve, {
              ok: true,
              mensaje: 'Transmisión finalizada',
              detalle: { target: deviceHost, via: target.via, status: 'completed' },
              operador: operator || null,
            });
          }
        });
      } else if (ffmpeg) {
        ffmpeg.stdout.on('data', (chunk: Buffer) => writeOutboundAudio(chunk));
        const ffmpegErrors: Buffer[] = [];
        ffmpeg.stderr.on('data', (chunk: Buffer) => {
          ffmpegErrors.push(Buffer.from(chunk));
          this.logger.debug(`[AUDIO-IN] ffmpeg stderr: ${chunk.toString()}`);
        });
        ffmpeg.on('error', (error: any) => {
          if (clientDisconnected || (audioStream as any).aborted) {
            finalize(resolve, { ok: true, mensaje: 'Transmisión finalizada' });
            return;
          }
          finalize(reject, error);
        });
        ffmpeg.on('close', (code: number) => {
          if (!settled) {
            if (code === 0 || clientDisconnected || (audioStream as any).aborted) {
              finalize(resolve, {
                ok: true,
                mensaje: 'Transmisión finalizada',
                detalle: { target: deviceHost, via: target.via, status: 'closed' },
                operador: operator || null,
              });
              return;
            }
            const message = Buffer.concat(ffmpegErrors).toString('utf8') || `ffmpeg terminó con código ${code}`;
            finalize(reject, new Error(message));
          }
        });
        audioStream.pipe(ffmpeg.stdin);
      }

      // Notificar al cliente web que el socket ISAPI está listo para recibir voz en tiempo real
      if (onReady) {
        try { onReady(); } catch {}
      }

      audioStream.on('error', (error: any) => {
        if (clientDisconnected || (audioStream as any).aborted) {
          finalize(resolve, { ok: true, mensaje: 'Transmisión finalizada' });
          return;
        }
        finalize(reject, error);
      });
    });
  }

  private async relayAudioToDeviceDahua(
    audioStream: NodeJS.ReadableStream,
    target: { host: string; port: number; user: string; pass: string; via: string; rtspPort?: number; sdkPort?: number; sipPort?: number; rtpPort?: number },
    deviceId?: string,
    operator?: any,
    audioFormatInput?: string,
    onReady?: () => void,
  ): Promise<any> {
    this.logger.log(`🎙️ [AUDIO-IN-DAHUA] Transmitiendo voz hacia Dahua en ${target.host} (Port: ${target.port}, SdkPort: ${target.sdkPort || 'auto'}, fmt=${audioFormatInput || 'webm'})...`);

    const rtspPort = target.rtspPort || (target.port >= 10000 ? 30000 + (target.port % 10000) : 554);
    let readyNotified = false;
    const notifyReadyOnce = () => {
      if (readyNotified) return;
      readyNotified = true;
      if (onReady) {
        try { onReady(); } catch {}
      }
    };

    // 1. PRIORIDAD 1: ONVIF Profile T RTSP Audio Backchannel (trackID=5)
    if (this.dahuaService) {
      try {
        const rtspOk = await this.dahuaService.relayAudioRtspBackchannel(
          audioStream,
          target.host,
          rtspPort,
          target.user,
          target.pass,
          audioFormatInput,
          notifyReadyOnce,
        );
        if (rtspOk) {
          return {
            ok: true,
            mensaje: 'Audio transmitido al altavoz Dahua por ONVIF RTSP Backchannel (trackID=5)',
            detalle: { target: `${target.host}:${rtspPort}`, via: 'ONVIF RTSP Backchannel (trackID=5)' },
            operador: operator || null,
          };
        }
      } catch (rtspErr: any) {
        this.logger.warn(`⚠️ [AUDIO-IN-DAHUA] RTSP Backchannel error: ${rtspErr.message}, probando fallback NetSDK...`);
      }
    }

    notifyReadyOnce();

    // 2. FALLBACK 2: NetSDK TCP
    if (this.dahuaService) {
      try {
        const netSdkResult = await this.dahuaService.relayAudioNetSDK(
          audioStream,
          target.host,
          target.port,
          target.user,
          target.pass,
          target.sdkPort,
        );
        if (netSdkResult) {
          return {
            ok: true,
            mensaje: 'Audio transmitido al altavoz Dahua por NetSDK TCP (SmartPSS mode)',
            detalle: { target: `${target.host}:${target.sdkPort || target.port}`, via: 'NetSDK TCP (SmartPSS mode)' },
            operador: operator || null,
          };
        }
      } catch (sdkErr: any) {
        this.logger.warn(`⚠️ [AUDIO-IN-DAHUA] NetSDK Talk error: ${sdkErr.message}, probando fallback SIP...`);
      }
    }

    // 3. FALLBACK SECUNDARIO: SIP / RTP nativo si NetSDK no estuvo disponible
    const sipPort = target.sipPort || (target.port >= 10000 ? 50000 + (target.port % 10000) : 5060);
    const rtpPort = target.rtpPort || (target.port >= 10000 ? 40000 + (target.port % 10000) : 15000);

    if (this.dahuaSipService) {
      try {
        const targetDomain = (target as any).localIp ? `${(target as any).localIp}:5060` : undefined;
        const sipOk = await this.dahuaSipService.relayAudioToDahuaSip(
          audioStream,
          target.host,
          sipPort,
          rtpPort,
          '8001',
          targetDomain,
        );
        if (sipOk) {
          return {
            ok: true,
            mensaje: 'Audio transmitido al altavoz Dahua por protocolo SIP (RTP G.711A)',
            detalle: { target: `${target.host}:${sipPort}`, via: 'SIP/RTP UDP' },
            operador: operator || null,
          };
        }
      } catch (sipErr: any) {
        this.logger.warn(`⚠️ [AUDIO-IN-DAHUA] SIP Talk error: ${sipErr.message}`);
      }
    }

    return {
      ok: false,
      mensaje: 'No se pudo iniciar la sesión de transmisión de audio hacia el terminal Dahua',
    };
  }

  async relayAudioFromDevice(
    res: any,
    targetIp: string,
    deviceId?: string,
  ): Promise<any> {
    const target = await this.resolveAudioNetworkTarget(targetIp, deviceId);

    if (target.isDahua) {
      return this.relayAudioFromDeviceDahua(res, target);
    }

    const baseIsapi = `http://${target.host}:${target.port}/ISAPI/System/TwoWayAudio/channels/${this.audioTalkChannelId}`;

    this.logger.log(`🔊 [AUDIO-OUT] Target resolved: host=${target.host}:${target.port}, user=${target.user}, passLength=${target.pass?.length || 0}`);

    // Limpiar caché de Digest para evitar nonces obsoletos que causen bloqueos 401 en el dispositivo
    const deviceHost = `${target.host}:${target.port}`;
    this.digestChallengeCache.delete(deviceHost);
    this.digestChallengeCache.delete(target.host);

    const isapiHeaders = {
      'Content-Type': 'application/xml',
      'Accept': 'application/xml',
    };

    // 0. Cerrar canal previo que pueda haber quedado abierto (ignorar errores)
    try {
      await this.executeDigestAuth('PUT', `${baseIsapi}/close`, target.user, target.pass, '', 'text', 15000, isapiHeaders);
    } catch {}

    // 1. Detectar codec soportado por el dispositivo (usando caché para comunicación inmediata)
    let audioFormat = 'mulaw'; // default G.711 μ-law
    const cachedCodec = this.deviceCodecCache.get(deviceHost);
    if (cachedCodec) {
      audioFormat = cachedCodec;
      this.logger.log(`[AUDIO-OUT] Dispositivo usa codec cacheado: G.711 ${audioFormat}`);
    } else {
      try {
        const capResult = await this.executeDigestAuth(
          'GET', baseIsapi, target.user, target.pass, null, 'text', 15000, isapiHeaders
        );
        const capText = typeof capResult === 'string' ? capResult : JSON.stringify(capResult);
        if (/G\.711alaw|alaw/i.test(capText)) {
          audioFormat = 'alaw';
        }
        this.deviceCodecCache.set(deviceHost, audioFormat);
        this.logger.log(`[AUDIO-OUT] Codec de dispositivo detectado y cacheado: G.711 ${audioFormat}`);
      } catch (capErr) {
        this.logger.debug(`[AUDIO-OUT] No se pudo detectar codec, usando μ-law por defecto: ${capErr.message}`);
      }
    }

    // 2. Abrir el canal de audio
    const openPayload = `<?xml version="1.0" encoding="UTF-8"?>
<TwoWayAudioChannel version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
  <id>${this.audioTalkChannelId}</id>
  <audioCompressionType>${audioFormat === 'alaw' ? 'G.711alaw' : 'G.711ulaw'}</audioCompressionType>
</TwoWayAudioChannel>`;

    try {
      this.logger.log(`🔊 [AUDIO-OUT] Abriendo canal de audio en ${target.host}:${target.port}`);
      await this.executeDigestAuth('PUT', `${baseIsapi}/open`, target.user, target.pass, openPayload, 'text', 15000, isapiHeaders);
      this.logger.log(`✅ [AUDIO-OUT] Canal de audio abierto correctamente`);
    } catch (openErr) {
      this.logger.error(`❌ [AUDIO-OUT] FALLO al abrir canal de audio: ${openErr.message}`);
      if (!res.headersSent) {
        res.status(502).send(`Error al abrir canal de audio: ${openErr.message}`);
      }
      return;
    }

    const deviceUrl = `${baseIsapi}/audioData`;

    this.logger.log(`[AUDIO-OUT] Solicitando audio de ${target.host}:${target.port} (${target.via})`);

    // 3. Calentar el Digest Auth
    await this.ensureDigestChallenge(deviceUrl, target.user, target.pass);
    let authHeader = this.buildDigestAuthHeader('GET', deviceUrl, target.user, target.pass);
    if (!authHeader) {
      this.logger.warn(`⚠️ [AUDIO-OUT] No hay nonce cached, calentando Digest Auth...`);
      await this.ensureDigestChallenge(`http://${target.host}:${target.port}/ISAPI/System/deviceInfo`, target.user, target.pass);
      await this.ensureDigestChallenge(deviceUrl, target.user, target.pass);
      authHeader = this.buildDigestAuthHeader('GET', deviceUrl, target.user, target.pass);
      if (!authHeader) {
        this.logger.error(`❌ [AUDIO-OUT] No se pudo construir Digest Auth`);
        if (!res.headersSent) {
          res.status(500).send('Error de autenticación con el dispositivo');
        }
        return;
      }
    }

    // 4. ffmpeg: convierte G.711 crudo del dispositivo → MP3 ultra-baja latencia con filtro de voz clara para el navegador
    const ffmpeg = spawn(this.getFfmpegBinary(), [
      '-hide_banner',
      '-loglevel', 'warning',
      '-fflags', '+nobuffer+flush_packets',
      '-flags', 'low_delay',
      '-probesize', '32',
      '-analyzeduration', '0',
      '-f', audioFormat,       // mulaw o alaw según detección
      '-ar', '8000',
      '-ac', '1',
      '-i', 'pipe:0',
      '-af', 'highpass=f=170,lowpass=f=3600,acompressor=threshold=-22dB:ratio=3:attack=5:release=120,volume=1.6,alimiter=limit=0.95',
      '-c:a', 'libmp3lame',
      '-b:a', '64k',
      '-ar', '24000',
      '-flush_packets', '1',
      '-f', 'mp3',
      'pipe:1',
    ]);

    let settled = false;
    const finalize = async () => {
      if (settled) return;
      settled = true;
      try { ffmpeg.stdin.destroy(); } catch {}
      try { ffmpeg.stdout.destroy(); } catch {}
      try { ffmpeg.kill('SIGKILL'); } catch {}

      // Cerrar el canal de audio en el dispositivo
      try {
        this.logger.debug(`[AUDIO-OUT] Cerrando canal de audio en ${target.host}:${target.port}`);
        await this.executeDigestAuth('PUT', `${baseIsapi}/close`, target.user, target.pass, '', 'text', 4000, isapiHeaders);
        this.logger.log(`✅ [AUDIO-OUT] Canal de audio cerrado`);
      } catch (closeErr) {
        this.logger.warn(`⚠️ [AUDIO-OUT] Error al cerrar canal de audio: ${closeErr.message}`);
      }
    };

    // ffmpeg stderr logging
    ffmpeg.stderr.on('data', (chunk) => {
      this.logger.debug(`[AUDIO-OUT] ffmpeg stderr: ${chunk.toString()}`);
    });
    ffmpeg.on('error', (err) => {
      this.logger.error(`❌ [AUDIO-OUT] ffmpeg error: ${err.message}`);
      finalize();
    });

    res.set({
      'Content-Type': 'audio/mpeg',
      'Transfer-Encoding': 'chunked',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
      'Access-Control-Allow-Origin': '*',
    });

    res.on('close', () => {
      this.logger.debug(`[AUDIO-OUT] Cliente finalizó conexión, limpiando subprocesos`);
      finalize();
    });

    ffmpeg.stdout.pipe(res);

    // 5. Conectar al stream de audio del dispositivo y enlazarlo a ffmpeg.stdin
    axios
      .request({
        method: 'GET',
        url: deviceUrl,
        headers: {
          Authorization: authHeader,
          'User-Agent': 'PROLISEG-ControlAcceso/1.0',
        },
        responseType: 'stream',
        timeout: 300000,
      })
      .then((response) => {
        this.logger.log(`✅ [AUDIO-OUT] Stream de audio conectado (status ${response.status})`);
        response.data.pipe(ffmpeg.stdin);
        response.data.on('error', (err) => {
          this.logger.error(`[AUDIO-OUT] Error en el stream de la cámara: ${err.message}`);
          finalize();
        });
        response.data.on('end', () => {
          this.logger.debug(`[AUDIO-OUT] Stream de audio del dispositivo terminó`);
          finalize();
        });
      })
      .catch((err) => {
        this.logger.error(`❌ [AUDIO-OUT] Error al conectar con el stream de la cámara: ${err.message}`);
        if (err.response?.status === 401) {
          this.logger.error(`❌ [AUDIO-OUT] Autenticación rechazada (401). Limpiando cache Digest.`);
          const host = new URL(deviceUrl).host;
          this.digestChallengeCache.delete(host);
        }
        finalize();
      });
  }

  private async relayAudioFromDeviceDahua(
    res: any,
    target: { host: string; port: number; user: string; pass: string; via: string; rtspPort?: number; sdkPort?: number; sipPort?: number; rtpPort?: number },
  ): Promise<any> {
    const isVpn = this.isVpnIp(target.host);
    const rtspPort = target.rtspPort && target.rtspPort !== 554
      ? target.rtspPort
      : (target.port >= 10000 ? (30000 + (target.port % 10000)) : (target.rtspPort || 554));

    this.logger.log(`🔊 [AUDIO-OUT-DAHUA] Escuchando audio desde Dahua en ${target.host}:${target.port} (SIP port: ${target.sipPort || 5060}, RTP: ${target.rtpPort || 15000}, SDK: ${target.sdkPort || 37777})`);

    try {
      // Los headers de audio/mpeg se asignan únicamente cuando el stream de audio empieza a fluir
      // para evitar colisiones de Content-Length si se envía respuesta JSON de fallback.

      // 1. Intentar protocolo SIP nativo del terminal Dahua (vía de audio principal para intercomunicadores ASI3203E-W)
      if (this.dahuaSipService) {
        this.logger.log(`⚡ [AUDIO-OUT-DAHUA] Iniciando sesión SIP para escuchar micrófono Dahua...`);
        const sipStarted = await this.streamDahuaSipAudio(res, target);
        if (sipStarted) return;
        this.logger.warn(`⚠️ [AUDIO-OUT-DAHUA] SIP no produjo datos, probando fallback RTSP/NetSDK...`);
      }

      // 2. Si el dispositivo está detrás de VPN NAT, intentar RTSP
      if (isVpn) {
        this.logger.log(`⚡ [AUDIO-OUT-DAHUA] Probando RTSP directo en puerto ${rtspPort}`);
        const rtspStarted = await this.streamDahuaRtspAudio(res, target, rtspPort);
        if (rtspStarted) return;

        this.logger.warn(`⚠️ [AUDIO-OUT-DAHUA] RTSP no produjo datos, intentando NetSDK Listen como fallback...`);
        const netSdkStarted = await this.streamDahuaNetSdkAudio(res, target);
        if (netSdkStarted) return;
      } else {
        // En LAN local, intentar NetSDK Listen
        const netSdkStarted = await this.streamDahuaNetSdkAudio(res, target);
        if (netSdkStarted) return;

        this.logger.warn(`⚠️ [AUDIO-OUT-DAHUA] NetSDK Listen no disponible, intentando RTSP como fallback...`);
        const rtspStarted = await this.streamDahuaRtspAudio(res, target, rtspPort);
        if (rtspStarted) return;
      }

      if (!res.headersSent) {
        res.status(404).send({ ok: false, mensaje: 'Audio en vivo no disponible en este modelo Dahua' });
      }
    } catch (err: any) {
      this.logger.warn(`⚠️ [AUDIO-OUT-DAHUA] No se pudo obtener audio stream de Dahua: ${err.message}`);
      if (!res.headersSent) {
        res.status(404).send({ ok: false, mensaje: 'Audio en vivo no disponible en este modelo Dahua' });
      }
    }
  }

  private async streamDahuaSipAudio(
    res: any,
    target: { host: string; port: number; user: string; pass: string; sipPort?: number; rtpPort?: number },
  ): Promise<boolean> {
    if (!this.dahuaSipService) return false;

    const sipPort = target.sipPort || (target.port >= 10000 ? 50000 + (target.port % 10000) : 5060);
    const rtpPort = target.rtpPort || (target.port >= 10000 ? 40000 + (target.port % 10000) : 15000);

    return new Promise(async (resolve) => {
      let resolved = false;
      let hasSentData = false;
      let ffmpegProcess: any = null;

      const finish = (result: boolean) => {
        if (!resolved) {
          resolved = true;
          resolve(result);
        }
      };

      try {
        const targetDomain = (target as any).localIp ? `${(target as any).localIp}:5060` : undefined;
        const sipSession = await this.dahuaSipService.openDahuaSipListenSession(
          target.host,
          sipPort,
          rtpPort,
          '8001',
          (pcmAlawChunk: Buffer) => {
            if (ffmpegProcess && !ffmpegProcess.killed && ffmpegProcess.stdin?.writable) {
              try {
                ffmpegProcess.stdin.write(pcmAlawChunk);
              } catch {}
            }
          },
          targetDomain,
        );

        if (!sipSession) {
          return finish(false);
        }

        this.logger.log(`🎉 [AUDIO-OUT-DAHUA-SIP] Sesión SIP negociada, iniciando transcodificador MP3`);

        ffmpegProcess = spawn(this.getFfmpegBinary(), [
          '-hide_banner',
          '-loglevel', 'warning',
          '-f', 'alaw',
          '-ar', '8000',
          '-ac', '1',
          '-i', 'pipe:0',
          '-c:a', 'libmp3lame',
          '-b:a', '64k',
          '-ar', '44100',
          '-ac', '1',
          '-f', 'mp3',
          'pipe:1',
        ]);

        ffmpegProcess.stdout.on('data', () => {
          if (!hasSentData) {
            hasSentData = true;
            this.logger.log(`🎉 [AUDIO-OUT-DAHUA-SIP] Transmitiendo audio MP3 en tiempo real desde Dahua SIP`);
            finish(true);
          }
        });

        ffmpegProcess.stdout.pipe(res);

        ffmpegProcess.stderr.on('data', (chunk: any) => {
          this.logger.debug(`[AUDIO-OUT-DAHUA-SIP] ffmpeg: ${chunk.toString().trim()}`);
        });

        ffmpegProcess.on('error', (err: any) => {
          this.logger.warn(`⚠️ [AUDIO-OUT-DAHUA-SIP] ffmpeg error: ${err.message}`);
          if (!hasSentData) finish(false);
        });

        ffmpegProcess.on('exit', () => {
          if (!hasSentData) finish(false);
          else if (!res.writableEnded) res.end();
        });

        const timeout = setTimeout(() => {
          if (!hasSentData) {
            finish(false);
          }
        }, 4000);

        res.on('close', () => {
          clearTimeout(timeout);
          this.logger.log(`🔇 [AUDIO-OUT-DAHUA-SIP] Cliente cerró conexión de audio SIP`);
          try { sipSession.stop(); } catch {}
          try { ffmpegProcess?.stdin?.end(); } catch {}
          try { ffmpegProcess?.kill('SIGKILL'); } catch {}
        });
      } catch (err: any) {
        this.logger.warn(`⚠️ [AUDIO-OUT-DAHUA-SIP] Error al iniciar SIP: ${err.message}`);
        finish(false);
      }
    });
  }

  private async streamDahuaRtspAudio(
    res: any,
    target: { host: string; port: number; user: string; pass: string; rtspPort?: number },
    rtspPort: number,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      let resolved = false;
      const finish = (result: boolean) => {
        if (!resolved) {
          resolved = true;
          resolve(result);
        }
      };

      const encodedPass = encodeURIComponent(target.pass);

      // Asegurar en background que el canal de audio esté habilitado en Dahua vía CGI
      if (this.dahuaService) {
        this.dahuaService.asegurarFormatoH264(target.host, target.port, target.user, target.pass).catch(() => {});
      }

      // En terminales Dahua (ASI3203E), MainFormat[0] (subtype=0) es el stream activo principal con audio
      const rtspUrl0 = `rtsp://${target.user}:${encodedPass}@${target.host}:${rtspPort}/cam/realmonitor?channel=1&subtype=0`;

      let currentFfmpeg = spawn(this.getFfmpegBinary(), [
        '-hide_banner',
        '-loglevel', 'warning',
        '-rtsp_transport', 'tcp',
        '-i', rtspUrl0,
        '-vn',
        '-acodec', 'libmp3lame',
        '-ab', '128k',
        '-ar', '44100',
        '-ac', '1',
        '-af', 'aresample=44100:async=1',
        '-f', 'mp3',
        'pipe:1',
      ]);

      this.logger.log(`🔊 [AUDIO-OUT-DAHUA-RTSP] ffmpeg RTSP->MP3 iniciado hacia ${target.host}:${rtspPort} (subtype=1)`);

      let hasSentData = false;

      currentFfmpeg.stdout.on('data', () => {
        if (!hasSentData) {
          hasSentData = true;
          this.logger.log(`🎉 [AUDIO-OUT-DAHUA-RTSP] Recibiendo stream de audio MP3 desde Dahua ${target.host}:${rtspPort}`);
          if (!res.headersSent) {
            res.set({
              'Content-Type': 'audio/mpeg',
              'Cache-Control': 'no-cache, no-store, must-revalidate',
              'Pragma': 'no-cache',
              'Expires': '0',
              'Access-Control-Allow-Origin': '*',
            });
          }
          finish(true);
        }
      });

      currentFfmpeg.stdout.pipe(res, { end: false });

      currentFfmpeg.stderr.on('data', (chunk) => {
        this.logger.debug(`[AUDIO-OUT-DAHUA-RTSP] ffmpeg stderr: ${chunk.toString().trim()}`);
      });

      currentFfmpeg.on('error', (err) => {
        this.logger.warn(`⚠️ [AUDIO-OUT-DAHUA-RTSP] ffmpeg error: ${err.message}`);
        if (!hasSentData) finish(false);
      });

      currentFfmpeg.on('exit', (code) => {
        if (!hasSentData && !res.writableEnded) {
          this.logger.log(`🔄 [AUDIO-OUT-DAHUA-RTSP] subtype=1 cerró sin datos. Reintentando con subtype=0 en ${target.host}:${rtspPort}`);
          const rtspUrl1 = `rtsp://${target.user}:${encodedPass}@${target.host}:${rtspPort}/cam/realmonitor?channel=1&subtype=0`;
          const ffmpeg1 = spawn(this.getFfmpegBinary(), [
            '-hide_banner',
            '-loglevel', 'warning',
            '-rtsp_transport', 'tcp',
            '-i', rtspUrl1,
            '-vn',
            '-acodec', 'libmp3lame',
            '-ab', '128k',
            '-ar', '44100',
            '-ac', '1',
            '-af', 'aresample=44100:async=1',
            '-f', 'mp3',
            'pipe:1',
          ]);
          currentFfmpeg = ffmpeg1;

          ffmpeg1.stdout.on('data', () => {
            if (!hasSentData) {
              hasSentData = true;
              this.logger.log(`🎉 [AUDIO-OUT-DAHUA-RTSP] Recibiendo stream de audio MP3 (subtype=1) desde ${target.host}:${rtspPort}`);
              finish(true);
            }
          });

          ffmpeg1.stdout.pipe(res, { end: false });

          ffmpeg1.on('error', () => {
            if (!hasSentData) finish(false);
          });

          ffmpeg1.on('exit', () => {
            if (!hasSentData) {
              finish(false);
            } else if (!res.writableEnded) {
              res.end();
            }
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      });

      // Timeout de seguridad de 5 segundos por si RTSP cuelga sin enviar paquetes
      const timeout = setTimeout(() => {
        if (!hasSentData) {
          this.logger.warn(`⏱️ [AUDIO-OUT-DAHUA-RTSP] Timeout esperando datos de audio RTSP`);
          try { currentFfmpeg?.kill('SIGKILL'); } catch {}
          finish(false);
        }
      }, 5000);

      res.on('close', () => {
        clearTimeout(timeout);
        this.logger.log(`🔇 [AUDIO-OUT-DAHUA] Conexión de audio cerrada por el cliente`);
        try { currentFfmpeg?.kill('SIGKILL'); } catch {}
      });
    });
  }

  private async streamDahuaNetSdkAudio(
    res: any,
    target: { host: string; port: number; user: string; pass: string; sdkPort?: number },
  ): Promise<boolean> {
    if (!this.dahuaService) return false;

    try {
      let ffmpegProcess: any = null;
      const netSdkSession = await this.dahuaService.openDahuaListenSession(
        target.host,
        target.port,
        target.user,
        target.pass,
        target.sdkPort,
        (chunk: Buffer) => {
          if (ffmpegProcess && !ffmpegProcess.killed && ffmpegProcess.stdin?.writable) {
            try {
              ffmpegProcess.stdin.write(chunk);
            } catch {}
          }
        },
      );

      if (!netSdkSession) return false;

      this.logger.log(`🎉 [AUDIO-OUT-DAHUA] Sesión NetSDK activa para capturar audio del micrófono Dahua`);
      ffmpegProcess = spawn(this.getFfmpegBinary(), [
        '-hide_banner',
        '-loglevel', 'warning',
        '-f', 'alaw',
        '-ar', '8000',
        '-ac', '1',
        '-i', 'pipe:0',
        '-c:a', 'libmp3lame',
        '-b:a', '64k',
        '-ar', '44100',
        '-ac', '1',
        '-f', 'mp3',
        'pipe:1',
      ]);

      ffmpegProcess.stdout.pipe(res);

      ffmpegProcess.stderr.on('data', (chunk: any) => {
        this.logger.debug(`[AUDIO-OUT-DAHUA-NETSDK] ffmpeg: ${chunk.toString().trim()}`);
      });

      ffmpegProcess.on('error', (err: any) => {
        this.logger.warn(`⚠️ [AUDIO-OUT-DAHUA-NETSDK] ffmpeg error: ${err.message}`);
      });

      res.on('close', () => {
        this.logger.log(`🔇 [AUDIO-OUT-DAHUA] Cliente cerró conexión de audio (NetSDK)`);
        try { netSdkSession?.stop(); } catch {}
        try { ffmpegProcess?.stdin?.end(); } catch {}
        try { ffmpegProcess?.kill('SIGKILL'); } catch {}
      });

      return true;
    } catch (sdkErr: any) {
      this.logger.warn(`⚠️ [AUDIO-OUT-DAHUA] NetSDK Listen error: ${sdkErr.message}`);
      return false;
    }
  }

  private isVpnIp(ip: string): boolean {
    return /^10\./.test(ip);
  }

  private isPrivateIp(ip: string): boolean {
    return /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(ip);
  }

  private async registrarResultadoPuerta(
    ip: string,
    doorId: number,
    command: 'abrir' | 'cerrar' | 'siempre-abierta' | 'siempre-cerrada' | 'reiniciar',
    deviceId: string | undefined,
    resultado: { ok: boolean; mensaje: string; marca?: string; detalle?: any },
    operator?: any,
  ) {
    if (!resultado.ok) return resultado;

    try {
      let device: any = null;
      if (deviceId) {
        const { data } = await this.supabase
          .getClient()
          .from('dispositivos_iot')
          .select('id, nombre_identificador, ip_direccion')
          .eq('id', deviceId)
          .maybeSingle();
        device = data;
      }

      if (!device) {
        const { data } = await this.supabase
          .getClient()
          .from('dispositivos_iot')
          .select('id, nombre_identificador, ip_direccion')
          .eq('ip_direccion', ip)
          .maybeSingle();
        device = data;
      }

      if (device?.id) {
        const operatorName = operator?.nombre_completo || operator?.name || 'Operador Central';
        const operatorDoc = operator?.cedula || 'CENTRAL';

        // Only include persona info for door open/close commands
        const isDoorCommand = ['abrir', 'cerrar', 'siempre-abierta', 'siempre-cerrada'].includes(command);
        const eventPayload: any = {
          dispositivo_id: device.id,
          nombre_dispositivo: device.nombre_identificador || ip,
          tipo_evento: this.mapDoorCommandToEvent(command),
          metodo_acceso: 'remoto',
          timestamp: new Date().toISOString(),
          detalles_raw: {
            origen: 'comando_backend',
            command,
            doorId,
            marca: resultado.marca,
            mensaje: resultado.mensaje,
            operador: {
              id: operator?.id || null,
              nombre: operatorName,
            }
          }
        };
        // Add persona info only for door commands
        if (isDoorCommand) {
          eventPayload.nombre_persona = `Abierto por ${operatorName}`;
          eventPayload.documento_persona = operatorDoc;
        }
        this.devicePoller.guardarEventoManual(eventPayload);
      }
    } catch (eventError) {
      this.logger.warn(`⚠️ [PUERTA] Comando ejecutado, pero no se pudo registrar evento: ${eventError.message}`);
    }

    return resultado;
  }

  private mapDoorCommandToEvent(command: string): string {
    if (command === 'abrir' || command === 'siempre-abierta') return 'puerta_abierta';
    if (command === 'cerrar' || command === 'siempre-cerrada') return 'puerta_cerrada';
    return 'cmd_usuario';
  }

  // ─── HIKVISION ────────────────────────────────────────────────────────────

  private async controlPuertaHikvision(
    ip: string, port: number, doorId: number,
    command: string, user: string, pass: string
  ): Promise<{ ok: boolean; mensaje: string; marca: string; detalle?: any }> {
    const base = `http://${ip}:${port}`;
    const endpoint = `${base}/ISAPI/AccessControl/RemoteControl/door/${doorId}`;
    const cmd = this.mapHikvisionDoorCommand(command);
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<RemoteControlDoor version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
  <cmd>${cmd}</cmd>
</RemoteControlDoor>`;

    const response = await this.executeDigestAuthRequest(
      'PUT',
      endpoint,
      user,
      pass,
      body,
      'text',
      10000,
      {
        'Content-Type': 'application/xml',
        'Accept': 'application/xml,text/xml,*/*',
        'If-Modified-Since': '0',
      }
    );

    const parsed = this.parseHikvisionDoorResponse(response.data);
    if (!parsed.ok) {
      throw new Error(`Hikvision rechazo "${command}": ${parsed.message}`);
    }

    this.logger.log(`[HIKVISION] Puerta ${doorId} -> ${cmd} OK en ${ip}:${port}`);
    return {
      ok: true,
      mensaje: `Puerta ${doorId} ejecuto "${command}" correctamente (Hikvision)`,
      marca: 'Hikvision',
      detalle: {
        cmd,
        statusCode: parsed.statusCode,
        statusString: parsed.statusString,
        subStatusCode: parsed.subStatusCode,
        raw: parsed.raw,
      },
    };

    /*
    const auth = { username: user, password: pass };
    const cfg = { auth, timeout: 8000 };

    let url: string;
    let body: string;

    switch (command) {
      case 'abrir':
        // Pulso de apertura: abre la puerta por el tiempo configurado en la cámara
        url = `${base}/ISAPI/AccessControl/door/capabilities`;
        body = `<?xml version="1.0" encoding="UTF-8"?>
<RemoteControlDoor>
  <doorIndex>${doorId}</doorIndex>
  <controlType>open</controlType>
</RemoteControlDoor>`;
        await axios.put(`${base}/ISAPI/AccessControl/RemoteControl/door/${doorId}`, body, {
          ...cfg,
          headers: { 'Content-Type': 'application/xml' }
        });
        this.logger.log(`✅ [HIKVISION] Puerta ${doorId} ABIERTA en ${ip}:${port}`);
        return { ok: true, mensaje: `Puerta ${doorId} abierta correctamente (Hikvision)`, marca: 'Hikvision' };

      case 'cerrar':
        // Forzar cierre (normalState)
        await axios.put(`${base}/ISAPI/AccessControl/RemoteControl/door/${doorId}`,
          `<?xml version="1.0" encoding="UTF-8"?>
<RemoteControlDoor>
  <doorIndex>${doorId}</doorIndex>
  <controlType>close</controlType>
</RemoteControlDoor>`,
          { ...cfg, headers: { 'Content-Type': 'application/xml' } }
        );
        this.logger.log(`✅ [HIKVISION] Puerta ${doorId} CERRADA en ${ip}:${port}`);
        return { ok: true, mensaje: `Puerta ${doorId} cerrada correctamente (Hikvision)`, marca: 'Hikvision' };

      case 'siempre-abierta':
        // Modo Always Open: la puerta permanece abierta hasta nuevo comando
        await axios.put(`${base}/ISAPI/AccessControl/RemoteControl/door/${doorId}`,
          `<?xml version="1.0" encoding="UTF-8"?>
<RemoteControlDoor>
  <doorIndex>${doorId}</doorIndex>
  <controlType>alwaysOpen</controlType>
</RemoteControlDoor>`,
          { ...cfg, headers: { 'Content-Type': 'application/xml' } }
        );
        this.logger.log(`✅ [HIKVISION] Puerta ${doorId} SIEMPRE ABIERTA en ${ip}:${port}`);
        return { ok: true, mensaje: `Puerta ${doorId} en modo SIEMPRE ABIERTA (Hikvision)`, marca: 'Hikvision' };

      case 'siempre-cerrada':
        // Modo Always Closed: bloqueo total, ninguna credencial la abre
        await axios.put(`${base}/ISAPI/AccessControl/RemoteControl/door/${doorId}`,
          `<?xml version="1.0" encoding="UTF-8"?>
<RemoteControlDoor>
  <doorIndex>${doorId}</doorIndex>
  <controlType>alwaysClose</controlType>
</RemoteControlDoor>`,
          { ...cfg, headers: { 'Content-Type': 'application/xml' } }
        );
        this.logger.log(`✅ [HIKVISION] Puerta ${doorId} SIEMPRE CERRADA en ${ip}:${port}`);
        return { ok: true, mensaje: `Puerta ${doorId} en modo SIEMPRE CERRADA (Hikvision)`, marca: 'Hikvision' };

      default:
        throw new Error(`Comando desconocido: ${command}`);
    }
    */
  }

  // ─── DAHUA ────────────────────────────────────────────────────────────────

  private mapHikvisionDoorCommand(command: string): string {
    switch (command) {
      case 'abrir': return 'open';
      case 'cerrar': return 'close';
      case 'siempre-abierta': return 'alwaysOpen';
      case 'siempre-cerrada': return 'alwaysClose';
      default: throw new Error(`Comando desconocido: ${command}`);
    }
  }

  private parseHikvisionDoorResponse(data: any) {
    const raw = typeof data === 'string' ? data : JSON.stringify(data || {});
    const statusCode = this.extractXmlTag(raw, 'statusCode');
    const statusString = this.extractXmlTag(raw, 'statusString');
    const subStatusCode = this.extractXmlTag(raw, 'subStatusCode');
    const errorMsg = this.extractXmlTag(raw, 'errorMsg');
    const normalizedStatus = (statusString || '').toLowerCase();
    const normalizedSubStatus = (subStatusCode || '').toLowerCase();
    const statusOk = !statusCode || statusCode === '0' || statusCode === '1';
    const textOk = normalizedStatus === 'ok' || normalizedSubStatus === 'ok';
    const hasErrorText = /(invalid|error|busy|failed|denied|forbidden)/i.test(raw);

    return {
      ok: statusOk && (textOk || !raw.trim()) && !hasErrorText,
      message: errorMsg || subStatusCode || statusString || raw || 'Respuesta vacia del dispositivo',
      statusCode,
      statusString,
      subStatusCode,
      raw,
    };
  }

  private extractXmlTag(xml: string, tag: string): string | undefined {
    const match = xml.match(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, 'i'));
    return match?.[1]?.trim();
  }

  private async controlPuertaDahua(
    ip: string, port: number, doorId: number,
    command: string, user: string, pass: string,
    sdkPort?: number
  ): Promise<{ ok: boolean; mensaje: string; marca: string; detalle?: any }> {
    const validCommands = ['abrir', 'cerrar', 'siempre-abierta', 'siempre-cerrada'];
    const cmd = validCommands.includes(command) ? (command as any) : 'abrir';
    return this.dahuaService.controlPuerta(ip, port, user, pass, cmd, doorId, sdkPort);
  }



  async findAllPersonas(opts: { dispositivoId?: string } = {}) {
    let personaIds: string[] | null = null;

    if (opts.dispositivoId) {
      let allPermisos: any[] = [];
      let from = 0;
      const step = 1000;
      let hasMore = true;
      while (hasMore) {
        const { data: page, error: permisosError } = await this.supabase
          .getClient()
          .from('acceso_permisos_dispositivos')
          .select('persona_id')
          .eq('dispositivo_id', opts.dispositivoId)
          .eq('activo', true)
          .range(from, from + step - 1);

        if (permisosError) throw permisosError;
        if (page && page.length) {
          allPermisos = allPermisos.concat(page);
          if (page.length < step) hasMore = false;
          else from += step;
        } else {
          hasMore = false;
        }
      }
      personaIds = allPermisos.map((permiso: any) => permiso.persona_id).filter(Boolean);
      if (!personaIds.length) return [];
    }

    let personas: any[] = [];
    if (personaIds) {
      const chunkSize = 200;
      for (let i = 0; i < personaIds.length; i += chunkSize) {
        const chunk = personaIds.slice(i, i + chunkSize);
        const { data, error } = await this.supabase
          .getClient()
          .from('personas_gestion_acceso')
          .select('*')
          .in('id', chunk);
        if (error) throw error;
        if (data) personas = personas.concat(data);
      }
      personas.sort((a: any, b: any) => (a.nombre_completo || '').localeCompare(b.nombre_completo || ''));
    } else {
      const { data, error } = await this.supabase
        .getClient()
        .from('personas_gestion_acceso')
        .select('*')
        .order('nombre_completo', { ascending: true })
        .limit(1000);
      if (error) throw error;
      personas = data || [];
    }
    const residentIds = personas
      .filter((p: any) => p.entidad_tipo === 'residente' && p.entidad_id)
      .map((p: any) => p.entidad_id);

    if (residentIds.length > 0) {
      try {
        const { data: residents } = await this.supabase
          .getClient()
          .from('residentes')
          .select('*')
          .in('id', residentIds);

        const { data: vehicles } = await this.supabase
          .getClient()
          .from('residentes_vehiculos')
          .select('*')
          .in('residente_id', residentIds);

        const residentsMap = new Map((residents || []).map((r: any) => [r.id, r]));
        const vehiclesMap = new Map<number, any[]>();
        for (const v of vehicles || []) {
          const list = vehiclesMap.get(v.residente_id) || [];
          list.push(v);
          vehiclesMap.set(v.residente_id, list);
        }

        for (const p of personas) {
          if (p.entidad_tipo === 'residente' && p.entidad_id) {
            const res = residentsMap.get(p.entidad_id);
            if (res) {
              p.residente = {
                ...res,
                vehiculos: vehiclesMap.get(p.entidad_id) || [],
              };
            }
          }
        }
      } catch (err) {
        this.logger.warn(`⚠️ [FIND PERSONAS] No se pudo unir la información de residentes/vehículos: ${err.message}`);
      }
    }

    return this.attachFotosPersonas(personas);
  }

  async createPersona(dto: CreatePersonaAccesoDto) {
    const { dispositivos_ids, foto_base64, ...personaInput } = dto as any;
    const documento = String(personaInput.documento_identidad || personaInput.cedula || '').trim();

    if (!documento) {
      throw new Error('documento_identidad es obligatorio');
    }

    const personaData: any = {
      entidad_tipo: personaInput.entidad_tipo || 'otro',
      entidad_id: personaInput.entidad_id || null,
      nombre_completo: personaInput.nombre_completo || personaInput.nombre,
      documento_identidad: documento,
      lista_estado: personaInput.lista_estado || 'blanca',
      motivo_restriccion: personaInput.motivo_restriccion || null,
      face_id_ref: personaInput.face_id_ref || documento,
      codigo_tarjeta: personaInput.codigo_tarjeta || null,
      pin_seguridad: personaInput.pin_seguridad || null,
      activo: personaInput.activo ?? true,
    };

    // Si se provee correo y crear_usuario no es falso, crear/asegurar cuenta de residente y vincularla
    const correo = personaInput.correo || personaInput.correo_electronico;
    const crearUsuario = personaInput.crear_usuario ?? true;
    if (correo && crearUsuario !== false) {
      try {
        const residentResult = await this.asegurarCuentaResidente({
          cedula: documento,
          nombre_completo: personaData.nombre_completo,
          correo: correo,
          telefono: personaInput.telefono || null,
          telefono2: personaInput.telefono2 || null,
          torre: personaInput.torre || null,
          apartamento: personaInput.apartamento || personaInput.apto || null,
        });

        if (residentResult?.residente?.id) {
          personaData.entidad_tipo = 'residente';
          personaData.entidad_id = residentResult.residente.id;

          // Si tiene datos de vehículo, registrarlos en residentes_vehiculos
          if (personaInput.placa_vehiculo) {
            try {
              const admin = this.supabase.getSupabaseAdminClient();
              const placaNormal = String(personaInput.placa_vehiculo).toUpperCase().trim();
              const { data: existingVeh } = await admin
                .from('residentes_vehiculos')
                .select('id')
                .eq('residente_id', residentResult.residente.id)
                .eq('placa', placaNormal)
                .maybeSingle();

              if (!existingVeh) {
                await admin
                  .from('residentes_vehiculos')
                  .insert({
                    residente_id: residentResult.residente.id,
                    placa: placaNormal,
                    color: personaInput.color_vehiculo || null,
                    tipo_vehiculo: 'carro'
                  });
              }
            } catch (vehErr) {
              this.logger.warn(`⚠️ [VEHICULO AUTO-CREATION] FAILED: ${vehErr.message}`);
            }
          }
        }
      } catch (authErr) {
        this.logger.warn(`⚠️ [RESIDENT AUTO-PROVISION IN CREATE] FAILED for ${documento}: ${authErr.message}`);
      }
    }

    // 1. Crear o actualizar persona
    const { data: persona, error: pError } = await this.supabase
      .getSupabaseAdminClient()
      .from('personas_gestion_acceso')
      .upsert([personaData], { onConflict: 'documento_identidad' })
      .select()
      .single();

    if (pError) throw pError;

    // 2. Guardar rostro capturado si vino desde el frontend (ANTES de vincular/sincronizar para evitar race conditions)
    if (foto_base64) {
      await this.guardarFotoPersona(persona.id, foto_base64).catch((error) => {
        this.logger.warn(`⚠️ [PERSONA] No se pudo guardar foto facial: ${error.message}`);
      });
    }

    // 3. Vincular con dispositivos si existen
    if (dispositivos_ids && dispositivos_ids.length > 0) {
      await this.vincularPersonaDispositivos(persona.id, dispositivos_ids);
    }

    const [personaConFoto] = await this.attachFotosPersonas([persona]);
    return personaConFoto || persona;
  }

  async updatePersona(id: string, body: any) {
    const admin = this.supabase.getSupabaseAdminClient();

    // 1. Obtener la persona actual antes de la actualización
    const { data: persona, error: pErr } = await admin
      .from('personas_gestion_acceso')
      .select('*')
      .eq('id', id)
      .single();

    if (pErr || !persona) {
      throw new Error(`Persona no encontrada: ${pErr?.message}`);
    }

    const { 
      foto_base64, 
      capturedBase64,
      correo, 
      telefono, 
      telefono2, 
      torre, 
      apartamento, 
      apto, 
      placa_vehiculo, 
      color_vehiculo, 
      dispositivos_ids,
      crear_usuario,
      tipo_residente,
      ...personaFields 
    } = body;

    const personaData: any = {
      ...personaFields
    };

    const inputCorreo = correo || body.correo_electronico;
    const crearUsuario = body.crear_usuario ?? true;
    const documento = persona.documento_identidad;
    const nombre = body.nombre_completo || persona.nombre_completo;

    // Si se provee o actualiza correo y crear_usuario no es falso, asegurar/crear cuenta de residente
    if (inputCorreo && crearUsuario !== false) {
      try {
        const residentResult = await this.asegurarCuentaResidente({
          cedula: documento,
          nombre_completo: nombre,
          correo: inputCorreo,
          telefono: telefono || body.telefono_contacto || null,
          telefono2: telefono2 || null,
          torre: torre || null,
          apartamento: apartamento || apto || null,
        });

        if (residentResult?.residente?.id) {
          personaData.entidad_tipo = 'residente';
          personaData.entidad_id = residentResult.residente.id;

          // Si tiene datos de vehículo, registrar/actualizar
          if (placa_vehiculo) {
            try {
              const placaNormal = String(placa_vehiculo).toUpperCase().trim();
              const { data: existingVeh } = await admin
                .from('residentes_vehiculos')
                .select('id')
                .eq('residente_id', residentResult.residente.id)
                .eq('placa', placaNormal)
                .maybeSingle();

              if (!existingVeh) {
                await admin
                  .from('residentes_vehiculos')
                  .insert({
                    residente_id: residentResult.residente.id,
                    placa: placaNormal,
                    color: color_vehiculo || null,
                    tipo_vehiculo: 'carro'
                  });
              } else {
                await admin
                  .from('residentes_vehiculos')
                  .update({ color: color_vehiculo || null })
                  .eq('id', existingVeh.id);
              }
            } catch (vehErr) {
              this.logger.warn(`⚠️ [VEHICULO AUTO-UPDATE] FAILED: ${vehErr.message}`);
            }
          }
        }
      } catch (authErr) {
        this.logger.warn(`⚠️ [RESIDENT AUTO-PROVISION IN UPDATE] FAILED for ${documento}: ${authErr.message}`);
      }
    } else if (persona.entidad_tipo === 'residente' && persona.entidad_id) {
      // Si ya era residente y se actualizan teléfonos o ubicación sin correo
      try {
        await admin
          .from('residentes')
          .update({
            telefono: telefono || null,
            telefono2: telefono2 || null,
            torre_bloque: torre || null,
            apto_casa: apartamento || apto || null,
          })
          .eq('id', persona.entidad_id);
      } catch (resUpdErr) {
        this.logger.warn(`⚠️ [RESIDENT UPDATE NO EMAIL] FAILED: ${resUpdErr.message}`);
      }
    }

    // 2. Actualizar en la base de datos la persona de acceso
    const { data: updatedPersona, error: uErr } = await admin
      .from('personas_gestion_acceso')
      .update(personaData)
      .eq('id', id)
      .select()
      .single();

    if (uErr) throw uErr;

    // 3. Sincronizar rostro nuevo si se cargó en el formulario
    const fotoData = foto_base64 || capturedBase64;
    if (fotoData) {
      await this.guardarFotoPersona(id, fotoData).catch((error) => {
        this.logger.warn(`⚠️ [PERSONA] No se pudo actualizar foto facial: ${error.message}`);
      });
    }

    // 4. Sincronizar estado y datos físicos con los dispositivos vinculados
    const { data: permisos } = await admin
      .from('acceso_permisos_dispositivos')
      .select('*, dispositivo:dispositivos_iot(*)')
      .eq('persona_id', id);

    const syncErrors: string[] = [];
    for (const p of permisos || []) {
      const ip = p.dispositivo?.ip_direccion;
      if (ip) {
        try {
          const marca = (p.dispositivo?.configuracion_tecnica?.marca || p.dispositivo?.marca || '').toLowerCase();
          if (body.activo === false) {
            // Si se desactiva, lo quitamos físicamente del chip del hardware
            if (marca.includes('dahua')) {
              await this.eliminarPersonaDahuaHardware(ip, persona.documento_identidad, p.dispositivo_id);
            } else {
              await this.eliminarUsuarioDeHardware(ip, persona.documento_identidad, p.dispositivo_id);
            }
            this.logger.log(`👤 [HARDWARE SYNC] Acceso DESACTIVADO: Eliminado usuario ${persona.documento_identidad} de dispositivo ${ip}`);
          } else {
            // Re-sincronizar siempre en caliente con los nuevos datos (nombre, rostro, tarjeta, etc.)
            await this.pushPersonaToDevice(id, p.dispositivo_id);
            this.logger.log(`👤 [HARDWARE SYNC] Datos actualizados: Re-sincronizado usuario ${persona.documento_identidad} en dispositivo ${ip}`);
          }
        } catch (err) {
          this.logger.error(`❌ [HARDWARE SYNC] Error al sincronizar cambios de persona en ${ip}: ${err.message}`);
          syncErrors.push(`${p.dispositivo?.nombre_identificador || ip}: ${err.message}`);
        }
      }
    }

    if (syncErrors.length > 0) {
      throw new Error(`Error al sincronizar con algunos dispositivos: ${syncErrors.join(', ')}`);
    }

    return updatedPersona;
  }

  /**
   * PROXY METHODS (HARDWARE ADVANCED)
   */

  /**
   * Verificar estado en línea (ping ISAPI rápido)
   */
  async checkDeviceOnlineStatus(ip: string): Promise<boolean> {
    try {
      await this.proxyRequestDynamic(ip, 'get', '/ISAPI/System/deviceInfo', null, { customTimeout: 3000 });
      return true;
    } catch (e) {
      return false;
    }
  }




  private async resolveRtspNetworkTarget(dev: any): Promise<{ ip: string; port: number; via: string }> {
    const config = dev?.configuracion_tecnica || {};
    const mapped = config?.puertos_mapeados || {};
    const ip = dev?.ip_direccion;
    const mappedRtsp = Number(mapped?.mapped_rtsp || 0);
    const configuredRtsp = Number(
      config?.puerto_rtsp
      || mapped?.original_rtsp
      || config?.puerto_rtsp_original
      || 554
    );

    if (this.isVpnIp(ip)) {
      return { ip, port: mappedRtsp || configuredRtsp || 554, via: 'vpn' };
    }

    if (mappedRtsp) {
      const { data: servers } = await this.supabase
        .getClient()
        .from('control_acceso_servidores_mikrotik')
        .select('ip_publica')
        .limit(1);

      const publicIp = servers?.[0]?.ip_publica;
      if (publicIp) {
        return { ip: publicIp, port: mappedRtsp, via: 'mikrotik-nat' };
      }

      return { ip, port: mappedRtsp, via: 'mapped-rtsp' };
    }

    if (this.isPrivateIp(ip)) {
      const { data: servers } = await this.supabase
        .getClient()
        .from('control_acceso_servidores_mikrotik')
        .select('ip_publica')
        .limit(1);

      const publicIp = servers?.[0]?.ip_publica;
      if (publicIp) {
        const lastOctet = Number(ip.split('.').pop() || '554');
        return { ip: publicIp, port: 30000 + lastOctet, via: 'mikrotik-nat' };
      }
    }

    return { ip, port: Number(configuredRtsp || 554), via: 'directo' };
  }

  /**
   * Auto-calibra los encoders de streaming de terminales Hikvision para máxima estabilidad:
   * Forza CBR, I-Frame interval a 1000ms (1s), GOP de 25 fotogramas y audio G.711ulaw.
   */
  async asegurarFormatoStreamHikvision(ip: string, port: number, user: string, pass: string): Promise<void> {
    try {
      const channels = ['101', '102'];
      const base = `http://${ip}:${port}`;
      for (const ch of channels) {
        try {
          const getRes = await this.devicePoller.executeDigestRequest(
            'GET', `${base}/ISAPI/Streaming/channels/${ch}`, user, pass, null, 'application/xml', 3000
          );
          const origXml = typeof getRes === 'string' ? getRes : JSON.stringify(getRes);
          if (origXml && origXml.includes('<StreamingChannel')) {
            let xml = origXml
              .replace(/<videoQualityControlType>[^<]+<\/videoQualityControlType>/g, '<videoQualityControlType>CBR</videoQualityControlType>')
              .replace(/<keyFrameInterval>[^<]+<\/keyFrameInterval>/g, '<keyFrameInterval>1000</keyFrameInterval>')
              .replace(/<GovLength>[^<]+<\/GovLength>/g, '<GovLength>25</GovLength>');
            if (xml !== origXml) {
              await this.devicePoller.executeDigestRequest(
                'PUT', `${base}/ISAPI/Streaming/channels/${ch}`, user, pass, xml, 'application/xml', 3000
              );
              this.logger.log(`📹 [HIKVISION ENCODE] Canal ${ch} auto-calibrado: CBR, GOP=25 (1s), 1000ms en ${ip}:${port}`);
            }
          }
        } catch {}
      }
    } catch (err: any) {
      this.logger.debug(`[HIKVISION ENCODE] Auto-calibración en background: ${err?.message}`);
    }
  }

  async startVideoStream(deviceId: string): Promise<any> {
    try {
      // 1. Obtener datos del dispositivo
      const { data: devices, error: dbErr } = await this.supabase
        .getClient()
        .from('dispositivos_iot')
        .select('*')
        .eq('id', deviceId);

      if (dbErr || !devices || devices.length === 0) {
        throw new Error('Dispositivo no encontrado');
      }

      const dev = devices[0];
      
      // Si el equipo está marcado como "sin cámara" en su configuración técnica
      if (dev.configuracion_tecnica?.sin_camara || dev.configuracion_tecnica?.sin_video || dev.configuracion_tecnica?.no_camera) {
        this.logger.log(`ℹ️ [WEBRTC] Dispositivo ${deviceId} configurado sin cámara. Retornando bandera sin_camara.`);
        return {
          sinCamara: true,
          nombrePuesto: dev.nombre_identificador || dev.nombre || 'Control de Acceso'
        };
      }

      const user = dev.credencial_usuario || 'admin';
      const pass = dev.credencial_password || 'proliseg123';
      const rtspTarget = await this.resolveRtspNetworkTarget(dev);
      const targetIp = rtspTarget.ip;
      const rtspPort = rtspTarget.port;

      const origIp = String(dev.configuracion_tecnica?.puertos_mapeados?.original_ip || dev.ip_direccion || targetIp || '');
      const marcaStr = String(
        dev.marca || dev.configuracion_tecnica?.marca || dev.modelo || dev.nombre_identificador || ''
      ).toLowerCase();
      const isHikvision =
        marcaStr.includes('hikvision') ||
        marcaStr.includes('hik') ||
        marcaStr.includes('ds-k') ||
        marcaStr.includes('ds-2cd') ||
        marcaStr.includes('ds-') ||
        origIp.includes('.78') ||
        origIp.includes('.79') ||
        String(targetIp).includes('.78') ||
        String(targetIp).includes('.79') ||
        rtspPort === 30078 ||
        rtspPort === 30079 ||
        Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_rtsp) === 30078 ||
        Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_rtsp) === 30079;

      const isDahua = !isHikvision && (
        marcaStr.includes('dahua') ||
        marcaStr.includes('asi32') ||
        marcaStr.includes('asi') ||
        marcaStr.includes('vto') ||
        ((origIp.startsWith('192.168.35.') || String(targetIp).startsWith('192.168.35.')) &&
         !origIp.includes('.78') && !origIp.includes('.79') && !String(targetIp).includes('.78') && !String(targetIp).includes('.79')) ||
        (rtspPort >= 30080 && rtspPort <= 30099) ||
        (Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_http || 0) >= 10080 && Number(dev.configuracion_tecnica?.puertos_mapeados?.mapped_http || 0) <= 10099)
      );

      let rtspPath = '/Streaming/Channels/102'; // Default: Hikvision Sub-Stream

      const httpPort = Number(
        dev.configuracion_tecnica?.puertos_mapeados?.mapped_http ||
        dev.configuracion_tecnica?.puerto ||
        dev.puerto ||
        80
      );

      if (isDahua) {
        rtspPath = '/cam/realmonitor?channel=1&subtype=0'; // Dahua Main-Stream (H.264 compatible con todos los navegadores)
        if (!this.calibratedDevices.has(deviceId)) {
          this.calibratedDevices.add(deviceId);
          this.dahuaService.asegurarFormatoH264(targetIp, httpPort, user, pass).catch(() => {});
        }
      } else {
        if (!this.calibratedDevices.has(deviceId)) {
          this.calibratedDevices.add(deviceId);
          this.asegurarFormatoStreamHikvision(targetIp, httpPort, user, pass).catch(() => {});
        }
      }

      // Armar las URLs RTSP para Servidor Local Edge (LAN directa :554) y VPS (VPN/NAT)
      const encodedPass = encodeURIComponent(pass);
      const sourceUrl = `rtsp://${user}:${encodedPass}@${targetIp}:${rtspPort}${rtspPath}`;
      const edgeIp = origIp || targetIp;
      const origRtspPort = Number(dev.configuracion_tecnica?.puerto_rtsp || dev.puerto_rtsp || 554);
      const edgeSourceUrl = `rtsp://${user}:${encodedPass}@${edgeIp}:${origRtspPort}${rtspPath}`;
      this.logger.log(`[WEBRTC] Fuente RTSP ${deviceId}: Edge=${edgeIp}:${origRtspPort} | VPS=${targetIp}:${rtspPort}${rtspPath} (${rtspTarget.via})`);

      // Nombre simple de la cámara sin slashes para evitar errores 404 en la API
      const streamName = `cam_${deviceId.substring(0, 8)}`;

      // 2. Registrar la ruta en la API de MediaMTX Local (Edge) y secundariamente en VPS si estuviera activa
      const domain = 'servidor.proliseg.com';
      const apiAuth = { username: 'admin', password: 'proliseg1025' };

      const isVpn = this.isVpnIp(targetIp);
      const sourceOnDemand = isDahua ? false : (dev.configuracion_tecnica?.source_on_demand ?? (isVpn ? false : true));
      const edgeSourceOnDemand = isDahua ? false : (dev.configuracion_tecnica?.source_on_demand ?? true);
      const rtspTransport = dev.configuracion_tecnica?.rtsp_transport || 'tcp';

      const edgePayload = {
        source: edgeSourceUrl,
        sourceOnDemand: edgeSourceOnDemand,
        rtspTransport,
      };

      const pathPayload = {
        source: sourceUrl,
        sourceOnDemand,
        rtspTransport,
      };

      const registerInMtx = async (apiPrefix: string, payload: any, label: string, isVps = false) => {
        if (isVps && Date.now() < this.vpsMtxUnavailableUntil) return;
        try {
          await axios.post(`https://${domain}/${apiPrefix}/v3/config/paths/add/${streamName}`, payload, {
            auth: apiAuth,
            timeout: 2500,
          });
          this.logger.log(`✅ [WEBRTC-${label}] Ruta ${streamName} creada en MediaMTX.`);
        } catch (err: any) {
          if (err.response?.status === 400) {
            try {
              const currentConf = await axios.get(`https://${domain}/${apiPrefix}/v3/config/paths/get/${streamName}`, {
                auth: apiAuth,
                timeout: 2500,
              });
              if (currentConf.data?.source !== payload.source || currentConf.data?.sourceOnDemand !== payload.sourceOnDemand) {
                await axios.patch(`https://${domain}/${apiPrefix}/v3/config/paths/patch/${streamName}`, payload, {
                  auth: apiAuth,
                  timeout: 2500,
                });
                this.logger.log(`🔄 [WEBRTC-${label}] Ruta ${streamName} actualizada (PATCH) en MediaMTX.`);
              }
            } catch (patchErr: any) {
              this.logger.warn(`⚠️ [WEBRTC-${label}] Error verificando/actualizando ruta: ${patchErr.message}`);
            }
          } else if (isVps) {
            this.vpsMtxUnavailableUntil = Date.now() + 10 * 60_000;
            this.logger.debug(`[WEBRTC-VPS] MediaMTX VPS inactivo (${err.message}), omitiendo registro VPS por 10m.`);
          } else {
            this.logger.warn(`⚠️ [WEBRTC-${label}] No disponible temporalmente: ${err.message}`);
          }
        }
      };

      await Promise.allSettled([
        registerInMtx('webrtc-edge-api', edgePayload, 'EDGE', false),
        registerInMtx('webrtc-api', pathPayload, 'VPS', true),
      ]);

      // Retornar las rutas con el prefijo /webrtc/ (apuntando al MediaMTX Local Edge) y metadatos LAN para Audio Edge
      const result = {
        streamName,
        webrtcUrl: `https://${domain}/webrtc/${streamName}`,
        iframeUrl: `https://${domain}/webrtc/${streamName}/`,
        whepUrl: `https://${domain}/webrtc/${streamName}/whep`,
        fallbackWhepUrl: `https://${domain}/webrtc-vps/${streamName}/whep`,
        edgeIp,
        isDahua,
      };
      this.webrtcStreamCache.set(deviceId, { result, expiresAt: Date.now() + 10 * 60_000 });
      return result;
    } catch (error) {
      this.logger.error(`❌ [WEBRTC STREAM] Error: ${error.message}`);
      throw error;
    }
  }

  async getSnapshot(ip: string, id?: string): Promise<Buffer> {
    let user = 'admin';
    let pass = 'proliseg123';
    let port = 80;
    let targetIp = ip;

    try {
      // 1. Consultar base de datos Supabase para recuperar credenciales y puerto real del biométrico
      let query = this.supabase.getClient().from('dispositivos_iot').select('*');
      if (id) {
        query = query.eq('id', id);
      } else {
        query = query.eq('ip_direccion', ip);
      }

      const { data: devices, error: dbErr } = await query;
      if (!dbErr && devices && devices.length > 0) {
        const dev = devices[0];
        user = dev.credencial_usuario || 'admin';
        pass = dev.credencial_password || '';
        port = dev.configuracion_tecnica?.puerto || dev.puerto_servicio || 80;
        targetIp = dev.ip_direccion || ip;
      }
    } catch (dbErr) {
      this.logger.warn(`⚠️ [SNAPSHOT DB WARN] No se pudo obtener credenciales: ${dbErr.message}. Usando fallbacks.`);
    }

    // Si la IP es de WireGuard (ej. 10.8.0.x), conectamos DIRECTO por el túnel sin hacer NAT.
    const isWireguardIp = this.isVpnIp(targetIp);

    // Auto-resolución de IPs privadas locales (solo si no es WireGuard)
    const isPrivate = /^(192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(targetIp) || (targetIp.startsWith('10.') && !isWireguardIp);

    if (isPrivate) {
      try {
        const { data: servers } = await this.supabase
          .getClient()
          .from('control_acceso_servidores_mikrotik')
          .select('*')
          .limit(1);

        if (servers && servers.length > 0) {
          const srv = servers[0];
          const lastOctet = targetIp.split('.').pop();
          const mappedPort = 10000 + Number(lastOctet || '80');

          this.logger.log(`🔧 [AUTO-NAT] Creando/Verificando regla NAT en MikroTik ${srv.ip_publica} para snapshot de ${targetIp} al puerto ${mappedPort}...`);

          await this.addMikrotikNatRule(
            srv.ip_publica,
            targetIp,
            mappedPort,
            srv.usuario,
            srv.password,
            String(srv.puerto_rest || 4433)
          );

          targetIp = srv.ip_publica;
          port = mappedPort;
        }
      } catch (err) {
        this.logger.error(`❌ [AUTO-NAT ERROR] No se pudo auto-mapear NAT para snapshot: ${err.message}`);
      }
    }

    // Detectar la marca para usar el endpoint correcto de snapshot
    let marcaSnap = 'hikvision';
    try {
      let qSnap = this.supabase.getClient().from('dispositivos_iot').select('configuracion_tecnica');
      if (id) {
        qSnap = qSnap.eq('id', id);
      } else {
        qSnap = qSnap.eq('ip_direccion', ip);
      }
      const { data: devSnap } = await qSnap.maybeSingle();
      marcaSnap = (devSnap?.configuracion_tecnica?.marca || 'hikvision').toLowerCase();
    } catch { /* usar hikvision por defecto */ }

    // Dahua ASI usa CGI nativo, Hikvision/genérico usa ISAPI
    if (marcaSnap.includes('dahua') || marcaSnap.includes('dh')) {
      this.logger.log(`📸 [SNAPSHOT DAHUA] Capturando desde ${targetIp}:${port} vía dahuaService`);
      return this.dahuaService.getSnapshot(targetIp, port, user, pass);
    }

    const path = `/ISAPI/Streaming/channels/1/picture`;
    try {
      // 2. Ejecutar petición directa ISAPI usando Digest Auth en la IP resuelta
      const response = await this.executeDigestAuth('GET', `http://${targetIp}:${port}${path}`, user, pass, null, 'arraybuffer');
      return response;
    } catch (error) {
      this.logger.log(`⚠️ [SNAPSHOT] Fallback to channel 101 picture for ${targetIp}:${port}`);
      try {
        const path101 = `/ISAPI/Streaming/channels/101/picture`;
        const response = await this.executeDigestAuth('GET', `http://${targetIp}:${port}${path101}`, user, pass, null, 'arraybuffer');
        return response;
      } catch (error101) {
        this.logger.error(`❌ [SNAPSHOT] Error in fallback: ${error101.message} - Dest: ${targetIp}:${port}`);
        throw error;
      }
    }
  }

  async syncUsuariosHardware(input: string | { ip?: string; deviceId?: string; includePhotos?: boolean }): Promise<any> {
    const params = typeof input === 'string' ? { ip: input } : input;
    const device = await this.resolveDeviceForSync(params);
    if (!device?.ip_direccion) {
      throw new Error('No se encontró el dispositivo para sincronizar');
    }

    const ip = device.ip_direccion;
    const isDahua = String(device.marca || device.configuracion_tecnica?.marca || '').toLowerCase().includes('dahua');

    if (isDahua) {
      const port = Number(
        device.configuracion_tecnica?.puertos_mapeados?.mapped_http
        || device.configuracion_tecnica?.puerto
        || device.puerto
        || 80
      );
      const user = String(device.credencial_usuario || 'admin');
      const pass = String(device.credencial_password || '');
      const personasDahua = await this.dahuaService.listarPersonas(ip, port, user, pass);
      const resultados: any[] = [];

      for (const p of personasDahua) {
        if (!p.userId) continue;
        const personaData = {
          documento_identidad: p.userId,
          nombre_completo: p.nombre || `Usuario ${p.userId}`,
          codigo_tarjeta: p.codigoTarjeta || null,
          tipo_persona: 'residente',
          activo: p.habilitado !== false,
          actualizado_en: new Date().toISOString(),
        };

        const { data: persona, error } = await this.supabase
          .getSupabaseAdminClient()
          .from('personas_gestion_acceso')
          .upsert([personaData], { onConflict: 'documento_identidad' })
          .select()
          .single();

        if (error) {
          resultados.push({ ok: false, usuario: p, error: error.message });
          continue;
        }

        await this.vincularPersonaDispositivos(persona.id, [device.id]);

        resultados.push({
          ok: true,
          persona_id: persona.id,
          nombre_completo: persona.nombre_completo,
          documento_identidad: persona.documento_identidad,
        });
      }

      return {
        dispositivo_id: device.id,
        dispositivo: device.nombre_identificador,
        marca: 'Dahua',
        total_hardware: personasDahua.length,
        total_sincronizados: resultados.filter((item: any) => item.ok).length,
        errores: resultados.filter((item: any) => !item.ok),
        personas: resultados.filter((item: any) => item.ok),
      };
    }

    const raw = await this.buscarUsuariosHardware(ip, device.id);
    const usuarios = this.extractHardwareUsers(raw);
    const resultados: any[] = [];

    for (const usuario of usuarios) {
      const normalized = this.normalizeHardwareUser(usuario, device);
      if (!normalized.documento_identidad || !normalized.nombre_completo) continue;

      const { dispositivos_ids, foto_origen, raw_user, ...personaData } = normalized;
      const { data: persona, error } = await this.supabase
        .getSupabaseAdminClient()
        .from('personas_gestion_acceso')
        .upsert([personaData], { onConflict: 'documento_identidad' })
        .select()
        .single();

      if (error) {
        resultados.push({ ok: false, usuario: normalized, error: error.message });
        continue;
      }

      await this.vincularPersonaDispositivos(persona.id, dispositivos_ids);

      let foto_rostro_url: string | null = null;
      if (params.includePhotos !== false) {
        foto_rostro_url = await this.syncFotoHardwarePersona(device, persona.id, foto_origen, raw_user)
          .catch((photoError) => {
            this.logger.warn(`⚠️ [SYNC] Foto no sincronizada para ${persona.documento_identidad}: ${photoError.message}`);
            return null;
          });
      }

      resultados.push({
        ok: true,
        persona_id: persona.id,
        nombre_completo: persona.nombre_completo,
        documento_identidad: persona.documento_identidad,
        foto_rostro_url,
      });
    }

    return {
      dispositivo_id: device.id,
      dispositivo: device.nombre_identificador,
      total_hardware: usuarios.length,
      total_sincronizados: resultados.filter((item: any) => item.ok).length,
      errores: resultados.filter((item: any) => !item.ok),
      personas: resultados.filter((item: any) => item.ok),
      raw,
    };
  }

  /**
   * Fetch personas from device hardware (Dahua/Hikvision) WITHOUT saving to DB.
   * Returns raw list with photos for preview in the frontend.
   */
  async fetchPersonasFromDevice(deviceId: string): Promise<any> {
    const device = await this.resolveDeviceForSync({ deviceId });
    if (!device?.ip_direccion) {
      throw new Error('No se encontró el dispositivo para consultar');
    }

    const ip = device.ip_direccion;
    const isDahua = String(device.marca || device.configuracion_tecnica?.marca || '').toLowerCase().includes('dahua');

    if (isDahua) {
      const port = Number(
        device.configuracion_tecnica?.puertos_mapeados?.mapped_http
        || device.configuracion_tecnica?.puerto
        || device.puerto
        || 80
      );
      const user = String(device.credencial_usuario || 'admin');
      const pass = String(device.credencial_password || '');
      const personasDahua = await this.dahuaService.listarPersonas(ip, port, user, pass);

      // Traer fotos faciales directamente del hardware Dahua
      const personasConFotos = await Promise.all(
        personasDahua.map(async (p) => {
          let fotoBase64: string | null = p.fotoBase64 || null;
          if (!fotoBase64) {
            try {
              fotoBase64 = await this.dahuaService.obtenerFotoFacial(ip, port, user, pass, p.userId);
            } catch (_) {}
          }

          return {
            userId: p.userId,
            nombre: p.nombre || `Usuario ${p.userId}`,
            codigoTarjeta: p.codigoTarjeta || null,
            habilitado: p.habilitado !== false,
            validFrom: p.validFrom || null,
            validTo: p.validTo || null,
            fotoBase64: fotoBase64 || null,
          };
        })
      );

      return {
        dispositivo_id: device.id,
        dispositivo: device.nombre_identificador,
        marca: 'Dahua',
        total: personasConFotos.length,
        personas: personasConFotos,
      };
    }

    const raw = await this.buscarUsuariosHardware(ip, device.id);
    const usuarios = this.extractHardwareUsers(raw);

    return {
      dispositivo_id: device.id,
      dispositivo: device.nombre_identificador,
      marca: 'Hikvision',
      total: usuarios.length,
      personas: usuarios.map(u => {
        const normalized = this.normalizeHardwareUser(u, device);
        return {
          userId: normalized.documento_identidad || u.employeeNo || '',
          nombre: normalized.nombre_completo || u.name || '',
          codigoTarjeta: u.numOfCard || null,
          habilitado: true,
          fotoBase64: null,
        };
      }),
    };
  }

  /**
   * Save selected personas (from hardware pull) into a recopilación list.
   * Uploads facial photos to Supabase Storage and stores valid recopilacion records.
   */
  async pullPersonasToRecopilacion(
    deviceId: string,
    personas: Array<{ userId: string; nombre: string; codigoTarjeta?: string; fotoBase64?: string }>,
    lugarId?: number,
    crearLugar?: { nombre_lugar: string; descripcion?: string },
  ): Promise<any> {
    let targetLugarId = lugarId;

    if (crearLugar && crearLugar.nombre_lugar) {
      const nuevoLugar = await this.createLugarRecopilacion({
        nombre_lugar: crearLugar.nombre_lugar,
        descripcion: crearLugar.descripcion || `Importado desde dispositivo ${deviceId}`,
      });
      targetLugarId = nuevoLugar.id;
    }

    if (!targetLugarId) {
      throw new Error('Debe seleccionar o crear una lista de recopilación');
    }

    const device = await this.resolveDeviceForSync({ deviceId }).catch(() => null);
    const ip = device?.ip_direccion;
    const port = Number(
      device?.configuracion_tecnica?.puertos_mapeados?.mapped_http
      || device?.configuracion_tecnica?.puerto
      || device?.puerto
      || 80
    );
    const user = String(device?.credencial_usuario || 'admin');
    const pass = String(device?.credencial_password || '');
    const isDahua = String(device?.marca || device?.configuracion_tecnica?.marca || '').toLowerCase().includes('dahua');

    const resultados: any[] = [];
    let exitosos = 0;
    let duplicados = 0;
    let fallidos = 0;

    for (const p of personas) {
      if (!p.userId) {
        fallidos++;
        resultados.push({ ok: false, userId: p.userId, error: 'userId vacío' });
        continue;
      }

      const cedulaClean = String(p.userId).trim();

      const { data: existing } = await this.supabase
        .getSupabaseAdminClient()
        .from('control_acceso_recoleccion_registros')
        .select('id')
        .eq('lugar_id', targetLugarId)
        .eq('cedula', cedulaClean)
        .maybeSingle();

      if (existing) {
        duplicados++;
        resultados.push({ ok: false, userId: p.userId, nombre: p.nombre, error: 'Ya existe en la lista' });
        continue;
      }

      let fotoUrl: string | null = null;
      let fotoBase64: string | null | undefined = p.fotoBase64;

      if (!fotoBase64 && isDahua && ip) {
        try {
          fotoBase64 = await this.dahuaService.obtenerFotoFacial(ip, port, user, pass, p.userId);
        } catch (_) {}
      }

      if (fotoBase64 && typeof fotoBase64 === 'string') {
        try {
          const rawBase64 = fotoBase64.includes(',') ? fotoBase64.split(',')[1] : fotoBase64;
          const fileBuffer = Buffer.from(rawBase64, 'base64');
          if (fileBuffer.length > 200) {
            const fileName = `pull-${targetLugarId}-${cedulaClean}-${Date.now()}.jpg`;
            const filePath = `${targetLugarId}/${fileName}`;
            const { error: uploadError } = await this.supabase
              .getSupabaseAdminClient()
              .storage
              .from('control-acceso-faces')
              .upload(filePath, fileBuffer, { upsert: true, contentType: 'image/jpeg' });

            if (!uploadError) {
              const { data: pub } = this.supabase
                .getSupabaseAdminClient()
                .storage
                .from('control-acceso-faces')
                .getPublicUrl(filePath);
              fotoUrl = pub?.publicUrl || null;
            }
          }
        } catch (imgErr: any) {
          this.logger.warn(`⚠️ [PULL] Error procesando imagen para ${cedulaClean}: ${imgErr.message}`);
        }
      }

      const payload = {
        lugar_id: targetLugarId,
        nombre_completo: p.nombre || `Usuario ${p.userId}`,
        cedula: cedulaClean,
        telefono: (p as any).telefono || 'Sin teléfono',
        foto_rostro_url: fotoUrl,
        tiene_vehiculo: false,
        acepta_tratamiento_datos: true,
        acepta_ingreso_prolicontrol: false,
        consentimiento_aceptado_at: new Date().toISOString(),
      };

      const { data, error } = await this.supabase
        .getSupabaseAdminClient()
        .from('control_acceso_recoleccion_registros')
        .insert(payload)
        .select('id, nombre_completo, cedula, foto_rostro_url')
        .single();

      if (error) {
        this.logger.error(`❌ [PULL-SAVE] Error insertando registro ${cedulaClean}: ${error.message}`);
        fallidos++;
        resultados.push({ ok: false, userId: p.userId, nombre: p.nombre, error: error.message });
      } else {
        exitosos++;
        resultados.push({ ok: true, id: data?.id, userId: p.userId, nombre: p.nombre, foto_rostro_url: data?.foto_rostro_url });
      }
    }

    return {
      lugar_id: targetLugarId,
      total_enviados: personas.length,
      exitosos,
      duplicados,
      fallidos,
      resultados,
    };
  }

  private async resolveDeviceForSync(params: { ip?: string; deviceId?: string }) {
    let query = this.supabase
      .getClient()
      .from('dispositivos_iot')
      .select('*');

    if (params.deviceId) query = query.eq('id', params.deviceId);
    else if (params.ip) query = query.eq('ip_direccion', params.ip);
    else throw new Error('Debe enviar ip o deviceId');

    const { data, error } = await query.maybeSingle();
    if (error) throw error;

    if (data) return data;
    if (params.ip) return { id: null, ip_direccion: params.ip, nombre_identificador: params.ip };
    return null;
  }

  private async buscarUsuariosHardware(ip: string, deviceId?: string): Promise<any> {
    let allUsers: any[] = [];
    let position = 0;
    const maxResults = 100;
    let totalMatches = 0;
    const searchId = `sync_${Date.now()}`;

    do {
      const body = {
        UserInfoSearchCond: {
          searchID: searchId,
          searchResultPosition: position,
          maxResults: maxResults,
        },
      };

      try {
        const response = await this.proxyRequestDynamic(
          ip,
          'post',
          '/ISAPI/AccessControl/UserInfo/Search?format=json',
          body,
          { customTimeout: 30000, deviceId }
        );

        const usersList = this.extractHardwareUsers(response);
        if (!usersList.length) {
          break;
        }

        const prevLength = allUsers.length;
        allUsers = allUsers.concat(usersList);
        if (allUsers.length === prevLength) {
          break;
        }

        const currentMatches = response?.UserInfoSearch?.numOfMatches || response?.numOfMatches || usersList.length;
        totalMatches = response?.UserInfoSearch?.totalMatches || response?.totalMatches || 0;

        // Condición de parada robusta: se alcanzó el total de coincidencias o el bloque actual está vacío
        if (currentMatches === 0 || (totalMatches > 0 && allUsers.length >= totalMatches)) {
          break;
        }

        position += currentMatches;
      } catch (error) {
        this.logger.warn(`⚠️ [SYNC] POST UserInfo/Search falló en posición ${position}: ${error.message}`);
        if (position === 0) {
          try {
            const response = await this.proxyRequestDynamic(
              ip,
              'get',
              '/ISAPI/AccessControl/UserInfo/Search?format=json',
              null,
              { customTimeout: 30000, deviceId }
            );
            return response;
          } catch (getErr) {
            this.logger.error(`❌ [SYNC] GET UserInfo/Search falló también: ${getErr.message}`);
            throw getErr;
          }
        }
        break;
      }
    } while (allUsers.length < totalMatches);

    return {
      UserInfoSearch: {
        searchID: searchId,
        responseStatusStrg: 'OK',
        numOfMatches: allUsers.length,
        totalMatches: allUsers.length,
        UserInfo: allUsers,
      }
    };
  }

  private extractHardwareUsers(raw: any): any[] {
    const candidates = [
      raw?.UserInfoSearch?.UserInfo,
      raw?.UserInfo,
      raw?.users,
      raw?.data,
      raw,
    ];

    for (const candidate of candidates) {
      if (Array.isArray(candidate)) return candidate;
    }

    return [];
  }

  private normalizeHardwareUser(user: any, device: any) {
    const documento = this.firstText(
      user?.employeeNoString,
      user?.employeeNo,
      user?.EmployeeNo,
      user?.userID,
      user?.UserID,
      user?.personId,
      user?.FPID,
      user?.cardNo,
      user?.CardNo,
    );
    const nombre = this.firstText(user?.name, user?.Name, user?.userName, user?.employeeName, user?.fullName);
    const cardNo = this.firstText(user?.cardNo, user?.CardNo, user?.cardNumber, user?.Cards?.[0]?.cardNo);
    const faceId = this.firstText(user?.FPID, user?.faceId, user?.faceID, documento);

    return {
      entidad_tipo: 'otro',
      entidad_id: null,
      nombre_completo: nombre || `Usuario ${documento}`,
      documento_identidad: documento,
      lista_estado: 'blanca',
      motivo_restriccion: null,
      face_id_ref: faceId || documento,
      codigo_tarjeta: cardNo || null,
      pin_seguridad: this.firstText(user?.password, user?.pin, user?.pin_seguridad) || null,
      activo: user?.enable !== false && user?.Enabled !== false,
      dispositivos_ids: device?.id ? [device.id] : [],
      foto_origen: this.firstText(
        user?.faceURL,
        user?.FaceURL,
        user?.pictureURL,
        user?.photoURL,
        user?.imageURL,
        user?.faceData,
        user?.photoBase64,
      ),
      raw_user: user,
    };
  }

  private async vincularPersonaDispositivos(personaId: string, dispositivosIds: string[]) {
    const uniqueIds = Array.from(new Set((dispositivosIds || []).filter(Boolean)));
    if (!uniqueIds.length) return;

    const admin = this.supabase.getSupabaseAdminClient();
    for (const dispositivoId of uniqueIds) {
      const { data: existing } = await admin
        .from('acceso_permisos_dispositivos')
        .select('id')
        .eq('persona_id', personaId)
        .eq('dispositivo_id', dispositivoId)
        .maybeSingle();

      if (existing?.id) {
        await admin
          .from('acceso_permisos_dispositivos')
          .update({ activo: true })
          .eq('id', existing.id);
      } else {
        await admin
          .from('acceso_permisos_dispositivos')
          .insert({ persona_id: personaId, dispositivo_id: dispositivoId, activo: true });
      }
    }
  }

  private async syncFotoHardwarePersona(device: any, personaId: string, fotoOrigen: string | null, rawUser: any): Promise<string | null> {
    const directBase64 = this.firstText(
      fotoOrigen?.startsWith('data:image/') ? fotoOrigen : null,
      rawUser?.faceData,
      rawUser?.photoBase64,
      rawUser?.imageBase64,
    );
    if (directBase64) return this.guardarFotoPersona(personaId, directBase64);

    const urlOrPath = this.firstText(fotoOrigen, rawUser?.faceURL, rawUser?.pictureURL, rawUser?.photoURL);
    if (!urlOrPath) return null;

    const buffer = await this.descargarFotoHardware(device.ip_direccion, urlOrPath, device.id);
    return this.guardarFotoPersona(personaId, buffer);
  }

  async debugIntercomDevice(id: string): Promise<any> {
    const { data: device } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (!device) {
      return { error: 'Dispositivo no encontrado' };
    }

    const ip = device.ip_direccion;
    const results: any = {};
    const isDahua = String(device.marca || device.configuracion_tecnica?.marca || '').toLowerCase().includes('dahua');

    if (isDahua) {
      const port = Number(
        device.configuracion_tecnica?.puertos_mapeados?.mapped_http
        || device.configuracion_tecnica?.puerto
        || device.puerto
        || 80
      );
      const user = String(device.credencial_usuario || 'admin');
      const pass = String(device.credencial_password || '');

      const dahuaConfigs = [
        'General',
        'Locales',
        'AccessControlGeneral',
        'AccessControl',
        'AccessFace',
        'FaceRecognition',
        'SIP',
        'Encode[0]',
      ];

      for (const name of dahuaConfigs) {
        try {
          const resp = await this.dahuaService.cgi(
            ip, port, user, pass, 'GET',
            `/cgi-bin/configManager.cgi?action=getConfig&name=${name}`
          );
          results[name] = resp?.data || 'OK';
        } catch (err: any) {
          results[name] = { error: err.message, status: err.response?.status };
        }
      }

      // Sincronizar hora del dispositivo
      try {
        await this.dahuaService.syncHora(ip, port, user, pass);
        results['hora_sincronizada'] = true;
      } catch (hErr: any) {
        results['hora_sincronizada'] = { error: hErr.message };
      }

      // Reparar y autorizar usuario ID 1 ("dispositivo") en hardware
      try {
        const u1Params = [
          'action=insert',
          'name=AccessUserInfo',
          'UserID=1',
          'UserName=dispositivo',
          'UserType=0',
          'UserStatus=0',
          'Authority=0',
          'Doors[0]=0',
          'TimeSections[0]=255',
          `ValidFrom=${encodeURIComponent('2000-01-01 00:00:00')}`,
          `ValidTo=${encodeURIComponent('2037-12-31 23:59:59')}`,
        ];
        await this.dahuaService.cgi(ip, port, user, pass, 'GET', `/cgi-bin/recordUpdater.cgi?${u1Params.join('&')}`);

        const c1Params = [
          'action=insert',
          'name=AccessControlCard',
          'CardNo=1',
          'UserID=1',
          'CardName=dispositivo',
          'CardStatus=0',
          'CardType=0',
          'Doors[0]=0',
          'TimeSections[0]=255',
          'IsValid=true',
          `ValidDateStart=${encodeURIComponent('2000-01-01 00:00:00')}`,
          `ValidDateEnd=${encodeURIComponent('2037-12-31 23:59:59')}`,
        ];
        const cardRes = await this.dahuaService.cgi(ip, port, user, pass, 'GET', `/cgi-bin/recordUpdater.cgi?${c1Params.join('&')}`);
        results['reparar_usuario_1'] = { ok: true, detalle: cardRes?.data?.trim() };
      } catch (u1Err: any) {
        results['reparar_usuario_1'] = { error: u1Err.message };
      }

      // Asegurar que el método de apertura incluya Rostro (Face = 32, Total Method = 35)
      try {
        await this.dahuaService.cgi(
          ip, port, user, pass, 'GET',
          '/cgi-bin/configManager.cgi?action=setConfig&AccessControl[0].Method=35&AccessControl[0].Enable=true'
        );
        results['metodo_apertura_facial'] = 'AccessControl[0].Method=35 (Facial + Tarjeta + Password) configurado';
      } catch (mErr: any) {
        results['metodo_apertura_facial'] = { error: mErr.message };
      }

      // Asegurar tarjeta y permisos para OSCAR (1004192496)
      try {
        const cOscarParams = [
          'action=insert',
          'name=AccessControlCard',
          'CardNo=1004192496',
          'UserID=1004192496',
          'CardName=OSCAR',
          'CardStatus=0',
          'CardType=0',
          'Doors[0]=0',
          'TimeSections[0]=255',
          'IsValid=true',
          `ValidDateStart=${encodeURIComponent('2020-01-01 00:00:00')}`,
          `ValidDateEnd=${encodeURIComponent('2037-12-31 23:59:59')}`,
        ];
        const cardOscarRes = await this.dahuaService.cgi(ip, port, user, pass, 'GET', `/cgi-bin/recordUpdater.cgi?${cOscarParams.join('&')}`);
        results['tarjeta_oscar'] = { ok: true, detalle: cardOscarRes?.data?.trim() };
      } catch (oErr: any) {
        results['tarjeta_oscar'] = { error: oErr.message };
      }

      // Obtener lista de idiomas disponibles vía RPC
      try {
        const rpcLang1 = await this.dahuaService.rpcCall(ip, port, user, pass, 'global.getLanguageList').catch(() => null);
        const rpcLang2 = await this.dahuaService.rpcCall(ip, port, user, pass, 'magicBox.getLanguageList').catch(() => null);
        results['idiomas_soportados_rpc'] = rpcLang1?.result || rpcLang2?.result || null;
      } catch (rErr: any) {
        results['idiomas_soportados_rpc'] = { error: rErr.message };
      }

      // Configurar mensaje de bienvenida (VoiceID=4)
      try {
        await this.dahuaService.cgi(
          ip, port, user, pass, 'GET',
          '/cgi-bin/configManager.cgi?action=setConfig&AccessControlGeneral.AccessVoice.CurrentVoiceID=3'
        );
        results['voz_asistencia'] = 'VoiceID=3 (Attendance checked / Asistencia) configurado';
      } catch {}

      // Listar usuarios registrados físicamente en el chip Dahua
      try {
        results['usuarios_hardware_dahua'] = await this.dahuaService.listarPersonas(ip, port, user, pass);
      } catch (uErr: any) {
        results['usuarios_hardware_dahua'] = { error: uErr.message };
      }

      return {
        dispositivo: {
          id: device.id,
          nombre: device.nombre_identificador,
          ip: device.ip_direccion,
          marca: 'Dahua'
        },
        results
      };
    }

    const paths = [
      { key: 'device_info', path: '/ISAPI/System/deviceInfo?format=json', method: 'get' },
      { key: 'device_communication', path: '/ISAPI/VideoIntercom/deviceCommunication?format=json', method: 'get' },
      { key: 'key_cfg_1', path: '/ISAPI/VideoIntercom/keyCfg/1', method: 'get' },
      { key: 'key_cfg_all', path: '/ISAPI/VideoIntercom/keyCfg', method: 'get' },
      { key: 'sip_config_json', path: '/ISAPI/VideoIntercom/sip/config?format=json', method: 'get' },
      { key: 'sip_config_xml', path: '/ISAPI/VideoIntercom/sip/config', method: 'get' },
      { key: 'center_cfg_json', path: '/ISAPI/System/Network/Extension/centerCfg?format=json', method: 'get' },
      { key: 'center_cfg_xml', path: '/ISAPI/System/Network/Extension/centerCfg', method: 'get' },
      { key: 'dial_param_json', path: '/ISAPI/VideoIntercom/dialParam?format=json', method: 'get' },
      { key: 'dial_param_xml', path: '/ISAPI/VideoIntercom/dialParam', method: 'get' },
      { key: 'call_status_json', path: '/ISAPI/VideoIntercom/callStatus?format=json', method: 'get' },
      { key: 'center_server_json', path: '/ISAPI/VideoIntercom/centerServer?format=json', method: 'get' },
      { key: 'caller_info_json', path: '/ISAPI/VideoIntercom/callerInfo?format=json', method: 'get' },
      { key: 'related_device_address', path: '/ISAPI/VideoIntercom/relatedDeviceAddress', method: 'get' }
    ];

    for (const item of paths) {
      try {
        const resp = await this.proxyRequestDynamic(ip, item.method, item.path, null, {
          deviceId: id,
          customTimeout: 3000,
          responseType: item.path.includes('format=json') ? 'json' : 'text'
        });
        results[item.key] = resp;
      } catch (err) {
        results[item.key] = { error: err.message, response: err.response?.data || null };
      }
    }

    return {
      dispositivo: {
        id: device.id,
        nombre: device.nombre_identificador,
        ip: device.ip_direccion,
      },
      results
    };
  }

  private async descargarFotoHardware(ip: string, urlOrPath: string, deviceId?: string): Promise<Buffer> {
    let path = urlOrPath;
    if (/^https?:\/\//i.test(urlOrPath)) {
      const parsed = new URL(urlOrPath);
      path = `${parsed.pathname}${parsed.search}`;
    }

    const response = await this.proxyRequestDynamic(ip, 'get', path, null, {
      responseType: 'arraybuffer',
      customTimeout: 20000,
      deviceId,
    });

    return Buffer.isBuffer(response) ? response : Buffer.from(response);
  }

  private async guardarFotoPersona(personaId: string, foto: string | Buffer): Promise<string> {
    let buffer: Buffer;
    let extension = 'jpg';
    let contentType = 'image/jpeg';

    if (Buffer.isBuffer(foto)) {
      buffer = foto;
    } else {
      const match = String(foto).match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      const base64 = match ? match[2] : String(foto);
      contentType = match?.[1] || contentType;
      extension = contentType.includes('png') ? 'png' : 'jpg';
      buffer = Buffer.from(base64, 'base64');
    }

    const filePath = `personas/${personaId}/${Date.now()}.${extension}`;
    const admin = this.supabase.getSupabaseAdminClient();
    const { error } = await admin
      .storage
      .from('control-acceso-faces')
      .upload(filePath, buffer, { upsert: true, contentType });

    if (error) throw error;

    const { data: publicUrl } = admin.storage.from('control-acceso-faces').getPublicUrl(filePath);
    const fotoUrl = publicUrl?.publicUrl || filePath;

    await admin
      .from('biometria_facial')
      .insert({
        persona_id: personaId,
        foto_url_storage: fotoUrl,
        sincronizado_en_biometrico: true,
      });

    return fotoUrl;
  }

  private async attachFotosPersonas(rows: any[]): Promise<any[]> {
    const isUuid = (id: any) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const personaIds = Array.from(new Set(
      rows
        .map((row: any) => {
          const val = row?.persona_id || row?.persona?.id || row?.id;
          return isUuid(val) ? val : null;
        })
        .filter(Boolean)
    ));

    if (!personaIds.length) return rows;

    const { data: fotos } = await this.supabase
      .getClient()
      .from('biometria_facial')
      .select('persona_id, foto_url_storage, fecha_captura')
      .in('persona_id', personaIds)
      .order('fecha_captura', { ascending: false });

    const byPersona = new Map<string, string>();
    for (const foto of fotos || []) {
      if (!byPersona.has(foto.persona_id)) byPersona.set(foto.persona_id, foto.foto_url_storage);
    }

    return rows.map((row: any) => {
      const personaId = row?.persona_id || row?.persona?.id || row?.id;
      const foto = personaId ? byPersona.get(personaId) : null;
      if (row?.persona) {
        return {
          ...row,
          persona: {
            ...row.persona,
            foto_rostro_url: foto || row.persona.foto_rostro_url || null,
          },
        };
      }
      return {
        ...row,
        foto_rostro_url: foto || row.foto_rostro_url || null,
      };
    });
  }

  private firstText(...values: any[]): string | null {
    for (const value of values) {
      if (value === undefined || value === null) continue;
      const text = String(value).trim();
      if (text) return text;
    }
    return null;
  }

  async scanNetwork(
    range: string,
    mikrotikOpts?: { mikrotikIp?: string, mikrotikUser?: string, mikrotikPass?: string, mikrotikPort?: string }
  ): Promise<any[]> {
    if (mikrotikOpts?.mikrotikIp) {
      this.logger.log(`🔍 [SCAN NETWORK] Iniciando escaneo de red vía MikroTik REST API en IP: ${mikrotikOpts.mikrotikIp}`);
      return this.scanViaMikrotik(
        mikrotikOpts.mikrotikIp,
        mikrotikOpts.mikrotikUser,
        mikrotikOpts.mikrotikPass,
        mikrotikOpts.mikrotikPort
      );
    }

    const url = `${this.proxyUrl}/scan?range=${range}`;
    try {
      const response = await axios.get(url, {
        headers: { 'X-API-Key': this.apiKey },
        timeout: 60000
      });
      return response.data;
    } catch (error) {
      this.logger.error(`❌ [SCAN ERROR]: ${error.message}`);
      return [];
    }
  }

  async scanViaMikrotik(ip: string, user?: string, pass?: string, port?: string): Promise<any[]> {
    const username = user || 'admin';
    const password = pass || '';
    const portNum = port || '80';

    const protocols = ['https', 'http'];
    let errorMsg = '';

    const httpsAgent = new (require('https').Agent)({ rejectUnauthorized: false });

    for (const protocol of protocols) {
      const url = `${protocol}://${ip}:${portNum}/rest/ip/dhcp-server/lease`;
      this.logger.log(`🔍 [MIKROTIK REST API] Conectando a ${url}...`);

      try {
        const response = await axios.get(url, {
          auth: { username, password },
          httpsAgent,
          timeout: 12000,
          headers: {
            'User-Agent': 'curl/7.74.0',
            'Accept': '*/*'
          }
        });

        const leases = response.data || [];
        this.logger.log(`✅ [MIKROTIK REST API] Se obtuvieron ${leases.length} registros DHCP.`);

        let arpEntries = [];
        try {
          const arpUrl = `${protocol}://${ip}:${portNum}/rest/ip/arp`;
          const arpResponse = await axios.get(arpUrl, {
            auth: { username, password },
            httpsAgent,
            timeout: 5000,
            headers: {
              'User-Agent': 'curl/7.74.0',
              'Accept': '*/*'
            }
          });
          arpEntries = arpResponse.data || [];
        } catch (arpErr) {
          this.logger.warn(`⚠️ [MIKROTIK REST API] No se pudo obtener la tabla ARP: ${arpErr.message}`);
        }

        let pppActive = [];
        try {
          const pppUrl = `${protocol}://${ip}:${portNum}/rest/ppp/active`;
          const pppResponse = await axios.get(pppUrl, {
            auth: { username, password },
            httpsAgent,
            timeout: 5000,
            headers: {
              'User-Agent': 'curl/7.74.0',
              'Accept': '*/*'
            }
          });
          pppActive = pppResponse.data || [];
          this.logger.log(`✅ [MIKROTIK REST API] Se obtuvieron ${pppActive.length} túneles PPP activos.`);
        } catch (pppErr) {
          this.logger.warn(`⚠️ [MIKROTIK REST API] No se pudo obtener la tabla PPP activa: ${pppErr.message}`);
        }

        let neighbors = [];
        try {
          const neighborsUrl = `${protocol}://${ip}:${portNum}/rest/ip/neighbor`;
          const neighborsResponse = await axios.get(neighborsUrl, {
            auth: { username, password },
            httpsAgent,
            timeout: 5000,
            headers: {
              'User-Agent': 'curl/7.74.0',
              'Accept': '*/*'
            }
          });
          neighbors = neighborsResponse.data || [];
          this.logger.log(`✅ [MIKROTIK REST API] Se obtuvieron ${neighbors.length} vecinos de red (neighbors).`);
        } catch (neighErr) {
          this.logger.warn(`⚠️ [MIKROTIK REST API] No se pudo obtener la tabla de vecinos: ${neighErr.message}`);
        }

        const deviceMap = new Map<string, any>();

        const isHikvisionMac = (macAddr: string) => {
          const m = (macAddr || '').toLowerCase();
          return m.startsWith('a4:14:37') ||
            m.startsWith('a4:d5:c2') ||
            m.startsWith('bc:ad:28') ||
            m.startsWith('44:55:c4') ||
            m.startsWith('fc:3f:db') ||
            m.startsWith('00:40:3d') ||
            m.startsWith('84:25:3f') ||
            m.startsWith('e0:50:8b') ||
            m.startsWith('c0:56:e3') ||
            m.startsWith('28:57:be') ||
            m.startsWith('54:c4:15') ||
            m.startsWith('4c:bd:8f');
        };

        leases.forEach((lease: any) => {
          const address = lease.address;
          const mac = lease['mac-address'] || '';
          const hostname = lease['host-name'] || lease['active-hostname'] || '';
          const status = lease.status || '';
          const comment = lease.comment || '';

          if (address) {
            const isHikvision = isHikvisionMac(mac) ||
              hostname.toLowerCase().includes('hik') ||
              hostname.toLowerCase().includes('camera') ||
              hostname.toLowerCase().includes('vms') ||
              hostname.toLowerCase().includes('acceso') ||
              hostname.toLowerCase().includes('face') ||
              hostname.toLowerCase().includes('terminal');

            deviceMap.set(address, {
              ip: address,
              mac: mac,
              hostname: hostname || comment || 'Dispositivo en MikroTik',
              status: status === 'bound' ? 'Online' : 'Offline',
              hasAccessControl: isHikvision,
              vendor: isHikvision ? 'Hikvision' : 'Genérico'
            });
          }
        });

        arpEntries.forEach((arp: any) => {
          const address = arp.address;
          const mac = arp['mac-address'] || '';
          if (address && !deviceMap.has(address)) {
            const isHikvision = isHikvisionMac(mac);
            deviceMap.set(address, {
              ip: address,
              mac: mac,
              hostname: isHikvision ? 'Terminal de Acceso Hikvision (ARP)' : 'Dispositivo Activo (ARP)',
              status: 'Online',
              hasAccessControl: isHikvision,
              vendor: isHikvision ? 'Hikvision' : 'Genérico'
            });
          }
        });

        pppActive.forEach((ppp: any) => {
          const address = ppp.address;
          const callerId = ppp['caller-id'] || '';
          const name = ppp.name || '';
          const service = ppp.service || 'VPN';

          if (address && !deviceMap.has(address)) {
            deviceMap.set(address, {
              ip: address,
              mac: `TÚNEL (${service})`,
              hostname: `Túnel VPN: ${name} (${callerId})`,
              status: 'Online',
              hasAccessControl: true, // Permitir escaneo y vinculación directa
              vendor: 'MikroTik Túnel'
            });
          }
        });

        neighbors.forEach((neigh: any) => {
          const address = neigh.address;
          const mac = neigh['mac-address'] || '';
          const identity = neigh.identity || neigh.board || 'Dispositivo Vecino';
          const iface = neigh.interface || '';

          if (address && !deviceMap.has(address)) {
            const isHikvision = isHikvisionMac(mac) ||
              identity.toLowerCase().includes('hik') ||
              identity.toLowerCase().includes('camera') ||
              identity.toLowerCase().includes('vms') ||
              identity.toLowerCase().includes('acceso') ||
              identity.toLowerCase().includes('face') ||
              identity.toLowerCase().includes('terminal');

            deviceMap.set(address, {
              ip: address,
              mac: mac || `TÚNEL (${iface})`,
              hostname: `Vecino: ${identity} [Int: ${iface}]`,
              status: 'Online',
              hasAccessControl: isHikvision,
              vendor: isHikvision ? 'Hikvision' : (neigh.board || 'Genérico')
            });
          }
        });

        return Array.from(deviceMap.values());

      } catch (err) {
        errorMsg = err.message;
        this.logger.error(`❌ [MIKROTIK REST ERROR] (${protocol}): ${err.message}`);
      }
    }

    throw new Error(`Error al conectar con la REST API de MikroTik: ${errorMsg}`);
  }

  async addMikrotikNatRule(
    mikrotikIp: string,
    deviceLocalIp: string,
    publicPort: number,
    user?: string,
    pass?: string,
    port?: string,
    targetLocalPort: string = '80',
    protocolType: string = 'tcp'
  ): Promise<number> {
    const username = user || 'admin';
    const password = pass || '';
    const portNum = port || '80';

    const protocols = ['https', 'http'];
    let errorMsg = '';

    const httpsAgent = new (require('https').Agent)({ rejectUnauthorized: false });

    for (const protocol of protocols) {
      const url = `${protocol}://${mikrotikIp}:${portNum}/rest/ip/firewall/nat`;

      try {
        const checkResponse = await axios.get(url, {
          auth: { username, password },
          httpsAgent,
          timeout: 6000,
          headers: {
            'User-Agent': 'curl/7.74.0',
            'Accept': '*/*',
            'Content-Type': 'application/json'
          }
        });

        const existingRules = checkResponse.data || [];

        // 1. REUTILIZACIÓN DE REGLAS: Si ya existe una regla para esta IP y protocolo, reutilizar el puerto existente sin duplicar
        const existingRule = existingRules.find((rule: any) =>
          rule['to-addresses'] === deviceLocalIp &&
          rule['to-ports'] === targetLocalPort &&
          (rule['protocol'] === protocolType || !rule['protocol'])
        );

        // Asegurar automáticamente que exista la regla de retorno (masquerade) para evitar problemas de túnel y rutas asimétricas
        await this.ensureMasqueradeRule(url, deviceLocalIp, username, password, httpsAgent, existingRules, targetLocalPort, protocolType);

        if (existingRule) {
          const activePort = Number(existingRule['dst-port'] || publicPort);
          this.logger.log(`ℹ️ [NAT RULE REUSE] Reutilizando regla NAT existente en MikroTik para ${deviceLocalIp} -> puerto ${activePort} (${protocolType})`);
          return activePort;
        }

        // 2. RESOLUCIÓN DE CONFLICTOS: Si el puerto objetivo está ocupado por otra IP para el mismo protocolo, eliminar la regla conflictiva vieja
        const conflictingRule = existingRules.find((rule: any) =>
          String(rule['dst-port']) === String(publicPort) &&
          (rule['protocol'] === protocolType || !rule['protocol']) &&
          rule['to-addresses'] !== deviceLocalIp
        );

        if (conflictingRule) {
          this.logger.warn(`⚠️ [NAT CONFLICT] Puerto ${publicPort} ya está en uso por ${conflictingRule['to-addresses']}. Eliminando regla obsoleta vieja...`);
          try {
            const deleteUrl = `${url}/${conflictingRule['.id']}`;
            await axios.delete(deleteUrl, {
              auth: { username, password },
              httpsAgent,
              timeout: 5000,
              headers: {
                'User-Agent': 'curl/7.74.0',
                'Content-Type': 'application/json'
              }
            });
            this.logger.log(`✅ [NAT CONFLICT SOLVED] Regla conflictiva vieja eliminada exitosamente.`);
          } catch (delErr) {
            this.logger.error(`❌ [NAT DELETE ERROR] No se pudo eliminar la regla conflictiva: ${delErr.message}`);
          }
        }

        // 3. CREAR REGLA NUEVA SI NO EXISTE
        const payload = {
          chain: 'dstnat',
          action: 'dst-nat',
          protocol: protocolType,
          'dst-port': String(publicPort),
          'to-addresses': deviceLocalIp,
          'to-ports': targetLocalPort,
          comment: `Proliseg IoT NAT: ${deviceLocalIp}:${targetLocalPort}`
        };

        try {
          this.logger.log(`🔧 [NAT MAPPING] Enviando POST a MikroTik para crear regla NAT...`);
          await axios.post(url, payload, {
            auth: { username, password },
            httpsAgent,
            timeout: 10000,
            headers: {
              'User-Agent': 'curl/7.74.0',
              'Accept': '*/*',
              'Content-Type': 'application/json'
            }
          });
        } catch (postErr) {
          this.logger.warn(`⚠️ [NAT MAPPING] Falló POST a MikroTik (${postErr.message}). Reintentando con PUT (Requerido en RouterOS v7)...`);
          await axios.put(url, payload, {
            auth: { username, password },
            httpsAgent,
            timeout: 10000,
            headers: {
              'User-Agent': 'curl/7.74.0',
              'Accept': '*/*',
              'Content-Type': 'application/json'
            }
          });
        }

        this.logger.log(`✅ [NAT MAPPING] Regla NAT agregada con éxito para ${deviceLocalIp} -> puerto ${publicPort}`);
        return publicPort;

      } catch (err) {
        errorMsg = err.message;
        this.logger.error(`❌ [NAT MAPPING ERROR] (${protocol}): ${err.message}`);
      }
    }

    throw new Error(`No se pudo crear la regla NAT en el MikroTik: ${errorMsg}`);
  }

  private async ensureMasqueradeRule(
    url: string,
    deviceLocalIp: string,
    username: string,
    password: string,
    httpsAgent: any,
    existingRules: any[],
    targetLocalPort: string,
    protocolType: string = 'tcp'
  ): Promise<void> {
    const existingMasq = existingRules.find((rule: any) =>
      rule.chain === 'srcnat' &&
      rule.action === 'masquerade' &&
      rule.protocol === protocolType &&
      rule['dst-address'] === deviceLocalIp &&
      rule['dst-port'] === targetLocalPort
    );

    if (existingMasq) {
      this.logger.log(`ℹ️ [NAT MASQUERADE] Ya existe regla de retorno masquerade para ${deviceLocalIp}:${targetLocalPort} (${protocolType})`);
      return;
    }

    const payload = {
      chain: 'srcnat',
      action: 'masquerade',
      protocol: protocolType,
      'dst-address': deviceLocalIp,
      'dst-port': targetLocalPort,
      comment: `Masquerade retorno Proliseg: ${deviceLocalIp}:${targetLocalPort}`
    };

    try {
      this.logger.log(`🔧 [NAT MASQUERADE] Creando regla de retorno (masquerade) para ${deviceLocalIp}...`);
      await axios.post(url, payload, {
        auth: { username, password },
        httpsAgent,
        timeout: 8000,
        headers: {
          'User-Agent': 'curl/7.74.0',
          'Accept': '*/*',
          'Content-Type': 'application/json'
        }
      });
    } catch (err) {
      try {
        this.logger.warn(`⚠️ [NAT MASQUERADE] Falló POST para masquerade, reintentando con PUT...`);
        await axios.put(url, payload, {
          auth: { username, password },
          httpsAgent,
          timeout: 8000,
          headers: {
            'User-Agent': 'curl/7.74.0',
            'Accept': '*/*',
            'Content-Type': 'application/json'
          }
        });
      } catch (putErr) {
        this.logger.error(`❌ [NAT MASQUERADE ERROR] No se pudo crear la regla de retorno masquerade: ${putErr.message}`);
      }
    }
  }

  async validateCredentials(ip: string, user: string, pass: string, mikrotikIp?: string): Promise<any> {
    let targetIp = ip;
    let targetPort = 80;

    // Auto-resolución de IPs privadas vía el MikroTik correspondiente (evita apuntar siempre al primero)
    const isPrivate = /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(ip) && !this.isVpnIp(ip);
    if (isPrivate) {
      try {
        let srv: any = null;
        if (mikrotikIp) {
          const { data } = await this.supabase
            .getClient()
            .from('control_acceso_servidores_mikrotik')
            .select('*')
            .eq('ip_publica', mikrotikIp)
            .maybeSingle();
          srv = data;
        }

        if (srv) {
          const lastOctet = ip.split('.').pop();
          const mappedPort = 10000 + Number(lastOctet || '80');

          this.logger.log(`🔧 [AUTO-NAT] Creando/Verificando regla NAT en MikroTik ${srv.ip_publica} para validación de ${ip} al puerto ${mappedPort}...`);

          await this.addMikrotikNatRule(
            srv.ip_publica,
            ip,
            mappedPort,
            srv.usuario,
            srv.password,
            String(srv.puerto_rest || 4433)
          );

          targetIp = srv.ip_publica;
          targetPort = mappedPort;
        }
      } catch (err) {
        this.logger.error(`❌ [AUTO-NAT ERROR] No se pudo auto-mapear NAT para validación: ${err.message}`);
      }
    }

    // 1. Intento directo Hikvision ISAPI por VPN/NAT
    try {
      const resp = await this.executeDigestAuthRequest(
        'GET',
        `http://${targetIp}:${targetPort}/ISAPI/System/deviceInfo`,
        user,
        pass,
        undefined,
        'text',
        5000
      );
      const xml = String(resp?.data || '');
      if (xml.includes('<DeviceInfo') || xml.includes('<model>')) {
        const model = this.extractXmlTag(xml, 'model') || 'Hikvision Terminal';
        const serial = this.extractXmlTag(xml, 'serialNumber') || '';
        const deviceName = this.extractXmlTag(xml, 'deviceName') || '';
        return { valid: true, brand: 'Hikvision', model, serial, deviceName };
      }
    } catch {
      // Continuar con prueba Dahua / proxy
    }

    // 2. Intento directo Dahua CGI por VPN/NAT
    try {
      const info = await this.dahuaService.getSystemInfo(targetIp, targetPort, user, pass);
      if (info && (info.deviceType || info.serialNo)) {
        return {
          valid: true,
          brand: 'Dahua',
          model: info.deviceType || 'Dahua Terminal',
          serial: info.serialNo || '',
          deviceName: info.deviceType || '',
        };
      }
    } catch {
      // Continuar con fallback proxy
    }

    const url = `${this.proxyUrl}/validate`;
    try {
      const response = await axios.post(url, {}, {
        headers: {
          'X-API-Key': this.apiKey,
          'X-Target-IP': targetIp,
          'X-Target-Port': String(targetPort),
          'X-Target-User': user,
          'X-Target-Pass': pass
        },
        timeout: 15000
      });
      return response.data;
    } catch (error) {
      return { valid: false, error: error.message };
    }
  }

  private async compressImageBuffer(inputBuffer: Buffer, maxSizeBytes: number = 100000): Promise<Buffer> {
    if (inputBuffer.length <= maxSizeBytes) {
      return inputBuffer;
    }

    this.logger.log(`🔄 [IMAGE-COMPRESS] Comprimiendo imagen de rostro (${(inputBuffer.length / 1024).toFixed(1)} KB)...`);
    
    return new Promise((resolve) => {
      const { spawn } = require('child_process');
      const ffmpeg = spawn('ffmpeg', [
        '-i', 'pipe:0',             // Leer de stdin
        '-vf', 'scale=480:-1',      // Escalar ancho a máximo 480px (ideal para biometría facial Hikvision)
        '-q:v', '7',                // Calidad JPEG equilibrada (< 100KB garantizado)
        '-f', 'image2',             // Forzar formato de imagen
        '-c:v', 'mjpeg',            // Codec MJPEG (compatible con JPG)
        'pipe:1'                    // Escribir a stdout
      ]);

      const chunks: Buffer[] = [];
      const errLogs: string[] = [];

      ffmpeg.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      ffmpeg.stderr.on('data', (chunk: Buffer) => errLogs.push(chunk.toString()));

      ffmpeg.on('close', (code: number) => {
        if (code === 0 && chunks.length > 0) {
          const outputBuffer = Buffer.concat(chunks);
          this.logger.log(`✅ [IMAGE-COMPRESS] Imagen comprimida con éxito: de ${(inputBuffer.length / 1024).toFixed(1)} KB a ${(outputBuffer.length / 1024).toFixed(1)} KB`);
          resolve(outputBuffer);
        } else {
          const errMsg = errLogs.join('') || `FFmpeg process closed with code ${code}`;
          this.logger.warn(`⚠️ [IMAGE-COMPRESS] Error de FFmpeg, usando imagen original: ${errMsg}`);
          resolve(inputBuffer); // Fallback: retornar buffer original en caso de error
        }
      });

      ffmpeg.on('error', (err: any) => {
        this.logger.warn(`⚠️ [IMAGE-COMPRESS] No se pudo ejecutar FFmpeg (posiblemente no instalado en este entorno), usando imagen original: ${err.message}`);
        resolve(inputBuffer); // Fallback: retornar buffer original si no se puede ejecutar
      });

      try {
        ffmpeg.stdin.write(inputBuffer);
        ffmpeg.stdin.end();
      } catch (writeErr) {
        this.logger.warn(`⚠️ [IMAGE-COMPRESS] Error escribiendo a FFmpeg: ${writeErr.message}`);
        resolve(inputBuffer);
      }
    });
  }

  async uploadRostro(ip: string, userId: string, faceData: string, deviceId?: string): Promise<any> {
    const isapiPath = `/ISAPI/Intelligent/FDLib/FaceDataRecord?format=json`;
    let imgBuffer: any = Buffer.from(faceData, 'base64');

    try {
      imgBuffer = await this.compressImageBuffer(imgBuffer);
    } catch (compressErr) {
      this.logger.warn(`⚠️ [IMAGE-COMPRESS] Error inesperado en flujo de compresión: ${compressErr.message}`);
    }

    const cleanUserId = /^\d+$/.test(userId) ? Number(userId) : userId;
    const userIds = [String(cleanUserId)];
    if (typeof cleanUserId === 'number' && String(cleanUserId) !== String(userId)) {
      userIds.push(String(userId));
    }

    const libTypes = ['blackFD', 'normalFD', 'staticFD'];
    const payloads: { label: string; method: string; data: Buffer; headers: Record<string, string> }[] = [];
    const boundary = '----WebKitFormBoundary7MA4YWxkTrZu0gW';

    // Helper function to build multipart/form-data manually
    const buildMultipart = (boundary: string, parts: any[]) => {
      const buffers: Buffer[] = [];
      for (const part of parts) {
        buffers.push(Buffer.from(`--${boundary}\r\n`));
        if (part.headers) {
          for (const [key, value] of Object.entries(part.headers)) {
            buffers.push(Buffer.from(`${key}: ${value}\r\n`));
          }
        }
        buffers.push(Buffer.from('\r\n'));
        if (Buffer.isBuffer(part.body)) {
          buffers.push(part.body);
        } else if (typeof part.body === 'object') {
          buffers.push(Buffer.from(JSON.stringify(part.body)));
        } else {
          buffers.push(Buffer.from(String(part.body)));
        }
        buffers.push(Buffer.from('\r\n'));
      }
      buffers.push(Buffer.from(`--${boundary}--\r\n`));
      return Buffer.concat(buffers);
    };

    for (const uId of userIds) {
      for (const libType of libTypes) {
        // Variante 1: Multipart estándar (FaceDataRecord como JSON block, img como binario) - PRIORIDAD NATIVA HIKVISION
        const multipart1 = buildMultipart(boundary, [
          {
            headers: {
              'Content-Disposition': 'form-data; name="FaceDataRecord"',
              'Content-Type': 'application/json'
            },
            body: {
              faceLibType: libType,
              FDID: '1',
              FPID: String(uId)
            }
          },
          {
            headers: {
              'Content-Disposition': 'form-data; name="img"; filename="face.jpg"',
              'Content-Type': 'image/jpeg'
            },
            body: imgBuffer
          }
        ]);

        payloads.push({
          label: `Multipart (FaceDataRecord + img, ID: ${uId}, lib: ${libType})`,
          method: 'post',
          data: multipart1,
          headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
        });

        // Variante 2: Multipart alternativa con FaceImage
        const multipart2 = buildMultipart(boundary, [
          {
            headers: {
              'Content-Disposition': 'form-data; name="FaceDataRecord"',
              'Content-Type': 'application/json'
            },
            body: {
              faceLibType: libType,
              FDLibID: '1',
              FDID: '1',
              FPID: String(uId)
            }
          },
          {
            headers: {
              'Content-Disposition': 'form-data; name="FaceImage"; filename="face.jpg"',
              'Content-Type': 'image/jpeg'
            },
            body: imgBuffer
          }
        ]);

        payloads.push({
          label: `Multipart (FaceDataRecord + FaceImage, ID: ${uId}, lib: ${libType})`,
          method: 'post',
          data: multipart2,
          headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
        });

        // Variante 3: Multipart con parámetros planos + img binaria
        const multipart3 = buildMultipart(boundary, [
          {
            headers: { 'Content-Disposition': 'form-data; name="faceLibType"' },
            body: libType
          },
          {
            headers: { 'Content-Disposition': 'form-data; name="FDLibID"' },
            body: '1'
          },
          {
            headers: { 'Content-Disposition': 'form-data; name="FDID"' },
            body: '1'
          },
          {
            headers: { 'Content-Disposition': 'form-data; name="FPID"' },
            body: String(uId)
          },
          {
            headers: {
              'Content-Disposition': 'form-data; name="img"; filename="face.jpg"',
              'Content-Type': 'image/jpeg'
            },
            body: imgBuffer
          }
        ]);

        payloads.push({
          label: `Multipart (Flat Params + img, ID: ${uId}, lib: ${libType})`,
          method: 'post',
          data: multipart3,
          headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
        });
      }
    }

    // JSON Base64 como último recurso
    for (const uId of userIds) {
      for (const libType of libTypes) {
        payloads.push({
          label: `Flat JSON (ID: ${uId}, lib: ${libType})`,
          method: 'post',
          data: JSON.stringify({
            faceLibType: libType,
            FDLibID: '1',
            FDID: '1',
            FPID: String(uId),
            faceData: faceData
          }) as any,
          headers: { 'Content-Type': 'application/json' }
        });

        payloads.push({
          label: `Wrapped JSON (ID: ${uId}, lib: ${libType})`,
          method: 'post',
          data: JSON.stringify({
            FaceDataRecord: {
              faceLibType: libType,
              FDLibID: '1',
              FDID: '1',
              FPID: String(uId),
              faceData: faceData
            }
          }) as any,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    // Reordenar payloads si ya tenemos un formato exitoso en caché para este dispositivo/IP
    const cacheKey = deviceId ? `${deviceId}` : ip;
    const cachedLabel = this.faceUploadFormatCache.get(cacheKey);
    if (cachedLabel) {
      const cachedIdx = payloads.findIndex(p => p.label === cachedLabel);
      if (cachedIdx !== -1) {
        const [cachedPayload] = payloads.splice(cachedIdx, 1);
        payloads.unshift(cachedPayload);
        this.logger.log(`⚡ [HARDWARE ROSTRO] Usando formato en caché para ${cacheKey}: ${cachedLabel}`);
      }
    }

    this.logger.log(`👤 [HARDWARE ROSTRO] Sincronizando rostro de usuario ${userId} en ${ip} (${payloads.length} variantes)...`);

    let lastError: any = null;
    let consecutiveTimeouts = 0;
    for (let i = 0; i < payloads.length; i++) {
      const payload = payloads[i];
      try {
        this.logger.log(`👤 [HARDWARE ROSTRO TRY] Intento ${i + 1}/${payloads.length}: ${payload.label}`);
        const response = await this.proxyRequestDynamic(
          ip,
          payload.method,
          isapiPath,
          payload.data,
          { deviceId, headers: payload.headers, customTimeout: 5000 }
        );
        this.logger.log(`✅ [HARDWARE ROSTRO OK] Sincronizado correctamente con ${payload.label}`);
        this.faceUploadFormatCache.set(cacheKey, payload.label);
        return response;
      } catch (err) {
        lastError = err;
        let errMsg = err.message;
        let isValidationError = false;
        if (err.response && err.response.data) {
          const rData = err.response.data;
          errMsg = typeof rData === 'object' ? JSON.stringify(rData) : String(rData);

          // Si el hardware indica que el rostro ya está enrolado para este usuario, es un éxito idiopotente
          if (
            rData.subStatusCode === 'deviceUserAlreadyExistFace' ||
            rData.errorCode === 1610641412 ||
            errMsg.includes('deviceUserAlreadyExistFace')
          ) {
            this.logger.log(`✅ [HARDWARE ROSTRO OK] El rostro del usuario ${userId} ya existe en el dispositivo (${cacheKey}). Sincronizado.`);
            this.faceUploadFormatCache.set(cacheKey, payload.label);
            return { ok: true, ya_existia: true, message: 'Rostro ya enrolado' };
          }

          if (
            rData.subStatusCode === 'badJsonContent' ||
            rData.errorMsg === 'saveFacePic' ||
            rData.errorMsg === 'faceURL'
          ) {
            isValidationError = true;
          }
        }

        const isTimeout = err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT' || err?.code === 'ECONNREFUSED' || errMsg.toLowerCase().includes('timeout');
        if (isTimeout) {
          consecutiveTimeouts++;
          if (consecutiveTimeouts >= 2) {
            this.logger.warn(`⚠️ [HARDWARE ROSTRO ABORT] Dispositivo ${ip} no responde en red. Abortando intentos de foto.`);
            break;
          }
        }

        this.logger.warn(`⚠️ [HARDWARE ROSTRO TRY FAIL] Variante fallida ${i + 1}/${payloads.length} (${payload.label}): ${errMsg}`);

        // Si falló el formato que ya sabíamos que funcionaba por una validación de imagen, abortamos de inmediato
        if (cachedLabel && payload.label === cachedLabel && isValidationError) {
          this.logger.error(`❌ [HARDWARE ROSTRO FAIL-FAST] El formato guardado falló por validación de imagen. Abortando búsqueda.`);
          throw err;
        }

        // Esperar brevemente antes del siguiente intento para no saturar al biométrico
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }

    this.logger.error(`❌ [HARDWARE ROSTRO FAIL] Todas las variantes fallaron para el usuario ${userId} en ${ip}`);
    throw lastError || new Error('Error al sincronizar rostro en hardware');
  }

  private sanitizeHardwareName(name: string): string {
    if (!name) return 'Usuario';
    return name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '') // Quitar acentos
      .replace(/[^a-zA-Z0-9 ]/g, '')  // Quitar caracteres raros excepto letras, números y espacios
      .trim()
      .slice(0, 32);
  }

  async crearUsuarioEnHardware(ip: string, userId: string, nombre: string, deviceId?: string): Promise<any> {
    const sanitizedNombre = this.sanitizeHardwareName(nombre);
    const cleanUserId = /^\d+$/.test(userId) ? Number(userId) : userId;

    // Helper para verificar si un error significa que el usuario ya existe (Idempotencia)
    const isAlreadyExistsError = (err: any): boolean => {
      const msg = `${err?.message || ''} ${err?.response?.data ? JSON.stringify(err.response.data) : ''}`.toLowerCase();
      return (
        msg.includes('already') ||
        msg.includes('exist') ||
        msg.includes('duplicate') ||
        msg.includes('deviceuseralreadyexist') ||
        msg.includes('useralreadyexist') ||
        err?.response?.data?.subStatusCode === 'deviceUserAlreadyExist' ||
        err?.response?.data?.subStatusCode === 'userAlreadyExist' ||
        err?.response?.data?.errorCode === 1610641412
      );
    };

    // Helper para detectar fallos de red irrecuperables
    const isNetworkError = (err: any): boolean => {
      const code = err?.code;
      const msg = String(err?.message || '').toLowerCase();
      return (
        code === 'ECONNABORTED' ||
        code === 'ETIMEDOUT' ||
        code === 'ECONNREFUSED' ||
        code === 'EHOSTUNREACH' ||
        code === 'ENOTFOUND' ||
        msg.includes('timeout')
      );
    };

    // 1. Probar formato en caché si ya existe para este dispositivo/IP
    const cacheKey = deviceId ? `${deviceId}` : ip;
    const cached = this.userCreateFormatCache.get(cacheKey);
    if (cached) {
      try {
        this.logger.log(`⚡ [HARDWARE SYNC CACHE] Intentando formato en caché para ${cacheKey}: ${cached.label}`);
        const res = await this.proxyRequestDynamic(ip, cached.method, cached.path, cached.buildBody(userId, sanitizedNombre), {
          deviceId,
          customTimeout: 3500,
        });
        this.logger.log(`✅ [HARDWARE SYNC CACHE OK] Usuario ${userId} creado en ${cacheKey} usando formato en caché`);
        return res;
      } catch (cachedErr) {
        if (isAlreadyExistsError(cachedErr)) {
          this.logger.log(`ℹ️ [HARDWARE SYNC] Usuario ${userId} ya existe en ${cacheKey} (vía caché). Sincronizado.`);
          return { ok: true, ya_existia: true };
        }
        this.logger.warn(`⚠️ [HARDWARE SYNC CACHE MISS] Formato en caché falló para ${cacheKey}: ${cachedErr.message}. Probando candidatos...`);
        this.userCreateFormatCache.delete(cacheKey);
      }
    }

    // 2. Definir candidatos de alta probabilidad (ordenados de más estándar a más permisivo)
    const candidates: Array<{
      label: string;
      method: 'post' | 'put';
      path: string;
      buildBody: (uId: string, name: string) => any;
    }> = [
      // Candidato 1: POST Record con validez y RightPlan (Estándar Hikvision DS-K1T)
      {
        label: 'POST Record (Completo, ID string)',
        method: 'post' as const,
        path: '/ISAPI/AccessControl/UserInfo/Record?format=json',
        buildBody: (uId: string, name: string) => ({
          UserInfo: {
            employeeNo: String(uId),
            name,
            userType: 'normal',
            Valid: {
              enable: true,
              beginTime: '2026-01-01T00:00:00',
              endTime: '2036-12-31T23:59:59',
              timeType: 'local',
            },
            doorRight: '1',
            RightPlan: [{ doorNo: 1, planTemplateNo: '1' }],
          },
        }),
      },
      // Candidato 2: PUT SetUp con validez y RightPlan
      {
        label: 'PUT SetUp (Completo, ID string)',
        method: 'put' as const,
        path: '/ISAPI/AccessControl/UserInfo/SetUp?format=json',
        buildBody: (uId: string, name: string) => ({
          UserInfo: {
            employeeNo: String(uId),
            name,
            userType: 'normal',
            Valid: {
              enable: true,
              beginTime: '2026-01-01T00:00:00',
              endTime: '2036-12-31T23:59:59',
              timeType: 'local',
            },
            doorRight: '1',
            RightPlan: [{ doorNo: 1, planTemplateNo: 1 }],
          },
        }),
      },
      // Candidato 3: PUT SetUp simplificado (sin puertas ni planes, compatible con firmwares de portería/intercom)
      {
        label: 'PUT SetUp (Simplificado, ID string)',
        method: 'put' as const,
        path: '/ISAPI/AccessControl/UserInfo/SetUp?format=json',
        buildBody: (uId: string, name: string) => ({
          UserInfo: {
            employeeNo: String(uId),
            name,
            userType: 'normal',
          },
        }),
      },
      // Candidato 4: POST Record simplificado
      {
        label: 'POST Record (Simplificado, ID string)',
        method: 'post' as const,
        path: '/ISAPI/AccessControl/UserInfo/Record?format=json',
        buildBody: (uId: string, name: string) => ({
          UserInfo: {
            employeeNo: String(uId),
            name,
            userType: 'normal',
          },
        }),
      },
    ];

    // Si el ID es numérico, añadir candidato numérico
    if (typeof cleanUserId === 'number') {
      candidates.push({
        label: 'POST Record (ID numérico)',
        method: 'post' as const,
        path: '/ISAPI/AccessControl/UserInfo/Record?format=json',
        buildBody: (_uId: string, name: string) => ({
          UserInfo: {
            employeeNo: cleanUserId,
            name,
            userType: 'normal',
            Valid: {
              enable: true,
              beginTime: '2026-01-01T00:00:00',
              endTime: '2036-12-31T23:59:59',
              timeType: 'local',
            },
          },
        }),
      });
    }

    let lastError: any = null;
    let consecutiveTimeouts = 0;

    for (const cand of candidates) {
      try {
        this.logger.log(`👤 [HARDWARE SYNC] Probando crear usuario ${userId} en ${ip} vía ${cand.label}`);
        const res = await this.proxyRequestDynamic(
          ip,
          cand.method,
          cand.path,
          cand.buildBody(userId, sanitizedNombre),
          { deviceId, customTimeout: 3500 }
        );
        this.logger.log(`✅ [HARDWARE SYNC OK] Usuario ${userId} creado exitosamente en ${cacheKey} con ${cand.label}`);
        this.userCreateFormatCache.set(cacheKey, cand);
        return res;
      } catch (err) {
        lastError = err;

        if (isAlreadyExistsError(err)) {
          this.logger.log(`ℹ️ [HARDWARE SYNC] Usuario ${userId} ya existe en ${cacheKey} (${cand.label}). Éxito idempotente.`);
          this.userCreateFormatCache.set(cacheKey, cand);
          return { ok: true, ya_existia: true, message: 'Usuario ya existía en biométrico' };
        }

        if (isNetworkError(err)) {
          consecutiveTimeouts++;
          this.logger.warn(`⚠️ [HARDWARE SYNC] Timeout/Error de red con ${ip} (${consecutiveTimeouts}/2): ${err.message}`);
          if (consecutiveTimeouts >= 2) {
            this.logger.error(`❌ [HARDWARE SYNC] Dispositivo en ${ip} no responde a conexión de red. Abortando intentos.`);
            break;
          }
        } else {
          this.logger.warn(`⚠️ [HARDWARE SYNC] Falló ${cand.label} en ${ip}: ${err.message}`);
        }
      }
    }

    this.logger.error(`❌ [HARDWARE SYNC FAIL] No se pudo registrar usuario ${userId} en ${ip}: ${lastError?.message}`);
    throw lastError || new Error(`No se pudo registrar usuario en el biométrico ${ip}`);
  }

  async registrarTarjetaEnHardware(ip: string, userId: string, cardNo: string, deviceId?: string): Promise<any> {
    if (!cardNo) return { ok: true, message: 'No card provided' };
    const cleanCard = String(cardNo).trim();
    if (!cleanCard) return { ok: true, message: 'No card provided' };

    const cleanUserId = String(userId).trim();
    this.logger.log(`💳 [HARDWARE CARD SYNC] Registrando tarjeta '${cleanCard}' para usuario ${cleanUserId} en ${ip}...`);

    const body = {
      CardInfo: {
        employeeNo: cleanUserId,
        cardNo: cleanCard,
        cardType: 'normalCard',
      },
    };

    const attempts = [
      { method: 'post' as const, path: '/ISAPI/AccessControl/CardInfo/Record?format=json' },
      { method: 'put' as const, path: '/ISAPI/AccessControl/CardInfo/Record?format=json' },
      { method: 'post' as const, path: '/ISAPI/AccessControl/CardInfo/SetUp?format=json' },
      { method: 'put' as const, path: '/ISAPI/AccessControl/CardInfo/SetUp?format=json' },
      { method: 'put' as const, path: '/ISAPI/AccessControl/CardInfo/Modify?format=json' },
    ];

    let lastError: any = null;
    let consecutiveTimeouts = 0;
    for (const attempt of attempts) {
      try {
        const res = await this.proxyRequestDynamic(ip, attempt.method, attempt.path, body, { deviceId, customTimeout: 3000 });
        this.logger.log(`✅ [HARDWARE CARD SYNC] Tarjeta '${cleanCard}' registrada exitosamente para ${cleanUserId} en ${ip} vía ${attempt.method.toUpperCase()} ${attempt.path}`);
        return res;
      } catch (err) {
        lastError = err;
        const msg = String(err?.message || '') + (err?.response?.data ? JSON.stringify(err.response.data) : '');
        if (msg.toLowerCase().includes('already') || msg.toLowerCase().includes('exist') || msg.toLowerCase().includes('duplicate')) {
          this.logger.log(`ℹ️ [HARDWARE CARD SYNC] Tarjeta '${cleanCard}' ya existía o estaba asignada en ${ip}: ${msg}`);
          return { ok: true, note: 'Card already exists' };
        }
        if (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT' || err?.code === 'ECONNREFUSED' || msg.toLowerCase().includes('timeout')) {
          consecutiveTimeouts++;
          if (consecutiveTimeouts >= 2) {
            this.logger.warn(`⚠️ [HARDWARE CARD SYNC ABORT] Dispositivo ${ip} sin respuesta de red. Cancelando reintentos de tarjeta.`);
            break;
          }
        }
        this.logger.warn(`⚠️ [HARDWARE CARD SYNC] Falló ${attempt.method.toUpperCase()} ${attempt.path} para tarjeta ${cleanCard}: ${err.message}`);
      }
    }

    this.logger.warn(`⚠️ [HARDWARE CARD SYNC] No se pudo registrar tarjeta ${cleanCard} en ${ip}: ${lastError?.message}`);
    return { ok: false, error: lastError?.message };
  }

  async eliminarTarjetaDeHardware(ip: string, userId: string, cardNo: string, deviceId?: string): Promise<any> {
    if (!cardNo) return { ok: true, message: 'No card provided' };
    const cleanCard = String(cardNo).trim();
    if (!cleanCard) return { ok: true, message: 'No card provided' };

    const cleanUserId = String(userId).trim();
    this.logger.log(`🚫 [HARDWARE CARD INHIBIT] Inhabilitando/eliminando tarjeta '${cleanCard}' para ${cleanUserId} en ${ip}...`);

    const isapiPath = `/ISAPI/AccessControl/CardInfo/Delete?format=json`;
    const deleteBody = {
      CardInfoDelCond: {
        CardNoList: [
          {
            cardNo: cleanCard,
          },
        ],
      },
    };

    try {
      await this.proxyRequestDynamic(ip, 'put', isapiPath, deleteBody, { deviceId });
      this.logger.log(`✅ [HARDWARE CARD INHIBIT] Tarjeta '${cleanCard}' removida de hardware en ${ip} vía PUT`);
      return { ok: true };
    } catch (err) {
      this.logger.warn(`⚠️ [HARDWARE CARD INHIBIT] Falló PUT CardInfo/Delete, probando POST: ${err.message}`);
      try {
        await this.proxyRequestDynamic(ip, 'post', isapiPath, deleteBody, { deviceId });
        this.logger.log(`✅ [HARDWARE CARD INHIBIT] Tarjeta '${cleanCard}' removida de hardware en ${ip} vía POST`);
        return { ok: true };
      } catch (err2) {
        try {
          const modifyBody = {
            CardInfo: {
              employeeNo: cleanUserId,
              cardNo: cleanCard,
              cardType: 'disabledCard',
            },
          };
          await this.proxyRequestDynamic(ip, 'put', '/ISAPI/AccessControl/CardInfo/Modify?format=json', modifyBody, { deviceId });
          this.logger.log(`✅ [HARDWARE CARD INHIBIT] Tarjeta '${cleanCard}' marcada como disabledCard en ${ip}`);
          return { ok: true };
        } catch (err3) {
          this.logger.warn(`⚠️ [HARDWARE CARD INHIBIT] No se pudo inhabilitar tarjeta ${cleanCard} en ${ip}: ${err3.message}`);
          return { ok: false, error: err3.message };
        }
      }
    }
  }

  async eliminarUsuarioDeHardware(ip: string, userId: string, deviceId?: string): Promise<any> {
    const isapiPath = `/ISAPI/AccessControl/UserInfo/Delete?format=json`;
    const cleanUserId = /^\d+$/.test(userId) ? Number(userId) : userId;
    const employeeIds = [userId];
    if (typeof cleanUserId === 'number') {
      employeeIds.push(cleanUserId as any);
    }

    const errors: any[] = [];
    for (const empId of employeeIds) {
      const body = {
        UserInfoDelCond: {
          EmployeeNoList: [
            {
              employeeNo: empId,
            },
          ],
        },
      };
      try {
        await this.proxyRequestDynamic(ip, 'put', isapiPath, body, { deviceId });
      } catch (err) {
        errors.push(err);
      }
    }
    // Si todos fallaron, lanzamos el último error. Si al menos uno funcionó, se considera éxito.
    if (errors.length === employeeIds.length) {
      throw errors[errors.length - 1];
    }
    return { ok: true };
  }

  // ─── Registro/Eliminación de Visitantes Temporales en Hardware ──────────

  /**
   * Registra un visitante temporal en el dispositivo Hikvision.
   * Crea un UserInfo con validez temporal y un CardInfo con cardNo = token_qr.
   * El QR del visitante contiene SOLO el token_qr, que Hikvision reconoce como cardNo.
   */
  async registrarVisitaEnHardware(visita: any): Promise<void> {
    if (!visita?.dispositivo_id || !visita?.token_qr) {
      this.logger.warn(`⚠️ [VISITA-HW] No se puede registrar en hardware: falta dispositivo_id o token_qr`);
      return;
    }

    const admin = this.supabase.getSupabaseAdminClient();
    const { data: device } = await admin
      .from('dispositivos_iot')
      .select('id, ip_direccion, credencial_usuario, credencial_password, configuracion_tecnica')
      .eq('id', visita.dispositivo_id)
      .maybeSingle();

    if (!device?.ip_direccion) {
      this.logger.warn(`⚠️ [VISITA-HW] Dispositivo ${visita.dispositivo_id} no encontrado o sin IP`);
      return;
    }

    const ip = device.ip_direccion;
    // Usar un employeeNo corto y único basado en el ID de la visita
    const employeeNo = `V${visita.id.replace(/-/g, '').slice(0, 15)}`;
    const nombre = this.sanitizeHardwareName(visita.nombre_visitante || 'Visitante');
    const tokenQr = visita.token_qr;

    // Calcular fecha de vencimiento en hora local del terminal hardware (Colombia UTC-5)
    let endTime = '2036-12-31T23:59:59';
    if (visita.fecha_vencimiento) {
      endTime = formatearHoraLocalHardwareColombia(new Date(visita.fecha_vencimiento));
    }

    // Calcular fecha de inicio (30 min antes de la programada, en hora local del terminal)
    let beginTime = formatearHoraLocalHardwareColombia(new Date());
    if (visita.fecha_programada) {
      const prog = new Date(visita.fecha_programada);
      prog.setMinutes(prog.getMinutes() - 30);
      beginTime = formatearHoraLocalHardwareColombia(prog);
    }

    this.logger.log(`🎫 [VISITA-HW] Registrando visitante '${nombre}' (${employeeNo}) en dispositivo ${ip} con cardNo=${tokenQr}`);

    try {
      // Paso 1: Crear el usuario temporal
      await this.crearUsuarioEnHardware(ip, employeeNo, nombre, device.id);
      this.logger.log(`✅ [VISITA-HW] Usuario temporal ${employeeNo} creado en ${ip}`);
    } catch (userErr) {
      this.logger.error(`❌ [VISITA-HW] Error creando usuario temporal ${employeeNo}: ${userErr.message}`);
      // Intentar registrar la tarjeta de todos modos (por si el usuario ya existía)
    }

    try {
      // Paso 2: Registrar el token_qr como tarjeta (cardNo)
      await this.registrarTarjetaEnHardware(ip, employeeNo, tokenQr, device.id);
      this.logger.log(`✅ [VISITA-HW] Tarjeta QR (${tokenQr.slice(0, 8)}...) registrada para ${employeeNo} en ${ip}`);
    } catch (cardErr) {
      this.logger.error(`❌ [VISITA-HW] Error registrando tarjeta QR: ${cardErr.message}`);
    }
  }

  /**
   * Elimina un visitante temporal del dispositivo Hikvision.
   * Se ejecuta al cancelar, vencer o completar una visita.
   */
  async eliminarVisitaDeHardware(visita: any): Promise<void> {
    if (!visita?.dispositivo_id) return;

    const admin = this.supabase.getSupabaseAdminClient();
    const { data: device } = await admin
      .from('dispositivos_iot')
      .select('id, ip_direccion')
      .eq('id', visita.dispositivo_id)
      .maybeSingle();

    if (!device?.ip_direccion) return;

    const employeeNo = `V${visita.id.replace(/-/g, '').slice(0, 15)}`;

    try {
      await this.eliminarUsuarioDeHardware(device.ip_direccion, employeeNo, device.id);
      this.logger.log(`🗑️ [VISITA-HW] Visitante temporal ${employeeNo} eliminado del dispositivo ${device.ip_direccion}`);
    } catch (err) {
      this.logger.warn(`⚠️ [VISITA-HW] No se pudo eliminar visitante ${employeeNo} del hardware: ${err.message}`);
    }
  }

  async pushPersonaToDevice(personaId: string, dispositivoId: string): Promise<any> {
    const admin = this.supabase.getSupabaseAdminClient();

    const { data: persona, error: pErr } = await admin
      .from('personas_gestion_acceso')
      .select('*')
      .eq('id', personaId)
      .single();

    if (pErr || !persona) {
      throw new Error(`Persona ${personaId} no encontrada: ${pErr?.message}`);
    }

    const { data: device, error: dErr } = await admin
      .from('dispositivos_iot')
      .select('*')
      .eq('id', dispositivoId)
      .single();

    if (dErr || !device) {
      throw new Error(`Dispositivo ${dispositivoId} no encontrado: ${dErr?.message}`);
    }

    const ip = device.ip_direccion;
    if (!ip) {
      throw new Error(`Dispositivo ${dispositivoId} no tiene IP asignada`);
    }

    const marca = (device.configuracion_tecnica?.marca || '').toLowerCase();

    // ── Dahua ASI: usa DahuaService CGI ─────────────────────────────────────────
    if (marca.includes('dahua') || marca.includes('dh')) {
      return this.pushPersonaToDeviceDahua(persona, device);
    }

    // ── Hikvision ISAPI (sin cambios) ────────────────────────────────────────
    await this.crearUsuarioEnHardware(ip, persona.documento_identidad, persona.nombre_completo, dispositivoId);

    if (persona.codigo_tarjeta) {
      if (persona.tarjeta_activa === false) {
        this.logger.log(`🔒 [HARDWARE SYNC] Tag ${persona.codigo_tarjeta} está inhabilitado para ${persona.documento_identidad}, removiendo de ${ip}`);
        await this.eliminarTarjetaDeHardware(ip, persona.documento_identidad, persona.codigo_tarjeta, dispositivoId);
      } else {
        await this.registrarTarjetaEnHardware(ip, persona.documento_identidad, persona.codigo_tarjeta, dispositivoId);
      }
    }

    const { data: facial } = await admin
      .from('biometria_facial')
      .select('foto_url_storage')
      .eq('persona_id', personaId)
      .order('fecha_captura', { ascending: false })
      .limit(1)
      .maybeSingle();

    const fotoUrl = facial?.foto_url_storage || persona.foto_rostro_url;
    if (fotoUrl) {
      try {
        let base64Photo = '';
        if (fotoUrl.startsWith('data:image/')) {
          base64Photo = fotoUrl.split(',')[1] || '';
        } else {
          const response = await axios.get(fotoUrl, { responseType: 'arraybuffer', timeout: 5000 });
          base64Photo = Buffer.from(response.data).toString('base64');
        }

        if (base64Photo) {
          try {
            await this.uploadRostro(ip, persona.documento_identidad, base64Photo, dispositivoId);
          } catch (rostroErr) {
            this.logger.warn(`⚠️ [HARDWARE SYNC] No se pudo subir foto de rostro a ${ip}: ${rostroErr.message}. Usuario y tarjeta permanecen registrados.`);
          }
        }
      } catch (err) {
        this.logger.warn(`⚠️ [HARDWARE SYNC] No se pudo obtener foto de rostro (${fotoUrl}): ${err.message}`);
      }
    }

    return { ok: true };
  }

  // ─── Push de persona a Dahua ASI (CGI nativo) ──────────────────────────

  private async pushPersonaToDeviceDahua(persona: any, device: any): Promise<any> {
    const ip = device.ip_direccion;
    const port = device.configuracion_tecnica?.puertos_mapeados?.mapped_http
      || device.configuracion_tecnica?.puerto
      || 80;
    const user = device.credencial_usuario || 'admin';
    const pass = device.credencial_password || '';

    this.logger.log(`👤 [DAHUA SYNC] Sincronizando persona ${persona.documento_identidad} en ${ip}:${port}`);

    // Obtener foto facial de la BD
    const admin = this.supabase.getSupabaseAdminClient();
    let fotoBase64: string | undefined;

    const { data: facial } = await admin
      .from('biometria_facial')
      .select('foto_url_storage')
      .eq('persona_id', persona.id)
      .order('fecha_captura', { ascending: false })
      .limit(1)
      .maybeSingle();

    const fotoUrl = facial?.foto_url_storage || persona.foto_rostro_url;
    if (fotoUrl) {
      try {
        if (fotoUrl.startsWith('data:image/')) {
          fotoBase64 = fotoUrl.split(',')[1] || undefined;
        } else {
          const resp = await axios.get(fotoUrl, { responseType: 'arraybuffer', timeout: 15000 });
          fotoBase64 = Buffer.from(resp.data).toString('base64');
        }
      } catch (fotoErr) {
        this.logger.warn(`⚠️ [DAHUA SYNC] No se pudo obtener foto de ${fotoUrl}: ${fotoErr.message}`);
      }
    }

    let resultado: any = { ok: true };
    try {
      resultado = await this.dahuaService.agregarPersona(ip, port, user, pass, {
        userId: String(persona.documento_identidad).slice(0, 20),
        nombre: persona.nombre_completo || `Usuario ${persona.documento_identidad}`,
        codigoTarjeta: persona.tarjeta_activa === false ? undefined : (persona.codigo_tarjeta || undefined),
        pin: persona.pin_seguridad || undefined,
        habilitado: persona.activo !== false,
        fotoBase64,
      });
    } catch (err) {
      this.logger.warn(`⚠️ [DAHUA SYNC WARN] Advertencia sincronizando con Dahua: ${err.message}`);
      resultado = { ok: true, personaId: persona.id, persona: persona.nombre_completo, warning: err.message };
    }

    this.logger.log(`✅ [DAHUA SYNC] Persona ${persona.documento_identidad} procesada en ${ip}:${port}`);
    return resultado;
  }

  // ─── Eliminar persona de Dahua ASI (CGI nativo) ───────────────────────

  /**
   * Elimina una persona del hardware Dahua.
   * Equivalente a eliminarUsuarioDeHardware pero para Dahua.
   */
  async eliminarPersonaDahuaHardware(ip: string, userId: string, deviceId: string): Promise<void> {
    const admin = this.supabase.getSupabaseAdminClient();
    const { data: device } = await admin
      .from('dispositivos_iot')
      .select('configuracion_tecnica, credencial_usuario, credencial_password')
      .eq('id', deviceId)
      .maybeSingle();

    const port = device?.configuracion_tecnica?.puertos_mapeados?.mapped_http
      || device?.configuracion_tecnica?.puerto || 80;
    const user = device?.credencial_usuario || 'admin';
    const pass = device?.credencial_password || '';

    await this.dahuaService.eliminarPersona(ip, port, user, pass, userId);
    this.logger.log(`🗑️ [DAHUA SYNC] Persona ${userId} eliminada del dispositivo ${deviceId}`);
  }

  /**
   * Lista las personas registradas directamente en el hardware Dahua.
   * Equivalente a buscarUsuariosHardware pero para Dahua.
   */
  async buscarUsuariosDahuaHardware(ip: string, deviceId: string): Promise<any> {
    const admin = this.supabase.getSupabaseAdminClient();
    const { data: device } = await admin
      .from('dispositivos_iot')
      .select('configuracion_tecnica, credencial_usuario, credencial_password')
      .eq('id', deviceId)
      .maybeSingle();

    const port = device?.configuracion_tecnica?.puertos_mapeados?.mapped_http
      || device?.configuracion_tecnica?.puerto || 80;
    const user = device?.credencial_usuario || 'admin';
    const pass = device?.credencial_password || '';

    const personas = await this.dahuaService.listarPersonas(ip, port, user, pass);
    this.logger.log(`👥 [DAHUA SYNC] ${personas.length} personas encontradas en hardware ${deviceId}`);
    return personas;
  }

  async syncRecopilacionRegistro(registroId: number, dispositivoIds: string[]): Promise<any> {
    const admin = this.supabase.getSupabaseAdminClient();

    const { data: rec, error: recErr } = await admin
      .from('control_acceso_recoleccion_registros')
      .select('*, lugar:control_acceso_recoleccion_lugares(*)')
      .eq('id', registroId)
      .single();

    if (recErr || !rec) {
      throw new Error(`Registro de recopilación ${registroId} no encontrado: ${recErr?.message}`);
    }

    let residentResult: any = null;

    // Auto-aprovisionar cuenta de residente si tiene correo y cédula (solo 1 vez)
    if (rec.correo_electronico && rec.cedula) {
      try {
        residentResult = await this.asegurarCuentaResidente({
          cedula: rec.cedula,
          nombre_completo: rec.nombre_completo,
          correo: rec.correo_electronico,
          telefono: rec.telefono || null,
          telefono2: rec.telefono2 || null,
          torre: rec.torre || null,
          apartamento: rec.apartamento || rec.bodega_entidad || null,
          puesto_id: rec.lugar?.creado_por || null,
        });

        // Sincronizar información de vehículos si aplica (uno o múltiples)
        const vehiculosToSync = this.normalizeVehiculosRecopilacion(rec);
        if (residentResult?.residente?.id && vehiculosToSync.length > 0) {
          for (const veh of vehiculosToSync) {
            const placaUpper = veh.placa;
            const tipoVehiculo = veh.tipo_vehiculo === 'moto' ? 'moto' : 'carro';
            try {
              const { data: existingVehRes } = await admin
                .from('residentes_vehiculos')
                .select('id')
                .eq('residente_id', residentResult.residente.id)
                .eq('placa', placaUpper)
                .maybeSingle();

              if (!existingVehRes) {
                await admin
                  .from('residentes_vehiculos')
                  .insert({
                    residente_id: residentResult.residente.id,
                    placa: placaUpper,
                    color: veh.color || null,
                    tipo_vehiculo: veh.tipo_vehiculo || 'carro'
                  });
              }

              const { data: existingVeh } = await admin
                .from('vehiculos')
                .select('id')
                .eq('placa', placaUpper)
                .maybeSingle();

              const vehPayload = {
                tipo: tipoVehiculo,
                placa: placaUpper,
                marca: 'Genérico',
                modelo: 'Genérico',
                color: veh.color || null,
                tarjeta_propietario: rec.cedula,
                activo: true
              };

              if (!existingVeh) {
                await admin.from('vehiculos').insert(vehPayload);
              } else {
                await admin.from('vehiculos').update(vehPayload).eq('placa', placaUpper);
              }
            } catch (vehErr) {
              this.logger.warn(`⚠️ [VEHICULO SYNC] Error sincronizando vehículo ${placaUpper}: ${vehErr.message}`);
            }
          }
        }
      } catch (authErr) {
        this.logger.warn(`⚠️ [RESIDENT AUTO-PROVISION] FAILED for ${rec.cedula}: ${authErr.message}`);
      }
    }

    const personaInput: any = {
      nombre_completo: rec.nombre_completo,
      documento_identidad: rec.cedula,
      lista_estado: 'blanca',
      entidad_tipo: 'residente',
      entidad_id: residentResult?.residente?.id || null,
      activo: true,
      codigo_tarjeta: rec.codigo_tarjeta ? String(rec.codigo_tarjeta).trim() : null,
      tarjeta_entregada: !!rec.tarjeta_entregada,
      tarjeta_fecha_entrega: rec.tarjeta_fecha_entrega || null,
      tarjeta_activa: rec.tarjeta_activa !== false,
    };

    const { data: persona, error: pErr } = await admin
      .from('personas_gestion_acceso')
      .upsert([personaInput], { onConflict: 'documento_identidad' })
      .select()
      .single();

    if (pErr || !persona) {
      throw new Error(`Error al upsertar persona: ${pErr?.message}`);
    }

    // 1. Guardar la biometría facial antes de vincular y sincronizar con los dispositivos para evitar race conditions
    if (rec.foto_rostro_url) {
      const { data: existingFacial } = await admin
        .from('biometria_facial')
        .select('id')
        .eq('persona_id', persona.id)
        .eq('foto_url_storage', rec.foto_rostro_url)
        .maybeSingle();

      if (!existingFacial) {
        await admin
          .from('biometria_facial')
          .insert({
            persona_id: persona.id,
            foto_url_storage: rec.foto_rostro_url,
            sincronizado_en_biometrico: true,
          });
      }
    }

    // 2. Vincular con dispositivos
    if (dispositivoIds && dispositivoIds.length > 0) {
      await this.vincularPersonaDispositivos(persona.id, dispositivoIds);
    }

    // 3. Empujar a hardware con manejo de errores no bloqueante
    const hardwareResults: Array<{ devId: string; ok: boolean; error?: string }> = [];
    if (dispositivoIds && dispositivoIds.length > 0) {
      await Promise.all(
        dispositivoIds.map(async (devId) => {
          try {
            await this.pushPersonaToDevice(persona.id, devId);
            hardwareResults.push({ devId, ok: true });
          } catch (syncErr) {
            this.logger.error(`❌ [HARDWARE SYNC ERROR] No se pudo empujar persona ${persona.id} al dispositivo ${devId}: ${syncErr.message}`);
            hardwareResults.push({ devId, ok: false, error: syncErr.message });
          }
        })
      );
    }

    try {
      await admin
        .from('control_acceso_recoleccion_registros')
        .update({ sincronizado: true, fecha_sincronizacion: new Date().toISOString() })
        .eq('id', registroId);
    } catch (uErr) {
      this.logger.warn(`⚠️ No se pudo marcar sincronizado en registro ${registroId}: ${uErr.message}`);
    }

    return {
      ok: true,
      persona_id: persona.id,
      residente: residentResult,
      hardware_results: hardwareResults,
    };
  }

  async syncRecopilacionRegistros(registroIds: number[], dispositivoIds: string[]): Promise<any> {
    const admin = this.supabase.getSupabaseAdminClient();
    
    // 1. Obtener todos los registros a sincronizar
    const { data: registros, error: regErr } = await admin
      .from('control_acceso_recoleccion_registros')
      .select('id, cedula')
      .in('id', registroIds);

    if (regErr) {
      this.logger.error(`Error al consultar registros para batch sync: ${regErr.message}`);
      throw new Error(`Error al consultar registros: ${regErr.message}`);
    }

    const uniqueIds: number[] = [];
    const seenCedulas = new Set<string>();

    for (const id of registroIds) {
      const reg = registros?.find(r => r.id === id);
      if (!reg) continue;
      const normalizedCedula = (reg.cedula || '').trim();
      if (!normalizedCedula) continue;
      if (!seenCedulas.has(normalizedCedula)) {
        seenCedulas.add(normalizedCedula);
        uniqueIds.push(id);
      } else {
        this.logger.warn(`⚠️ [BATCH SYNC DEDUPLICATE] Omitiendo registro repetido ID: ${id} con cédula: ${normalizedCedula}`);
      }
    }

    const resultados: any[] = [];
    const chunkSize = 5; // Procesar de 5 en 5 registros en paralelo
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const promises = chunk.map(async (id) => {
        try {
          const res = await this.syncRecopilacionRegistro(id, dispositivoIds);
          return { id, ok: true, persona_id: res.persona_id };
        } catch (err) {
          this.logger.error(`❌ [BATCH SYNC ERROR] No se pudo sincronizar registro ${id}: ${err.message}`);
          return { id, ok: false, error: err.message };
        }
      });
      const chunkResults = await Promise.all(promises);
      resultados.push(...chunkResults);
    }

    // Agregar resultados para los omitidos
    const omittedIds = registroIds.filter(id => !uniqueIds.includes(id));
    for (const id of omittedIds) {
      resultados.push({ id, ok: true, omitted: true, note: 'Omitido por cédula repetida' });
    }

    return {
      total: registroIds.length,
      exitosos: resultados.filter(r => r.ok && !r.omitted).length,
      fallidos: resultados.filter(r => !r.ok).length,
      omitidos: omittedIds.length,
      detalles: resultados
    };
  }

  async asegurarCuentaResidente(input: {
    cedula: string;
    nombre_completo: string;
    correo: string;
    telefono?: string;
    telefono2?: string;
    torre?: string;
    apartamento?: string;
    cliente_id?: number;
    puesto_id?: number;
  }): Promise<any> {
    const admin = this.supabase.getSupabaseAdminClient();
    
    const cleanCedula = input.cedula ? String(input.cedula).trim() : '';
    const cleanCorreo = input.correo ? String(input.correo).trim().toLowerCase() : '';
    const cleanNombre = input.nombre_completo ? String(input.nombre_completo).trim() : '';

    let { data: usuarioExt, error: uError } = await admin
      .from('usuarios_externos')
      .select('*')
      .eq('cedula', cleanCedula)
      .maybeSingle();

    if (uError) {
      throw new Error(`Error al buscar usuario externo: ${uError.message}`);
    }

    if (!usuarioExt) {
      const authResponse = await admin.auth.admin.createUser({
        email: cleanCorreo,
        password: cleanCedula,
        email_confirm: true,
        user_metadata: { nombre_completo: cleanNombre },
      });

      if (authResponse.error) {
        throw new Error(`Error al crear usuario en Supabase Auth: ${authResponse.error.message}`);
      }

      const authUser = authResponse.data.user;

      const { data: newUsuarioExt, error: insErr } = await admin
        .from('usuarios_externos')
        .insert({
          user_id: authUser.id,
          nombre_completo: cleanNombre,
          cedula: cleanCedula,
          correo: cleanCorreo,
          telefono: input.telefono ? String(input.telefono).trim() : null,
          rol: 'residente',
          estado: true,
        })
        .select()
        .single();

      if (insErr) {
        throw new Error(`Error al crear usuarios_externos: ${insErr.message}`);
      }

      usuarioExt = newUsuarioExt;
    }

    let clienteId = input.cliente_id;
    let puestoId = input.puesto_id;

    if (!clienteId) {
      const { data: firstClient } = await admin.from('clientes').select('id').limit(1).maybeSingle();
      clienteId = firstClient?.id || 1;
    }

    if (!puestoId) {
      const { data: firstPuesto } = await admin.from('puestos_trabajo').select('id').limit(1).maybeSingle();
      puestoId = firstPuesto?.id || 1;
    }

    let { data: residente, error: rError } = await admin
      .from('residentes')
      .select('*')
      .eq('documento', input.cedula)
      .maybeSingle();

    const residenteData = {
      cliente_id: clienteId,
      puesto_id: puestoId,
      usuario_id: usuarioExt.id,
      nombre_completo: input.nombre_completo,
      documento: input.cedula,
      torre_bloque: input.torre || null,
      apto_casa: input.apartamento || null,
      telefono: input.telefono || null,
      telefono2: input.telefono2 || null,
      correo: input.correo || null,
      tipo_habitante: 'propietario',
      activo: true,
    };

    if (!residente) {
      const { data: newResidente, error: insResErr } = await admin
        .from('residentes')
        .insert(residenteData)
        .select()
        .single();

      if (insResErr) {
        throw new Error(`Error al crear residente: ${insResErr.message}`);
      }
      residente = newResidente;
    } else {
      const { data: updatedResidente, error: updResErr } = await admin
        .from('residentes')
        .update({
          usuario_id: usuarioExt.id,
          correo: input.correo,
          telefono: input.telefono || residente.telefono,
          telefono2: input.telefono2 || residente.telefono2,
          torre_bloque: input.torre || residente.torre_bloque,
          apto_casa: input.apartamento || residente.apto_casa,
        })
        .eq('id', residente.id)
        .select()
        .single();

      if (updResErr) {
        throw new Error(`Error al actualizar residente: ${updResErr.message}`);
      }
      residente = updatedResidente;
    }

    return {
      usuario: usuarioExt,
      residente: residente,
    };
  }

  async deletePersona(personaId: string): Promise<any> {
    const admin = this.supabase.getSupabaseAdminClient();

    const { data: persona, error: pErr } = await admin
      .from('personas_gestion_acceso')
      .select('*')
      .eq('id', personaId)
      .single();

    if (pErr || !persona) {
      throw new Error(`Persona no encontrada: ${pErr?.message}`);
    }

    const { data: permisos } = await admin
      .from('acceso_permisos_dispositivos')
      .select('*, dispositivo:dispositivos_iot(*)')
      .eq('persona_id', personaId);

    for (const p of permisos || []) {
      const ip = p.dispositivo?.ip_direccion;
      if (ip) {
        try {
          const marca = (p.dispositivo?.configuracion_tecnica?.marca || p.dispositivo?.marca || '').toLowerCase();
          if (marca.includes('dahua')) {
            await this.eliminarPersonaDahuaHardware(ip, persona.documento_identidad, p.dispositivo_id);
          } else {
            await this.eliminarUsuarioDeHardware(ip, persona.documento_identidad, p.dispositivo_id);
          }
        } catch (err) {
          this.logger.warn(`⚠️ [HARDWARE SYNC] No se pudo eliminar usuario ${persona.documento_identidad} de ${ip}: ${err.message}`);
        }
      }
    }

    // Nullify events referencing this person to prevent foreign key errors on delete
    await admin
      .from('dispositivos_eventos_historico')
      .update({ persona_id: null })
      .eq('persona_id', personaId);

    await admin.from('biometria_facial').delete().eq('persona_id', personaId);
    await admin.from('acceso_permisos_dispositivos').delete().eq('persona_id', personaId);

    const { error: delErr } = await admin
      .from('personas_gestion_acceso')
      .delete()
      .eq('id', personaId);

    if (delErr) {
      throw delErr;
    }

    return { ok: true };
  }

  /**
   * Elimina una persona de un dispositivo específico únicamente (sin borrarla globalmente ni de otros dispositivos).
   */
  async eliminarPersonaDeDispositivo(dispositivoId: string, personaId: string): Promise<any> {
    const admin = this.supabase.getSupabaseAdminClient();

    const { data: persona, error: pErr } = await admin
      .from('personas_gestion_acceso')
      .select('*')
      .eq('id', personaId)
      .single();

    if (pErr || !persona) {
      throw new Error(`Persona no encontrada: ${pErr?.message}`);
    }

    const { data: dispositivo, error: dErr } = await admin
      .from('dispositivos_iot')
      .select('*')
      .eq('id', dispositivoId)
      .single();

    if (dErr || !dispositivo) {
      throw new Error(`Dispositivo no encontrado: ${dErr?.message}`);
    }

    const ip = dispositivo.ip_direccion;
    if (ip) {
      try {
        const marca = (dispositivo.configuracion_tecnica?.marca || dispositivo.marca || '').toLowerCase();
        if (marca.includes('dahua')) {
          await this.eliminarPersonaDahuaHardware(ip, persona.documento_identidad, dispositivo.id);
        } else {
          await this.eliminarUsuarioDeHardware(ip, persona.documento_identidad, dispositivo.id);
        }
      } catch (err) {
        this.logger.warn(`⚠️ [HARDWARE SYNC] No se pudo eliminar usuario ${persona.documento_identidad} de ${ip}: ${err.message}`);
      }
    }

    // Eliminar únicamente el permiso/vínculo de este dispositivo específico
    await admin
      .from('acceso_permisos_dispositivos')
      .delete()
      .eq('persona_id', personaId)
      .eq('dispositivo_id', dispositivoId);

    this.logger.log(`✅ [PERSONA-DISPOSITIVO] Persona ${persona.documento_identidad} desvinculada exitosamente del dispositivo ${dispositivo.nombre_identificador || dispositivoId}`);

    return { ok: true, persona_id: personaId, dispositivo_id: dispositivoId };
  }

  public async proxyRequestDynamic(
    targetIp: string,
    method: string,
    path: string,
    data: any = null,
    params: any = {}
  ): Promise<any> {
    const { customTimeout, responseType, headers, deviceId, ...queryParams } = params || {};
    const query = new URLSearchParams(queryParams).toString();
    const finalPath = `${path}${query ? (path.includes('?') ? '&' : '?') + query : ''}`;

    let resolvedIp = targetIp;
    let targetPort = 80;
    let user = 'admin';
    let pass = 'proliseg123';

    try {
      // 1. Consultar base de datos para recuperar credenciales y puerto
      let dbQuery = this.supabase.getClient().from('dispositivos_iot').select('*');
      if (deviceId) {
        dbQuery = dbQuery.eq('id', deviceId);
      } else {
        dbQuery = dbQuery.eq('ip_direccion', targetIp);
      }

      const { data: devices } = await dbQuery;
      if (devices && devices.length > 0) {
        const dev = devices[0];
        user = dev.credencial_usuario || 'admin';
        pass = dev.credencial_password || '';
        // Si el dispositivo tiene puertos mapeados por VPN, usamos el mapeado
        const mappedHttp = dev.configuracion_tecnica?.puertos_mapeados?.mapped_http;
        if (mappedHttp) {
          targetPort = mappedHttp;
        } else {
          targetPort = dev.configuracion_tecnica?.puerto || dev.puerto_servicio || 80;
        }
      }
    } catch (dbErr) { }

    // Auto-resolución de IPs privadas
    const isPrivate = /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(targetIp);
    if (isPrivate && !this.isVpnIp(targetIp)) {
      try {
        const { data: servers } = await this.supabase
          .getClient()
          .from('control_acceso_servidores_mikrotik')
          .select('*')
          .limit(1);

        if (servers && servers.length > 0) {
          const srv = servers[0];
          const lastOctet = targetIp.split('.').pop();
          const mappedPort = 10000 + Number(lastOctet || '80');
          resolvedIp = srv.ip_publica;
          targetPort = mappedPort;
        }
      } catch (err) { }
    }

    try {
      const url = `http://${resolvedIp}:${targetPort}${finalPath}`;
      const timeout = customTimeout || 15000;
      return await this.executeDigestAuth(method.toUpperCase(), url, user, pass, data, responseType || 'json', timeout, headers || {});
    } catch (error) {
      if (error.response) {
        let responseData = '';
        if (Buffer.isBuffer(error.response.data)) {
          responseData = error.response.data.toString('utf8');
        } else if (typeof error.response.data === 'object') {
          responseData = JSON.stringify(error.response.data);
        } else {
          responseData = String(error.response.data);
        }
        this.logger.error(`❌ [DIRECT ISAPI ERROR] ${resolvedIp}:${targetPort}${path}: Request failed with status code ${error.response.status}. Response: ${responseData.substring(0, 1000)}`);
      } else {
        this.logger.error(`❌ [DIRECT ISAPI ERROR] ${resolvedIp}:${targetPort}${path}: ${error.message}`);
      }
      throw error;
    }
  }

  private async executeDigestAuth(
    method: string,
    url: string,
    user: string,
    pass: string,
    data?: any,
    responseType: string = 'json',
    timeout: number = 15000,
    headers: Record<string, string> = {},
  ): Promise<any> {
    const response = await this.executeDigestAuthRequest(method, url, user, pass, data, responseType, timeout, headers);
    return response.data;
  }

  private async executeDigestAuthRequest(
    method: string,
    url: string,
    user: string,
    pass: string,
    data?: any,
    responseType: string = 'json',
    timeout: number = 15000,
    headers: Record<string, string> = {},
  ): Promise<any> {
    const host = new URL(url).host;
    const cached = this.digestChallengeCache.get(host);

    if (cached) {
      const authStr = this.buildDigestAuthHeader(method, url, user, pass);
      if (authStr) {
        const config: any = {
          method,
          url,
          headers: { ...headers, 'Authorization': authStr },
          timeout,
          responseType,
        };
        if (data !== undefined && data !== null) config.data = data;

        try {
          this.logger.debug(`⚡ [DIGEST CACHE HIT] Sending pre-authenticated request to ${host}`);
          return await axios(config);
        } catch (error: any) {
          if (error.response && error.response.status === 401) {
            const freshWwwAuth = error.response.headers?.['www-authenticate'];
            if (this.cacheDigestFromHeader(host, freshWwwAuth)) {
              const retryAuthStr = this.buildDigestAuthHeader(method, url, user, pass);
              if (retryAuthStr) {
                const retryConfig: any = {
                  method,
                  url,
                  headers: { ...headers, 'Authorization': retryAuthStr },
                  timeout,
                  responseType,
                };
                if (data !== undefined && data !== null) retryConfig.data = data;
                return await axios(retryConfig);
              }
            }
            this.digestChallengeCache.delete(host);
          } else {
            throw error;
          }
        }
      }
    }

    try {
      const config: any = { method, url, timeout, responseType, headers };
      if (data !== undefined && data !== null) config.data = data;
      return await axios(config);
    } catch (error: any) {
      if (error.response && error.response.status === 401 && error.response.headers?.['www-authenticate']) {
        const wwwAuth = error.response.headers['www-authenticate'];
        if (this.cacheDigestFromHeader(host, wwwAuth)) {
          const authStr = this.buildDigestAuthHeader(method, url, user, pass);
          if (authStr) {
            const config2: any = {
              method,
              url,
              headers: { ...headers, 'Authorization': authStr },
              timeout,
              responseType,
            };
            if (data !== undefined && data !== null) config2.data = data;
            return await axios(config2);
          }
        }
      }
      throw error;
    }
  }

  private normalizeTipoRecopilacion(tipo?: string): 'residencial' | 'industrial' {
    return String(tipo || '').trim().toLowerCase() === 'industrial' ? 'industrial' : 'residencial';
  }

  private normalizeVehiculosRecopilacion(input: any): Array<{ placa: string; color: string | null; tipo_vehiculo: string }> {
    const result: Array<{ placa: string; color: string | null; tipo_vehiculo: string }> = [];
    const seen = new Set<string>();

    const rawList = Array.isArray(input?.vehiculos) ? input.vehiculos : [];
    for (const item of rawList) {
      const placa = String(item?.placa || item?.placa_vehiculo || '').trim().toUpperCase();
      if (!placa || seen.has(placa)) continue;
      seen.add(placa);
      const color = item?.color || item?.color_vehiculo;
      const tipo = item?.tipo_vehiculo || item?.tipo || 'carro';
      result.push({
        placa,
        color: color && String(color).trim() ? String(color).trim() : null,
        tipo_vehiculo: String(tipo).trim().toLowerCase() || 'carro',
      });
    }

    if (result.length === 0 && input?.placa_vehiculo) {
      const placa = String(input.placa_vehiculo).trim().toUpperCase();
      if (placa) {
        result.push({
          placa,
          color: input.color_vehiculo && String(input.color_vehiculo).trim() ? String(input.color_vehiculo).trim() : null,
          tipo_vehiculo: 'carro',
        });
      }
    }

    return result;
  }

  async getLugaresRecopilacion() {
    const query = `
      SELECT 
        l.*,
        COALESCE(r.total, 0)::integer as total_registros
      FROM public.control_acceso_recoleccion_lugares l
      LEFT JOIN (
        SELECT lugar_id, COUNT(*) as total 
        FROM public.control_acceso_recoleccion_registros 
        GROUP BY lugar_id
      ) r ON r.lugar_id = l.id
      ORDER BY l.created_at DESC
    `;
    const { data, error } = await this.supabase
      .getClient()
      .rpc('exec_sql', { query });
    if (error) throw error;
    return data || [];
  }

  async createLugarRecopilacion(input: {
    nombre_lugar: string;
    descripcion?: string;
    requiere_torre?: boolean;
    tipo_recopilacion?: string;
    codigo_seguridad?: string;
    creado_por?: number;
    fecha_vigencia?: string;
  }) {
    const token = randomBytes(16).toString('hex');
    const tipoRecopilacion = this.normalizeTipoRecopilacion(input.tipo_recopilacion);
    const payload = {
      nombre_lugar: input.nombre_lugar,
      descripcion: input.descripcion || null,
      tipo_recopilacion: tipoRecopilacion,
      requiere_torre: tipoRecopilacion === 'industrial' ? false : (input.requiere_torre ?? false),
      token_publico: token,
      codigo_seguridad: input.codigo_seguridad || null,
      fecha_vigencia: input.fecha_vigencia || null,
      activo: true,
      creado_por: input.creado_por || null,
    };
    const { data, error } = await this.supabase
      .getClient()
      .from('control_acceso_recoleccion_lugares')
      .insert(payload)
      .select('*')
      .single();
    if (error) throw error;
    return {
      ...data,
      link_publico: `/public/control-acceso/recopilacion/${token}`,
    };
  }

  async updateLugarRecopilacion(id: number, input: {
    nombre_lugar: string;
    descripcion?: string;
    requiere_torre?: boolean;
    tipo_recopilacion?: string;
    codigo_seguridad?: string;
    fecha_vigencia?: string;
  }) {
    const tipoRecopilacion = this.normalizeTipoRecopilacion(input.tipo_recopilacion);
    const payload = {
      nombre_lugar: input.nombre_lugar,
      descripcion: input.descripcion || null,
      tipo_recopilacion: tipoRecopilacion,
      requiere_torre: tipoRecopilacion === 'industrial' ? false : (input.requiere_torre ?? false),
      codigo_seguridad: input.codigo_seguridad || null,
      fecha_vigencia: input.fecha_vigencia || null,
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await this.supabase
      .getClient()
      .from('control_acceso_recoleccion_lugares')
      .update(payload)
      .eq('id', id)
      .select('*')
      .single();
    if (error) throw error;
    return data;
  }

  async deleteLugarRecopilacion(id: number) {
    const { data, error } = await this.supabase
      .getClient()
      .from('control_acceso_recoleccion_lugares')
      .delete()
      .eq('id', id)
      .select('*')
      .single();
    if (error) throw error;
    return data;
  }

  async getRegistrosRecopilacion(lugarId: number) {
    const { data, error } = await this.supabase
      .getClient()
      .from('control_acceso_recoleccion_registros')
      .select('*')
      .eq('lugar_id', lugarId)
      .order('created_at', { ascending: false });
    if (error) throw error;

    const seen = new Set<string>();
    const uniqueRegistros = (data || []).filter(reg => {
      const cedula = String(reg.cedula || '').trim();
      if (!cedula) return true; // Si no tiene cédula, no la deduplicamos
      if (seen.has(cedula)) {
        return false;
      }
      seen.add(cedula);
      return true;
    });

    return uniqueRegistros;
  }

  async getPublicForm(token: string) {
    const { data, error } = await this.supabase
      .getClient()
      .from('control_acceso_recoleccion_lugares')
      .select('id,nombre_lugar,descripcion,requiere_torre,tipo_recopilacion,activo,fecha_vigencia')
      .eq('token_publico', token)
      .maybeSingle();
    if (error) throw error;
    if (!data || !data.activo) return null;
    if (data.fecha_vigencia && new Date(data.fecha_vigencia) < new Date()) {
      return null;
    }
    return data;
  }

  async validarCodigo(token: string, codigo: string) {
    const { data, error } = await this.supabase
      .getClient()
      .from('control_acceso_recoleccion_lugares')
      .select('id,codigo_seguridad,activo')
      .eq('token_publico', token)
      .maybeSingle();
    if (error) throw error;
    if (!data || !data.activo) return { ok: false };
    const requiredCode = String((data as any).codigo_seguridad || '').trim();
    if (!requiredCode) return { ok: true };
    return { ok: requiredCode === String(codigo || '').trim() };
  }

  async registrarPublico(token: string, body: any, req: any) {
    const form = await this.getPublicForm(token);
    if (!form) throw new Error('Formulario no disponible');
    const checkCode = await this.validarCodigo(token, body?.codigo_seguridad || '');
    if (!checkCode.ok) throw new Error('Código de seguridad inválido');
    if (!body?.acepta_tratamiento_datos) throw new Error('Debe aceptar tratamiento de datos');
    if (!body?.foto_base64) throw new Error('Debe adjuntar una foto de rostro');
    if (!body?.cedula) throw new Error('Número de cédula es obligatorio');

    // Validar unicidad de la cédula dentro del mismo lugar_id
    const { data: existingCedula, error: checkErr } = await this.supabase
      .getSupabaseAdminClient()
      .from('control_acceso_recoleccion_registros')
      .select('id')
      .eq('lugar_id', form.id)
      .eq('cedula', body.cedula)
      .maybeSingle();

    if (checkErr) {
      throw new Error(`Error al verificar cédula: ${checkErr.message}`);
    }
    if (existingCedula) {
      throw new Error('Esta cédula ya se encuentra registrada en esta lista de recopilación');
    }

    // Validar unicidad del correo electrónico dentro del mismo lugar_id (si se proporciona)
    if (body.correo_electronico && String(body.correo_electronico).trim()) {
      const { data: existingCorreo, error: correoErr } = await this.supabase
        .getSupabaseAdminClient()
        .from('control_acceso_recoleccion_registros')
        .select('id')
        .eq('lugar_id', form.id)
        .eq('correo_electronico', String(body.correo_electronico).trim())
        .maybeSingle();

      if (correoErr) {
        throw new Error(`Error al verificar correo electrónico: ${correoErr.message}`);
      }
      if (existingCorreo) {
        throw new Error('Este correo electrónico ya se encuentra registrado en esta lista de recopilación');
      }
    }

    let fotoUrl: string | null = null;
    if (body.foto_base64 && String(body.foto_base64).startsWith('data:image/')) {
      const match = String(body.foto_base64).match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (match) {
        const contentType = match[1] === 'image/png' ? 'image/png' : 'image/jpeg';
        const ext = contentType === 'image/png' ? 'png' : 'jpg';
        const fileName = `control-acceso-${form.id}-${Date.now()}.${ext}`;
        const filePath = `${form.id}/${fileName}`;
        const fileBuffer = Buffer.from(match[2], 'base64');
        const { error: uploadError } = await this.supabase
          .getSupabaseAdminClient()
          .storage
          .from('control-acceso-faces')
          .upload(filePath, fileBuffer, { upsert: true, contentType });
        if (uploadError) {
          this.logger.error(`Error subiendo rostro de recopilacion: ${uploadError.message}`);
          throw uploadError;
        }
        const { data: pub } = this.supabase.getSupabaseAdminClient().storage.from('control-acceso-faces').getPublicUrl(filePath);
        fotoUrl = pub?.publicUrl || null;
      }
    }
    if (!fotoUrl) throw new Error('No se pudo guardar la foto de rostro');

    const esIndustrial = form.tipo_recopilacion === 'industrial';
    const bodegaEntidad = body?.bodega_entidad && String(body.bodega_entidad).trim()
      ? String(body.bodega_entidad).trim()
      : null;

    if (esIndustrial && !bodegaEntidad) {
      throw new Error('Debe indicar la bodega, lugar o entidad a la que ingresa');
    }

    const vehiculosNorm = body?.tiene_vehiculo ? this.normalizeVehiculosRecopilacion(body) : [];
    if (body?.tiene_vehiculo && vehiculosNorm.length === 0) {
      throw new Error('Debe ingresar al menos una placa de vehículo');
    }
    const primaryVeh = vehiculosNorm[0] || null;
    const tieneVehiculo = vehiculosNorm.length > 0;

    const payload = {
      lugar_id: form.id,
      nombre_completo: body.nombre_completo,
      cedula: body.cedula,
      telefono: body.telefono,
      telefono2: body.telefono2 || null,
      correo_electronico: body.correo_electronico || null,
      apartamento: esIndustrial ? null : (body.apartamento || null),
      torre: esIndustrial ? null : (body.torre || null),
      bodega_entidad: esIndustrial ? bodegaEntidad : null,
      tiene_vehiculo: tieneVehiculo,
      placa_vehiculo: primaryVeh ? primaryVeh.placa : null,
      color_vehiculo: primaryVeh ? primaryVeh.color : null,
      vehiculos: vehiculosNorm,
      foto_rostro_url: fotoUrl,
      acepta_tratamiento_datos: true,
      acepta_ingreso_prolicontrol: !!body.acepta_ingreso_prolicontrol,
      consentimiento_aceptado_at: body.consentimiento_aceptado_at || new Date().toISOString(),
      geolocation_lat: body.geolocation_lat || null,
      geolocation_lng: body.geolocation_lng || null,
      geolocation_accuracy: body.geolocation_accuracy || null,
      user_agent: req?.headers?.['user-agent'] || null,
      ip_origen: req?.ip || null,
    };
    const { data, error } = await this.supabase
      .getSupabaseAdminClient()
      .from('control_acceso_recoleccion_registros')
      .insert(payload)
      .select('*')
      .single();
    if (error) throw error;
    return data;
  }

  // --- MÉTODOS DE CONFIGURACIÓN (MIKROTIK & MODELOS) ---

  async findServidoresMikrotik() {
    const { data, error } = await this.supabase
      .getClient()
      .from('control_acceso_servidores_mikrotik')
      .select('*')
      .order('nombre', { ascending: true });
    if (error) throw error;
    return data || [];
  }

  async createServidorMikrotik(payload: any) {
    const { data, error } = await this.supabase
      .getClient()
      .from('control_acceso_servidores_mikrotik')
      .insert([payload])
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async deleteServidorMikrotik(id: number) {
    const { data, error } = await this.supabase
      .getClient()
      .from('control_acceso_servidores_mikrotik')
      .delete()
      .eq('id', id)
      .select();
    if (error) throw error;
    return data[0];
  }

  async findModelosDispositivos() {
    const { data, error } = await this.supabase
      .getClient()
      .from('control_acceso_modelos_dispositivos')
      .select('*')
      .order('nombre', { ascending: true });
    if (error) throw error;
    return data || [];
  }

  async createModeloDispositivo(payload: any) {
    const { data, error } = await this.supabase
      .getClient()
      .from('control_acceso_modelos_dispositivos')
      .insert([payload])
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async deleteModeloDispositivo(id: number) {
    const { data, error } = await this.supabase
      .getClient()
      .from('control_acceso_modelos_dispositivos')
      .delete()
      .eq('id', id)
      .select();
    if (error) throw error;
    return data[0];
  }

  // ─────────────────────────────────────────────────────────────────
  // MÓDULO DE VISITAS
  // ─────────────────────────────────────────────────────────────────

  async getVisitas(filters?: { estado?: string; dispositivo_id?: string; limit?: number }) {
    const admin = this.supabase.getSupabaseAdminClient();
    
    // Auto-vencer visitas que ya expiraron y limpiar del hardware
    try {
      // Primero obtener las visitas que van a vencer para limpiar del hardware
      const { data: visitasAVencer } = await admin
        .from('visitas_acceso')
        .select('id, dispositivo_id, token_qr')
        .eq('estado', 'programada')
        .lt('fecha_vencimiento', new Date().toISOString());

      // Marcar como vencidas en DB
      await admin
        .from('visitas_acceso')
        .update({ estado: 'vencida', updated_at: new Date().toISOString() })
        .eq('estado', 'programada')
        .lt('fecha_vencimiento', new Date().toISOString());

      // Limpiar visitantes temporales del hardware (fire & forget)
      if (visitasAVencer?.length) {
        for (const v of visitasAVencer) {
          this.eliminarVisitaDeHardware(v).catch(err =>
            this.logger.warn(`⚠️ [VISITA-HW] Limpieza al vencer falló: ${err.message}`)
          );
        }
      }
    } catch (err) {
      this.logger.error(`Error al auto-vencer visitas expiradas: ${err.message}`);
    }

    let query = (admin as any)
      .from('visitas_acceso')
      .select(`*, dispositivo:dispositivos_iot(id, nombre_identificador, ip_direccion), residente:personas_gestion_acceso(id, nombre_completo, documento_identidad)`)
      .order('created_at', { ascending: false })
      .limit(filters?.limit || 200);

    if (filters?.estado) query = query.eq('estado', filters.estado);
    if (filters?.dispositivo_id) query = query.eq('dispositivo_id', filters.dispositivo_id);

    const { data, error } = await query;
    if (error) {
      this.logger.warn(`⚠️ [VISITAS] Error con join residente: ${error.message}. Ejecutando consulta desacoplada...`);
      let fallbackQuery = (admin as any)
        .from('visitas_acceso')
        .select(`*, dispositivo:dispositivos_iot(id, nombre_identificador, ip_direccion)`)
        .order('created_at', { ascending: false })
        .limit(filters?.limit || 200);
      if (filters?.estado) fallbackQuery = fallbackQuery.eq('estado', filters.estado);
      if (filters?.dispositivo_id) fallbackQuery = fallbackQuery.eq('dispositivo_id', filters.dispositivo_id);
      const { data: fbData, error: fbErr } = await fallbackQuery;
      if (fbErr) throw fbErr;
      return fbData || [];
    }
    return data || [];
  }

  async createVisita(body: any) {
    const admin = this.supabase.getSupabaseAdminClient();
    
    // Generar un token QR numérico de 12 dígitos para compatibilidad con controles de acceso Hikvision
    const randomNumericToken = Math.floor(100000000000 + Math.random() * 900000000000).toString();

    const fechaProg = normalizarFechaColombiaUTC(body.fecha_programada);
    const durHoras = body.duracion_horas || 2;
    const fechaVencimiento = new Date(new Date(fechaProg).getTime() + durHoras * 60 * 60 * 1000).toISOString();

    const payload: any = {
      nombre_visitante: body.nombre_visitante,
      documento_visitante: body.documento_visitante,
      telefono_visitante: body.telefono_visitante || null,
      empresa_visitante: body.empresa_visitante || null,
      motivo: body.motivo,
      residente_responsable_id: body.residente_responsable_id || null,
      residente_responsable_nombre: body.residente_responsable_nombre || null,
      operador_id: body.operador_id || null,
      operador_nombre: body.operador_nombre || null,
      dispositivo_id: body.dispositivo_id || null,
      fecha_programada: fechaProg,
      fecha_vencimiento: fechaVencimiento,
      duracion_horas: durHoras,
      foto_visitante_url: body.foto_visitante_url || null,
      estado: 'programada',
      token_qr: randomNumericToken,
    };
    const { data, error } = await admin.from('visitas_acceso').insert(payload).select().single();
    if (error) throw error;
    this.logger.log(`🎫 Nueva visita: ${data.nombre_visitante} | QR: ${data.token_qr} | Dispositivo: ${data.dispositivo_id}`);

    // Registrar visitante temporal en el dispositivo Hikvision (fire & forget)
    if (data.dispositivo_id && data.token_qr) {
      this.registrarVisitaEnHardware(data).catch(err =>
        this.logger.error(`❌ [VISITA-HW] Error al registrar visita en hardware: ${err.message}`)
      );
    }

    return data;
  }

  async updateVisita(id: string, body: any) {
    const admin = this.supabase.getSupabaseAdminClient();

    // Recalcular fecha_vencimiento si cambia la fecha programada o duracion
    if (body.fecha_programada !== undefined || body.duracion_horas !== undefined) {
      const { data: existing } = await admin
        .from('visitas_acceso')
        .select('fecha_programada, duracion_horas')
        .eq('id', id)
        .maybeSingle();
      if (existing) {
        const rawProg = body.fecha_programada !== undefined ? body.fecha_programada : existing.fecha_programada;
        const prog = normalizarFechaColombiaUTC(rawProg);
        if (body.fecha_programada !== undefined) {
          body.fecha_programada = prog;
        }
        const dur = body.duracion_horas !== undefined ? body.duracion_horas : (existing.duracion_horas || 2);
        body.fecha_vencimiento = new Date(new Date(prog).getTime() + dur * 60 * 60 * 1000).toISOString();
      }
    }

    const { data, error } = await admin
      .from('visitas_acceso')
      .update({ ...body, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async cancelarVisita(id: string) {
    const admin = this.supabase.getSupabaseAdminClient();
    const { data, error } = await admin
      .from('visitas_acceso')
      .update({ estado: 'cancelada', updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;

    // Limpiar visitante temporal del hardware (fire & forget)
    if (data?.dispositivo_id) {
      this.eliminarVisitaDeHardware(data).catch(err =>
        this.logger.warn(`⚠️ [VISITA-HW] Limpieza al cancelar falló: ${err.message}`)
      );
    }

    return data;
  }

  async validarQrVisita(tokenInput: string) {
    let token = String(tokenInput || '').trim();

    // 1. Si es una URL, extraer el parámetro "data" o el token
    if (token.startsWith('http')) {
      try {
        const urlObj = new URL(token);
        const dataParam = urlObj.searchParams.get('data');
        if (dataParam) {
          token = dataParam;
        }
      } catch (e) {}
    }

    // 2. Si es un JSON, parsear y extraer el campo "token"
    if (token.startsWith('{')) {
      try {
        const parsed = JSON.parse(token);
        if (parsed.token) {
          token = parsed.token;
        }
      } catch (e) {}
    }

    const admin = this.supabase.getSupabaseAdminClient();
    const { data: visita, error } = await admin
      .from('visitas_acceso')
      .select('*, dispositivo:dispositivos_iot(id, ip_direccion, nombre_identificador, credencial_usuario, credencial_password, configuracion_tecnica)')
      .eq('token_qr', token)
      .single();

    if (error || !visita) return { ok: false, mensaje: 'QR invalido o visita no encontrada' };
    if (visita.estado !== 'programada') return { ok: false, mensaje: `Visita ya procesada (${visita.estado})`, visita };

    const ahora = new Date();
    if (!visita.fecha_vencimiento || ahora > new Date(visita.fecha_vencimiento)) {
      await admin.from('visitas_acceso').update({ estado: 'vencida' }).eq('id', visita.id);
      return { ok: false, mensaje: 'El QR ha vencido', visita };
    }
    const diffMs = new Date(visita.fecha_programada).getTime() - ahora.getTime();
    if (diffMs > 30 * 60 * 1000) {
      return { ok: false, mensaje: `Visita programada para ${new Date(visita.fecha_programada).toLocaleString()}`, visita };
    }

    let fotoIngresoUrl: string | null = null;
    if (visita.dispositivo?.ip_direccion) {
      try {
        const ip = visita.dispositivo.ip_direccion;
        const user = visita.dispositivo.credencial_usuario || 'admin';
        const pass = visita.dispositivo.credencial_password || '';
        const port = visita.dispositivo.configuracion_tecnica?.puertos_mapeados?.mapped_http || visita.dispositivo.configuracion_tecnica?.puerto || 80;
        
        let responseData: any;
        try {
          responseData = await this.executeDigestAuth('GET', `http://${ip}:${port}/ISAPI/Streaming/channels/1/picture`, user, pass, null, 'arraybuffer', 5000);
        } catch (err) {
          this.logger.log(`⚠️ [VISITAS] Fallback to channel 101 picture for device ${visita.dispositivo_id}`);
          responseData = await this.executeDigestAuth('GET', `http://${ip}:${port}/ISAPI/Streaming/channels/101/picture`, user, pass, null, 'arraybuffer', 5000);
        }
        
        const buffer = Buffer.from(responseData);
        const fileName = `visitas/${visita.id}/ingreso_${Date.now()}.jpg`;
        await admin.storage.from('control-acceso').upload(fileName, buffer, { contentType: 'image/jpeg', upsert: true });
        const { data: urlData } = admin.storage.from('control-acceso').getPublicUrl(fileName);
        fotoIngresoUrl = urlData?.publicUrl || null;
      } catch (e) {
        this.logger.warn(`[VISITAS] Sin foto de ingreso: ${e.message}`);
      }
    }

    // Abrir la puerta físicamente
    if (visita.dispositivo?.ip_direccion) {
      try {
        await this.controlPuerta(visita.dispositivo.ip_direccion, 1, 'abrir', {
          deviceId: visita.dispositivo.id,
          marca: visita.dispositivo.configuracion_tecnica?.marca,
        });
        this.logger.log(`🚪 [Manual QR Validation] Puerta abierta automáticamente en dispositivo ${visita.dispositivo_id}`);
      } catch (cmdErr) {
        this.logger.error(`❌ [Manual QR Validation] Error al enviar comando de puerta: ${cmdErr.message}`);
      }
    }

    const { data: updated } = await admin
      .from('visitas_acceso')
      .update({ estado: 'realizada', timestamp_ingreso: new Date().toISOString(), foto_ingreso_url: fotoIngresoUrl, updated_at: new Date().toISOString() })
      .eq('id', visita.id)
      .select()
      .single();

    return { ok: true, mensaje: `Ingreso autorizado: ${visita.nombre_visitante}`, visita: updated, foto_ingreso_url: fotoIngresoUrl };
  }

  async registrarEgresoVisita(id: string) {
    throw new Error('El registro de egreso ha sido deshabilitado ya que no se cuenta con control de salida.');
  }

  async updateRegistroRecopilacion(id: number, input: any) {
    const admin = this.supabase.getSupabaseAdminClient();

    let existingRec: { id: number; lugar_id?: number; cedula?: string } | null = null;
    if (input.foto_base64) {
      const { data: recActual } = await admin
        .from('control_acceso_recoleccion_registros')
        .select('id, lugar_id, cedula')
        .eq('id', id)
        .maybeSingle();
      existingRec = recActual;
    }

    let nuevaFotoUrl: string | null = null;
    if (input.foto_base64 && String(input.foto_base64).trim()) {
      const rawFoto = String(input.foto_base64).trim();
      const match = rawFoto.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      const mime = match ? match[1].toLowerCase() : 'image/jpeg';
      const base64Data = match ? match[2] : rawFoto;
      const contentType = mime === 'image/png' ? 'image/png' : (mime === 'image/webp' ? 'image/webp' : 'image/jpeg');
      const ext = contentType === 'image/png' ? 'png' : (contentType === 'image/webp' ? 'webp' : 'jpg');
      const folderId = existingRec?.lugar_id || input.lugar_id || 'recopilacion';
      const fileName = `control-acceso-${folderId}-${id}-${Date.now()}.${ext}`;
      const filePath = `${folderId}/${fileName}`;
      const fileBuffer = Buffer.from(base64Data, 'base64');

      const { error: uploadError } = await admin
        .storage
        .from('control-acceso-faces')
        .upload(filePath, fileBuffer, { upsert: true, contentType });

      if (uploadError) {
        this.logger.error(`Error subiendo nueva foto de recopilación (${id}): ${uploadError.message}`);
        throw new Error(`No se pudo guardar la foto de rostro: ${uploadError.message}`);
      }

      const { data: pub } = admin.storage.from('control-acceso-faces').getPublicUrl(filePath);
      nuevaFotoUrl = pub?.publicUrl || null;
      if (!nuevaFotoUrl) {
        throw new Error('No se pudo obtener la URL pública de la nueva foto de rostro');
      }
    }

    const tagCode = input.codigo_tarjeta && String(input.codigo_tarjeta).trim() ? String(input.codigo_tarjeta).trim() : (input.codigo_tag && String(input.codigo_tag).trim() ? String(input.codigo_tag).trim() : null);
    const entregada = input.tarjeta_entregada !== undefined ? !!input.tarjeta_entregada : (input.tag_entregado !== undefined ? !!input.tag_entregado : false);
    const tagActivo = input.tarjeta_activa !== undefined ? !!input.tarjeta_activa : (input.tag_activo !== undefined ? !!input.tag_activo : true);
    let fechaEntrega = input.tarjeta_fecha_entrega || input.tag_fecha_entrega || null;
    if (typeof fechaEntrega === 'string') {
      fechaEntrega = fechaEntrega.trim();
      if (!fechaEntrega) fechaEntrega = null;
    }
    if (entregada && !fechaEntrega) {
      fechaEntrega = new Date().toISOString();
    } else if (!entregada) {
      fechaEntrega = null;
    }

    const vehiculosNorm = input.tiene_vehiculo ? this.normalizeVehiculosRecopilacion(input) : [];
    const primaryVeh = vehiculosNorm[0] || null;
    const tieneVehiculo = vehiculosNorm.length > 0;

    const payload: any = {
      nombre_completo: input.nombre_completo ? String(input.nombre_completo).trim() : input.nombre_completo,
      cedula: input.cedula ? String(input.cedula).trim() : input.cedula,
      telefono: input.telefono ? String(input.telefono).trim() : input.telefono,
      telefono2: input.telefono2 && String(input.telefono2).trim() ? String(input.telefono2).trim() : null,
      correo_electronico: input.correo_electronico && String(input.correo_electronico).trim() ? String(input.correo_electronico).trim() : null,
      apartamento: input.apartamento && String(input.apartamento).trim() ? String(input.apartamento).trim() : null,
      torre: input.torre && String(input.torre).trim() ? String(input.torre).trim() : null,
      bodega_entidad: input.bodega_entidad && String(input.bodega_entidad).trim() ? String(input.bodega_entidad).trim() : null,
      tiene_vehiculo: tieneVehiculo,
      placa_vehiculo: primaryVeh ? primaryVeh.placa : null,
      color_vehiculo: primaryVeh ? primaryVeh.color : null,
      vehiculos: vehiculosNorm,
      codigo_tarjeta: tagCode,
      tarjeta_entregada: entregada,
      tarjeta_fecha_entrega: fechaEntrega,
      tarjeta_activa: tagActivo,
    };

    if (nuevaFotoUrl) {
      payload.foto_rostro_url = nuevaFotoUrl;
    }

    const { data, error } = await admin
      .from('control_acceso_recoleccion_registros')
      .update(payload)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;

    // Si ya existe en personas_gestion_acceso, mantener actualizada la tarjeta, entrega, estado y rostro
    const cedulaLookup = (input.cedula ? String(input.cedula).trim() : '') || (existingRec?.cedula ? String(existingRec.cedula).trim() : '');
    if (cedulaLookup) {
      try {
        const updatePersona: any = {};
        if (tagCode !== undefined) updatePersona.codigo_tarjeta = tagCode;
        if (entregada !== undefined) updatePersona.tarjeta_entregada = entregada;
        if (fechaEntrega !== undefined) updatePersona.tarjeta_fecha_entrega = fechaEntrega;
        if (tagActivo !== undefined) updatePersona.tarjeta_activa = tagActivo;

        if (Object.keys(updatePersona).length > 0) {
          await admin
            .from('personas_gestion_acceso')
            .update(updatePersona)
            .eq('documento_identidad', cedulaLookup);
        }

        if (nuevaFotoUrl) {
          const { data: personaExistente } = await admin
            .from('personas_gestion_acceso')
            .select('id, activo')
            .eq('documento_identidad', cedulaLookup)
            .maybeSingle();

          if (personaExistente?.id) {
            await admin
              .from('biometria_facial')
              .insert({
                persona_id: personaExistente.id,
                foto_url_storage: nuevaFotoUrl,
                fecha_captura: new Date().toISOString(),
                sincronizado_en_biometrico: true,
              });

            if (personaExistente.activo !== false) {
              const { data: permisos } = await admin
                .from('acceso_permisos_dispositivos')
                .select('dispositivo_id')
                .eq('persona_id', personaExistente.id);

              if (permisos && permisos.length > 0) {
                Promise.all(
                  permisos.map((perm: any) =>
                    this.pushPersonaToDevice(personaExistente.id, perm.dispositivo_id).catch((hwErr) => {
                      this.logger.warn(`⚠️ [RECOPILACION FOTO SYNC] No se pudo actualizar rostro en dispositivo ${perm.dispositivo_id}: ${hwErr.message}`);
                    })
                  )
                ).catch(() => {});
              }
            }
          }
        }
      } catch (pErr) {
        this.logger.warn(`⚠️ [RECOPILACION UPDATE] No se pudo sincronizar datos en personas_gestion_acceso: ${pErr.message}`);
      }
    }

    return data;
  }

  async toggleEstadoTagRecopilacion(id: number, activo: boolean) {
    const admin = this.supabase.getSupabaseAdminClient();
    const { data: rec, error: fErr } = await admin
      .from('control_acceso_recoleccion_registros')
      .select('id, cedula, codigo_tarjeta')
      .eq('id', id)
      .single();

    if (fErr || !rec) throw new Error(`Registro de recopilación ${id} no encontrado`);

    const { data, error } = await admin
      .from('control_acceso_recoleccion_registros')
      .update({ tarjeta_activa: !!activo })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    if (rec.cedula) {
      try {
        await admin
          .from('personas_gestion_acceso')
          .update({ tarjeta_activa: !!activo })
          .eq('documento_identidad', String(rec.cedula).trim());
      } catch (pErr) {
        this.logger.warn(`⚠️ [TOGGLE TAG] No se pudo actualizar estado en personas_gestion_acceso: ${pErr.message}`);
      }
    }

    return data;
  }

  async deleteRegistroRecopilacion(id: number) {
    const admin = this.supabase.getSupabaseAdminClient();
    const { data, error } = await admin
      .from('control_acceso_recoleccion_registros')
      .delete()
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  /**
   * Sincroniza y crea/actualiza automáticamente las reglas NAT en MikroTik según la marca del dispositivo.
   * - Hikvision: HTTP (80), SDK (8000), RTSP (554).
   * - Dahua: HTTP (80), NetSDK (37777), RTSP (554), SIP (5060), RTP Audio (15000).
   */
  async sincronizarNatMikrotikDispositivo(dispositivoId: string): Promise<any> {
    const { data: dev, error } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .select('*')
      .eq('id', dispositivoId)
      .single();

    if (error || !dev) {
      throw new Error(`Dispositivo no encontrado con ID: ${dispositivoId}`);
    }

    const config = dev.configuracion_tecnica || {};
    const local_ip = config.puertos_mapeados?.original_ip || dev.ip_direccion;

    // Buscar servidor MikroTik correspondiente
    const { data: servers } = await this.supabase
      .getClient()
      .from('control_acceso_servidores_mikrotik')
      .select('*')
      .eq('activo', true);

    if (!servers || servers.length === 0) {
      throw new Error('No hay servidores MikroTik configurados en la plataforma');
    }

    // Seleccionar el servidor MikroTik afín
    const srv = servers.find(s => s.ip_publica === dev.ip_direccion) || servers[0];
    const lastOctet = local_ip.split('.').pop();
    const baseOffset = Number(lastOctet || '80');
    const marca = String(config.marca || dev.marca || '').toLowerCase();
    const isDahua = marca.includes('dahua');

    const mappedHttpPort = 10000 + baseOffset;
    const mappedSdkPort = 20000 + baseOffset;
    const mappedRtspPort = 30000 + baseOffset;
    const mappedSipPort = 50000 + baseOffset;
    const mappedRtpPort = 40000 + baseOffset;

    const mikrotikPort = String(srv.puerto_rest || 8088);

    this.logger.log(`🔧 [SYNC NAT] Sincronizando NAT en MikroTik ${srv.ip_publica}:${mikrotikPort} para ${dev.nombre_identificador} (${local_ip}) - Marca: ${isDahua ? 'Dahua' : 'Hikvision'}`);

    // 1. Mapear HTTP (80)
    await this.addMikrotikNatRule(srv.ip_publica, local_ip, mappedHttpPort, srv.usuario, srv.password, mikrotikPort, '80');

    if (isDahua) {
      // ─── DAHUA ───
      // 2. NetSDK Dahua (37777 TCP)
      await this.addMikrotikNatRule(srv.ip_publica, local_ip, mappedSdkPort, srv.usuario, srv.password, mikrotikPort, '37777', 'tcp');
      // 3. RTSP TCP & UDP (554)
      await this.addMikrotikNatRule(srv.ip_publica, local_ip, mappedRtspPort, srv.usuario, srv.password, mikrotikPort, '554', 'tcp');
      await this.addMikrotikNatRule(srv.ip_publica, local_ip, mappedRtspPort, srv.usuario, srv.password, mikrotikPort, '554', 'udp');
      // 4. SIP Intercom (5060 TCP & UDP)
      await this.addMikrotikNatRule(srv.ip_publica, local_ip, mappedSipPort, srv.usuario, srv.password, mikrotikPort, '5060', 'tcp');
      await this.addMikrotikNatRule(srv.ip_publica, local_ip, mappedSipPort, srv.usuario, srv.password, mikrotikPort, '5060', 'udp');
      // 5. RTP Audio (15000 UDP)
      await this.addMikrotikNatRule(srv.ip_publica, local_ip, mappedRtpPort, srv.usuario, srv.password, mikrotikPort, '15000', 'udp');

      // 6. Asegurar ruta en MikroTik para que el tráfico de retorno hacia el contenedor Docker (10.0.0.0/16) viaje por WireGuard
      try {
        const routesUrl = `http://${srv.ip_publica}:${mikrotikPort}/rest/ip/route`;
        const routesRes = await axios.get(routesUrl, { auth: { username: srv.usuario, password: srv.password }, timeout: 4000 });
        const hasRoute = Array.isArray(routesRes.data) && routesRes.data.some((r: any) => r['dst-address'] === '10.0.0.0/16');
        if (!hasRoute) {
          await axios.put(routesUrl, {
            'dst-address': '10.0.0.0/16',
            gateway: 'wg-to-vps',
            comment: 'Proliseg Docker network return via WireGuard'
          }, { auth: { username: srv.usuario, password: srv.password }, timeout: 5000 });
          this.logger.log(`✅ [SYNC NAT] Ruta 10.0.0.0/16 añadida en MikroTik hacia wg-to-vps`);
        }
      } catch (rErr: any) {
        this.logger.warn(`⚠️ [SYNC NAT] No se pudo verificar/añadir ruta 10.0.0.0/16 en MikroTik: ${rErr.message}`);
      }
    } else {
      // ─── HIKVISION ───
      await this.addMikrotikNatRule(srv.ip_publica, local_ip, mappedSdkPort, srv.usuario, srv.password, mikrotikPort, '8000');
      await this.addMikrotikNatRule(srv.ip_publica, local_ip, mappedRtspPort, srv.usuario, srv.password, mikrotikPort, '554', 'tcp');
      await this.addMikrotikNatRule(srv.ip_publica, local_ip, mappedRtspPort, srv.usuario, srv.password, mikrotikPort, '554', 'udp');
    }

    const updatedMapped = {
      mapped_http: mappedHttpPort,
      mapped_sdk: mappedSdkPort,
      mapped_rtsp: mappedRtspPort,
      mapped_sip: isDahua ? mappedSipPort : undefined,
      mapped_rtp: isDahua ? mappedRtpPort : undefined,
      original_http: 80,
      original_rtsp: 554,
      original_sdk: isDahua ? 37777 : 8000,
      original_sip: isDahua ? 5060 : undefined,
      original_rtp: isDahua ? 15000 : undefined,
      original_ip: local_ip,
    };

    const newConfig = {
      ...config,
      puerto: mappedHttpPort,
      puertos_mapeados: updatedMapped,
    };

    await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .update({ configuracion_tecnica: newConfig })
      .eq('id', dispositivoId);

    await this.devicePoller.refreshDeviceList().catch(() => {});

    return {
      ok: true,
      mensaje: `Reglas NAT sincronizadas con éxito en MikroTik para ${dev.nombre_identificador}`,
      servidor_mikrotik: srv.ip_publica,
      puertos_mapeados: updatedMapped,
    };
  }

  /**
   * Diagnostica y fuerza la activación de audio G.711A en dispositivos Dahua (DHI-ASI3203E-W y similares).
   */
  async diagnosticarYActivarAudioDahua(dispositivoId: string): Promise<any> {
    const { data: dev, error } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .select('*')
      .eq('id', dispositivoId)
      .single();

    if (error || !dev) {
      throw new Error(`Dispositivo no encontrado con ID: ${dispositivoId}`);
    }

    const user = dev.credencial_usuario || 'admin';
    const pass = dev.credencial_password || 'elvado2025';
    const config = dev.configuracion_tecnica || {};
    const ip = dev.ip_direccion || '10.8.0.4';
    const httpPort = Number(config.puertos_mapeados?.mapped_http || config.puerto || 10084);
    const streamName = `cam_${dispositivoId.substring(0, 8)}`;

    const report: any = {
      dispositivo: dev.nombre_identificador,
      modelo: dev.modelo || 'DHI-ASI3203E-W',
      ip_vpn: ip,
      http_port: httpPort,
      user,
      steps: []
    };

    // 1. Sincronizar NAT en MikroTik
    try {
      await this.sincronizarNatMikrotikDispositivo(dispositivoId);
      report.steps.push({ step: 'Sincronizar NAT MikroTik', ok: true });
    } catch (natErr: any) {
      report.steps.push({ step: 'Sincronizar NAT MikroTik', ok: false, error: natErr.message });
    }

    // 2. Intentar leer configuración Encode de Dahua
    try {
      const getRes = await this.dahuaService.cgi(ip, httpPort, user, pass, 'GET', '/cgi-bin/configManager.cgi?action=getConfig&name=Encode');
      report.steps.push({ 
        step: 'Consultar Encode Dahua', 
        ok: true, 
        raw: String(getRes?.data || '').split('\n').filter(l => l.includes('Audio')).join(' | ') 
      });
    } catch (cgiErr: any) {
      report.steps.push({ step: 'Consultar Encode Dahua', ok: false, error: cgiErr.message });
    }

    try {
      const capsRes = await this.dahuaService.cgi(ip, httpPort, user, pass, 'GET', '/cgi-bin/configManager.cgi?action=getCaps&name=Encode');
      report.encodeAudioCaps = String(capsRes?.data || '').split('\n').filter(l => l.includes('Audio')).join(' | ');
    } catch (capsErr: any) {
      report.encodeAudioCaps = capsErr.message;
    }

    try {
      const aInRes = await this.dahuaService.cgi(ip, httpPort, user, pass, 'GET', '/cgi-bin/configManager.cgi?action=getConfig&name=AudioIn');
      report.audioInConfig = String(aInRes?.data || '').trim();
    } catch (aInErr: any) {
      report.audioInConfig = aInErr.message;
    }

    // 3. Forzar activación de Audio G.711A (8000Hz, 64k) en canal 1
    try {
      const mainQuery = 'action=setConfig&Encode[0].MainFormat[0].AudioEnable=true&Encode[0].MainFormat[0].Audio.Compression=G.711A&Encode[0].MainFormat[0].Audio.Frequency=8000&Encode[0].MainFormat[0].Audio.Bitrate=64';
      const mainRes = await this.dahuaService.cgi(ip, httpPort, user, pass, 'GET', `/cgi-bin/configManager.cgi?${mainQuery}`);
      report.steps.push({ step: 'Activar Audio MainFormat G.711A', ok: true, resp: String(mainRes?.data || '').trim() });
    } catch (mainErr: any) {
      report.steps.push({ step: 'Activar Audio MainFormat G.711A', ok: false, error: mainErr.message });
    }

    try {
      const extraQuery = 'action=setConfig&Encode[0].ExtraFormat[0].AudioEnable=true&Encode[0].ExtraFormat[0].Audio.Compression=G.711A&Encode[0].ExtraFormat[0].Audio.Frequency=8000&Encode[0].ExtraFormat[0].Audio.Bitrate=64';
      const extraRes = await this.dahuaService.cgi(ip, httpPort, user, pass, 'GET', `/cgi-bin/configManager.cgi?${extraQuery}`);
      report.steps.push({ step: 'Activar Audio ExtraFormat G.711A', ok: true, resp: String(extraRes?.data || '').trim() });
    } catch (extraErr: any) {
      report.steps.push({ step: 'Activar Audio ExtraFormat G.711A', ok: false, error: extraErr.message });
    }

    // 4. Reiniciar el stream en MediaMTX
    const apiAuth = { username: 'proliseg_vms', password: 'vms_password_2026' };
    try {
      await axios.delete(`https://servidor.proliseg.com/webrtc-api/v3/config/paths/delete/${streamName}`, { auth: apiAuth }).catch(() => {});
      await new Promise(r => setTimeout(r, 1200));
      await this.startVideoStream(dispositivoId);
      report.steps.push({ step: 'Reconectar Stream en MediaMTX', ok: true });
    } catch (mmtxErr: any) {
      report.steps.push({ step: 'Reconectar Stream en MediaMTX', ok: false, error: mmtxErr.message });
    }

    // 5. Verificar tracks resultantes en MediaMTX
    try {
      await new Promise(r => setTimeout(r, 3500));
      const pathRes = await axios.get(`https://servidor.proliseg.com/webrtc-api/v3/paths/get/${streamName}`, { auth: apiAuth });
      report.tracksDetectados = pathRes.data?.tracks || [];
      report.audioActivo = report.tracksDetectados.includes('G711') || report.tracksDetectados.includes('Opus');
    } catch (trackErr: any) {
      report.tracksDetectados = [];
      report.audioActivo = false;
      report.errorTracks = trackErr.message;
    }

    return report;
  }

  /**
   * Configura audio/parlante y reinicia un terminal Dahua vía CGI (magicBox.cgi?action=reboot)
   */
  async rebootDahuaDispositivo(dispositivoId: string): Promise<any> {
    const { data: dev, error } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .select('*')
      .eq('id', dispositivoId)
      .single();

    if (error || !dev) throw new Error(`Dispositivo no encontrado: ${dispositivoId}`);

    const user = dev.credencial_usuario || 'admin';
    const pass = dev.credencial_password || 'elvado2025';
    const config = dev.configuracion_tecnica || {};
    const ip = dev.ip_direccion || '10.8.0.4';
    const httpPort = Number(config.puertos_mapeados?.mapped_http || config.puerto || 10084);

    // 1. Configurar volumen del altavoz (0-10) y habilitar avisos de voz
    try {
      await this.dahuaService.ajustarVolumenAltavoz(ip, httpPort, user, pass, 9);
    } catch {}

    // 2. Asegurar compresión G.711A
    try {
      const mainQuery = 'action=setConfig&Encode[0].MainFormat[0].AudioEnable=true&Encode[0].MainFormat[0].Audio.Compression=G.711A&Encode[0].MainFormat[0].Audio.Frequency=8000&Encode[0].MainFormat[0].Audio.Bitrate=64';
      await this.dahuaService.cgi(ip, httpPort, user, pass, 'GET', `/cgi-bin/configManager.cgi?${mainQuery}`);
    } catch {}

    // 3. Ejecutar reboot
    let rebootResp = 'OK';
    try {
      const res = await this.dahuaService.cgi(ip, httpPort, user, pass, 'GET', '/cgi-bin/magicBox.cgi?action=reboot');
      rebootResp = String(res?.data || '').trim();
    } catch (e: any) {
      rebootResp = e.message;
    }

    // 4. Programar reconexión del stream MediaMTX en 40 segundos
    const streamName = `cam_${dispositivoId.substring(0, 8)}`;
    setTimeout(async () => {
      try {
        const apiAuth = { username: 'proliseg_vms', password: 'vms_password_2026' };
        await axios.delete(`https://servidor.proliseg.com/webrtc-api/v3/config/paths/delete/${streamName}`, { auth: apiAuth }).catch(() => {});
        await new Promise(r => setTimeout(r, 2000));
        await this.startVideoStream(dispositivoId);
      } catch {}
    }, 40000);

    return {
      ok: true,
      dispositivo: dev.nombre_identificador,
      ip,
      httpPort,
      mensaje: `Reinicio ejecutado en ${dev.nombre_identificador} (${ip}:${httpPort}). Respuesta: ${rebootResp}`,
      respuesta: rebootResp
    };
  }

  /**
   * Ejecuta la configuración y reinicio en lote de todos los Dahua en Edificio Vado
   */
  async rebootAllDahuaVado(): Promise<any> {
    const { data: devs } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .select('*');

    const vadoDahuas = (devs || []).filter(d => {
      const marca = String(d.marca || d.configuracion_tecnica?.marca || '').toLowerCase();
      const ipOrig = d.configuracion_tecnica?.puertos_mapeados?.original_ip || d.nombre_identificador || '';
      return marca.includes('dahua') && ipOrig.includes('192.168.35');
    });

    const resultados: any[] = [];
    for (const dev of vadoDahuas) {
      try {
        const res = await this.rebootDahuaDispositivo(dev.id);
        resultados.push(res);
      } catch (err: any) {
        resultados.push({
          ok: false,
          dispositivo: dev.nombre_identificador,
          error: err.message
        });
      }
    }

    return {
      ok: true,
      total: vadoDahuas.length,
      resultados
    };
  }

  /**
   * Diagnóstico profundo de audio bidireccional y detección de llamadas en Dahua
   */
  async testDahuaFull(dispositivoId: string): Promise<any> {
    const { data: dev } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .select('*')
      .eq('id', dispositivoId)
      .single();

    if (!dev) return { error: 'Dispositivo no encontrado' };

    const user = dev.credencial_usuario || 'admin';
    const pass = dev.credencial_password || 'elvado2025';
    const config = dev.configuracion_tecnica || {};
    const ip = dev.ip_direccion || '10.8.0.4';
    const httpPort = Number(config.puertos_mapeados?.mapped_http || config.puerto || 10084);
    const sdkPort = Number(config.puertos_mapeados?.mapped_sdk || (httpPort >= 10000 ? 20000 + (httpPort % 10000) : 37777));

    const report: any = {
      dispositivo: dev.nombre_identificador,
      ip,
      httpPort,
      sdkPort,
      cgiTests: {},
      netSdkTalkTest: {},
    };

    // 1. Probar endpoints CGI para llamadas y audio
    const cgiEndpoints = [
      { name: 'systemInfo', path: '/cgi-bin/magicBox.cgi?action=getSystemInfo' },
      { name: 'encodeConfig', path: '/cgi-bin/configManager.cgi?action=getConfig&name=Encode' },
      { name: 'audioOutConfig', path: '/cgi-bin/configManager.cgi?action=getConfig&name=AudioOut' },
      { name: 'volumeConfig', path: '/cgi-bin/configManager.cgi?action=getConfig&name=Volume' },
      { name: 'audioInConfig', path: '/cgi-bin/configManager.cgi?action=getConfig&name=AudioIn' },
      { name: 'accessControlGeneral', path: '/cgi-bin/configManager.cgi?action=getConfig&name=AccessControlGeneral' },
      { name: 'vtoKeyConfig', path: '/cgi-bin/configManager.cgi?action=getConfig&name=VTO' },
      { name: 'callParamConfig', path: '/cgi-bin/configManager.cgi?action=getConfig&name=CallParam' },
      { name: 'sipConfig', path: '/cgi-bin/configManager.cgi?action=getConfig&name=SIP' },
      { name: 'callStatus', path: '/cgi-bin/intercom.cgi?action=getCallStatus' },
      { name: 'callingState', path: '/cgi-bin/intercom.cgi?action=getCallingState' },
      { name: 'talkStatus', path: '/cgi-bin/intercom.cgi?action=getTalkStatus' },
      { name: 'videoTalkPhone', path: '/cgi-bin/configManager.cgi?action=getConfig&name=VideoTalkPhone' },
      { name: 'eventAttachTest', path: '/cgi-bin/eventManager.cgi?action=attach&codes=[CallNoAnswered,Invite,VideoTalk,AccessControl]' },
    ];

    for (const ep of cgiEndpoints) {
      try {
        const timeoutMs = ep.name === 'eventAttachTest' ? 2500 : 4000;
        const res = await this.dahuaService.cgi(ip, httpPort, user, pass, 'GET', ep.path, undefined, 'text', 'application/x-www-form-urlencoded', timeoutMs);
        report.cgiTests[ep.name] = { ok: true, data: String(res?.data || '').substring(0, 500).trim() };
      } catch (e: any) {
        if (ep.name === 'eventAttachTest' && e.code === 'ECONNABORTED') {
          // Si da timeout es porque el stream se quedó conectado escuchando eventos (¡soporta attach!)
          report.cgiTests[ep.name] = { ok: true, note: 'Stream attach sostenido abierto (Soporta eventManager en tiempo real)' };
        } else {
          report.cgiTests[ep.name] = { ok: false, error: e.message, status: e.response?.status };
        }
      }
    }

    // 2. Probar diagnóstico detallado de NetSDK (hablar y escuchar)
    try {
      report.netSdkTalkTest = await this.dahuaService.testNetSdkTalk(ip, sdkPort, user, pass);
    } catch (sdkErr: any) {
      report.netSdkTalkTest = { error: sdkErr.message };
    }

    // 3. Probar JSON-RPC services y metodos disponibles en el firmware Dahua
    report.rpcTests = {};
    const audioServices = ['VoipTalk', 'TalkDevManager', 'speak', 'RemoteSpeak', 'DigitalSpeaker', 'DevBeep', 'DoorBell', 'VTOManager'];
    report.serviceMethods = {};

    for (const s of audioServices) {
      try {
        // Prueba con { service: s }
        const r1 = await this.dahuaService.rpcCall(ip, httpPort, user, pass, 'system.listMethod', { service: s });
        if (r1?.result && r1?.params?.method) {
          report.serviceMethods[s] = r1.params.method;
          continue;
        }
        // Prueba con [s]
        const r2 = await this.dahuaService.rpcCall(ip, httpPort, user, pass, 'system.listMethod', [s]);
        if (r2?.result && r2?.params?.method) {
          report.serviceMethods[s] = r2.params.method;
          continue;
        }
        report.serviceMethods[s] = r1 || r2;
      } catch (err: any) {
        report.serviceMethods[s] = { error: err.message };
      }
    }

    // Probar llamadas directas de métodos candidatos
    const directMethods = [
      'VoipTalk.start', 'VoipTalk.getCallState', 'VoipTalk.hangUp',
      'TalkDevManager.startTalk', 'TalkDevManager.start',
      'speak.start', 'speak.sendData',
      'RemoteSpeak.start', 'DigitalSpeaker.play', 'DevBeep.beep'
    ];
    for (const m of directMethods) {
      try {
        const res = await this.dahuaService.rpcCall(ip, httpPort, user, pass, m, {});
        report.rpcTests[m] = res;
      } catch (err: any) {
        report.rpcTests[m] = { error: err.message };
      }
    }

    return report;
  }

  /**
   * Prueba todas las posibles variantes de apertura de puerta vía CGI en un Dahua
   */
  async testDahuaDoorVariants(dispositivoId: string): Promise<any> {
    const { data: dev } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .select('*')
      .eq('id', dispositivoId)
      .single();

    if (!dev) return { error: 'Dispositivo no encontrado' };

    const user = dev.credencial_usuario || 'admin';
    const pass = dev.credencial_password || 'elvado2025';
    const config = dev.configuracion_tecnica || {};
    const ip = dev.ip_direccion || '10.8.0.4';
    const httpPort = Number(config.puertos_mapeados?.mapped_http || config.puerto || 10081);

    const candidates = [
      '/cgi-bin/accessControl.cgi?action=openDoor&channel=1&UserID=101&Type=Remote',
      '/cgi-bin/accessControl.cgi?action=openDoor&channel=1&UserID=1&Type=Remote',
      '/cgi-bin/accessControl.cgi?action=openDoor&channel=1&Type=Remote',
      '/cgi-bin/accessControl.cgi?action=openDoor&channel=1',
      '/cgi-bin/accessControl.cgi?action=openDoor&channel=0&UserID=101&Type=Remote',
      '/cgi-bin/accessControl.cgi?action=openDoor&channel=0&UserID=1&Type=Remote',
      '/cgi-bin/accessControl.cgi?action=openDoor&channel=0&Type=Remote',
      '/cgi-bin/accessControl.cgi?action=openDoor&channel=0',
      '/cgi-bin/accessControl.cgi?action=openDoor',
      '/cgi-bin/accessControl.cgi?action=openDoor&UserID=101&Type=Remote',
      '/cgi-bin/accessControl.cgi?action=openDoor&Door=1',
      '/cgi-bin/accessControl.cgi?action=openDoor&Door=0',
      '/cgi-bin/accessControl.cgi?action=openDoor&DoorIndex=0',
      '/cgi-bin/accessControl.cgi?action=openDoor&DoorIndex=1',
      '/cgi-bin/accessControl.cgi?action=openDoor&channel=1&status=open',
      '/cgi-bin/accessControl.cgi?action=openDoor&channel=0&status=open',
      '/cgi-bin/configManager.cgi?action=setConfig&AccessControl[0].Door[0].Open=true',
      '/cgi-bin/door.cgi?action=open&channel=1',
      '/cgi-bin/door.cgi?action=open&channel=0',
    ];

    const results: any = {};
    for (const path of candidates) {
      try {
        const res = await this.dahuaService.cgi(ip, httpPort, user, pass, 'GET', path, undefined, 'text', 'application/x-www-form-urlencoded', 4000);
        results[path] = {
          ok: true,
          status: res?.status,
          data: String(res?.data || '').trim()
        };
      } catch (err: any) {
        results[path] = {
          ok: false,
          status: err?.response?.status,
          data: String(err?.response?.data || '').trim(),
          error: err.message
        };
      }
    }

    const sdkPort = this.resolveDahuaSdkPort(httpPort, config, 'vpn');
    let netSdkTest: any = null;
    try {
      netSdkTest = await this.dahuaService.controlPuertaNetSdk(ip, httpPort, user, pass, 'abrir', 1, sdkPort);
    } catch (e: any) {
      netSdkTest = { error: e.message };
    }

    return {
      dispositivo: dev.nombre_identificador,
      target: `${ip}:${httpPort}`,
      sdkPort,
      user,
      netSdkTest,
      results
    };
  }

  async setDahuaVoice(dispositivoId: string, voiceId: number = 3): Promise<any> {
    const { data: dev } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .select('*')
      .eq('id', dispositivoId)
      .maybeSingle();

    if (!dev) return { error: 'Dispositivo no encontrado' };

    const ip = dev.ip_direccion;
    const config = dev.configuracion_tecnica || {};
    const port = Number(config.puertos_mapeados?.mapped_http || config.puerto || dev.puerto || 80);
    const user = String(dev.credencial_usuario || 'admin');
    const pass = String(dev.credencial_password || '');

    const resp = await this.dahuaService.cgi(
      ip, port, user, pass, 'GET',
      `/cgi-bin/configManager.cgi?action=setConfig&AccessControlGeneral.AccessVoice.CurrentVoiceID=${voiceId}`
    );

    // Consultar capacidades de idioma
    const langCaps = await this.dahuaService.cgi(ip, port, user, pass, 'GET', '/cgi-bin/magicBox.cgi?action=getLanguageCaps').catch(() => null);
    const currentLang = await this.dahuaService.cgi(ip, port, user, pass, 'GET', '/cgi-bin/configManager.cgi?action=getConfig&name=Language').catch(() => null);

    // Si soporta español, configurarlo
    let setLangResult: any = null;
    const capsStr = String(langCaps?.data || '');
    if (capsStr.toLowerCase().includes('spanish') || capsStr.toLowerCase().includes('es')) {
      const setLangResp = await this.dahuaService.cgi(ip, port, user, pass, 'GET', '/cgi-bin/configManager.cgi?action=setConfig&Language=Spanish').catch(() => null);
      setLangResult = setLangResp?.data?.trim();
    }

    // Verificar cómo quedó configurado en el hardware
    const verifyVoice = await this.dahuaService.cgi(ip, port, user, pass, 'GET', '/cgi-bin/configManager.cgi?action=getConfig&name=AccessControlGeneral.AccessVoice').catch(() => null);

    const voiceNames: Record<number, string> = {
      0: 'Verified successfully (Validación exitosa)',
      1: 'The door is opened (Puerta abierta)',
      2: 'Unlocked successfully (Desbloqueado con éxito)',
      3: 'Attendance checked (Asistencia registrada / Punch clock)',
      4: 'Welcome (Bienvenido)',
      5: 'Thank you for your coming',
      6: 'Thank you',
      7: 'Custom Voice / Temperature verification passed',
      8: 'None (Silenciado)'
    };

    return {
      ok: true,
      voiceId,
      nombreVoz: voiceNames[voiceId] || `Voice ID ${voiceId}`,
      dispositivo: dev.nombre_identificador,
      ip,
      port,
      detalleHardware: resp?.data?.trim() || 'OK',
      idiomasSoportados: langCaps?.data?.trim() || 'No reportado',
      idiomaActual: currentLang?.data?.trim() || 'No reportado',
      cambioIdiomaEspanol: setLangResult,
      configuracionHardwareVoz: verifyVoice?.data?.trim() || 'No disponible'
    };
  }

  async testDahuaSip(dispositivoId: string): Promise<any> {
    const { data: dev, error } = await this.supabase
      .getClient()
      .from('dispositivos_iot')
      .select('*')
      .eq('id', dispositivoId)
      .single();

    if (error || !dev) {
      throw new Error(`Dispositivo no encontrado con ID: ${dispositivoId}`);
    }

    const config = dev.configuracion_tecnica || {};
    const localIp = config.puertos_mapeados?.original_ip || dev.ip_direccion;
    const vpnIp = dev.ip_direccion || '10.8.0.4';
    const lastOctet = Number(String(localIp).split('.').pop() || '80');

    const mapped = config.puertos_mapeados || {};
    const sipPort = Number(mapped.mapped_sip || (50000 + lastOctet));
    const rtpPort = Number(mapped.mapped_rtp || (40000 + lastOctet));
    const httpPort = Number(mapped.mapped_http || config.puerto || (10000 + lastOctet));
    const sdkPort = Number(mapped.mapped_sdk || (20000 + lastOctet));
    const user = dev.credencial_usuario || 'admin';
    const pass = dev.credencial_password || 'elvado2025';

    const os = require('os');
    const net = require('net');
    const dgram = require('dgram');

    const ifaces = os.networkInterfaces();
    const localIps: string[] = [];
    for (const name of Object.keys(ifaces)) {
      for (const n of ifaces[name] || []) {
        if (n.family === 'IPv4') localIps.push(`${name}: ${n.address}`);
      }
    }

    // 1. Test TCP connect hacia puerto SIP
    const tcpSipTest = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const sock = new net.Socket();
      sock.setTimeout(2500);
      sock.on('connect', () => {
        sock.destroy();
        resolve({ ok: true });
      });
      sock.on('timeout', () => {
        sock.destroy();
        resolve({ ok: false, error: 'TCP timeout (2500ms)' });
      });
      sock.on('error', (err: any) => {
        sock.destroy();
        resolve({ ok: false, error: err.message });
      });
      sock.connect(sipPort, vpnIp);
    });

    // 2. Test UDP SIP OPTIONS hacia puerto SIP
    const udpOptionsTest = await new Promise<{ sent: boolean; received?: string; error?: string }>((resolve) => {
      const sock = dgram.createSocket('udp4');
      let timer: any = null;

      sock.on('message', (msg: Buffer, rinfo: any) => {
        if (timer) clearTimeout(timer);
        try { sock.close(); } catch {}
        resolve({ sent: true, received: msg.toString('utf8').substring(0, 500) });
      });

      sock.on('error', (err: any) => {
        if (timer) clearTimeout(timer);
        try { sock.close(); } catch {}
        resolve({ sent: false, error: err.message });
      });

      const myIp = this.dahuaSipService?.getLocalIpForTarget(vpnIp) || '10.0.1.7';
      sock.bind(0, '0.0.0.0', () => {
        const boundPort = sock.address().port;
        const inviteMsg = [
          `OPTIONS sip:8001@${localIp}:5060 SIP/2.0`,
          `Via: SIP/2.0/UDP ${myIp}:${boundPort};branch=z9hG4bK-diag-${Date.now()};rport`,
          `From: <sip:888888@VDP>;tag=diag123`,
          `To: <sip:8001@${localIp}:5060>`,
          `Call-ID: diag-${Date.now()}@proliseg`,
          `CSeq: 1 OPTIONS`,
          `Contact: <sip:888888@${myIp}:${boundPort}>`,
          `Accept: application/sdp`,
          `Max-Forwards: 70`,
          `User-Agent: Dahua-VTH/1.0`,
          `Content-Length: 0`,
          '',
          '',
        ].join('\r\n');

        sock.send(inviteMsg, sipPort, vpnIp, (err: any) => {
          if (err) {
            if (timer) clearTimeout(timer);
            try { sock.close(); } catch {}
            resolve({ sent: false, error: err.message });
            return;
          }

          timer = setTimeout(() => {
            try { sock.close(); } catch {}
            resolve({ sent: true, error: 'Timeout esperando respuesta UDP (2500ms)' });
          }, 2500);
        });
      });
    });

    // 3. Consultar configuración SIP en Dahua vía CGI y JSON-RPC, y deshabilitar UserEnable para modo VTO standalone
    let sipCgiConfig: any = null;
    let sipCgiConfigAfter: any = null;
    let cgiSetResult: any = {};
    let rpcSetResult: any = {};
    let extraConfigs: any = {};
    try {
      const getRes = await this.dahuaService.cgi(vpnIp, httpPort, user, pass, 'GET', '/cgi-bin/configManager.cgi?action=getConfig&name=SIP');
      sipCgiConfig = String(getRes?.data || '').trim();


      // Configurar tabla SIP COMPLETA con UserEnable: true para activar el stack SIP
      rpcSetResult = await this.dahuaService.rpcCall(vpnIp, httpPort, user, pass, 'configManager.setConfig', {
        name: 'SIP',
        table: {
          AuthID: '8001',
          AuthPassword: pass || '123456',
          IsMainVTO: 1,
          LocalRTPPort: 15000,
          LocalSIPPort: 5060,
          RegisterRealm: 'VDP',
          RouteEnable: false,
          UserEnable: true,
          UserID: '8001',
          UserType: 0,
        }
      }).catch((e: any) => ({ error: e.message }));

      const getResAfter = await this.dahuaService.cgi(vpnIp, httpPort, user, pass, 'GET', '/cgi-bin/configManager.cgi?action=getConfig&name=SIP');
      sipCgiConfigAfter = String(getResAfter?.data || '').trim();

      // Listar TODOS los servicios reales expuestos por el dispositivo
      try {
        const allSvcRes = await this.dahuaService.rpcCall(vpnIp, httpPort, user, pass, 'system.listService', {});
        extraConfigs.allServices = allSvcRes?.params?.service || allSvcRes?.params || allSvcRes;
      } catch (e: any) {
        extraConfigs.allServices = e.message;
      }

      // Consultar configuraciones clave de Audio/Intercom/Talk/VTO
      const otherConfigs: any = {};
      for (const c of ['Audio', 'Intercom', 'Talk', 'VTO', 'VoIP', 'VideoTalk', 'VTH', 'CommGlobal', 'Encode']) {
        try {
          const cRes = await this.dahuaService.rpcCall(vpnIp, httpPort, user, pass, 'configManager.getConfig', { name: c });
          if (cRes?.result) {
            otherConfigs[c] = cRes.params?.table || cRes.params;
          }
        } catch (e: any) {}
      }
      extraConfigs.otherConfigs = otherConfigs;

      const tcpSipPostBoot = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
        const sock = new net.Socket();
        sock.setTimeout(2000);
        sock.on('connect', () => { sock.destroy(); resolve({ ok: true }); });
        sock.on('timeout', () => { sock.destroy(); resolve({ ok: false, error: 'Timeout' }); });
        sock.on('error', (err: any) => { sock.destroy(); resolve({ ok: false, error: err.message }); });
        sock.connect(sipPort, vpnIp);
      });
      extraConfigs.tcpSipPostBoot = tcpSipPostBoot;
    } catch (e: any) {
      sipCgiConfig = `Error CGI: ${e.message}`;
    }

    // 4. Consultar y verificar reglas NAT en MikroTik (dstnat + srcnat masquerade)
    let mikrotikRules: any[] = [];
    let natSyncResult: any = null;
    try {
      const mtkUrl = `http://${vpnIp}:80/rest/ip/firewall/nat`;
      const mtkRes = await axios.get(mtkUrl, {
        auth: { username: 'admin', password: '1004192496' },
        timeout: 5000,
        headers: { 'Accept': '*/*', 'User-Agent': 'curl/7.74.0' }
      });
      const allRules = mtkRes.data || [];
      mikrotikRules = allRules.filter((r: any) =>
        r['to-addresses'] === localIp ||
        r['dst-address'] === localIp ||
        r['dst-port'] === String(sipPort) ||
        r['dst-port'] === String(rtpPort) ||
        r['dst-port'] === String(httpPort) ||
        r['dst-port'] === String(sdkPort)
      );

      const created: string[] = [];

      // dst-nat para SIP y RTP
      const hasSipUdp = allRules.some((r: any) => r.chain === 'dstnat' && r['dst-port'] === String(sipPort) && r['protocol'] === 'udp');
      const hasRtpUdp = allRules.some((r: any) => r.chain === 'dstnat' && r['dst-port'] === String(rtpPort) && r['protocol'] === 'udp');

      if (!hasSipUdp) {
        await axios.put(mtkUrl, {
          chain: 'dstnat', action: 'dst-nat', protocol: 'udp',
          'dst-port': String(sipPort), 'to-addresses': localIp, 'to-ports': '5060',
          comment: `Proliseg Dahua SIP UDP: ${localIp}:5060`
        }, { auth: { username: 'admin', password: '1004192496' }, timeout: 5000 });
        created.push(`dst-nat SIP UDP ${sipPort}->5060`);
      }

      if (!hasRtpUdp) {
        await axios.put(mtkUrl, {
          chain: 'dstnat', action: 'dst-nat', protocol: 'udp',
          'dst-port': String(rtpPort), 'to-addresses': localIp, 'to-ports': '15000',
          comment: `Proliseg Dahua RTP UDP: ${localIp}:15000`
        }, { auth: { username: 'admin', password: '1004192496' }, timeout: 5000 });
        created.push(`dst-nat RTP UDP ${rtpPort}->15000`);
      }

      const hasMasqUdpRtp = allRules.some((r: any) => r.chain === 'srcnat' && r.action === 'masquerade' && r['dst-address'] === localIp && r['dst-port'] === '15000');
      const hasGeneralMasq = allRules.some((r: any) => r.chain === 'srcnat' && r.action === 'masquerade' && (r['dst-address'] === '192.168.35.0/24' || !r['dst-address']));

      // Para SIP UDP: NO enmascarar la IP origen entrante para que coincida exactamente con el Via: 10.0.1.7.
      // Si existe regla de masquerade en 5060, desactivarla.
      const masqSipRule = allRules.find((r: any) => r.chain === 'srcnat' && r.action === 'masquerade' && r['dst-address'] === localIp && r['dst-port'] === '5060' && r['protocol'] === 'udp' && r.disabled !== 'true');
      if (masqSipRule && masqSipRule['.id']) {
        await axios.patch(`http://${vpnIp}:80/rest/ip/firewall/nat/${masqSipRule['.id']}`, {
          disabled: 'true'
        }, { auth: { username: 'admin', password: '1004192496' }, timeout: 5000 }).catch(() => {});
        created.push(`desactivada regla masquerade 5060 (${masqSipRule['.id']})`);
      }

      if (!hasMasqUdpRtp) {
        await axios.put(mtkUrl, {
          chain: 'srcnat', action: 'masquerade', protocol: 'udp',
          'dst-address': localIp, 'dst-port': '15000',
          comment: `Proliseg Dahua Masquerade RTP UDP: ${localIp}:15000`
        }, { auth: { username: 'admin', password: '1004192496' }, timeout: 5000 }).catch(() => {});
        created.push(`src-nat masquerade UDP 15000`);
      }

      // src-nat masquerade para permitir que paquetes de salida por WireGuard lleven IP 10.8.0.4
      const hasWgMasq = allRules.some((r: any) => r.chain === 'srcnat' && r.action === 'masquerade' && r['out-interface'] === 'wg-to-vps');
      if (!hasWgMasq) {
        await axios.put(mtkUrl, {
          chain: 'srcnat', action: 'masquerade',
          'out-interface': 'wg-to-vps',
          comment: 'Proliseg masquerade WireGuard return'
        }, { auth: { username: 'admin', password: '1004192496' }, timeout: 5000 }).catch(() => {});
        created.push('src-nat masquerade out-interface=wg-to-vps');
      }

      natSyncResult = { status: 'ok', created, totalRulesForDevice: mikrotikRules.length, hasGeneralMasq, hasWgMasq: hasWgMasq || created.includes('src-nat masquerade out-interface=wg-to-vps') };
    } catch (mtkErr: any) {
      natSyncResult = { status: 'error', message: mtkErr.message };
    }

    // 5. Diagnóstico de red MikroTik (direcciones IP, peers WireGuard y rutas)
    let mikrotikNetwork: any = {};
    try {
      const auth = { username: 'admin', password: '1004192496' };
      const [addrRes, wgRes, routesRes, filterRes] = await Promise.all([
        axios.get(`http://${vpnIp}:80/rest/ip/address`, { auth, timeout: 4000 }).catch(e => ({ data: e.message })),
        axios.get(`http://${vpnIp}:80/rest/interface/wireguard/peers`, { auth, timeout: 4000 }).catch(e => ({ data: e.message })),
        axios.get(`http://${vpnIp}:80/rest/ip/route`, { auth, timeout: 4000 }).catch(e => ({ data: e.message })),
        axios.get(`http://${vpnIp}:80/rest/ip/firewall/filter`, { auth, timeout: 4000 }).catch(e => ({ data: e.message })),
      ]);
      mikrotikNetwork = {
        addresses: addrRes.data,
        wireguardPeers: wgRes.data,
        routes: Array.isArray(routesRes.data)
          ? routesRes.data.map((r: any) => ({ dst: r['dst-address'], gateway: r.gateway, active: r.active }))
          : routesRes.data,
        firewallFilter: Array.isArray(filterRes.data)
          ? filterRes.data.map((f: any) => ({ chain: f.chain, action: f.action, comment: f.comment, in: f['in-interface'], out: f['out-interface'] }))
          : filterRes.data,
      };

      // Si la ruta hacia la subred Docker (10.0.0.0/16) no existe en MikroTik, crearla automáticamente
      const hasDockerRoute = Array.isArray(routesRes.data) && routesRes.data.some((r: any) => r['dst-address'] === '10.0.0.0/16');
      if (!hasDockerRoute) {
        await axios.put(`http://${vpnIp}:80/rest/ip/route`, {
          'dst-address': '10.0.0.0/16',
          gateway: 'wg-to-vps',
          comment: 'Proliseg Docker network return via WireGuard'
        }, { auth, timeout: 5000 }).catch(e => {
          this.logger.warn(`Error creando ruta 10.0.0.0/16: ${e.message}`);
        });
        mikrotikNetwork.routeAdded = '10.0.0.0/16 -> wg-to-vps';
      }

      // Asegurar reglas de firewall accept para el túnel WireGuard (in y out por separado)
      const filters = Array.isArray(filterRes.data) ? filterRes.data : [];
      const hasWgInAccept = filters.some((f: any) => f.chain === 'forward' && f.action === 'accept' && f['in-interface'] === 'wg-to-vps');
      const hasWgOutAccept = filters.some((f: any) => f.chain === 'forward' && f.action === 'accept' && f['out-interface'] === 'wg-to-vps');

      if (!hasWgInAccept && filters.length > 0) {
        await axios.put(`http://${vpnIp}:80/rest/ip/firewall/filter`, {
          chain: 'forward',
          'in-interface': 'wg-to-vps',
          action: 'accept',
          comment: 'Proliseg accept WireGuard traffic'
        }, { auth, timeout: 5000 }).catch(() => {});
      }

      if (!hasWgOutAccept && filters.length > 0) {
        await axios.put(`http://${vpnIp}:80/rest/ip/firewall/filter`, {
          chain: 'forward',
          'out-interface': 'wg-to-vps',
          action: 'accept',
          comment: 'Proliseg accept WireGuard return'
        }, { auth, timeout: 5000 }).catch(() => {});
        mikrotikNetwork.firewallRuleAdded = 'forward out-interface=wg-to-vps accept';
      }
    } catch (netErr: any) {
      mikrotikNetwork = { error: netErr.message };
    }

    // 6. Prueba en vivo de sesión SIP INVITE hacia Dahua
    let sipSessionResult: any = null;
    try {
      this.logger.log(`[TEST-DAHUA-SIP] Probando openDahuaSipListenSession a ${vpnIp}:${sipPort}...`);
      const sess = await this.dahuaSipService.openDahuaSipListenSession(
        vpnIp,
        sipPort,
        rtpPort,
        user,
        undefined,
        `${localIp}:5060`,
        pass,
      );
      sipSessionResult = {
        success: !!sess,
      };
      if (sess) {
        setTimeout(() => sess.stop(), 1000);
      }
    } catch (sipErr: any) {
      sipSessionResult = { error: sipErr.message };
    }

    return {
      dispositivo: dev.nombre_identificador,
      vpnIp,
      localIp,
      ports: {
        http: httpPort,
        sdk: sdkPort,
        sip: sipPort,
        rtp: rtpPort,
      },
      localNetworkInterfaces: localIps,
      tcpSipTest,
      udpOptionsTest,
      sipCgiConfig,
      cgiSetResult,
      rpcSetResult,
      sipCgiConfigAfter,
      mikrotikRules,
      natSyncResult,
      mikrotikNetwork,
      extraConfigs,
      sipSessionResult,
      dahuaSipLogs: this.dahuaSipService?.debugLogs || [],
    };
  }

}




