import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import * as http from 'http';
import axios from 'axios';
import { createHash, randomBytes } from 'crypto';
import { SupabaseService } from '../supabase/supabase.service';
import { DahuaService } from './dahua.service';

// ─── Tipos públicos ────────────────────────────────────────────────────────

export interface EventoAcceso {
  dispositivo_id: string;
  nombre_dispositivo: string;
  tipo_evento: string;       // 'entrada' | 'salida' | 'puerta_abierta' | 'puerta_cerrada' | 'alarma' | 'cmd_usuario'
  metodo_acceso?: string;    // 'facial' | 'tarjeta' | 'pin' | 'remoto' | 'boton'
  persona_id?: string;
  documento_persona?: string;
  codigo_tarjeta?: string;
  face_id_ref?: string;
  nombre_persona?: string;
  foto_evidencia_url?: string;
  timestamp: string;         // ISO
  detalles_raw?: any;
}

export type EmitEventoFn = (evento: EventoAcceso) => void;

interface DeviceInfo {
  id: string;
  nombre_identificador: string;
  ip_direccion: string;
  credencial_usuario: string;
  credencial_password: string;
  configuracion_tecnica: any;
}

// ─── Servicio ─────────────────────────────────────────────────────────────

@Injectable()
export class DevicePollerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DevicePollerService.name);

  constructor(
    private readonly supabase: SupabaseService,
    private readonly dahuaService: DahuaService,
  ) {}

  /** Función de emisión WebSocket — inyectada desde el Gateway */
  private emitFn: EmitEventoFn | null = null;

  private controlPuertaFn: ((ip: string, doorId: number, command: 'abrir' | 'cerrar' | 'siempre-abierta' | 'siempre-cerrada', options: any) => Promise<any>) | null = null;

  setControlPuertaFn(fn: (ip: string, doorId: number, command: 'abrir' | 'cerrar' | 'siempre-abierta' | 'siempre-cerrada', options: any) => Promise<any>) {
    this.controlPuertaFn = fn;
  }

  /** Función para limpiar visitante temporal del hardware — inyectada desde ControlAccesoService */
  private eliminarVisitaHwFn: ((visita: any) => Promise<void>) | null = null;

  setEliminarVisitaHwFn(fn: (visita: any) => Promise<void>) {
    this.eliminarVisitaHwFn = fn;
  }

  /** Función para registrar marcaciones biométricas en Asistencia IoT */
  private asistenciaIotFn: ((params: any) => Promise<any> | any) | null = null;

  setAsistenciaIotFn(fn: (params: any) => Promise<any> | any) {
    this.asistenciaIotFn = fn;
  }

  /** IDs ya procesados para deduplicar — en memoria, bajo consumo */
  private readonly seenEventIds = new Set<string>();
  private readonly latestDbTimestamp = new Map<string, string>();

  /** Cache in-memoria para evitar consultas repetitivas de dispositivos */
  private readonly devicesMap = new Map<string, DeviceInfo>();

  /** Cooldown de llamadas para evitar rebotes de eventos de timbre tras contestar o colgar */
  private readonly callCooldowns = new Map<string, number>();
  /** Estado de llamada previo por dispositivo para detectar fin de llamada o respuesta remota */
  private readonly lastCallStatus = new Map<string, string>();
  /** Marca temporal de última llamada a central detectada por hardware o listener TCP */
  private readonly lastCentralCallTimestamp = new Map<string, number>();

  private async isCentralCallActive(device: DeviceInfo): Promise<boolean> {
    const lastCall = this.lastCentralCallTimestamp.get(device.id) || 0;
    if (Date.now() - lastCall < 15000) {
      return true;
    }
    try {
      const resp = await axios.get('http://10.8.0.1:8007', { timeout: 800 });
      const active = resp.data?.active_calls || {};
      const devIp = String(device.ip_direccion || '');
      if (active[devIp] || (active['10.8.0.8'] && String(device.nombre_identificador || '').toUpperCase().includes('AMIRA'))) {
        this.lastCentralCallTimestamp.set(device.id, Date.now());
        return true;
      }
    } catch {}
    return false;
  }

  public setCallCooldown(deviceId: string, durationMs: number = 25000) {
    this.callCooldowns.set(deviceId, Date.now() + durationMs);
  }

  public isCallInCooldown(deviceId: string): boolean {
    const expire = this.callCooldowns.get(deviceId) || 0;
    return Date.now() < expire;
  }

  private markAsSeen(eventId: string) {
    this.seenEventIds.add(eventId);
    if (this.seenEventIds.size > 5000) {
      const iterator = this.seenEventIds.values();
      for (let i = 0; i < 2000; i++) {
        const val = iterator.next().value;
        if (val !== undefined) {
          this.seenEventIds.delete(val);
        } else {
          break;
        }
      }
    }
  }

  /**
   * FALLBACK: polling para dispositivos que NO soporten webhook push.
   * Solo arranca si el dispositivo tiene configuracion_tecnica.push_disabled = true
   */
  private readonly fallbackTimers = new Map<string, NodeJS.Timeout>();
  private readonly dahuaStreamSubscriptions = new Map<string, { stop: () => void }>();
  private readonly hikAlertStreamSubscriptions = new Map<string, { stop: () => void }>();
  private readonly FALLBACK_POLL_MS = 4000; // 4s para respaldo sin saturar equipos con stream activo
  private readonly hostPollInFlight = new Set<string>();
  private readonly hostBackoffUntil = new Map<string, number>();
  private readonly hostStreamActive = new Set<string>();
  private readonly hostLastPollAt = new Map<string, number>();
  private setupRetryTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private setupInProgress = false;
  private lastSetupAt: string | null = null;
  private lastSetupError: string | null = null;

  // ─── Ciclo de vida ────────────────────────────────────────────────────────

  async onModuleInit() {
    this.logger.log('📡 [EventSystem] Sistema de eventos iniciado.');
    // Registrar URLs de webhook en las cámaras + iniciar fallback polling con reintentos
    this.setupRetryTimer = setTimeout(() => {
      this.setupRetryTimer = null;
      this.setupAllDevicesWithRetry(1).catch((err) => {
        this.logger.error(`❌ [EventSystem] Error inesperado en inicialización: ${err?.message || err}`);
      });
    }, 6_000);

    // Watchdog auto-reparable: si no hay dispositivos monitoreados, reintentar inicialización
    this.watchdogTimer = setInterval(() => {
      if (!this.setupInProgress && this.fallbackTimers.size === 0) {
        this.logger.warn('⚠️ [EventSystem] Watchdog detectó 0 dispositivos monitoreados. Reintentando inicialización...');
        this.setupAllDevicesWithRetry(1).catch((err) => {
          this.logger.error(`❌ [EventSystem] Error inesperado en watchdog: ${err?.message || err}`);
        });
      }
    }, 60_000);
  }

  onModuleDestroy() {
    if (this.setupRetryTimer) {
      clearTimeout(this.setupRetryTimer);
      this.setupRetryTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.fallbackTimers.forEach(t => clearInterval(t));
    this.fallbackTimers.clear();
    this.dahuaStreamSubscriptions.forEach(s => {
      try { s.stop(); } catch {}
    });
    this.dahuaStreamSubscriptions.clear();
    this.hikAlertStreamSubscriptions.forEach(s => {
      try { s.stop(); } catch {}
    });
    this.hikAlertStreamSubscriptions.clear();
  }

  // ─── API Pública ──────────────────────────────────────────────────────────

  /** Llamado desde ComunicacionesGateway para inyectar el canal WebSocket */
  setEmitFn(fn: EmitEventoFn) {
    this.emitFn = fn;
    this.logger.log('📡 [EventSystem] Canal WebSocket conectado.');
  }

  /**
   * PUNTO PRINCIPAL: Procesa un evento llegado por webhook (push de la cámara).
   * Llamado desde el Controller cuando la cámara hace POST a /webhook/evento
   */
  async procesarWebhookHikvision(payload: any, dispositivoId?: string) {
    try {
      const info = payload?.AccessControllerEvent || payload?.EventNotificationAlert || payload;
      const rawEventType = String(info?.eventType || payload?.eventType || '').toLowerCase();
      if (['videoloss', 'vmd', 'heartbeat', 'shelteralarm', 'fielddetection', 'linedetection', 'scenechangedetection'].includes(rawEventType)) {
        return { ok: true, ignored: true };
      }

      const device = await this.getDeviceById(dispositivoId || info?.ipAddress);
      if (!device) {
        this.logger.warn(`⚠️ [Webhook] Evento de dispositivo desconocido: ${dispositivoId}`);
        return { ok: false };
      }

      const evento = this.buildEventoAcceso(device, info, this.sanitizeTimestamp(info?.dateTime));
      if (evento.tipo_evento === 'evento') {
        return { ok: true, ignored: true };
      }

      const eventId = this.getEventId(device.id, info);
      if (this.seenEventIds.has(eventId)) return { ok: true, duplicado: true };
      this.markAsSeen(eventId);

      if (evento.tipo_evento === 'llamada') {
        if (this.isCallInCooldown(device.id)) {
          this.logger.debug(`[Webhook HIK] Llamada ignorada por cooldown en ${device.nombre_identificador}`);
          return { ok: true, cooldown: true };
        }
        this.logger.log(`📞 [Webhook HIK] ¡TIMBRE / LLAMADA ENTRANTE EN TIEMPO REAL! → ${device.nombre_identificador}`);
      } else if (evento.tipo_evento === 'llamada_apartamento') {
        this.logger.log(`📱 [Webhook HIK] ${evento.nombre_persona} en ${device.nombre_identificador} (Pantalla interior)`);
      } else if (evento.tipo_evento === 'llamada_finalizada') {
        this.logger.log(`📞 [Webhook HIK] Llamada finalizada en hardware → ${device.nombre_identificador}`);
      } else if (evento.tipo_evento === 'llamada_contestada') {
        this.logger.log(`📞 [Webhook HIK] Llamada atendida en hardware → ${device.nombre_identificador}`);
      }

      // Guardar y emitir — siempre sin await para no bloquear la respuesta HTTP a la cámara
      this.saveAndEmit(evento);
      this.logger.log(`🚪 [Webhook HIK] ${evento.tipo_evento} — ${evento.nombre_persona || 'Desconocido'} @ ${device.nombre_identificador}`);
      return { ok: true };
    } catch (err) {
      this.logger.error(`❌ [Webhook HIK] ${err.message}`);
      return { ok: false };
    }
  }

  async procesarWebhookDahua(payload: any, dispositivoId?: string) {
    try {
      const device = await this.getDeviceById(dispositivoId || '');
      if (!device) return { ok: false };

      const eventId = `dah_push_${device.id}_${payload?.LocaleTime || payload?.Time || Date.now()}`;
      if (this.seenEventIds.has(eventId)) return { ok: true, duplicado: true };
      this.markAsSeen(eventId);

      // ── Usar el procesador unificado del DahuaService ──────────────────────
      const parsed = this.dahuaService.procesarPayloadWebhook(payload);

      // Buscar persona en BD si viene con userId
      let personaId: string | undefined;
      let nombrePersona = parsed.nombre;
      if (parsed.userId) {
        try {
          const { data: p } = await this.supabase.getClient()
            .from('personas_gestion_acceso')
            .select('id, nombre_completo')
            .eq('documento_identidad', parsed.userId)
            .maybeSingle();
          if (p) { personaId = p.id; nombrePersona = p.nombre_completo || nombrePersona; }
        } catch { /* no bloquear */ }
      }

      const evento: EventoAcceso = {
        dispositivo_id: device.id,
        nombre_dispositivo: device.nombre_identificador,
        tipo_evento: parsed.tipoEvento,
        metodo_acceso: parsed.metodoAcceso,
        persona_id: personaId,
        nombre_persona: nombrePersona,
        documento_persona: parsed.userId,
        codigo_tarjeta: parsed.codigoTarjeta,
        foto_evidencia_url: parsed.fotoUrl,
        timestamp: parsed.timestamp,
        detalles_raw: { ...payload, _marca: 'dahua', _esLlamada: parsed.esLlamada },
      };

      this.saveAndEmit(evento);

      if (parsed.esLlamada) {
        this.logger.log(`📞 [Webhook DH LLAMADA] Llamada entrante en ${device.nombre_identificador}`);
      } else {
        this.logger.log(`🚪 [Webhook DH] ${evento.tipo_evento} — ${evento.nombre_persona || 'Desconocido'} @ ${device.nombre_identificador}`);
      }

      return { ok: true, esLlamada: parsed.esLlamada };
    } catch (err) {
      this.logger.error(`❌ [Webhook DH] ${err.message}`);
      return { ok: false };
    }
  }

  /** Guarda un evento generado por un comando manual (abrir/cerrar puerta) */
  async guardarEventoManual(evento: EventoAcceso) {
    this.saveAndEmit(evento);
  }

  /** Consulta de solo lectura del estado del sistema de eventos y streams */
  public getEventSystemStatus() {
    const uniqueDeviceIds = new Set(Array.from(this.devicesMap.values()).map((d) => d.id));
    return {
      ok: this.fallbackTimers.size > 0,
      devices_loaded: uniqueDeviceIds.size,
      fallback_timers: this.fallbackTimers.size,
      hik_alert_streams_registered: this.hikAlertStreamSubscriptions.size,
      dahua_streams_registered: this.dahuaStreamSubscriptions.size,
      active_streams_connected: this.hostStreamActive.size,
      active_stream_hosts: Array.from(this.hostStreamActive),
      ws_emitter_connected: !!this.emitFn,
      setup_in_progress: this.setupInProgress,
      last_setup_at: this.lastSetupAt,
      last_setup_error: this.lastSetupError,
    };
  }

  /** Refresca la lista de dispositivos tras crear/eliminar uno */
  async refreshDeviceList() {
    if (this.setupRetryTimer) {
      clearTimeout(this.setupRetryTimer);
      this.setupRetryTimer = null;
    }
    this.fallbackTimers.forEach(t => clearInterval(t));
    this.fallbackTimers.clear();
    this.dahuaStreamSubscriptions.forEach(s => {
      try { s.stop(); } catch {}
    });
    this.dahuaStreamSubscriptions.clear();
    this.hikAlertStreamSubscriptions.forEach(s => {
      try { s.stop(); } catch {}
    });
    this.hikAlertStreamSubscriptions.clear();
    this.devicesMap.clear();
    
    // Ejecutar en segundo plano sin await para no bloquear la respuesta HTTP
    this.setupAllDevicesWithRetry(1, true).catch(err => {
      this.logger.error(`❌ [EventSystem] Error en setup en segundo plano: ${err.message}`);
    });
  }

  private scheduleSetupRetry(attempt: number, reason: string) {
    if (this.setupRetryTimer) {
      clearTimeout(this.setupRetryTimer);
      this.setupRetryTimer = null;
    }
    const delayMs = Math.min(60_000, 10_000 * attempt);
    this.logger.warn(
      `⏳ [EventSystem] Reintento #${attempt + 1} programado en ${Math.round(delayMs / 1000)}s (motivo: ${reason})`,
    );
    this.setupRetryTimer = setTimeout(() => {
      this.setupRetryTimer = null;
      this.setupAllDevicesWithRetry(attempt + 1).catch((err) => {
        this.logger.error(`❌ [EventSystem] Error inesperado en reintento: ${err?.message || err}`);
      });
    }, delayMs);
  }

  // ─── Setup inicial: registro de webhooks en cámaras ──────────────────────

  private async setupAllDevices() {
    return this.setupAllDevicesWithRetry(1);
  }

  private async setupAllDevicesWithRetry(attempt = 1, force = false) {
    if (this.setupInProgress && !force) return;
    this.setupInProgress = true;
    try {
      const { data: devices, error } = await this.supabase
        .getSupabaseAdminClient()
        .from('dispositivos_iot')
        .select('id, nombre_identificador, ip_direccion, credencial_usuario, credencial_password, configuracion_tecnica')
        .in('estado', ['operativo', 'mantenimiento']);

      if (error || !devices?.length) {
        this.lastSetupError = error
          ? error.message
          : 'Sin dispositivos operativos/mantenimiento devueltos por Supabase';
        this.logger.warn(
          `⚠️ [EventSystem] No se pudieron cargar dispositivos (intento #${attempt}): ${this.lastSetupError}`,
        );
        this.scheduleSetupRetry(attempt, this.lastSetupError);
        return;
      }

      if (this.setupRetryTimer) {
        clearTimeout(this.setupRetryTimer);
        this.setupRetryTimer = null;
      }
      this.lastSetupError = null;
      this.lastSetupAt = new Date().toISOString();

      this.devicesMap.clear();
      for (const device of devices as DeviceInfo[]) {
        this.devicesMap.set(device.id, device);
        if (device.ip_direccion) {
          this.devicesMap.set(device.ip_direccion, device);
        }
      }

      this.logger.log(
        `✅ [EventSystem] Cargados ${devices.length} dispositivos operativos. Iniciando webhooks, streams y polling...`,
      );

      // URL pública donde las cámaras deben mandar sus eventos
      const webhookBase = 'https://api.proliseg.com/api/control-acceso/webhook/evento';

      // Iniciar el registro de todos los dispositivos en paralelo para no bloquearse entre sí
      const setupPromises = (devices as DeviceInfo[]).map(async (device) => {
        const marca = (device.configuracion_tecnica?.marca || 'hikvision').toLowerCase();
        const port = device.configuracion_tecnica?.puertos_mapeados?.mapped_http
          || device.configuracion_tecnica?.puerto
          || 80;
        const user = device.credencial_usuario || 'admin';
        const pass = device.credencial_password || '';
        const ip = device.ip_direccion;
        const isHik = marca.includes('hikvision') || marca.includes('hik');
        const isDahua = !isHik && marca.includes('dahua');
        const effectiveMarca = isHik || isDahua ? marca : 'hikvision';

        try {
          // Sincronizar hora del biométrico al iniciar/refrescar
          await this.syncDeviceTime(device).catch(() => {});

          if (isHik) {
            // Intentar registrar el webhook en Hikvision
            await this.registerHikvisionWebhook(device, ip, port, user, pass, webhookBase).catch((err) => {
              this.logger.warn(`⚠️ [EventSystem] Error al registrar webhook en ${device.nombre_identificador}: ${err.message}`);
            });
            // Auto-configurar botón de intercomunicador para llamar al Centro de Gestión Prolicontrol
            await this.configureHikvisionIntercom(device, ip, port, user, pass).catch(() => {});
          } else if (isDahua) {
            await this.dahuaService.cgi(ip, port, user, pass, 'GET', '/cgi-bin/configManager.cgi?action=setConfig&AccessControlGeneral.AccessVoice.CurrentVoiceID=3').catch(() => {});
            await this.registerDahuaWebhook(device, ip, port, user, pass, webhookBase).catch((err) => {
              this.logger.warn(`⚠️ [EventSystem] Error al registrar webhook en ${device.nombre_identificador}: ${err.message}`);
            });
          } else {
            // Genérico: intentar Hikvision, si falla usar fallback
            await this.registerHikvisionWebhook(device, ip, port, user, pass, webhookBase).catch(() => {});
            await this.configureHikvisionIntercom(device, ip, port, user, pass).catch(() => {});
          }
        } finally {
          // Siempre iniciar polling + stream en tiempo real como garantía aunque falle un paso previo
          this.startFallbackPolling(device, ip, port, user, pass, effectiveMarca);
        }
      });

      await Promise.allSettled(setupPromises);
    } catch (err: any) {
      const errMsg = err?.message || String(err);
      this.lastSetupError = errMsg;
      this.logger.error(`❌ [EventSystem] Error cargando dispositivos (intento #${attempt}): ${errMsg}`);
      this.scheduleSetupRetry(attempt, errMsg);
    } finally {
      this.setupInProgress = false;
    }
  }

  // ─── Registro de webhook en Hikvision ISAPI ───────────────────────────────

  private async registerHikvisionWebhook(
    device: DeviceInfo, ip: string, port: number, user: string, pass: string, webhookBase: string
  ) {
    const base = `http://${ip}:${port}`;
    const auth = { username: user, password: pass };
    
    const deviceIp = device.ip_direccion || ip;
    const isVpn = this.isVpnIp(deviceIp);
    const serverPort = process.env.PORT || '3000';
    
    let ipAddressVal = 'api.proliseg.com';
    let portNoVal = 443;
    let protocolVal = 'HTTPS';
    let addressingTypeVal = 'hostname';
    const cleanWebhookBase = webhookBase ? webhookBase.replace(/^http:/i, 'https:') : 'https://api.proliseg.com/api/control-acceso/webhook/evento';
    let webhookUrl = `${cleanWebhookBase}/hik/${device.id}`;

    // Permitir personalizar el webhook desde configuracion_tecnica si es necesario
    const customWebhookBase = device.configuracion_tecnica?.webhook_base;
    if (customWebhookBase) {
      try {
        const urlObj = new URL(customWebhookBase);
        protocolVal = urlObj.protocol.replace(':', '').toUpperCase();
        ipAddressVal = urlObj.hostname;
        portNoVal = urlObj.port ? parseInt(urlObj.port, 10) : (protocolVal === 'HTTPS' ? 443 : 80);
        addressingTypeVal = /^[0-9.]+$/.test(ipAddressVal) ? 'ipaddress' : 'hostname';
        webhookUrl = `${customWebhookBase}/hik/${device.id}`;
        this.logger.log(`⚙️ [EventSystem] Usando webhook_base personalizado para Hikvision (${device.nombre_identificador}): ${webhookUrl}`);
      } catch (e) {
        this.logger.warn(`⚠️ [EventSystem] Error al procesar webhook_base personalizado "${customWebhookBase}": ${e.message}`);
      }
    }

    const payload = `<?xml version="1.0" encoding="UTF-8"?>
<HttpHostNotificationList>
  <HttpHostNotification version="2.0">
    <id>1</id>
    <url>${webhookUrl}</url>
    <protocolType>${protocolVal}</protocolType>
    <parameterFormatType>JSON</parameterFormatType>
    <addressingFormatType>${addressingTypeVal}</addressingFormatType>
    <hostName>${ipAddressVal}</hostName>
    <ipAddress>${ipAddressVal}</ipAddress>
    <portNo>${portNoVal}</portNo>
    <httpAuthenticationMethod>none</httpAuthenticationMethod>
    <SubscribeEvent>
      <heartbeat>120</heartbeat>
      <eventMode>all</eventMode>
    </SubscribeEvent>
  </HttpHostNotification>
</HttpHostNotificationList>`;

    await this.executeDigestRequest(
      'PUT',
      `${base}/ISAPI/Event/notification/httpHosts/1`,
      user,
      pass,
      payload,
      'application/xml',
      5000
    );

    this.logger.log(`✅ [EventSystem] Webhook Hikvision registrado → ${device.nombre_identificador} via ${protocolVal} (${ipAddressVal}:${portNoVal})`);
  }

  // ─── Configuración de Intercomunicador Hikvision ──────────────────────────

  public async configureHikvisionIntercom(device: DeviceInfo, ip: string, port: number, user: string, pass: string) {
    try {
      const base = `http://${ip}:${port}`;

      // 0. Si el dispositivo tiene pantallas conectadas / llama a apartamentos (como AMIRA PRINCIPAL):
      // ¡PRESERVAR 100% INTACTO! No alterar DeviceCommunication (para no desconfigurar regPassword ni enlaces
      // a las 21 pantallas de apartamentos) ni sobrescribir RelatedDeviceAddress.
      const tienePantallas = !!(
        device.configuracion_tecnica?.tiene_pantallas ||
        device.configuracion_tecnica?.pantallas_conectadas ||
        device.configuracion_tecnica?.modo_citofonia === 'pantallas' ||
        String(device.nombre_identificador || '').toUpperCase().includes('AMIRA PRINCIPAL')
      );

      if (tienePantallas) {
        this.logger.log(`📞 [IntercomSetup] ${device.nombre_identificador} tiene pantallas conectadas: Preservando comunicaciones y enlace con pantallas de residentes intactos.`);
        // Para AMIRA PRINCIPAL: Asegurar ÚNICAMENTE RelatedDeviceAddress apuntando a la central (10.8.0.1:8008)
        // para que "Llamar a la Central" funcione sin dar "Error en la llamada"
        const isAmira = String(device.nombre_identificador || '').toUpperCase().includes('AMIRA');
        if (isAmira) {
          const relatedDevXml = `<?xml version="1.0" encoding="UTF-8"?>
<RelatedDeviceAddress version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
  <ManageAddress>
    <addressingFormatType>ipaddress</addressingFormatType>
    <ipAddress>10.8.0.1</ipAddress>
  </ManageAddress>
  <SIPServerAddress>
    <addressingFormatType>ipaddress</addressingFormatType>
    <ipAddress>0.0.0.0</ipAddress>
  </SIPServerAddress>
  <centerPort>8008</centerPort>
  <CenterAddress>
    <addressingFormatType>ipaddress</addressingFormatType>
    <ipAddress>10.8.0.1</ipAddress>
  </CenterAddress>
</RelatedDeviceAddress>`;
          await this.executeDigestRequest(
            'PUT',
            `${base}/ISAPI/VideoIntercom/relatedDeviceAddress`,
            user,
            pass,
            relatedDevXml,
            'application/xml',
            5000
          ).catch(() => {});
        }
        return;
      }

      // 1. Determinar la IP del Gateway VPS en el túnel correspondiente a este dispositivo
      const parts = String(device.ip_direccion || ip).split('.');
      const vpsGatewayIp = parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.1` : '10.8.0.1';

      // REGLA ESTRICTA DE AISLAMIENTO: Solo para Edificio Amira (AMIRA PRINCIPAL), la central se enruta
      // al gateway MikroTik local (192.168.60.1:8000) donde la regla de firewall descarta silenciosamente
      // el SYN TCP para sostener el timbrado activo ("ring") sin que Nginx/Coolify envíe TCP RST ("Error en la llamada").
      // Los demás puestos de control se preservan 100% intactos apuntando a vpsGatewayIp / 10.8.0.1.
      const isAmira = String(device.nombre_identificador || '').toUpperCase().includes('AMIRA');
      const effectiveManageIp = isAmira ? '192.168.60.1' : vpsGatewayIp;
      const targetCenterIp = isAmira ? '192.168.60.1' : '10.8.0.1';
      const targetCenterPort = 8000;

      // 2. Sincronizar SIEMPRE DeviceCommunication (para que "Llamar a la central" funcione en TODOS los equipos, incluido AMIRA PRINCIPAL)
      const commPayload = JSON.stringify({
        DeviceCommunication: {
          regNumber: '10010100000',
          regPassword: pass || 'admin12345',
          ServerAddressList: [
            { id: 1, unitType: 'manage', addressingFormatType: 'ipaddress', ipAddress: effectiveManageIp },
            { id: 2, unitType: 'sip', addressingFormatType: 'ipaddress', ipAddress: '0.0.0.0' }
          ]
        }
      });

      const commXml = `<?xml version="1.0" encoding="UTF-8"?>
<DeviceCommunication version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
  <ServerAddressList>
    <ServerAddress>
      <id>1</id>
      <unitType>manage</unitType>
      <addressingFormatType>ipaddress</addressingFormatType>
      <ipAddress>${effectiveManageIp}</ipAddress>
    </ServerAddress>
    <ServerAddress>
      <id>2</id>
      <unitType>sip</unitType>
      <addressingFormatType>ipaddress</addressingFormatType>
      <ipAddress>0.0.0.0</ipAddress>
    </ServerAddress>
  </ServerAddressList>
</DeviceCommunication>`;

      const resComm = await this.executeDigestRequest(
        'PUT',
        `${base}/ISAPI/VideoIntercom/deviceCommunication?format=json`,
        user,
        pass,
        commPayload,
        'application/json',
        7000
      ).catch(() => null);

      if (!resComm || String(resComm?.data || resComm).includes('error') || String(resComm?.data || resComm).includes('Invalid Content')) {
        await this.executeDigestRequest(
          'PUT',
          `${base}/ISAPI/VideoIntercom/deviceCommunication`,
          user,
          pass,
          commXml,
          'application/xml',
          7000
        ).catch(() => {});
      }

      // También configurar CenterCfg (usado por ciertos modelos de videoporteros y terminales)
      const centerCfgJson = JSON.stringify({
        CenterCfg: {
          ipAddress: effectiveManageIp,
          portNo: 80,
          enable: true
        }
      });
      await this.executeDigestRequest(
        'PUT',
        `${base}/ISAPI/System/Network/Extension/centerCfg?format=json`,
        user,
        pass,
        centerCfgJson,
        'application/json',
        5000
      ).catch(() => {});

      // Sincronizar RelatedDeviceAddress (CRÍTICO para Videoporteros y Frentes de Calle con pantalla táctil como AMIRA PRINCIPAL)
      // Garantiza que cuando un visitante pulsa "Llamar a la central", marque al gateway local en lugar de fallar con "Error en la llamada" por apuntar a 0.0.0.0 o al web console de Coolify.
      // Para Amira se usa targetCenterIp (192.168.60.1), para los demás se mantiene 10.8.0.1.

      const relatedDevXml = `<?xml version="1.0" encoding="UTF-8"?>
<RelatedDeviceAddress version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
  <ManageAddress>
    <addressingFormatType>ipaddress</addressingFormatType>
    <ipAddress>${targetCenterIp}</ipAddress>
  </ManageAddress>
  <SIPServerAddress>
    <addressingFormatType>ipaddress</addressingFormatType>
    <ipAddress>0.0.0.0</ipAddress>
  </SIPServerAddress>
  <centerPort>${targetCenterPort}</centerPort>
  <CenterAddress>
    <addressingFormatType>ipaddress</addressingFormatType>
    <ipAddress>${targetCenterIp}</ipAddress>
  </CenterAddress>
</RelatedDeviceAddress>`;

      await this.executeDigestRequest(
        'PUT',
        `${base}/ISAPI/VideoIntercom/relatedDeviceAddress`,
        user,
        pass,
        relatedDevXml,
        'application/xml',
        5000
      ).catch(() => {});

      // 3. Dispositivos con pantallas ya fueron preservados en el paso 0

      // 4. Para dispositivos de un solo botón o sin pantallas (como AMIRA PARQUEADERO y AMIRA PARQUEADERO 2):
      // Configurar el botón físico para llamar al Centro de Gestión (manageCenter)
      const keyPayloadStd = `<KeyCfg version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema"><id>1</id><module>main</module><callMethod>manageCenter</callMethod><callNumber>1</callNumber><enableCallCenter>true</enableCallCenter></KeyCfg>`;
      const resKey = await this.executeDigestRequest(
        'PUT',
        `${base}/ISAPI/VideoIntercom/keyCfg/1`,
        user,
        pass,
        keyPayloadStd,
        'application/xml',
        7000
      ).catch(() => null);

      if (!resKey || String(resKey?.data || resKey).includes('error') || String(resKey?.data || resKey).includes('Invalid Content')) {
        const keyPayloadAlt = `<KeyCfg version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema"><id>1</id><callMethod>callCenter</callMethod><keyType>callCenter</keyType></KeyCfg>`;
        const resKeyAlt = await this.executeDigestRequest(
          'PUT',
          `${base}/ISAPI/VideoIntercom/keyCfg/1`,
          user,
          pass,
          keyPayloadAlt,
          'application/xml',
          7000
        ).catch(() => null);

        if (!resKeyAlt || String(resKeyAlt?.data || resKeyAlt).includes('error') || String(resKeyAlt?.data || resKeyAlt).includes('Invalid Content')) {
          const keyPayloadSimple = `<KeyCfg version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema"><id>1</id><callMethod>manageCenter</callMethod><enableCallCenter>true</enableCallCenter></KeyCfg>`;
          await this.executeDigestRequest(
            'PUT',
            `${base}/ISAPI/VideoIntercom/keyCfg/1`,
            user,
            pass,
            keyPayloadSimple,
            'application/xml',
            7000
          ).catch(() => {});
        }
      }

      this.logger.log(`📞 [IntercomSetup] Botón físico configurado a Centro de Gestión (Gateway: ${vpsGatewayIp}) → ${device.nombre_identificador}`);
    } catch (err: any) {
      this.logger.debug(`[IntercomSetup] Intercomunicador no configurado en ${device.nombre_identificador}: ${err.message}`);
    }
  }

  public async autoConfigurarTodosLosIntercomunicadoresHikvision() {
    const { data: devices } = await this.supabase
      .getSupabaseAdminClient()
      .from('dispositivos_iot')
      .select('*');

    const hikDevs = (devices || []).filter((d: any) =>
      (d.configuracion_tecnica?.marca || '').toLowerCase().includes('hik')
    );

    const resultados: any[] = [];

    for (const dev of hikDevs) {
      const ip = dev.ip_direccion;
      const port = dev.configuracion_tecnica?.puertos_mapeados?.mapped_http || dev.configuracion_tecnica?.puerto || 80;
      const user = dev.credencial_usuario || 'admin';
      const pass = dev.credencial_password || '';

      const parts = String(ip).split('.');
      const vpsGatewayIp = parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.1` : '10.8.0.1';

      try {
        await this.configureHikvisionIntercom(dev as DeviceInfo, ip, port, user, pass);
        resultados.push({ id: dev.id, nombre: dev.nombre_identificador, gateway: vpsGatewayIp, ok: true });
      } catch (err: any) {
        resultados.push({ id: dev.id, nombre: dev.nombre_identificador, gateway: vpsGatewayIp, ok: false, error: err.message });
      }
    }

    return { ok: true, total: hikDevs.length, resultados };
  }

  // ─── Registro de webhook en Dahua ASI — AlarmServer CGI (correcto para ASI7213X) ──

  private async registerDahuaWebhook(
    device: DeviceInfo, ip: string, port: number, user: string, pass: string, webhookBase: string
  ) {
    let webhookUrl = `https://api.proliseg.com/api/control-acceso/webhook/evento/dahua/${device.id}`;

    // Permitir personalizar el webhook desde configuracion_tecnica
    const customWebhookBase = device.configuracion_tecnica?.webhook_base;
    if (customWebhookBase) {
      webhookUrl = `${customWebhookBase}/dahua/${device.id}`;
      this.logger.log(`⚙️ [EventSystem] Usando webhook_base personalizado para Dahua (${device.nombre_identificador}): ${webhookUrl}`);
    }

    // Usar DahuaService para registrar el AlarmServer (correcto para ASI7213X)
    await this.dahuaService.registrarWebhook(ip, port, user, pass, webhookUrl, 0);
    this.logger.log(`✅ [EventSystem] Webhook Dahua (AlarmServer) registrado → ${device.nombre_identificador}: ${webhookUrl}`);
  }

  // ─── Fallback Polling y Stream de Eventos ──────────────────────────────────

  private startFallbackPolling(device: DeviceInfo, ip: string, port: number, user: string, pass: string, marca: string) {
    if (this.fallbackTimers.has(device.id)) return;
    this.logger.log(`📡 [EventSystem] Iniciando monitoreo continuo para ${device.nombre_identificador} (${this.FALLBACK_POLL_MS / 1000}s)`);

    const timer = setInterval(() => {
      this.fallbackPoll(device, ip, port, user, pass, marca).catch(() => {});
    }, this.FALLBACK_POLL_MS);

    this.fallbackTimers.set(device.id, timer);

    const hostKey = `${ip}:${port}`;

    // Si es Dahua, conectar stream de eventos en tiempo real (deduplicado por ip:port)
    if (marca.includes('dahua') || marca.includes('dh')) {
      if (!this.dahuaStreamSubscriptions.has(hostKey)) {
        this.dahuaStreamSubscriptions.set(hostKey, { stop: () => {} });
        this.dahuaService.attachEventManagerStream(ip, port, user, pass, (eventObj) => {
          this.hostStreamActive.add(hostKey);
          this.handleDahuaStreamEvent(device, ip, port, eventObj);
        }).then(sub => {
          if (sub) this.dahuaStreamSubscriptions.set(hostKey, sub);
        }).catch(err => {
          this.dahuaStreamSubscriptions.delete(hostKey);
          this.logger.debug(`[EventSystem] attachEventManagerStream no pudo iniciar en ${device.nombre_identificador}: ${err.message}`);
        });
      }
    }

    // Si es Hikvision, conectar stream de eventos en tiempo real (ISAPI AlertStream multipart/mixed <50ms, deduplicado por ip:port)
    if (marca.includes('hikvision') || marca.includes('hik')) {
      if (!this.hikAlertStreamSubscriptions.has(hostKey)) {
        this.hikAlertStreamSubscriptions.set(hostKey, { stop: () => {} });
        this.attachAlertStreamHikvision(device, ip, port, user, pass).then(sub => {
          if (sub) this.hikAlertStreamSubscriptions.set(hostKey, sub);
        }).catch(err => {
          this.hikAlertStreamSubscriptions.delete(hostKey);
          this.logger.debug(`[EventSystem] attachAlertStreamHikvision no pudo iniciar en ${device.nombre_identificador}: ${err.message}`);
        });
      }
    }
  }

  private handleDahuaStreamEvent(device: DeviceInfo, ip: string, port: number, eventObj: any) {
    const eventCode = String(eventObj.Code || eventObj.code || '').toLowerCase();
    const action = String(eventObj.action || eventObj.Action || '').toLowerCase();
    const isCallEvent = (
      eventCode.includes('videotalk') ||
      eventCode.includes('call') ||
      eventCode.includes('invite') ||
      eventCode.includes('ring') ||
      eventCode.includes('doorbell') ||
      eventCode.includes('callnoanswered')
    );

    if (isCallEvent && (action === 'start' || action === 'pulse' || !action)) {
      if (this.isCallInCooldown(device.id)) {
        return;
      }
      const ringKey = `call_ring_dh_${device.id}_${Math.floor(Date.now() / 20000)}`;
      if (!this.seenEventIds.has(ringKey)) {
        this.seenEventIds.add(ringKey);
        this.logger.log(`📞 [EventSystem] ¡TIMBRE ENTRANTE DAHUA STREAM! → ${device.nombre_identificador} (${eventObj.Code})`);
        const callEvent: EventoAcceso = {
          dispositivo_id: device.id,
          tipo_evento: 'llamada',
          nombre_dispositivo: device.nombre_identificador,
          nombre_persona: 'Llamada Dahua Citófono',
          documento_persona: 'LLAMADA',
          metodo_acceso: 'intercom',
          timestamp: new Date().toISOString(),
          detalles_raw: { source: 'dahua_stream', event: eventObj, ip, port },
        };
        this.saveAndEmit(callEvent);
      }
    } else if (eventCode.includes('accesscontrol')) {
      this.procesarWebhookDahua(eventObj, device.id);
    }
  }

  /**
   * Conecta persistentemente al AlertStream de Hikvision (/ISAPI/Event/notification/alertStream).
   * Recibe llamadas, pulsaciones de botón de timbre y eventos de acceso en < 50ms (idéntico a Hik-Connect).
   */
  private async attachAlertStreamHikvision(
    device: DeviceInfo,
    ip: string,
    port: number,
    user: string,
    pass: string,
  ): Promise<{ stop: () => void }> {
    let active = true;
    let req: any = null;
    let reconnectTimer: NodeJS.Timeout | null = null;
    let consecutiveFailures = 0;
    const path = '/ISAPI/Event/notification/alertStream';
    const hostKey = `${ip}:${port}`;

    const clearReconnectTimer = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = (baseDelayMs: number, reason?: string) => {
      if (!active || reconnectTimer) return;
      consecutiveFailures++;
      const multiplier = Math.pow(1.7, Math.min(consecutiveFailures - 1, 5));
      const jitterMs = Math.floor(Math.random() * 2500);
      const delayMs = Math.min(300000, Math.round(baseDelayMs * multiplier) + jitterMs);

      if (consecutiveFailures <= 2 || consecutiveFailures % 20 === 0) {
        this.logger.debug(
          `[HIK ALERT STREAM] ${reason || 'Reintento'} en ${device.nombre_identificador} (${hostKey}). Reconectando en ${Math.round(delayMs / 1000)}s (intento #${consecutiveFailures})...`,
        );
      }

      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectStream();
      }, delayMs);
    };

    const connectStream = () => {
      if (!active) return;
      clearReconnectTimer();

      if (req) {
        try { req.__superseded = true; req.destroy(); } catch {}
        req = null;
      }

      const doReq = (authHVal?: string) => {
        if (!active) return;
        const headers: any = { 'Accept': 'multipart/mixed, application/xml, application/json' };
        if (authHVal) headers['Authorization'] = authHVal;

        const currentReq: any = http.request({ host: ip, port, path, method: 'GET', headers, timeout: 25000 }, (res: any) => {
          if (!active || currentReq.__superseded) {
            try { res.resume(); currentReq.destroy(); } catch {}
            return;
          }

          if (res.statusCode === 401 && !authHVal) {
            currentReq.__superseded = true;
            try { res.resume(); } catch {}
            const authH = res.headers['www-authenticate'] || '';
            const realm = (authH.match(/realm="([^"]+)"/) || [])[1];
            const nonce = (authH.match(/nonce="([^"]+)"/) || [])[1];
            const qop = (authH.match(/qop="([^"]+)"/) || [])[1];
            if (!realm || !nonce) {
              this.hostStreamActive.delete(hostKey);
              try { currentReq.destroy(); } catch {}
              scheduleReconnect(30000, 'Challenge Digest inválido (401)');
              return;
            }
            const ha1 = createHash('md5').update(`${user}:${realm}:${pass}`).digest('hex');
            const ha2 = createHash('md5').update(`GET:${path}`).digest('hex');
            let authHeader = '';
            if (qop && qop.includes('auth')) {
              const nc = '00000001';
              const cnonce = 'abcdef12';
              const resp = createHash('md5').update(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`).digest('hex');
              authHeader = `Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="${path}", qop=auth, nc=${nc}, cnonce="${cnonce}", response="${resp}"`;
            } else {
              const resp = createHash('md5').update(`${ha1}:${nonce}:${ha2}`).digest('hex');
              authHeader = `Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="${path}", response="${resp}"`;
            }
            try { currentReq.destroy(); } catch {}
            return doReq(authHeader);
          }

          if (res.statusCode !== 200) {
            currentReq.__superseded = true;
            this.hostStreamActive.delete(hostKey);
            try { res.resume(); currentReq.destroy(); } catch {}
            const baseWait = res.statusCode === 500 || res.statusCode === 404 || res.statusCode === 403 ? 45000 : 25000;
            scheduleReconnect(baseWait, `Status ${res.statusCode}`);
            return;
          }

          currentReq.setTimeout(0);
          consecutiveFailures = 0;
          this.hostStreamActive.add(hostKey);
          this.hostBackoffUntil.delete(hostKey);
          this.logger.log(`📡 [HIK ALERT STREAM] Conectado exitosamente en tiempo real (<50ms) a ${device.nombre_identificador} (${hostKey})`);

          let buffer = '';
          res.on('data', (chunk: Buffer) => {
            if (!active || currentReq.__superseded) return;
            buffer += chunk.toString('utf8');
            const jsonMatches = buffer.match(/\{[\s\S]*?\}(?=\r?\n--|\r?\nContent-|$)/g);
            if (jsonMatches) {
              for (const m of jsonMatches) {
                try {
                  const eventObj = JSON.parse(m.trim());
                  this.handleHikStreamEvent(device, ip, port, eventObj);
                  buffer = buffer.replace(m, '');
                } catch {}
              }
            }
            if (buffer.length > 50000) {
              buffer = buffer.slice(-10000);
            }
          });

          res.on('end', () => {
            if (currentReq.__superseded) return;
            this.hostStreamActive.delete(hostKey);
            scheduleReconnect(8000, 'Stream finalizado');
          });

          res.on('error', (err: any) => {
            if (currentReq.__superseded) return;
            this.hostStreamActive.delete(hostKey);
            scheduleReconnect(12000, `Error de lectura: ${err.message}`);
          });
        });

        req = currentReq;

        currentReq.on('timeout', () => {
          if (currentReq.__superseded) return;
          currentReq.__superseded = true;
          this.hostStreamActive.delete(hostKey);
          this.hostBackoffUntil.set(hostKey, Date.now() + 30000);
          try { currentReq.destroy(); } catch {}
          scheduleReconnect(30000, 'Timeout de conexión inicial');
        });

        currentReq.on('error', (err: any) => {
          if (currentReq.__superseded) return;
          currentReq.__superseded = true;
          this.hostStreamActive.delete(hostKey);
          this.hostBackoffUntil.set(hostKey, Date.now() + 30000);
          scheduleReconnect(30000, `Conexión rechazada: ${err.message}`);
        });

        currentReq.end();
      };

      doReq();
    };

    connectStream();

    return {
      stop: () => {
        active = false;
        clearReconnectTimer();
        if (req) {
          try { req.__superseded = true; req.destroy(); } catch {}
          req = null;
        }
      }
    };
  }

  private handleHikStreamEvent(device: DeviceInfo, ip: string, port: number, eventObj: any) {
    const info = eventObj?.AccessControllerEvent || eventObj?.EventNotificationAlert || eventObj;
    const major = Number(info?.majorEventType ?? info?.major ?? 0);
    const sub = Number(info?.subEventType ?? info?.minor ?? info?.sub ?? 0);
    const eventType = String(info?.eventType || '').toLowerCase();
    if (['videoloss', 'vmd', 'heartbeat', 'shelteralarm', 'fielddetection', 'linedetection', 'scenechangedetection'].includes(eventType)) {
      return;
    }
    const eventState = String(info?.status || '').toLowerCase();
    const desc = String(info?.eventDescription || eventObj?.eventDescription || '').toLowerCase();
    const intercomStatus = String(info?.IntercomEvent?.callStatus || '').toLowerCase();
    const isCallCenter = desc.includes('management center') || desc.includes('call center') || desc.includes('centro') || desc.includes('intercom');

    const voiceTalkCmd = String(info?.VoiceTalkEvent?.cmdType || eventObj?.VoiceTalkEvent?.cmdType || '').toLowerCase();
    const isVoiceTalk = eventType.includes('voicetalk') || !!info?.VoiceTalkEvent || !!eventObj?.VoiceTalkEvent || desc.includes('voice talk');

    // ── Si es control de acceso puro (major 5), procesar acceso y salir de inmediato (a menos que sea timbre minor 51 o voice talk) ──
    if (major === 5 && sub === 51) {
      // Botón de llamada físico/táctil en terminales de acceso facial (ej: DS-K1T344): continúa hacia isRing
    } else if (major === 5 && !isVoiceTalk) {
      this.procesarWebhookHikvision(eventObj, device.id).catch(() => {});
      return;
    }

    // Eventos de llamada de citófono en Hikvision:
    // Captura timbre VideoIntercom (major 3, minor 43/1/88), botón llamada (major 5, minor 51), VoiceTalk (DS-K1T344) y estados calling/ring
    // NOTA: minor 112 (0x70) es MINOR_CALL_MANAGEMENT_CENTER (Llamar a la central en pantalla táctil DS-KD9203 / frentes de calle).
    const isCallCenterIntercom = (major === 3 && sub === 112);
    if (isCallCenterIntercom) {
      this.lastCentralCallTimestamp.set(device.id, Date.now());
    }
    const isRemoteOperation = major === 3 && !isCallCenterIntercom && (sub === 113 || sub === 114 || !!info?.remoteHostAddr);
    const isRing =
      !isRemoteOperation &&
      (isCallCenterIntercom ||
      (isVoiceTalk && (voiceTalkCmd === 'request' || voiceTalkCmd === 'call' || voiceTalkCmd === 'ring' || !voiceTalkCmd)) ||
      (major === 5 && sub === 51) ||
      (major === 3 && (sub === 43 || sub === 1 || sub === 88)) ||
      isCallCenter ||
      intercomStatus === 'calling' ||
      intercomStatus === 'ring' ||
      eventType === 'ring' ||
      eventType === 'calling' ||
      eventState === 'ring' ||
      eventType === 'call' ||
      eventType === 'videotalk' ||
      (eventType === 'intercom' && (eventState === 'active' || intercomStatus === 'calling')));
    const isAnswer = (major === 3 && sub === 44) || eventState === 'oncall' || intercomStatus === 'oncall' || (isVoiceTalk && (voiceTalkCmd === 'answer' || voiceTalkCmd === 'accept'));
    const isHangup = (major === 3 && (sub === 45 || sub === 113 || sub === 114)) || eventState === 'idle' || intercomStatus === 'idle' || eventType.includes('hangup') || eventType.includes('callend') || (isVoiceTalk && (voiceTalkCmd === 'hangup' || voiceTalkCmd === 'cancel' || voiceTalkCmd === 'reject'));

    if (isRing) {
      if (this.isCallInCooldown(device.id)) return;
      const ringKey = `call_ring_hik_${device.id}_${Math.floor(Date.now() / 20000)}`;
      if (!this.seenEventIds.has(ringKey)) {
        this.seenEventIds.add(ringKey);
        this.setCallCooldown(device.id, 25000);

        const esLlamadaApto = this.isCallToApartmentOrScreen(device, info);
        const apto = this.extractApartmentNumber(info);
        const tipoEv = esLlamadaApto ? 'llamada_apartamento' : 'llamada';
        const aptoStr = apto ? `Apto ${apto}` : 'Apto';
        const isCallToCentral = isCallCenterIntercom || isCallCenter || (!esLlamadaApto && (sub === 112 || major === 3));
        const nombrePer = esLlamadaApto ? (apto ? `Llamando al Apto ${apto}` : 'Llamando al Apto') : (isCallToCentral ? 'Llamada al Centro de Gestión' : 'Llamada de Citófono');
        const docPer = esLlamadaApto ? (apto ? `APTO_${apto}` : 'PANTALLA_APTO') : (isCallToCentral ? 'LLAMADA_CENTRAL' : 'LLAMADA');

        this.logger.log(esLlamadaApto
          ? `📱 [HIK STREAM] Llamada hacia pantalla de residente (${aptoStr}) en ${device.nombre_identificador}`
          : `📞 [HIK STREAM] ¡TIMBRE ENTRANTE EN TIEMPO REAL (<50ms)! → ${device.nombre_identificador}`
        );

        const callEvent: EventoAcceso = {
          dispositivo_id: device.id,
          tipo_evento: tipoEv,
          nombre_dispositivo: device.nombre_identificador,
          nombre_persona: nombrePer,
          documento_persona: docPer,
          metodo_acceso: 'intercom',
          timestamp: new Date().toISOString(),
          detalles_raw: { source: 'ISAPI/alertStream', es_llamada_apartamento: esLlamadaApto, apto, ...info, ip, port }
        };
        this.saveAndEmit(callEvent);
      }
    } else if (isAnswer) {
      this.logger.log(`📞 [HIK STREAM] Llamada atendida en tiempo real → ${device.nombre_identificador}`);
      this.saveAndEmit({
        dispositivo_id: device.id,
        tipo_evento: 'llamada_contestada',
        nombre_dispositivo: device.nombre_identificador,
        nombre_persona: 'Llamada Atendida',
        documento_persona: 'LLAMADA_CONTESTADA',
        metodo_acceso: 'intercom',
        timestamp: new Date().toISOString(),
        detalles_raw: { source: 'ISAPI/alertStream', ...info, ip, port }
      });
    } else if (isHangup) {
      if (!this.isCallInCooldown(device.id)) {
        this.logger.log(`📞 [HIK STREAM] Llamada finalizada en hardware → ${device.nombre_identificador}`);
        this.saveAndEmit({
          dispositivo_id: device.id,
          tipo_evento: 'llamada_finalizada',
          nombre_dispositivo: device.nombre_identificador,
          nombre_persona: 'Llamada Finalizada',
          documento_persona: 'LLAMADA_FINALIZADA',
          metodo_acceso: 'intercom',
          timestamp: new Date().toISOString(),
          detalles_raw: { source: 'ISAPI/alertStream', ...info, ip, port }
        });
      }
    } else if (!isRemoteOperation && major === 5) {
      // Procesa eventos reales de control de acceso (major 5) inmediatamente
      this.procesarWebhookHikvision(eventObj, device.id).catch(() => {});
    }
  }

  private async fallbackPoll(device: DeviceInfo, ip: string, port: number, user: string, pass: string, marca: string) {
    const hostKey = `${ip}:${port}`;
    const now = Date.now();
    if (this.hostPollInFlight.has(hostKey)) return;
    const backoffUntil = this.hostBackoffUntil.get(hostKey) || 0;
    if (now < backoffUntil) return;

    const minInterval = this.hostStreamActive.has(hostKey) ? 15000 : 3500;
    const lastPoll = this.hostLastPollAt.get(hostKey) || 0;
    if (now - lastPoll < minInterval) return;

    this.hostPollInFlight.add(hostKey);
    this.hostLastPollAt.set(hostKey, now);
    try {
      await this.executeFallbackPollInternal(device, ip, port, user, pass, marca);
    } finally {
      this.hostPollInFlight.delete(hostKey);
    }
  }

  private async executeFallbackPollInternal(device: DeviceInfo, ip: string, port: number, user: string, pass: string, marca: string) {
    // ── Separar path según marca — NO mezclar Hikvision ISAPI con Dahua CGI ──
    if (marca.includes('dahua') || marca.includes('dh')) {
      return this.fallbackPollDahua(device, ip, port, user, pass);
    }
    // ── Hikvision ISAPI ───────────────────────────────────────────────────────
    const base = `http://${ip}:${port}`;

    // 1. Detección en tiempo real de timbrado activo vía VideoIntercom/callStatus (PRIORITARIO E INDEPENDIENTE)
    try {
      const csResp = await this.executeDigestRequest(
        'GET',
        `${base}/ISAPI/VideoIntercom/callStatus?format=json`,
        user,
        pass,
        null,
        'application/json',
        2500,
        'json'
      );
      let cs = csResp?.data;
      if (typeof cs === 'string') {
        try { cs = JSON.parse(cs); } catch {}
      }
      const rawStatus = String(cs?.CallStatus?.status || cs?.status || 'idle');
      const callState = rawStatus.toLowerCase();
      const prevCallState = (this.lastCallStatus.get(device.id) || 'idle').toLowerCase();
      this.lastCallStatus.set(device.id, callState);

      const isRingState = callState === 'ring' || callState === 'calling' || callState === 'ringing' || callState === 'ringback';
      const prevWasRing = prevCallState === 'ring' || prevCallState === 'calling' || prevCallState === 'ringing' || prevCallState === 'ringback';

      if (isRingState) {
        if (!this.isCallInCooldown(device.id)) {
          const ringKey = `call_ring_${device.id}_${Math.floor(Date.now() / 20000)}`;
          if (!this.seenEventIds.has(ringKey)) {
            this.seenEventIds.add(ringKey);
            this.setCallCooldown(device.id, 25000);

            let calleeData: any = null;
            try {
              const cResp = await this.executeDigestRequest(
                'GET',
                `${base}/ISAPI/VideoIntercom/calleeInfo?format=json`,
                user,
                pass,
                null,
                'application/json',
                1500,
                'json'
              ).catch(() => null);
              calleeData = cResp?.data?.CalleeInfo || cResp?.data;
            } catch {}

            let esLlamadaApto = this.isCallToApartmentOrScreen(device, calleeData || cs);
            const apto = this.extractApartmentNumber(calleeData || cs);

            // Verificación para dispositivos con pantallas (AMIRA PRINCIPAL):
            // Si el dispositivo tiene pantallas conectadas, verificar si el timbrado es hacia la Central
            const tienePantallas = !!(
              device.configuracion_tecnica?.tiene_pantallas ||
              device.configuracion_tecnica?.pantallas_conectadas ||
              device.configuracion_tecnica?.modo_citofonia === 'pantallas' ||
              String(device.nombre_identificador || '').toUpperCase().includes('AMIRA PRINCIPAL')
            );
            if (tienePantallas) {
              const isCentral = await this.isCentralCallActive(device);
              if (isCentral) {
                esLlamadaApto = false;
              } else {
                esLlamadaApto = true;
              }
            }

            const tipoEv = esLlamadaApto ? 'llamada_apartamento' : 'llamada';
            const aptoStr = apto ? `Apto ${apto}` : 'Apto';
            const nombrePer = esLlamadaApto ? (apto ? `Llamando al Apto ${apto}` : 'Llamando al Apto') : 'Llamada al Centro de Gestión';
            const docPer = esLlamadaApto ? (apto ? `APTO_${apto}` : 'PANTALLA_APTO') : 'LLAMADA_CENTRAL';

            this.logger.log(esLlamadaApto
              ? `📱 [EventSystem] Llamada hacia pantalla de residente (${aptoStr}) en ${device.nombre_identificador}`
              : `📞 [EventSystem] ¡TIMBRE ENTRANTE EN TIEMPO REAL! → ${device.nombre_identificador} (${callState})`
            );

            const callEvent: EventoAcceso = {
              dispositivo_id: device.id,
              tipo_evento: tipoEv,
              nombre_dispositivo: device.nombre_identificador,
              nombre_persona: nombrePer,
              documento_persona: docPer,
              metodo_acceso: 'intercom',
              timestamp: new Date().toISOString(),
              detalles_raw: { source: 'VideoIntercom/callStatus', status: callState, es_llamada_apartamento: esLlamadaApto, apto, ip, port }
            };
            this.saveAndEmit(callEvent);
          }
        }
      } else if (callState === 'oncall' && prevWasRing) {
        this.logger.log(`📞 [EventSystem] Llamada atendida → ${device.nombre_identificador}`);
        this.saveAndEmit({
          dispositivo_id: device.id,
          tipo_evento: 'llamada_contestada',
          nombre_dispositivo: device.nombre_identificador,
          nombre_persona: 'Llamada Atendida',
          documento_persona: 'LLAMADA_CONTESTADA',
          metodo_acceso: 'intercom',
          timestamp: new Date().toISOString(),
          detalles_raw: { source: 'VideoIntercom/callStatus', status: callState, ip, port }
        });
      } else if (callState === 'idle' && (prevWasRing || prevCallState === 'oncall')) {
        if (!this.isCallInCooldown(device.id)) {
          this.logger.log(`📞 [EventSystem] Llamada finalizada/colgada en hardware → ${device.nombre_identificador}`);
          this.saveAndEmit({
            dispositivo_id: device.id,
            tipo_evento: 'llamada_finalizada',
            nombre_dispositivo: device.nombre_identificador,
            nombre_persona: 'Llamada Finalizada',
            documento_persona: 'LLAMADA_FINALIZADA',
            metodo_acceso: 'intercom',
            timestamp: new Date().toISOString(),
            detalles_raw: { source: 'VideoIntercom/callStatus', status: callState, ip, port }
          });
        } else {
          this.logger.log(`📞 [EventSystem] Dispositivo en idle durante cooldown activo (llamada en curso en plataforma) → ${device.nombre_identificador}`);
        }
      }
    } catch {}

    // 2. Consulta de eventos de acceso (AcsEvent)
    try {
      if (!this.latestDbTimestamp.has(device.id)) {
        const { data } = await this.supabase
          .getClient()
          .from('dispositivos_eventos_historico')
          .select('timestamp')
          .eq('dispositivo_id', device.id)
          .order('timestamp', { ascending: false })
          .limit(1);
        
        const lastTimestamp = data?.[0]?.timestamp || new Date(0).toISOString();
        this.latestDbTimestamp.set(device.id, lastTimestamp);
      }

      const resp = await this.executeDigestRequest(
        'POST',
        `${base}/ISAPI/AccessControl/AcsEvent?format=json`,
        user,
        pass,
        { 
          AcsEventCond: { 
            searchID: `fb_${device.id}_${Date.now()}`, 
            searchResultPosition: 0, 
            maxResults: 30, 
            major: 0, 
            minor: 0,
            timeReverseOrder: true
          } 
        },
        'application/json',
        5000,
        'json'
      );

      let responseData = resp.data;
      if (typeof responseData === 'string') {
        try {
          responseData = JSON.parse(responseData);
        } catch (e) {
          this.logger.warn(`⚠️ [EventSystem] Error al parsear JSON de eventos fallback: ${e.message}`);
        }
      }

      const rawInfos = responseData?.AcsEvent?.InfoList || [];
      // Revertir lista para procesar en orden cronológico ascendente (el más antiguo primero hacia el más reciente)
      const infos = [...rawInfos].reverse();
      const lastDbTimeStr = this.latestDbTimestamp.get(device.id) || new Date(0).toISOString();
      const lastDbTime = new Date(lastDbTimeStr).getTime();

      for (const info of infos) {
        let eventTimeStr = info.time || new Date().toISOString();
        try {
          const dt = new Date(eventTimeStr);
          if (isNaN(dt.getTime()) || dt.getFullYear() < 2025) {
            const now = new Date();
            now.setSeconds(now.getSeconds() - (infos.length - infos.indexOf(info)));
            eventTimeStr = now.toISOString();
          }
        } catch {
          eventTimeStr = new Date().toISOString();
        }

        const eventTime = new Date(eventTimeStr).getTime();
        if (eventTime <= lastDbTime) continue;

        const eventId = this.getEventId(device.id, info);
        if (this.seenEventIds.has(eventId)) continue;
        this.markAsSeen(eventId);

        if (eventTime > new Date(this.latestDbTimestamp.get(device.id) || 0).getTime()) {
          this.latestDbTimestamp.set(device.id, eventTimeStr);
        }

        const evento = this.buildEventoAcceso(device, info, eventTimeStr);
        if (evento.tipo_evento === 'evento') continue;

        if (evento.tipo_evento === 'llamada') {
          if (this.isCallInCooldown(device.id)) continue;
          this.setCallCooldown(device.id, 25000);
          this.logger.log(`📞 [EventSystem Fallback] ¡TIMBRE / LLAMADA ENTRANTE CAPTURADA! → ${device.nombre_identificador} (${evento.nombre_persona})`);
          this.saveAndEmit(evento);
        } else if (evento.tipo_evento === 'llamada_apartamento') {
          this.logger.log(`📱 [EventSystem Fallback] ¡LLAMADA A APARTAMENTO CAPTURADA! → ${device.nombre_identificador} (${evento.nombre_persona})`);
          this.saveAndEmit(evento);
        } else if (evento.tipo_evento === 'llamada_finalizada') {
          if (this.isCallInCooldown(device.id)) {
            this.logger.log(`📞 [EventSystem Fallback] Fin de llamada ignorado por cooldown activo (llamada en curso) → ${device.nombre_identificador}`);
            continue;
          }
          this.saveAndEmit(evento);
        } else {
          this.saveAndEmit(evento);
        }
      }
    } catch (err: any) {
      if (/ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|ENETUNREACH|timeout/i.test(err?.message || '')) {
        this.hostBackoffUntil.set(`${ip}:${port}`, Date.now() + 30000);
      }
    }
  }

  // ─── Fallback Polling exclusivo para Dahua — usa CGI, NO ISAPI ─────────────

  private async fallbackPollDahua(device: DeviceInfo, ip: string, port: number, user: string, pass: string) {
    try {
      // 1. Chequeo de timbre/llamada solo si el dispositivo es un videoportero/intercom (no facial puro)
      const modelo = String(device.configuracion_tecnica?.modelo || '').toLowerCase();
      const esIntercom = modelo.includes('vto') || modelo.includes('intercom') || modelo.includes('citofono') || modelo.includes('timbre');
      if (esIntercom) {
        try {
          const statusResp = await this.dahuaService.cgi(
            ip, port, user, pass, 'GET',
            '/cgi-bin/eventManager.cgi?action=getEventStatus&code=VideoTalk',
            null, 'text', 'application/x-www-form-urlencoded', 2000
          );
          const rawStatus = String(statusResp?.data || '');
          if (rawStatus.toLowerCase().includes('true') || rawStatus.toLowerCase().includes('start')) {
            if (!this.isCallInCooldown(device.id)) {
              const ringKey = `call_ring_dh_${device.id}_${Math.floor(Date.now() / 20000)}`;
              if (!this.seenEventIds.has(ringKey)) {
                this.seenEventIds.add(ringKey);
                this.logger.log(`📞 [EventSystem] ¡TIMBRE ENTRANTE DAHUA (POLL)! → ${device.nombre_identificador}`);
                const callEvent: EventoAcceso = {
                  dispositivo_id: device.id,
                  tipo_evento: 'llamada',
                  nombre_dispositivo: device.nombre_identificador,
                  nombre_persona: 'Llamada de Citófono Dahua',
                  documento_persona: 'LLAMADA',
                  metodo_acceso: 'intercom',
                  timestamp: new Date().toISOString(),
                  detalles_raw: { source: 'dahua_event_status', status: rawStatus, ip, port }
                };
                this.saveAndEmit(callEvent);
              }
            }
          }
        } catch {}
      }

      if (!this.latestDbTimestamp.has(device.id)) {
        const { data } = await this.supabase
          .getClient()
          .from('dispositivos_eventos_historico')
          .select('timestamp')
          .eq('dispositivo_id', device.id)
          .order('timestamp', { ascending: false })
          .limit(1);
        const lastTimestamp = data?.[0]?.timestamp || new Date(Date.now() - 30 * 60000).toISOString();
        this.latestDbTimestamp.set(device.id, lastTimestamp);
      }

      const desde = new Date(this.latestDbTimestamp.get(device.id) || new Date(Date.now() - 30 * 60000).toISOString());
      // Consultar hasta 100 eventos para abarcar todas las marcaciones recientes del terminal
      const eventos = await this.dahuaService.obtenerEventos(ip, port, user, pass, desde, 200);
      eventos.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

      const lastDbTime = desde.getTime();

      for (const ev of eventos) {
        const eventTime = new Date(ev.timestamp).getTime();
        if (eventTime <= lastDbTime) continue;

        const eventId = `dahua_poll_${device.id}_${ev.timestamp}_${ev.userId || ev.codigoTarjeta || Math.random()}`;
        if (this.seenEventIds.has(eventId)) continue;
        this.markAsSeen(eventId);

        if (eventTime > new Date(this.latestDbTimestamp.get(device.id) || 0).getTime()) {
          this.latestDbTimestamp.set(device.id, ev.timestamp);
        }

        // Buscar persona en BD
        let personaId: string | undefined;
        let nombrePersona = ev.nombre;
        if (ev.userId) {
          try {
            const { data: p } = await this.supabase.getClient()
              .from('personas_gestion_acceso')
              .select('id, nombre_completo')
              .eq('documento_identidad', ev.userId)
              .maybeSingle();
            if (p) { personaId = p.id; nombrePersona = p.nombre_completo || nombrePersona; }
          } catch { /* no bloquear */ }
        }

        const evento: EventoAcceso = {
          dispositivo_id: device.id,
          nombre_dispositivo: device.nombre_identificador,
          tipo_evento: ev.tipo,
          metodo_acceso: ev.metodoAcceso || 'facial',
          persona_id: personaId,
          nombre_persona: nombrePersona,
          documento_persona: ev.userId,
          codigo_tarjeta: ev.codigoTarjeta,
          foto_evidencia_url: ev.fotoUrl,
          timestamp: ev.timestamp,
          detalles_raw: { ...ev.raw, _marca: 'dahua', _fuente: 'fallback_poll' },
        };

        this.saveAndEmit(evento);
        this.logger.log(`🚪 [Dahua Poll] ${evento.tipo_evento} — ${evento.nombre_persona || 'Desconocido'} (${evento.documento_persona || 'sin-doc'}) @ ${device.nombre_identificador}`);
      }
    } catch (err: any) {
      if (/ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|ENETUNREACH|timeout/i.test(err?.message || '')) {
        this.hostBackoffUntil.set(`${ip}:${port}`, Date.now() + 30000);
      }
      this.logger.debug(`[fallbackPollDahua] ${device.nombre_identificador}: ${err.message}`);
    }
  }

  private buildDigestHeader(method: string, url: string, user: string, pass: string, challenge: any) {
    const { realm, nonce, qop, opaque } = challenge;
    const nc = '00000001';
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

  public async executeDigestRequest(
    method: string,
    url: string,
    user: string,
    pass: string,
    body: any = null,
    contentType: string = 'application/xml',
    timeout: number = 5000,
    responseType: any = 'text'
  ): Promise<any> {
    try {
      return await axios.request({
        method,
        url,
        data: body,
        headers: { 'Content-Type': contentType },
        timeout,
        responseType
      });
    } catch (err) {
      if (err.response && err.response.status === 401) {
        const authHeader = err.response.headers['www-authenticate'];
        if (!authHeader) throw err;
        
        const realm = authHeader.match(/realm="([^"]+)"/)?.[1];
        const nonce = authHeader.match(/nonce="([^"]+)"/)?.[1];
        const qop = authHeader.match(/qop="([^"]+)"/)?.[1];
        const opaque = authHeader.match(/opaque="([^"]+)"/)?.[1];
        
        const challenge = { realm, nonce, qop, opaque };
        const header = this.buildDigestHeader(method, url, user, pass, challenge);
        
        return await axios.request({
          method,
          url,
          data: body,
          headers: {
            Authorization: header,
            'Content-Type': contentType,
            'Accept': contentType === 'application/json' ? 'application/json' : 'application/xml'
          },
          timeout,
          responseType
        });
      }
      throw err;
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  private extractApartmentNumber(info: any): string | null {
    if (!info) return null;
    const candidates = [
      info.roomNumber,
      info.roomNo,
      info.destRoomNo,
      info.dialNumber,
      info.CallRoomNo,
      info.unitNumber,
      info.unitNo,
      info.IntercomEvent?.roomNo,
      info.IntercomEvent?.destRoomNo,
      info.IntercomEvent?.dialNumber,
      info.callerInfo?.roomNo,
      info.calleeInfo?.roomNo,
    ];
    for (const c of candidates) {
      if (c !== undefined && c !== null && String(c).trim() !== '' && String(c).trim() !== '0') {
        return String(c).trim();
      }
    }
    const floor = info.floorNo || info.calleeInfo?.floorNo;
    const unit = info.unitNo || info.calleeInfo?.unitNo;
    if (floor && unit && Number(floor) > 0 && Number(unit) > 0) {
      return `${floor}${String(unit).padStart(2, '0')}`;
    }
    const desc = String(info.eventDescription || info.description || '');
    const m = desc.match(/(?:room|apto|apartamento|habitación|unidad)\s*[:#]?\s*(\d+[a-zA-Z]?)/i);
    if (m) return m[1];

    return null;
  }

  private isCallToApartmentOrScreen(device: DeviceInfo, info: any): boolean {
    const tienePantallas = !!(
      device.configuracion_tecnica?.tiene_pantallas ||
      device.configuracion_tecnica?.pantallas_conectadas ||
      device.configuracion_tecnica?.modo_citofonia === 'pantallas' ||
      String(device.nombre_identificador || '').toUpperCase().includes('AMIRA PRINCIPAL')
    );

    const subEv = Number(info?.subEventType ?? info?.minor ?? info?.sub ?? 0);
    const desc = String(info?.eventDescription || '').toLowerCase();
    const isExplicitCallCenter = subEv === 112 || desc.includes('management center') || desc.includes('call center') || desc.includes('centro de gestión') || desc.includes('central') || info?.callTarget === 'center' || info?.callMethod === 'manageCenter';

    // Si es explícitamente una llamada a la central / centro de gestión, NUNCA es llamada a apartamento
    if (isExplicitCallCenter) {
      return false;
    }

    const apto = this.extractApartmentNumber(info);
    if (apto) {
      return true;
    }

    // Evento de hardware directo hacia habitación/pantalla (minor 43)
    if (subEv === 43) {
      return true;
    }

    // Para dispositivos con pantallas (AMIRA PRINCIPAL): si no es llamada explícita a la central, es a pantalla
    if (tienePantallas && !isExplicitCallCenter) {
      return true;
    }

    // Para dispositivos sin pantallas (Solsticio, Vado, etc.): sin apartamento es llamada a la Central
    return false;
  }

  public async getDeviceById(idOrIp: string): Promise<DeviceInfo | null> {
    if (!idOrIp) return null;
    const cached = this.devicesMap.get(idOrIp);
    if (cached) return cached;

    const { data } = await this.supabase.getClient()
      .from('dispositivos_iot')
      .select('id, nombre_identificador, ip_direccion, credencial_usuario, credencial_password, configuracion_tecnica')
      .or(`id.eq.${idOrIp},ip_direccion.eq.${idOrIp}`)
      .maybeSingle();

    if (data) {
      const dev = data as DeviceInfo;
      this.devicesMap.set(dev.id, dev);
      if (dev.ip_direccion) {
        this.devicesMap.set(dev.ip_direccion, dev);
      }
      return dev;
    }
    return null;
  }

  private mapHikvisionEventType(major: number, minor: number, eventType?: string, rawInfo?: any): string {
    const et = String(eventType || '').toLowerCase();
    if (['videoloss', 'vmd', 'heartbeat', 'shelteralarm', 'fielddetection', 'linedetection', 'scenechangedetection'].includes(et)) {
      return 'evento';
    }
    const desc = String(rawInfo?.eventDescription || '').toLowerCase();
    const voiceTalkCmd = String(rawInfo?.VoiceTalkEvent?.cmdType || '').toLowerCase();
    const isVoiceTalk = et.includes('voicetalk') || !!rawInfo?.VoiceTalkEvent || desc.includes('voice talk');

    // ── Citófonos Hikvision modernos (DS-K1T344, Video/Voice Intercom) ──────
    if (isVoiceTalk) {
      if (voiceTalkCmd === 'hangup' || voiceTalkCmd === 'cancel' || voiceTalkCmd === 'reject') {
        return 'llamada_finalizada';
      }
      if (voiceTalkCmd === 'answer' || voiceTalkCmd === 'accept') {
        return 'llamada_contestada';
      }
      return 'llamada'; // 'request' o timbre inicial
    }

    // ── Control de Acceso (major 5) ──────────────────────────────────────────
    if (major === 5) {
      if (minor === 51) return 'llamada'; // 0x33 = MINOR_CALL_BUTTON_PRESSED (timbre/botón de llamada del citófono)
      if (minor === 75) return 'entrada';
      if (minor === 76) return 'salida';
      if (minor === 21) return 'apertura_boton'; // Botón físico de salida presionado
      if (minor === 22) return 'puerta_abierta'; // Evento de estado de puerta / botón liberado
      if (minor === 23) return 'puerta_cerrada';
      const hasPersonData = !!(
        rawInfo?.name ||
        rawInfo?.employeeName ||
        rawInfo?.userName ||
        rawInfo?.UserName ||
        rawInfo?.employeeNoString ||
        rawInfo?.employeeNo ||
        rawInfo?.userID ||
        rawInfo?.UserID ||
        rawInfo?.cardNo ||
        rawInfo?.CardNo ||
        rawInfo?.cardNumber ||
        rawInfo?.FPID ||
        rawInfo?.faceID
      );
      if (!hasPersonData) return 'evento';
      return 'acceso';
    }

    // ── Intercomunicador / Timbre / Llamada (major 3) ────────────────────────
    if (major === 3 && minor === 112) return 'llamada'; // 0x70 = MINOR_CALL_MANAGEMENT_CENTER (Llamar a la central en pantalla táctil DS-KD9203)
    if (major === 3 && minor === 44) return 'llamada_contestada';
    if (major === 3 && (minor === 45 || minor === 113 || minor === 114)) return 'llamada_finalizada';

    // Descartar explícitamente operaciones remotas de red (login/logout/armado ACS ajeno a citofonía)
    if (major === 3 && !!rawInfo?.remoteHostAddr && minor !== 112) {
      return 'evento';
    }

    if (
      (major === 3 && (minor === 43 || minor === 1 || minor === 88)) ||
      et === 'ring' ||
      et === 'calling' ||
      et === 'call' ||
      et === 'intercom' ||
      et.includes('videotalk') ||
      et.includes('voicetalk') ||
      et.includes('management center') ||
      et.includes('call center')
    ) {
      return 'llamada';
    }

    if (major === 6) return 'alarma';
    if (major === 1 || eventType === 'doorOpen') return 'puerta_abierta';
    if (major === 2 || eventType === 'doorClose') return 'puerta_cerrada';
    return 'evento';
  }

  private mapHikvisionMethod(kind: number): string {
    return { 1: 'tarjeta', 2: 'pin', 3: 'tarjeta_pin', 4: 'facial', 7: 'facial_tarjeta', 8: 'boton' }[kind] || 'desconocido';
  }

  private buildEventoAcceso(device: DeviceInfo, info: any, timestampStr: string): EventoAcceso {
    const major = Number(info?.majorEventType ?? info?.major ?? 0);
    const minor = Number(info?.subEventType ?? info?.minor ?? info?.sub ?? 0);
    if (major === 3 && minor === 112) {
      this.lastCentralCallTimestamp.set(device.id, Date.now());
    }
    const desc = String(info?.eventDescription || '').toLowerCase();
    const eventType = info?.eventType || (desc.includes('management center') || desc.includes('call center') ? 'call' : undefined);
    const tipoEvento = this.mapHikvisionEventType(major, minor, eventType, info);
    let metodoAcceso = this.mapHikvisionMethod(info?.cardReaderKind);
    let nombrePersona = this.firstText(info?.name, info?.employeeName, info?.userName, info?.UserName);
    let documentoPersona = this.firstText(info?.employeeNoString, info?.employeeNo, info?.userID, info?.UserID, info?.personId);

    const esLlamadaApto = this.isCallToApartmentOrScreen(device, info);
    const apto = this.extractApartmentNumber(info);

    if (tipoEvento === 'llamada') {
      if (esLlamadaApto) {
        const aptoStr = apto ? `Apto ${apto}` : 'Apto';
        nombrePersona = apto ? `Llamando al Apto ${apto}` : 'Llamando al Apto';
        documentoPersona = apto ? `APTO_${apto}` : 'PANTALLA_APTO';
        metodoAcceso = 'intercom';
        return {
          dispositivo_id: device.id,
          tipo_evento: 'llamada_apartamento',
          nombre_dispositivo: device.nombre_identificador,
          nombre_persona: nombrePersona,
          documento_persona: documentoPersona,
          metodo_acceso: metodoAcceso,
          timestamp: timestampStr,
          detalles_raw: { ...info, es_llamada_apartamento: true, apto }
        };
      }
      nombrePersona = minor === 112 ? 'Llamada al Centro de Gestión' : 'Llamada de Citófono';
      documentoPersona = minor === 112 ? 'LLAMADA_CENTRAL' : 'LLAMADA';
      metodoAcceso = 'intercom';
    } else if (tipoEvento === 'llamada_finalizada') {
      nombrePersona = 'Llamada Finalizada';
      documentoPersona = 'LLAMADA_FINALIZADA';
      metodoAcceso = 'intercom';
    } else if (tipoEvento === 'llamada_contestada') {
      nombrePersona = 'Llamada Atendida';
      documentoPersona = 'LLAMADA_CONTESTADA';
      metodoAcceso = 'intercom';
    } else if (tipoEvento === 'apertura_boton') {
      nombrePersona = 'Apertura por Botón';
      documentoPersona = 'BOTON';
      metodoAcceso = 'boton';
    } else if (tipoEvento === 'puerta_abierta') {
      nombrePersona = 'Puerta Abierta';
      documentoPersona = 'SENSOR';
      metodoAcceso = 'sensor';
    } else if (tipoEvento === 'puerta_cerrada') {
      nombrePersona = 'Puerta Cerrada';
      documentoPersona = 'SENSOR';
      metodoAcceso = 'sensor';
    }

    return {
      dispositivo_id: device.id,
      nombre_dispositivo: device.nombre_identificador,
      tipo_evento: tipoEvento,
      metodo_acceso: metodoAcceso,
      nombre_persona: nombrePersona,
      documento_persona: documentoPersona,
      codigo_tarjeta: this.firstText(info?.cardNo, info?.CardNo, info?.cardNumber),
      face_id_ref: this.firstText(info?.FPID, info?.faceID, info?.faceId),
      foto_evidencia_url: this.firstText(info?.pictureURL, info?.picUrl, info?.faceURL),
      timestamp: timestampStr,
      detalles_raw: info,
    };
  }

  // ─── Guardar en BD y Emitir por WebSocket (fire & forget) ─────────────────

  public emitRawEvent(evento: any) {
    if (this.emitFn) {
      try { this.emitFn(evento as EventoAcceso); } catch {}
    }
  }

  saveAndEmit(evento: EventoAcceso) {
    if (!evento || evento.tipo_evento === 'evento') {
      return;
    }
    if (evento.timestamp) {
      const currentLatest = this.latestDbTimestamp.get(evento.dispositivo_id);
      if (!currentLatest || new Date(evento.timestamp).getTime() > new Date(currentLatest).getTime()) {
        this.latestDbTimestamp.set(evento.dispositivo_id, evento.timestamp);
      }
    }

    if (evento.tipo_evento === 'puerta_abierta' || evento.tipo_evento === 'puerta_cerrada') {
      const estadoPuerta = evento.tipo_evento === 'puerta_abierta' ? 'abierta' : 'cerrada';
      this.updatePuertaEstado(evento.dispositivo_id, estadoPuerta).catch(err => {
        this.logger.warn(`⚠️ [EventSystem] Error actualizando puerta_estado: ${err.message}`);
      });
    }

    this.emitRawEvent(evento);

    const persistirEvento = async () => {
      let persona: any = null;
      if (evento.tipo_evento === 'llamada') {
        evento.nombre_persona = evento.nombre_persona || 'Llamada de Citófono';
        evento.documento_persona = evento.documento_persona || 'LLAMADA';
      } else if (evento.tipo_evento === 'llamada_finalizada') {
        evento.nombre_persona = 'Llamada Finalizada';
        evento.documento_persona = 'LLAMADA_FINALIZADA';
      } else if (evento.tipo_evento === 'llamada_contestada') {
        evento.nombre_persona = 'Llamada Atendida';
        evento.documento_persona = 'LLAMADA_CONTESTADA';
      } else {
        await this.enrichQrEvent(evento);
        persona = await this.resolvePersonaForEvento(evento);
      }
      
      const payloadBase = {
        dispositivo_id: evento.dispositivo_id,
        persona_id: persona?.id || evento.persona_id || null,
        tipo_evento: evento.tipo_evento,
        metodo_acceso: evento.metodo_acceso || null,
        foto_evidencia_url: evento.foto_evidencia_url || null,
        timestamp: evento.timestamp || new Date().toISOString(),
      };

      const payloadExtendido = {
        ...payloadBase,
        nombre_persona: evento.nombre_persona || persona?.nombre_completo || null,
        documento_persona: evento.documento_persona || persona?.documento_identidad || null,
        detalles_raw: evento.detalles_raw || {},
      };

      const { error } = await this.supabase
        .getSupabaseAdminClient()
        .from('dispositivos_eventos_historico')
        .insert(payloadExtendido);

      if (error) {
        const missingExtendedColumn = /nombre_persona|documento_persona|detalles_raw/i.test(error.message || '');
        if (missingExtendedColumn) {
          const { error: fallbackError } = await this.supabase
            .getSupabaseAdminClient()
            .from('dispositivos_eventos_historico')
            .insert(payloadBase);
          if (fallbackError) this.logger.warn(`⚠️ [EventSystem] INSERT fallback: ${fallbackError.message}`);
        } else {
          this.logger.warn(`⚠️ [EventSystem] INSERT: ${error.message}`);
        }
      }

      // Emitir por WebSocket - enriquecido
      if (this.emitFn) {
        try { this.emitFn(evento); } catch {}
      }
    };

    persistirEvento().catch((error) => {
      this.logger.warn(`⚠️ [EventSystem] No se pudo persistir evento: ${error.message}`);
    });

    this.checkQrAutoOpen(evento).catch((error) => {
      this.logger.error(`❌ [QR AUTO-OPEN ERROR]: ${error.message}`);
    });

    this.checkAsistenciaIot(evento).catch((error) => {
      this.logger.warn(`⚠️ [ASISTENCIA IOT EVENT ERROR]: ${error.message}`);
    });
  }

  private async checkAsistenciaIot(evento: EventoAcceso) {
    if (!evento.dispositivo_id) return;
    const docOrName = evento.documento_persona || evento.codigo_tarjeta;
    if (!docOrName && !evento.nombre_persona) return;

    try {
      if (this.asistenciaIotFn) {
        await this.asistenciaIotFn({
          dispositivo_id: evento.dispositivo_id,
          cedula: (docOrName && docOrName !== 'LLAMADA' && docOrName !== 'DESCONOCIDO') ? docOrName : undefined,
          nombre: evento.nombre_persona,
          foto_url: evento.foto_evidencia_url,
          timestamp: evento.timestamp,
          detalles_raw: {
            ...(evento.detalles_raw || {}),
            evento_raw: evento.tipo_evento,
            dispositivo: evento.nombre_dispositivo,
            metodo: evento.metodo_acceso,
          },
        });
      }
    } catch (e: any) {
      this.logger.warn(`⚠️ [checkAsistenciaIot Error]: ${e.message}`);
    }
  }

  private async enrichQrEvent(evento: EventoAcceso) {
    const rawScanned = this.firstText(evento.codigo_tarjeta, evento.documento_persona);
    if (!rawScanned) return;

    let scannedCode = rawScanned.trim();
    let token = scannedCode;

    // 1. Si es un JSON de visita_acceso
    if (scannedCode.startsWith('{')) {
      try {
        const parsed = JSON.parse(scannedCode);
        if (parsed.token) {
          token = parsed.token;
        }
        if (parsed.visitante) {
          evento.nombre_persona = parsed.visitante.trim();
        }
        if (parsed.doc) {
          evento.documento_persona = parsed.doc.trim();
        }
        return;
      } catch (e) {
        // Ignorar y seguir
      }
    }

    const admin = this.supabase.getSupabaseAdminClient();

    // 2. Si es un token de residente (8 dígitos numéricos)
    if (token.length === 8 && /^\d+$/.test(token)) {
      try {
        const { data: visitaReg } = await admin
          .from('visitas_registro')
          .select('*')
          .eq('token_qr', token)
          .maybeSingle();

        if (visitaReg) {
          if (visitaReg.visitante_id) {
            const { data: pers } = await admin
              .from('personas_gestion_acceso')
              .select('nombre_completo, documento_identidad')
              .eq('id', visitaReg.visitante_id)
              .maybeSingle();
            
            if (pers) {
              evento.nombre_persona = pers.nombre_completo;
              evento.documento_persona = pers.documento_identidad;
              return;
            }
          }
          evento.nombre_persona = visitaReg.nombre_visitante_temporal || 'Invitado Residente';
          evento.documento_persona = 'RESIDENTE_QR';
        }
      } catch (err) {
        this.logger.warn(`⚠️ [Enrich QR] Error al enriquecer QR de residente: ${err.message}`);
      }
    }

    // 3. Si es un token de administración (ej: 12 dígitos o 32 caracteres hexadecimal)
    if (token && token.length >= 10) {
      try {
        const { data: visitaAcc } = await admin
          .from('visitas_acceso')
          .select('nombre_visitante, documento_visitante')
          .eq('token_qr', token)
          .maybeSingle();

        if (visitaAcc) {
          evento.nombre_persona = visitaAcc.nombre_visitante.trim();
          evento.documento_persona = visitaAcc.documento_visitante.trim();
        }
      } catch (err) {
        this.logger.warn(`⚠️ [Enrich QR] Error al enriquecer QR de admin: ${err.message}`);
      }
    }
  }

  private async resolvePersonaForEvento(evento: EventoAcceso): Promise<any | null> {
    const documento = this.firstText(evento.documento_persona, evento.face_id_ref, evento.codigo_tarjeta);
    
    // EXCLUIR EVENTOS DE SISTEMA: No registrar "Apertura por Botón", "Puerta Cerrada", etc. en personas_gestion_acceso
    const docUpper = String(evento.documento_persona || documento || '').toUpperCase();
    const tipoEvento = String(evento.tipo_evento || '').toLowerCase();
    
    if (
      ['BOTON', 'SENSOR', 'LLAMADA', 'PORTERO', 'SYSTEM', 'SISTEMA'].includes(docUpper) ||
      ['apertura_boton', 'puerta_abierta', 'puerta_cerrada', 'llamada', 'alarma'].includes(tipoEvento)
    ) {
      return null;
    }

    const nombre = this.firstText(evento.nombre_persona);
    const codigoTarjeta = this.firstText(evento.codigo_tarjeta);
    const faceId = this.firstText(evento.face_id_ref);

    if (!documento && !nombre && !codigoTarjeta && !faceId) return null;

    const admin = this.supabase.getSupabaseAdminClient();
    const existing = await this.findPersonaByIdentifiers(documento, codigoTarjeta, faceId);
    const nombreFinal = nombre || existing?.nombre_completo || 'Persona sin nombre';
    const documentoFinal = existing?.documento_identidad
      || documento
      || this.buildAutoDocumento(evento.dispositivo_id, nombreFinal);

    const payload: any = {
      nombre_completo: nombreFinal,
      documento_identidad: documentoFinal,
      entidad_tipo: existing?.entidad_tipo || 'otro',
      lista_estado: existing?.lista_estado || 'blanca',
      activo: true,
    };

    if (codigoTarjeta) payload.codigo_tarjeta = codigoTarjeta;
    if (faceId) payload.face_id_ref = faceId;

    if (existing?.id) {
      // FIX: solo actualizar campos de identificacion biometrica, NUNCA sobreescribir el nombre real
      const updatePayload: any = { activo: true };
      if (codigoTarjeta && codigoTarjeta !== existing.codigo_tarjeta) {
        updatePayload.codigo_tarjeta = codigoTarjeta;
      }
      if (faceId && faceId !== existing.face_id_ref) {
        updatePayload.face_id_ref = faceId;
      }
      // Solo actualizar si hay cambios reales en campos biometricos
      if (Object.keys(updatePayload).length > 1) {
        const { data, error } = await admin
          .from('personas_gestion_acceso')
          .update(updatePayload)
          .eq('id', existing.id)
          .select()
          .single();
        if (error) {
          this.logger.warn(`⚠️ [EventSystem] Persona no actualizada: ${error.message}`);
          return existing;
        }
        return data;
      }
      return existing;
    }

    // Si no existe, solo auto-crear si tiene credenciales reales y NO es una apertura manual
    const esAperturaManual = nombre && (nombre.toLowerCase().startsWith('abierto por') || nombre.toLowerCase().includes('abierto por'));
    const tieneCredenciales = !!(documento || codigoTarjeta || faceId);

    if (esAperturaManual || !tieneCredenciales) {
      return null;
    }

    // SI ES UN QR O UN EVENTO DE VISITA, ¡NO AUTO-CREAR PERSONA EN EL MAESTRO DE ACCESOS!
    const esVisitanteQr = (codigoTarjeta && (codigoTarjeta.startsWith('{') || (codigoTarjeta.length === 8 && /^\d+$/.test(codigoTarjeta)) || (codigoTarjeta.length === 32 && /^[0-9a-fA-F]+$/.test(codigoTarjeta)))) 
      || (documento && (documento.startsWith('{') || (documento.length === 8 && /^\d+$/.test(documento)) || (documento.length === 32 && /^[0-9a-fA-F]+$/.test(documento))));
    
    if (esVisitanteQr) {
      return null;
    }

    const { data, error } = await admin
      .from('personas_gestion_acceso')
      .insert(payload)
      .select()
      .single();

    if (error) {
      this.logger.warn(`⚠️ [EventSystem] Persona no creada: ${error.message}`);
      return null;
    }

    await admin
      .from('acceso_permisos_dispositivos')
      .insert({ persona_id: data.id, dispositivo_id: evento.dispositivo_id, activo: true })
      .then(({ error: permisoError }) => {
        if (permisoError) this.logger.warn(`⚠️ [EventSystem] Permiso no creado: ${permisoError.message}`);
      });

    return data;
  }


  private async findPersonaByIdentifiers(documento?: string, codigoTarjeta?: string, faceId?: string): Promise<any | null> {
    const lookups = [
      documento ? `documento_identidad.eq.${documento}` : null,
      codigoTarjeta ? `codigo_tarjeta.eq.${codigoTarjeta}` : null,
      faceId ? `face_id_ref.eq.${faceId}` : null,
    ].filter(Boolean);

    if (lookups.length === 0) return null;

    const admin = this.supabase.getSupabaseAdminClient();
    const { data, error } = await admin
      .from('personas_gestion_acceso')
      .select('*')
      .or(lookups.join(','))
      .limit(1);

    if (!error && data && data.length > 0) return data[0];
    return null;
  }

  private firstText(...values: any[]): string | undefined {
    for (const value of values) {
      if (value === undefined || value === null) continue;
      const text = String(value).trim();
      if (text) return text;
    }
    return undefined;
  }

  private buildAutoDocumento(dispositivoId: string, nombre: string): string {
    const normalized = nombre
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toUpperCase()
      .slice(0, 32) || 'SIN-ID';
    return `AUTO-${dispositivoId.slice(0, 8)}-${normalized}`;
  }

  private isVpnIp(ip: string): boolean {
    return /^10\./.test(ip);
  }

  private sanitizeTimestamp(timeStr: string): string {
    if (!timeStr) return new Date().toISOString();
    try {
      const dt = new Date(timeStr);
      if (isNaN(dt.getTime()) || dt.getFullYear() < 2025) {
        return new Date().toISOString();
      }
      return timeStr;
    } catch {
      return new Date().toISOString();
    }
  }

  private getEventId(deviceId: string, info: any): string {
    const cmd = info?.VoiceTalkEvent?.cmdType ? `_${info.VoiceTalkEvent.cmdType}` : '';
    const uniqueVal = (info?.serialNo || info?.time || info?.dateTime || info?.dateTimeString || 'rand_' + randomBytes(4).toString('hex')) + cmd;
    return `${deviceId}_${uniqueVal}`;
  }

  private async syncDeviceTime(device: DeviceInfo) {
    const marca = (device.configuracion_tecnica?.marca || '').toLowerCase();
    const ip = device.ip_direccion;
    const port = device.configuracion_tecnica?.puertos_mapeados?.mapped_http
      || device.configuracion_tecnica?.puerto
      || 80;
    const user = device.credencial_usuario || 'admin';
    const pass = device.credencial_password || '';

    // ── Dahua ASI: usar DahuaService (CGI) ────────────────────────────────────
    if (marca.includes('dahua') || marca.includes('dh')) {
      try {
        await this.dahuaService.syncHora(ip, port, user, pass);
        this.logger.log(`⏰ [EventSystem] Hora sincronizada (Dahua CGI) en ${device.nombre_identificador}`);
      } catch (err) {
        this.logger.warn(`⚠️ [EventSystem] No se pudo sincronizar la hora en ${device.nombre_identificador}: ${err.message}`);
      }
      return;
    }

    // ── Hikvision: ISAPI (sin cambios) ────────────────────────────────────────
    try {
      const d = new Date();
      const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
      const colTime = new Date(utc - (3600000 * 5));
      
      const year = colTime.getFullYear();
      const month = String(colTime.getMonth() + 1).padStart(2, '0');
      const day = String(colTime.getDate()).padStart(2, '0');
      const hours = String(colTime.getHours()).padStart(2, '0');
      const minutes = String(colTime.getMinutes()).padStart(2, '0');
      const seconds = String(colTime.getSeconds()).padStart(2, '0');
      
      const timeStr = `${year}-${month}-${day}T${hours}:${minutes}:${seconds}-05:00`;

      const payload = `<?xml version="1.0" encoding="UTF-8"?>
<Time version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
  <timeMode>manual</timeMode>
  <localTime>${timeStr}</localTime>
</Time>`;

      await this.executeDigestRequest(
        'PUT',
        `http://${ip}:${port}/ISAPI/System/time`,
        user,
        pass,
        payload,
        'application/xml',
        5000
      );
      this.logger.log(`⏰ [EventSystem] Hora sincronizada con éxito en ${device.nombre_identificador}: ${timeStr}`);
    } catch (err) {
      this.logger.warn(`⚠️ [EventSystem] No se pudo sincronizar la hora en ${device.nombre_identificador}: ${err.message}`);
    }
  }

  private async triggerDoorOpen(dispositivoId: string) {
    if (this.controlPuertaFn) {
      try {
        const device = await this.getDeviceById(dispositivoId);
        if (device?.ip_direccion) {
          await this.controlPuertaFn(device.ip_direccion, 1, 'abrir', {
            deviceId: device.id,
            marca: device.configuracion_tecnica?.marca,
          });
          this.logger.log(`🚪 [QR AUTO-OPEN] Puerta abierta automáticamente en dispositivo ${dispositivoId}`);
        }
      } catch (cmdErr) {
        this.logger.error(`❌ [QR AUTO-OPEN] Error al enviar comando de puerta: ${cmdErr.message}`);
      }
    } else {
      this.logger.warn(`⚠️ [QR AUTO-OPEN] controlPuertaFn no está registrado en el sistema`);
    }
  }

  private async checkQrAutoOpen(evento: EventoAcceso) {
    const rawScanned = this.firstText(evento.codigo_tarjeta, evento.documento_persona);
    if (!rawScanned) return;

    let scannedCode = rawScanned.trim();
    let token = scannedCode;

    // Si el QR escaneado es el JSON de la visita, extraemos el campo token
    if (scannedCode.startsWith('{')) {
      try {
        const parsed = JSON.parse(scannedCode);
        if (parsed.token) {
          token = parsed.token;
        }
      } catch (e) {
        // Ignorar error de JSON parse y usar el string plano
      }
    }

    const admin = this.supabase.getSupabaseAdminClient();

    // 1. Verificar visitas de residentes (visitas_registro) -> Tokens de 8 dígitos numéricos
    if (token.length === 8 && /^\d+$/.test(token)) {
      const { data: visitaReg, error: errorReg } = await admin
        .from('visitas_registro')
        .select('*')
        .eq('token_qr', token)
        .eq('estado', 'programada')
        .maybeSingle();

      if (!errorReg && visitaReg) {
        // Verificar vigencia (Ej: fecha_esperada es hoy)
        const hoy = new Date().toISOString().split('T')[0];
        if (visitaReg.fecha_esperada && !visitaReg.fecha_esperada.startsWith(hoy)) {
          this.logger.warn(`⚠️ [QR AUTO-OPEN] Token de residente fuera de fecha. ID: ${visitaReg.id}, Esperada: ${visitaReg.fecha_esperada}`);
          return;
        }

        this.logger.log(`🔑 [QR AUTO-OPEN] Token QR de residente válido: ${token} para visitante ${visitaReg.nombre_visitante_temporal || 'Invitado'}`);
        
        const { error: updErr } = await admin
          .from('visitas_registro')
          .update({
            estado: 'activo',
            fecha_entrada: new Date().toISOString(),
            observaciones: (visitaReg.observaciones || '') + ' [Ingreso automático por código QR]',
          })
          .eq('id', visitaReg.id);

        if (updErr) {
          this.logger.error(`❌ [QR AUTO-OPEN] No se pudo activar la visita de residente ${visitaReg.id}: ${updErr.message}`);
          return;
        }

        await this.triggerDoorOpen(evento.dispositivo_id);
        return;
      }
    }

    // 2. Verificar visitas de la administración (visitas_acceso)
    const { data: visitaAcc, error: errorAcc } = await admin
      .from('visitas_acceso')
      .select('*, dispositivo:dispositivos_iot(id, ip_direccion, nombre_identificador, credencial_usuario, credencial_password, configuracion_tecnica)')
      .eq('token_qr', token)
      .eq('estado', 'programada')
      .maybeSingle();

    if (!errorAcc && visitaAcc) {
      // Restricción de dispositivo: "solo en el dispositivo que se envio"
      if (visitaAcc.dispositivo_id && visitaAcc.dispositivo_id !== evento.dispositivo_id) {
        this.logger.warn(`⚠️ [QR AUTO-OPEN] Token QR válido pero presentado en dispositivo equivocado. Esperado: ${visitaAcc.dispositivo_id}, Escaneado: ${evento.dispositivo_id}`);
        return;
      }

      // Verificar vencimiento de fecha
      const ahora = new Date();
      if (!visitaAcc.fecha_vencimiento || ahora > new Date(visitaAcc.fecha_vencimiento)) {
        this.logger.warn(`⚠️ [QR AUTO-OPEN] Intento de ingreso con QR vencido o sin vigencia definida. ID Visita: ${visitaAcc.id}, Expiró: ${visitaAcc.fecha_vencimiento}`);
        await admin.from('visitas_acceso').update({ estado: 'vencida', updated_at: ahora.toISOString() }).eq('id', visitaAcc.id);
        return;
      }

      // Verificar si es muy temprano (más de 30 minutos antes de la hora programada)
      const diffMs = new Date(visitaAcc.fecha_programada).getTime() - ahora.getTime();
      if (diffMs > 30 * 60 * 1000) {
        this.logger.warn(`⚠️ [QR AUTO-OPEN] Intento de ingreso demasiado temprano. ID Visita: ${visitaAcc.id}, Programada: ${visitaAcc.fecha_programada}`);
        return;
      }

      this.logger.log(`🔑 [QR AUTO-OPEN] Token QR de administración válido: ${token} para visitante ${visitaAcc.nombre_visitante}`);

      // Inhabilitar el código QR de inmediato actualizando el estado a 'realizada'
      const timestampIngreso = new Date().toISOString();
      const { error: updAccErr } = await admin
        .from('visitas_acceso')
        .update({
          estado: 'realizada',
          timestamp_ingreso: timestampIngreso,
          updated_at: timestampIngreso
        })
        .eq('id', visitaAcc.id);

      if (updAccErr) {
        this.logger.error(`❌ [QR AUTO-OPEN] Error al registrar inhabilitación inmediata del QR: ${updAccErr.message}`);
        return;
      }

      this.logger.log(`🔒 [QR AUTO-OPEN] QR inhabilitado con éxito (estado = realizada) de inmediato para visita: ${visitaAcc.id}`);

      // Abrir la puerta inmediatamente
      await this.triggerDoorOpen(evento.dispositivo_id);

      // Esperar 1.5 segundos en segundo plano para capturar la foto y asociarla a la visita
      setTimeout(async () => {
        let fotoIngresoUrl: string | null = null;
        if (visitaAcc.dispositivo?.ip_direccion) {
          try {
            const ip = visitaAcc.dispositivo.ip_direccion;
            const user = visitaAcc.dispositivo.credencial_usuario || 'admin';
            const pass = visitaAcc.dispositivo.credencial_password || '';
            const port = visitaAcc.dispositivo.configuracion_tecnica?.puertos_mapeados?.mapped_http 
              || visitaAcc.dispositivo.configuracion_tecnica?.puerto 
              || 80;

            let responseData: any;
            try {
              responseData = await this.executeDigestRequest(
                'GET',
                `http://${ip}:${port}/ISAPI/Streaming/channels/1/picture`,
                user,
                pass,
                null,
                'image/jpeg',
                5000,
                'arraybuffer'
              );
            } catch (err) {
              this.logger.log(`⚠️ [QR AUTO-OPEN] Fallback to channel 101 picture for device ${visitaAcc.dispositivo_id}`);
              responseData = await this.executeDigestRequest(
                'GET',
                `http://${ip}:${port}/ISAPI/Streaming/channels/101/picture`,
                user,
                pass,
                null,
                'image/jpeg',
                5000,
                'arraybuffer'
              );
            }

            const buffer = Buffer.from(responseData.data);
            const fileName = `visitas/${visitaAcc.id}/ingreso_${Date.now()}.jpg`;
            await admin.storage.from('control-acceso').upload(fileName, buffer, { contentType: 'image/jpeg', upsert: true });
            const { data: urlData } = admin.storage.from('control-acceso').getPublicUrl(fileName);
            fotoIngresoUrl = urlData?.publicUrl || null;
            this.logger.log(`📸 [QR AUTO-OPEN] Foto de ingreso capturada y subida exitosamente: ${fotoIngresoUrl}`);

            if (fotoIngresoUrl) {
              const { error: photoUpdErr } = await admin
                .from('visitas_acceso')
                .update({
                  foto_ingreso_url: fotoIngresoUrl,
                  updated_at: new Date().toISOString()
                })
                .eq('id', visitaAcc.id);
              
              if (photoUpdErr) {
                this.logger.error(`❌ [QR AUTO-OPEN] Error al guardar URL de foto en la visita: ${photoUpdErr.message}`);
              }
            }
          } catch (photoErr) {
            this.logger.warn(`⚠️ [QR AUTO-OPEN] No se pudo capturar la foto del dispositivo: ${photoErr.message}`);
          }
        }

        // Limpiar visitante temporal del hardware Hikvision (ya no necesita acceso)
        if (this.eliminarVisitaHwFn) {
          this.eliminarVisitaHwFn(visitaAcc).catch(err =>
            this.logger.warn(`⚠️ [QR AUTO-OPEN] No se pudo limpiar visitante del hardware: ${err.message}`)
          );
        }
      }, 1500);
    }
  }

  private async updatePuertaEstado(dispositivoId: string, estadoPuerta: 'abierta' | 'cerrada') {
    const admin = this.supabase.getSupabaseAdminClient();
    try {
      const { data: dev, error: fetchError } = await admin
        .from('dispositivos_iot')
        .select('configuracion_tecnica')
        .eq('id', dispositivoId)
        .maybeSingle();

      if (fetchError || !dev) {
        this.logger.warn(`⚠️ [updatePuertaEstado] Error fetching device ${dispositivoId}: ${fetchError?.message}`);
        return;
      }

      const config = dev.configuracion_tecnica || {};
      config.puerta_estado = estadoPuerta;

      const { error: updateError } = await admin
        .from('dispositivos_iot')
        .update({ configuracion_tecnica: config })
        .eq('id', dispositivoId);

      if (updateError) {
        this.logger.warn(`⚠️ [updatePuertaEstado] Error updating device ${dispositivoId}: ${updateError.message}`);
      } else {
        this.logger.log(`🚪 [updatePuertaEstado] Device ${dispositivoId} set to ${estadoPuerta}`);
      }
    } catch (e) {
      this.logger.error(`❌ [updatePuertaEstado] Exception: ${e.message}`);
    }
  }
}
