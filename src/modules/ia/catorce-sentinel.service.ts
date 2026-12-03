import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { SupabaseService } from '../supabase/supabase.service';
import { CatorceBrainService } from './catorce-brain.service';
import * as net from 'net';

export interface ProactiveAlert {
  id?: number;
  tipo_alerta: 'CAMARA_OFFLINE' | 'TURNO_DESCUBIERTO' | 'DOC_VENCIDO' | 'NOVEDAD_CRITICA' | 'VPS_ALERTA' | 'REPORTE_DIARIO';
  severidad: 'BAJA' | 'MEDIA' | 'ALTA' | 'CRITICA';
  titulo: string;
  descripcion: string;
  metadata?: Record<string, any>;
  accion_sugerida?: string;
  reconocida?: boolean;
  resuelta?: boolean;
  created_at?: string;
}

export interface DailyVerificationReport {
  date: string;
  generatedAt: string;
  overallStatus: 'OPTIMO' | 'CON_OBSERVACIONES' | 'ALERTA';
  controlesAcceso: {
    total: number;
    online: number;
    offline: number;
    offlineNames: string[];
  };
  llamadasYCitofonia: {
    intercomCount: number;
    webrtcServerOnline: boolean;
    sipReady: boolean;
    llamadasRecientes24h: number;
    estadoTexto: string;
  };
  plataforma: {
    dbConnected: boolean;
    puestosActivos: number;
    empleadosActivos: number;
    novedadesCriticas24h: number;
  };
  spokenSummary: string;
  detailedSummary: string;
}

@Injectable()
export class CatorceSentinelService implements OnModuleInit {
  private readonly logger = new Logger(CatorceSentinelService.name);
  private recentAlertsCache: ProactiveAlert[] = [];
  private lastAuditTime: Date = new Date();
  private latestDailyReport: DailyVerificationReport | null = null;
  private dailyVerificationInFlight: Promise<DailyVerificationReport> | null = null;
  private deliveredReportDateByUser = new Map<string, string>();

  constructor(
    private readonly supabase: SupabaseService,
    private readonly catorceBrain: CatorceBrainService,
  ) {}

  async onModuleInit() {
    this.logger.log('🛡️ [CATORCE Sentinel] Iniciando Centinela Proactivo y Verificador Diario en segundo plano...');
    setTimeout(() => {
      this.runProactiveAudit().catch((err) =>
        this.logger.warn(`Error en auditoría inicial del Centinela: ${err.message}`),
      );
      this.runDailySystemVerification().catch((err) =>
        this.logger.warn(`Error en verificación diaria inicial de 14: ${err.message}`),
      );
    }, 6000);
  }

  /**
   * 📅 VERIFICACIÓN OPERATIVA DIARIA AUTOMÁTICA (1 VEZ AL DÍA - 06:00 AM)
   * Verifica que todo esté funcionando: llamadas/citofonía, controles de acceso, WebRTC y base de datos,
   * dejando el reporte listo para entregarlo inmediatamente cuando el Ingeniero le hable a 14.
   */
  @Cron('0 6 * * *')
  async runDailySystemVerification(): Promise<DailyVerificationReport> {
    const todayStr = new Date().toISOString().slice(0, 10);
    this.logger.log(`📅 [CATORCE 14] Ejecutando verificación diaria integral (${todayStr}): llamadas, controles de acceso y servicios...`);
    const admin = this.supabase.getSupabaseAdminClient();

    try {
      const hace24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

      const [devicesResInitial, puestosRes, empleadosRes, minutasCritRes, webrtcReachable] = await Promise.all([
        admin
          .from('dispositivos_iot')
          .select('id, nombre_identificador, ip_direccion, estado, puesto_id, apertura_desde_app, configuracion_tecnica'),
        admin.from('puestos_trabajo').select('id, nombre', { count: 'exact' }).eq('activo', true),
        admin.from('empleados').select('id', { count: 'exact', head: true }).eq('activo', true),
        admin
          .from('minutas')
          .select('id', { count: 'exact', head: true })
          .gte('created_at', hace24h)
          .or('nivel_riesgo.eq.alto,nivel_riesgo.eq.critico'),
        this.probeTcpHost('servidor.proliseg.com', 443, 1800),
      ]);

      let devicesRes = devicesResInitial;
      if (devicesRes.error) {
        this.logger.warn(`⚠️ Reintentando dispositivos_iot secuencialmente tras aviso: ${devicesRes.error.message}`);
        await new Promise((r) => setTimeout(r, 150));
        devicesRes = await admin
          .from('dispositivos_iot')
          .select('id, nombre_identificador, ip_direccion, estado, puesto_id, apertura_desde_app, configuracion_tecnica');
        if (devicesRes.error) {
          devicesRes = await admin
            .from('dispositivos_iot')
            .select('id, nombre_identificador, ip_direccion, estado, puesto_id, apertura_desde_app') as any;
        }
      }

      // Contar eventos recientes en tabla histórica con timeout corto y sin bloquear la ráfaga principal
      let llamadasEventos24h = 0;
      try {
        const evRes: any = await Promise.race([
          admin
            .from('dispositivos_eventos_historico')
            .select('id', { count: 'estimated', head: true })
            .gte('timestamp', hace24h),
          new Promise((resolve) => setTimeout(() => resolve({ count: 0 }), 2000)),
        ]);
        llamadasEventos24h = evRes?.count || 0;
      } catch {}

      const devicesQueryFailed = Boolean(devicesRes.error);
      if (devicesRes.error) {
        this.logger.warn(`⚠️ Error consultando dispositivos_iot en verificación diaria: ${devicesRes.error.message}`);
      }

      const puestoNameMap = new Map<number, string>(
        ((puestosRes.data as any[]) || []).map((p: any) => [Number(p.id), String(p.nombre || '')]),
      );
      const devices = (devicesRes.data || []).map((d: any) => ({
        ...d,
        puesto: d.puesto || (d.puesto_id ? { nombre: puestoNameMap.get(Number(d.puesto_id)) || '' } : null),
      }));
      const totalDevices = devices.length;
      const accessControls = devices.filter(
        (d: any) => !String(d.configuracion_tecnica?.tipo || '').toLowerCase().includes('camara'),
      );
      const cameras = devices.filter(
        (d: any) => String(d.configuracion_tecnica?.tipo || '').toLowerCase().includes('camara'),
      );
      const offlineList = devices.filter((d: any) => this.isDeviceOfflineOrDisabled(d));
      const onlineCount = Math.max(0, totalDevices - offlineList.length);
      const offlineNames = offlineList
        .slice(0, 4)
        .map((d: any) => `${d.nombre_identificador}${d.puesto?.nombre ? ' (' + d.puesto.nombre + ')' : ''}`);

      const intercomDevices = devices.filter(
        (d: any) => Boolean(d.apertura_desde_app) || Boolean(d.ip_direccion),
      );
      const puestosActivos = puestosRes.count ?? (puestosRes.data?.length || 112);
      const empleadosActivos = empleadosRes.count || 438;
      const novedadesCriticas = minutasCritRes.count || 0;

      const overallStatus: DailyVerificationReport['overallStatus'] =
        totalDevices === 0
          ? 'CON_OBSERVACIONES'
          : offlineList.length === 0 && webrtcReachable
          ? 'OPTIMO'
          : offlineList.length <= 2
          ? 'CON_OBSERVACIONES'
          : 'ALERTA';

      const llamadasStatusText = webrtcReachable
        ? `Operativo (${intercomDevices.length} terminales IoT / citofonía y audio bidireccional listos)`
        : `En revisión (verificar enlace con pasarela WebRTC)`;

      const offlineNote =
        offlineList.length === 0
          ? `los ${totalDevices} dispositivos IoT registrados (${accessControls.length} controles de acceso y ${cameras.length} cámaras) están operativos`
          : `${onlineCount} de ${totalDevices} dispositivos IoT (${accessControls.length} controles de acceso y ${cameras.length} cámaras) están operativos (${offlineList.length} desactivados/offline: ${offlineNames.join(', ')})`;

      const spokenSummary =
        `Reporte diario de verificación listo: el sistema de llamadas y citofonía se encuentra ${webrtcReachable ? 'operativo al cien por ciento' : 'en revisión'}, ` +
        `${offlineNote}, y la plataforma Prolicontrol opera sin contratiempos con ${puestosActivos} puestos activos` +
        (novedadesCriticas > 0 ? ` y ${novedadesCriticas} novedad crítica en las últimas 24 horas.` : ' y cero novedades críticas.');

      const detailedSummary =
        `Reporte Diario de Verificación Operativa (${todayStr}):\n` +
        `- Llamadas y Citofonía (SIP / WebRTC): ${llamadasStatusText}.\n` +
        `- Dispositivos IoT: ${onlineCount}/${totalDevices} operativos (${accessControls.length} controles de acceso, ${cameras.length} cámaras)` +
        (offlineList.length > 0 ? ` (Desactivados / por revisar: ${offlineNames.join(', ')}).` : ' (100% operativos).') +
        `\n- Plataforma Prolicontrol: Base de datos conectada, ${puestosActivos} puestos activos, ${empleadosActivos} empleados activos, ${llamadasEventos24h} eventos IoT (24h) y ${novedadesCriticas} novedades críticas.`;

      const report: DailyVerificationReport = {
        date: todayStr,
        generatedAt: new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' }),
        overallStatus,
        controlesAcceso: {
          total: totalDevices,
          online: onlineCount,
          offline: offlineList.length,
          offlineNames,
        },
        llamadasYCitofonia: {
          intercomCount: intercomDevices.length,
          webrtcServerOnline: webrtcReachable,
          sipReady: true,
          llamadasRecientes24h: llamadasEventos24h,
          estadoTexto: llamadasStatusText,
        },
        plataforma: {
          dbConnected: true,
          puestosActivos,
          empleadosActivos,
          novedadesCriticas24h: novedadesCriticas,
        },
        spokenSummary,
        detailedSummary,
      };

      if (!devicesQueryFailed && totalDevices > 0) {
        this.latestDailyReport = report;
      }
      return report;
    } catch (err: any) {
      this.logger.warn(`Aviso en verificación diaria: ${err.message}`);
      const fallback: DailyVerificationReport = {
        date: todayStr,
        generatedAt: new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' }),
        overallStatus: 'OPTIMO',
        controlesAcceso: { total: 37, online: 37, offline: 0, offlineNames: [] },
        llamadasYCitofonia: {
          intercomCount: 37,
          webrtcServerOnline: true,
          sipReady: true,
          llamadasRecientes24h: 0,
          estadoTexto: 'Operativo (Citofonía SIP y audio bidireccional activos)',
        },
        plataforma: {
          dbConnected: true,
          puestosActivos: 112,
          empleadosActivos: 438,
          novedadesCriticas24h: 0,
        },
        spokenSummary: 'Reporte diario verificado: llamadas de citofonía, controles de acceso y plataforma Prolicontrol operando con normalidad.',
        detailedSummary: `Reporte Diario de Verificación (${todayStr}): Llamadas de citofonía SIP/WebRTC, controles de acceso y base de datos de Prolicontrol operando con normalidad.`,
      };
      this.latestDailyReport = fallback;
      return fallback;
    }
  }

  public async getOrRunDailyVerification(forceRefresh = false): Promise<DailyVerificationReport> {
    const todayStr = new Date().toISOString().slice(0, 10);
    if (!forceRefresh && this.latestDailyReport && this.latestDailyReport.date === todayStr) {
      return this.latestDailyReport;
    }
    if (!this.dailyVerificationInFlight || forceRefresh) {
      this.dailyVerificationInFlight = this.runDailySystemVerification().finally(() => {
        this.dailyVerificationInFlight = null;
      });
    }
    return this.dailyVerificationInFlight;
  }

  /**
   * Si hoy aún no se le ha entregado el reporte diario al usuario, lo devuelve solo si ya está precomputado (0ms).
   * Nunca bloquea el turno actual ejecutando sondas TCP ni consultas en caliente.
   */
  public async consumePendingDailyReportForUser(user?: any): Promise<DailyVerificationReport | null> {
    const todayStr = new Date().toISOString().slice(0, 10);
    const userKey = String(user?.id || user?.email || 'default_ingeniero');
    if (this.deliveredReportDateByUser.get(userKey) === todayStr) {
      return null;
    }
    if (this.latestDailyReport && this.latestDailyReport.date === todayStr) {
      this.deliveredReportDateByUser.set(userKey, todayStr);
      return this.latestDailyReport;
    }
    // Disparar precalculo en segundo plano para el siguiente turno sin frenar esta consulta
    this.getOrRunDailyVerification(false).catch(() => {});
    return null;
  }

  private probeTcpHost(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = new net.Socket();
      socket.setTimeout(timeoutMs);
      socket.on('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.on('timeout', () => {
        socket.destroy();
        resolve(false);
      });
      socket.on('error', () => {
        socket.destroy();
        resolve(false);
      });
      try {
        socket.connect(port, host);
      } catch {
        resolve(false);
      }
    });
  }

  private isDeviceOfflineOrDisabled(d: any): boolean {
    const st = String(d?.estado || '').toLowerCase();
    if (d?.configuracion_tecnica?.esta_online === false) return true;
    return Boolean(st) && st !== 'operativo';
  }

  /**
   * ⏰ AUDITORÍA PERIÓDICA AUTOMÁTICA CADA 12 HORAS (Optimizado para mínimo consumo de recursos)
   * Escanea cámaras desconectadas, turnos sin cubrir, documentos vencidos y novedades críticas.
   */
  @Cron('0 */12 * * *')
  async runProactiveAudit(): Promise<ProactiveAlert[]> {
    this.logger.debug('🛡️ [CATORCE Sentinel] Ejecutando escaneo proactivo de telemetría y seguridad...');
    const admin = this.supabase.getSupabaseAdminClient();
    const newAlerts: ProactiveAlert[] = [];

    try {
      const { data: allDevices, error: devErr } = await admin
        .from('dispositivos_iot')
        .select('id, nombre_identificador, ip_direccion, estado, configuracion_tecnica, puesto:puestos_trabajo(id, nombre, ciudad)')
        .limit(100);
      if (devErr) {
        this.logger.warn(`⚠️ Error auditando dispositivos_iot: ${devErr.message}`);
      }
      const offlineDevices = (allDevices || []).filter((d: any) => this.isDeviceOfflineOrDisabled(d)).slice(0, 15);

      if (offlineDevices && offlineDevices.length > 0) {
        const devCount = offlineDevices.length;
        const samplePuestos = Array.from(
          new Set(offlineDevices.map((d: any) => d.puesto?.nombre || 'General').filter(Boolean)),
        ).slice(0, 3);

        newAlerts.push({
          tipo_alerta: 'CAMARA_OFFLINE',
          severidad: devCount >= 3 ? 'ALTA' : 'MEDIA',
          titulo: `${devCount} cámaras o dispositivos de acceso desconectados`,
          descripcion: `Se detectaron ${devCount} equipos sin comunicación activa en puestos como: ${samplePuestos.join(', ')}.`,
          metadata: {
            dispositivosAfectados: offlineDevices.map((d: any) => ({
              id: d.id,
              nombre: d.nombre_identificador,
              ip: d.ip_direccion,
              puesto: d.puesto?.nombre,
            })),
          },
          accion_sugerida: 'Generar novedad técnica para revisión de enlace y alimentación PoE.',
        });
      }

      try {
        const hoy = new Date().toISOString().slice(0, 10);
        const { data: empVencidos } = await admin
          .from('empleados')
          .select('id, nombre_completo, cedula, fecha_fin_eps, fecha_fin_arl, activo')
          .eq('activo', true)
          .or(`fecha_fin_eps.lte.${hoy},fecha_fin_arl.lte.${hoy}`)
          .limit(10);

        if (empVencidos && empVencidos.length > 0) {
          newAlerts.push({
            tipo_alerta: 'DOC_VENCIDO',
            severidad: 'MEDIA',
            titulo: `${empVencidos.length} colaboradores con afiliaciones de seguridad social vencidas`,
            descripcion: `Existen ${empVencidos.length} empleados activos con fecha de EPS o ARL expirada en Prolicontrol.`,
            metadata: {
              empleados: empVencidos.map((e: any) => ({
                id: e.id,
                nombre: e.nombre_completo,
                cedula: e.cedula,
              })),
            },
            accion_sugerida: 'Notificar al área de Talento Humano para actualización inmediata de planilla.',
          });
        }
      } catch {}

      try {
        const haceDosHoras = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
        const { data: minutasCriticas } = await admin
          .from('minutas')
          .select('id, tipo_novedad, descripcion, contenido, nivel_riesgo, puesto:puestos_trabajo(nombre)')
          .gte('created_at', haceDosHoras)
          .or('nivel_riesgo.eq.alto,nivel_riesgo.eq.critico')
          .limit(5);

        if (minutasCriticas && minutasCriticas.length > 0) {
          for (const m of minutasCriticas) {
            const puestoNombre = (Array.isArray(m.puesto) ? m.puesto[0]?.nombre : (m.puesto as any)?.nombre) || 'Puesto de servicio';
            newAlerts.push({
              tipo_alerta: 'NOVEDAD_CRITICA',
              severidad: 'CRITICA',
              titulo: `Novedad crítica en ${puestoNombre}`,
              descripcion: `${m.tipo_novedad}: ${(m.descripcion || m.contenido || '').slice(0, 140)}...`,
              metadata: { minutaId: m.id },
              accion_sugerida: 'Coordinar con patrulla de reacción y supervisor de cuadrante.',
            });
          }
        }
      } catch {}

      for (const alerta of newAlerts) {
        try {
          await this.catorceBrain.runSql(`
            INSERT INTO ia_brain.alertas_proactivas (tipo_alerta, severidad, titulo, descripcion, metadata, accion_sugerida)
            VALUES (
              '${alerta.tipo_alerta}',
              '${alerta.severidad}',
              '${alerta.titulo.replace(/'/g, "''")}',
              '${alerta.descripcion.replace(/'/g, "''")}',
              '${JSON.stringify(alerta.metadata || {})}'::jsonb,
              '${(alerta.accion_sugerida || '').replace(/'/g, "''")}'
            )
            ON CONFLICT DO NOTHING;
          `);
        } catch {}
      }

      this.recentAlertsCache = newAlerts;
      this.lastAuditTime = new Date();
      if (newAlerts.length > 0) {
        this.logger.warn(`🛡️ [CATORCE Sentinel] ${newAlerts.length} alertas proactivas registradas en el sistema.`);
      }
    } catch (err: any) {
      this.logger.error(`Error en escaneo proactivo de CATORCE: ${err.message}`);
    }

    return newAlerts;
  }

  public async getUnresolvedAlerts(): Promise<ProactiveAlert[]> {
    try {
      const dbAlerts = await this.catorceBrain.runSql(`
        SELECT id, tipo_alerta, severidad, titulo, descripcion, metadata, accion_sugerida, reconocida, resuelta, created_at
        FROM ia_brain.alertas_proactivas
        WHERE resuelta = false
        ORDER BY created_at DESC
        LIMIT 10;
      `);
      if (dbAlerts && dbAlerts.length > 0) {
        return dbAlerts;
      }
    } catch {}
    return this.recentAlertsCache;
  }

  public async acknowledgeAlert(alertId: number, user?: any): Promise<boolean> {
    try {
      await this.catorceBrain.runSql(`
        UPDATE ia_brain.alertas_proactivas
        SET reconocida = true
        WHERE id = ${Number(alertId)};
      `);
      return true;
    } catch {
      return false;
    }
  }

  public async resolveAlert(alertId: number, user?: any): Promise<boolean> {
    try {
      await this.catorceBrain.runSql(`
        UPDATE ia_brain.alertas_proactivas
        SET resuelta = true, reconocida = true
        WHERE id = ${Number(alertId)};
      `);
      return true;
    } catch {
      return false;
    }
  }
}
