import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { SupabaseService } from '../supabase/supabase.service';
import { CatorceBrainService } from './catorce-brain.service';
import { AlarmasService } from '../alarmas-receptor/alarmas.service';
import { BotonPanicoService } from '../boton-panico/boton-panico.service';
import { CotizacionesService } from '../cotizaciones/cotizaciones.service';
import { FacturacionService } from '../facturacion/facturacion.service';
import { NominaService } from '../nomina/nomina.service';
import { ControlRondasService } from '../control-rondas/control-rondas.service';
import { RadioOperacionService } from '../radio-operacion/radio-operacion.service';
import { ComunicacionesService } from '../comunicaciones/comunicaciones.service';
import { ListasAccesoService } from '../listas-acceso/listas-acceso.service';
import { PqrsfService } from '../pqrsf/pqrsf.service';
import { MemorandosService } from '../memorandos/memorandos.service';
import { CalendarioService } from '../calendario/calendario.service';
import { BiService } from '../bi/bi.service';
import { AnalyticsService } from '../bi/analytics.service';
import { InventarioService } from '../inventario/inventario.service';
import { AspirantesService } from '../aspirantes/aspirantes.service';
import { ContratosPersonalService } from '../contratos-personal/contratos-personal.service';
import { AsignarTurnosService } from '../asignar_turnos/asignar_turnos.service';
import { EntregasInventarioService } from '../entregas-inventario/entregas-inventario.service';
import { GeocercasService } from '../geocercas/geocercas.service';
import { VehiculosService } from '../vehiculos/vehiculos.service';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import { VisitantesService } from '../visitantes/visitantes.service';
import { VisitasRegistroService } from '../visitas-registro/visitas-registro.service';
import { ResidentesService } from '../residentes/residentes.service';
import { CapacitacionesService } from '../capacitaciones/capacitaciones.service';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { JobsService } from '../jobs/jobs.service';

/**
 * Puente unificado hacia todos los módulos de dominio de Prolicontrol vía ModuleRef (sin dependencias circulares).
 * Permite a CATORCE operar Alarmas, Pánico, Comercial/Facturación, Nómina, Rondas/Rutas, Radio/Comunicaciones,
 * Visitantes/Residentes/Listas, Talento Humano/Memorandos, Inventario/Vehículos, PQRSF/Encuestas y BI/Sistema.
 */
@Injectable()
export class CatorcePlatformBridgeService {
  private readonly logger = new Logger(CatorcePlatformBridgeService.name);

  constructor(
    @Optional() private readonly moduleRef: ModuleRef | undefined,
    private readonly supabase: SupabaseService,
    private readonly catorceBrain: CatorceBrainService,
  ) {}

  private resolveService<T>(token: any): T | null {
    if (!this.moduleRef) return null;
    try {
      return this.moduleRef.get<T>(token, { strict: false });
    } catch {
      return null;
    }
  }

  private getUserId(user: any): number {
    return Number(user?.id) || 1;
  }

  private auditBg(user: any, subagente: string, accion: string, modulo: string, tablaDestino: string, params: any, resultado: any) {
    this.catorceBrain
      .recordAudit({
        user,
        subagente,
        accion,
        modulo,
        tablaDestino,
        registroId: String(resultado?.id || params?.id || 'OP'),
        comandoOriginal: `${accion} (${modulo})`,
        parametros: params,
        resultado,
        canal: 'catorce_tools',
        background: true,
      })
      .catch(() => {});
  }

  // =========================================================================
  // 1. CENTRAL DE ALARMAS & BOTÓN DE PÁNICO
  // =========================================================================
  public async handleAlarmasYPanico(action: string, params: Record<string, any>, user: any): Promise<Record<string, any>> {
    const alarmas = this.resolveService<AlarmasService>(AlarmasService);
    const panico = this.resolveService<BotonPanicoService>(BotonPanicoService);
    const admin = this.supabase.getSupabaseAdminClient();
    const uid = this.getUserId(user);

    switch (action) {
      case 'cola_alarmas': {
        if (alarmas) return { ok: true, eventos: await alarmas.getColaMonitoreo() };
        const { data } = await admin.from('alarmas_eventos_historico').select('*').order('created_at', { ascending: false }).limit(20);
        return { ok: true, eventos: data || [] };
      }
      case 'paneles': {
        if (alarmas) return { ok: true, paneles: await alarmas.findAllPaneles() };
        const { data } = await admin.from('alarmas_paneles').select('*').limit(50);
        return { ok: true, paneles: data || [] };
      }
      case 'historial_alarmas': {
        if (alarmas) {
          return {
            ok: true,
            historial: await alarmas.getHistorial({
              limit: Number(params.limit) || 20,
              panel_id: params.panel_id ? String(params.panel_id) : undefined,
              tipo_evento: params.tipo_evento,
              estado_gestion: params.estado_gestion,
            }),
          };
        }
        const { data } = await admin.from('alarmas_eventos_historico').select('*').order('created_at', { ascending: false }).limit(20);
        return { ok: true, historial: data || [] };
      }
      case 'atender_alarma': {
        if (!params.evento_id || !alarmas) return { ok: false, error: 'Requiere evento_id y servicio de alarmas activo.' };
        const res = await alarmas.atenderAlarma(String(params.evento_id), uid);
        this.auditBg(user, 'CATORCE-ALARMAS', 'ATENDER_ALARMA', 'Alarmas Receptor', 'alarmas_eventos_historico', params, res);
        return { ok: true, actionExecuted: 'ATENDER_ALARMA', result: res };
      }
      case 'cerrar_alarma': {
        if (!params.evento_id || !alarmas) return { ok: false, error: 'Requiere evento_id y servicio de alarmas activo.' };
        const res = await alarmas.cerrarAlarma(String(params.evento_id), {
          estado_gestion: String(params.estado_gestion || 'cerrada'),
          comentarios_operador: String(params.comentarios || 'Cerrada desde CATORCE'),
          operador_id: uid,
        });
        this.auditBg(user, 'CATORCE-ALARMAS', 'CERRAR_ALARMA', 'Alarmas Receptor', 'alarmas_eventos_historico', params, res);
        return { ok: true, actionExecuted: 'CERRAR_ALARMA', result: res };
      }
      case 'armar_panel':
      case 'desarmar_panel': {
        if (!params.panel_id || !alarmas) return { ok: false, error: 'Requiere panel_id y pin.' };
        const payload = { particion: Number(params.particion) || 1, pin: String(params.pin || '1234') };
        const res = action === 'armar_panel'
          ? await alarmas.armarPanel(String(params.panel_id), payload)
          : await alarmas.desarmarPanel(String(params.panel_id), payload);
        this.auditBg(user, 'CATORCE-ALARMAS', action.toUpperCase(), 'Alarmas Receptor', 'alarmas_paneles', params, res);
        return { ok: true, actionExecuted: action.toUpperCase(), result: res };
      }
      case 'controlar_sirena': {
        if (!params.panel_id || !alarmas) return { ok: false, error: 'Requiere panel_id y accion (encender|apagar).' };
        const accion = params.accion === 'apagar' ? 'apagar' : 'encender';
        const res = await alarmas.controlarSirena(String(params.panel_id), { accion });
        this.auditBg(user, 'CATORCE-ALARMAS', 'CONTROLAR_SIRENA', 'Alarmas Receptor', 'alarmas_paneles', params, res);
        return { ok: true, actionExecuted: 'CONTROLAR_SIRENA', result: res };
      }
      case 'panico_activos': {
        if (panico) return { ok: true, activos: await panico.getActivos(params.puesto_id ? Number(params.puesto_id) : undefined, params.origen) };
        const { data } = await admin.from('boton_panico_eventos').select('*').eq('estado', 'activo').order('created_at', { ascending: false });
        return { ok: true, activos: data || [] };
      }
      case 'panico_metricas': {
        if (panico) return { ok: true, metricas: await panico.getMetricas() };
        const { data } = await admin.from('boton_panico_eventos').select('id, estado').limit(200);
        return { ok: true, total: (data || []).length };
      }
      case 'panico_historial': {
        if (panico) return { ok: true, historial: await panico.getHistorial({ ...(params as any) }) };
        const { data } = await admin.from('boton_panico_eventos').select('*').order('created_at', { ascending: false }).limit(25);
        return { ok: true, historial: data || [] };
      }
      case 'atender_panico': {
        if (!params.evento_id || !panico) return { ok: false, error: 'Requiere evento_id de botón de pánico.' };
        const res = await panico.atender(Number(params.evento_id), { operador_id: uid, observaciones: params.observaciones } as any);
        this.auditBg(user, 'CATORCE-PANICO', 'ATENDER_BOTON_PANICO', 'Botón de Pánico', 'boton_panico_eventos', params, res);
        return { ok: true, actionExecuted: 'ATENDER_BOTON_PANICO', result: res };
      }
      case 'cerrar_panico': {
        if (!params.evento_id || !panico) return { ok: false, error: 'Requiere evento_id de botón de pánico.' };
        const res = await panico.cerrar(Number(params.evento_id), { observaciones: params.observaciones || 'Atendido y cerrado vía CATORCE' } as any);
        this.auditBg(user, 'CATORCE-PANICO', 'CERRAR_BOTON_PANICO', 'Botón de Pánico', 'boton_panico_eventos', params, res);
        return { ok: true, actionExecuted: 'CERRAR_BOTON_PANICO', result: res };
      }
      case 'marcar_panico_falso': {
        if (!params.evento_id || !panico) return { ok: false, error: 'Requiere evento_id de botón de pánico.' };
        const res = await panico.marcarFalso(Number(params.evento_id));
        this.auditBg(user, 'CATORCE-PANICO', 'PANICO_FALSO_POSITIVO', 'Botón de Pánico', 'boton_panico_eventos', params, res);
        return { ok: true, actionExecuted: 'PANICO_FALSO_POSITIVO', result: res };
      }
      default:
        return { ok: false, error: `Acción no reconocida en alarmas/pánico: ${action}` };
    }
  }

  // =========================================================================
  // 2. COMERCIAL, COTIZACIONES & FACTURACIÓN
  // =========================================================================
  public async handleComercialYFacturacion(action: string, params: Record<string, any>, user: any): Promise<Record<string, any>> {
    const cotizaciones = this.resolveService<CotizacionesService>(CotizacionesService);
    const facturacion = this.resolveService<FacturacionService>(FacturacionService);
    const admin = this.supabase.getSupabaseAdminClient();
    const uid = this.getUserId(user);

    switch (action) {
      case 'listar_cotizaciones': {
        if (cotizaciones) return { ok: true, cotizaciones: await cotizaciones.findAll(params) };
        const { data } = await admin.from('cotizaciones').select('*').order('created_at', { ascending: false }).limit(25);
        return { ok: true, cotizaciones: data || [] };
      }
      case 'detalle_cotizacion': {
        if (!params.id) return { ok: false, error: 'Requiere id de cotización.' };
        if (cotizaciones) return { ok: true, cotizacion: await cotizaciones.findOne(Number(params.id)) };
        const { data } = await admin.from('cotizaciones').select('*').eq('id', Number(params.id)).maybeSingle();
        return { ok: true, cotizacion: data };
      }
      case 'crear_cotizacion': {
        if (!cotizaciones) return { ok: false, error: 'Servicio de cotizaciones no disponible.' };
        const res = await cotizaciones.create(params as any, user);
        this.auditBg(user, 'CATORCE-COMERCIAL', 'CREAR_COTIZACION', 'Cotizaciones', 'cotizaciones', params, res);
        return { ok: true, actionExecuted: 'CREAR_COTIZACION', cotizacion: res };
      }
      case 'aprobar_cotizacion': {
        if (!params.id || !cotizaciones) return { ok: false, error: 'Requiere id de cotización.' };
        const res = await cotizaciones.aprobar(Number(params.id), uid);
        this.auditBg(user, 'CATORCE-COMERCIAL', 'APROBAR_COTIZACION', 'Cotizaciones', 'cotizaciones', params, res);
        return { ok: true, actionExecuted: 'APROBAR_COTIZACION', result: res };
      }
      case 'enviar_cotizacion': {
        if (!params.id || !cotizaciones) return { ok: false, error: 'Requiere id de cotización.' };
        const res = await cotizaciones.enviar(Number(params.id), uid);
        this.auditBg(user, 'CATORCE-COMERCIAL', 'ENVIAR_COTIZACION', 'Cotizaciones', 'cotizaciones', params, res);
        return { ok: true, actionExecuted: 'ENVIAR_COTIZACION', result: res };
      }
      case 'convertir_cotizacion_contrato': {
        if (!params.id || !cotizaciones) return { ok: false, error: 'Requiere id de cotización.' };
        const res = await cotizaciones.convertirAContrato(Number(params.id), uid);
        this.catorceBrain.invalidateTelemetryCache();
        this.auditBg(user, 'CATORCE-COMERCIAL', 'CONVERTIR_COTIZACION_CONTRATO', 'Cotizaciones', 'contratos', params, res);
        return { ok: true, actionExecuted: 'CONVERTIR_COTIZACION_CONTRATO', result: res };
      }
      case 'listar_facturas': {
        if (facturacion) return { ok: true, facturas: await facturacion.findAll() };
        const { data } = await admin.from('facturas').select('*').order('created_at', { ascending: false }).limit(25);
        return { ok: true, facturas: data || [] };
      }
      case 'detalle_factura': {
        if (!params.id) return { ok: false, error: 'Requiere id de factura.' };
        if (facturacion) return { ok: true, factura: await facturacion.findOne(Number(params.id)) };
        const { data } = await admin.from('facturas').select('*').eq('id', Number(params.id)).maybeSingle();
        return { ok: true, factura: data };
      }
      case 'emitir_factura': {
        if (!facturacion) return { ok: false, error: 'Servicio de facturación no disponible.' };
        const res = await facturacion.emitirFactura(params as any, uid);
        this.auditBg(user, 'CATORCE-FACTURACION', 'EMITIR_FACTURA', 'Facturación', 'facturas', params, res);
        return { ok: true, actionExecuted: 'EMITIR_FACTURA', factura: res };
      }
      case 'listar_clientes_potenciales': {
        const { data } = await admin.from('clientes_potenciales').select('*').order('created_at', { ascending: false }).limit(30);
        return { ok: true, clientes_potenciales: data || [] };
      }
      case 'crear_cliente_potencial': {
        const res = await this.catorceBrain.executeUniversalPlatformOperation(
          {
            operationType: 'INSERT',
            table: 'clientes_potenciales',
            payload: params,
            comandoOriginal: 'Crear cliente potencial vía CATORCE',
          },
          user,
        );
        return res;
      }
      case 'listar_servicios': {
        const { data } = await admin.from('tipo_servicio').select('*').eq('activo', true).order('nombre', { ascending: true });
        return { ok: true, servicios: data || [] };
      }
      default:
        return { ok: false, error: `Acción no reconocida en comercial/facturación: ${action}` };
    }
  }

  // =========================================================================
  // 3. NÓMINA & SALARIOS
  // =========================================================================
  public async handleNominaYSalarios(action: string, params: Record<string, any>, user: any): Promise<Record<string, any>> {
    const nomina = this.resolveService<NominaService>(NominaService);
    const admin = this.supabase.getSupabaseAdminClient();
    const uid = this.getUserId(user);
    const now = new Date();
    const anio = Number(params.anio) || now.getFullYear();
    const mes = Number(params.mes) || now.getMonth() + 1;

    switch (action) {
      case 'listar_periodos': {
        if (nomina) return { ok: true, periodos: await nomina.getAllPeriodos() };
        const { data } = await admin.from('nomina_periodos').select('*').order('id', { ascending: false }).limit(20);
        return { ok: true, periodos: data || [] };
      }
      case 'resumen_nomina': {
        if (nomina) return { ok: true, resumen: await nomina.getSummary(anio, mes) };
        const { data } = await admin.from('nomina_empleado').select('*').limit(30);
        return { ok: true, resumen: data || [] };
      }
      case 'detalle_periodo': {
        if (!params.periodo_id) return { ok: false, error: 'Requiere periodo_id.' };
        if (nomina) return { ok: true, detalle: await nomina.getPeriodoDetalle(Number(params.periodo_id)) };
        const { data } = await admin.from('nomina_empleado').select('*').eq('periodo_id', Number(params.periodo_id));
        return { ok: true, detalle: data || [] };
      }
      case 'calcular_empleado': {
        let empleadoId = Number(params.empleado_id);
        if (!empleadoId && params.empleado_nombre_o_cedula) {
          const resolved = await this.catorceBrain.resolveEntityIds({ empleado_nombre_o_cedula: String(params.empleado_nombre_o_cedula) });
          empleadoId = Number(resolved.empleado?.id);
        }
        if (!empleadoId || !nomina) return { ok: false, error: 'Requiere empleado_id o nombre/cédula del empleado.' };
        return { ok: true, calculo: await nomina.calcularNominaEmpleado(empleadoId, anio, mes) };
      }
      case 'generar_nomina': {
        if (!nomina) return { ok: false, error: 'Servicio de nómina no disponible.' };
        const res = await nomina.generarNomina(anio, mes, uid);
        this.auditBg(user, 'CATORCE-NOMINA', 'GENERAR_NOMINA', 'Nómina', 'nomina_periodos', { anio, mes }, res);
        return { ok: true, actionExecuted: 'GENERAR_NOMINA', result: res };
      }
      case 'recalcular_nomina': {
        if (!params.periodo_id || !nomina) return { ok: false, error: 'Requiere periodo_id.' };
        const res = await nomina.recalculatePeriod(Number(params.periodo_id), uid);
        this.auditBg(user, 'CATORCE-NOMINA', 'RECALCULAR_NOMINA', 'Nómina', 'nomina_periodos', params, res);
        return { ok: true, actionExecuted: 'RECALCULAR_NOMINA', result: res };
      }
      case 'cerrar_periodo': {
        if (!params.periodo_id || !nomina) return { ok: false, error: 'Requiere periodo_id.' };
        const res = await nomina.closePeriod(Number(params.periodo_id), uid);
        this.auditBg(user, 'CATORCE-NOMINA', 'CERRAR_PERIODO_NOMINA', 'Nómina', 'nomina_periodos', params, res);
        return { ok: true, actionExecuted: 'CERRAR_PERIODO_NOMINA', result: res };
      }
      case 'registrar_novedad_nomina': {
        if (!nomina) return { ok: false, error: 'Servicio de nómina no disponible.' };
        const res = await nomina.registrarNovedad(params);
        this.auditBg(user, 'CATORCE-NOMINA', 'REGISTRAR_NOVEDAD_NOMINA', 'Nómina', 'nomina_novedades', params, res);
        return { ok: true, actionExecuted: 'REGISTRAR_NOVEDAD_NOMINA', result: res };
      }
      case 'listar_deducciones': {
        if (nomina) return { ok: true, deducciones: await nomina.listarDeducciones() };
        const { data } = await admin.from('nomina_deducciones').select('*');
        return { ok: true, deducciones: data || [] };
      }
      case 'listar_salarios': {
        const { data } = await admin.from('salarios').select('*').order('valor', { ascending: false });
        return { ok: true, salarios: data || [] };
      }
      case 'crear_salario': {
        return await this.catorceBrain.executeUniversalPlatformOperation(
          {
            operationType: 'INSERT',
            table: 'salarios',
            payload: params,
            comandoOriginal: 'Crear escala salarial vía CATORCE',
          },
          user,
        );
      }
      default:
        return { ok: false, error: `Acción no reconocida en nómina: ${action}` };
    }
  }

  // =========================================================================
  // 4. RONDAS, RUTAS, SUPERVISIÓN, ASISTENCIAS & GEOCERCAS
  // =========================================================================
  public async handleRondasRutasYSupervision(action: string, params: Record<string, any>, user: any): Promise<Record<string, any>> {
    const controlRondas = this.resolveService<ControlRondasService>(ControlRondasService);
    const geocercas = this.resolveService<GeocercasService>(GeocercasService);
    const asignarTurnos = this.resolveService<AsignarTurnosService>(AsignarTurnosService);
    const admin = this.supabase.getSupabaseAdminClient();
    const uid = this.getUserId(user);

    switch (action) {
      case 'dashboard_rondas': {
        if (controlRondas) return { ok: true, dashboard: await controlRondas.dashboard() };
        const { data } = await admin.from('v_rondas_puestos_resumen').select('*').limit(30);
        return { ok: true, dashboard: data || [] };
      }
      case 'rondas_en_curso': {
        if (controlRondas) return { ok: true, en_curso: await controlRondas.getEnCurso() };
        const { data } = await admin.from('rondas_ejecuciones_control').select('*').eq('estado', 'en_curso').limit(30);
        return { ok: true, en_curso: data || [] };
      }
      case 'rondas_puesto': {
        let puestoId = Number(params.puesto_id);
        if (!puestoId && params.puesto_nombre) {
          const r = await this.catorceBrain.resolveEntityIds({ puesto_nombre: String(params.puesto_nombre) });
          puestoId = Number(r.puesto?.id);
        }
        if (!puestoId || !controlRondas) return { ok: false, error: 'Requiere puesto_id o puesto_nombre.' };
        return { ok: true, rondas: await controlRondas.getPuestoControl(puestoId) };
      }
      case 'rotar_qr_ronda': {
        if (!params.punto_id || !controlRondas) return { ok: false, error: 'Requiere punto_id.' };
        const res = await controlRondas.rotateQr(Number(params.punto_id));
        this.auditBg(user, 'CATORCE-RONDAS', 'ROTAR_QR_RONDA', 'Control de Rondas', 'rondas_puntos_control', params, res);
        return { ok: true, actionExecuted: 'ROTAR_QR_RONDA', result: res };
      }
      case 'listar_rutas': {
        const { data } = await admin.from('rutas_supervision').select('*').eq('activa', true);
        return { ok: true, rutas: data || [] };
      }
      case 'ejecuciones_rutas': {
        const { data } = await admin
          .from('rutas_supervision_ejecucion')
          .select('*, ruta_asignacion:ruta_asignacion_id(*)')
          .order('fecha_inicio', { ascending: false })
          .limit(20);
        return { ok: true, ejecuciones: data || [] };
      }
      case 'ultima_ubicacion_empleado': {
        let empId = Number(params.empleado_id);
        if (!empId && params.empleado_nombre_o_cedula) {
          const r = await this.catorceBrain.resolveEntityIds({ empleado_nombre_o_cedula: String(params.empleado_nombre_o_cedula) });
          empId = Number(r.empleado?.id);
        }
        let q = admin.from('empleado_ubicaciones').select('*').order('created_at', { ascending: false }).limit(10);
        if (empId) q = q.eq('empleado_id', empId);
        const { data } = await q;
        return { ok: true, ubicaciones: data || [] };
      }
      case 'listar_geocercas': {
        if (geocercas) return { ok: true, geocercas: await geocercas.findAll() };
        const { data } = await admin.from('geocercas').select('*').limit(50);
        return { ok: true, geocercas: data || [] };
      }
      case 'evaluar_geocerca': {
        if (!geocercas || params.latitud === undefined || params.longitud === undefined) {
          return { ok: false, error: 'Requiere latitud, longitud y empleado_id.' };
        }
        return { ok: true, resultado: await geocercas.evaluar(params as any) };
      }
      case 'asistencias_hoy': {
        const hoy = new Date().toISOString().slice(0, 10);
        const [appRes, iotRes] = await Promise.all([
          admin.from('asistencias').select('*, empleado:empleado_id(nombre_completo, cedula)').gte('timestamp', `${hoy}T00:00:00`).order('timestamp', { ascending: false }).limit(40),
          admin.from('asistencia_iot_registros').select('*').gte('created_at', `${hoy}T00:00:00`).order('created_at', { ascending: false }).limit(40),
        ]);
        return { ok: true, asistencias_app: appRes.data || [], asistencias_iot: iotRes.data || [] };
      }
      case 'rotar_turnos': {
        if (!params.subpuesto_id || !asignarTurnos) return { ok: false, error: 'Requiere subpuesto_id.' };
        const res = await asignarTurnos.rotarTurnos(Number(params.subpuesto_id), uid, params.desde, params.hasta);
        this.catorceBrain.invalidateTelemetryCache();
        this.auditBg(user, 'CATORCE-TURNOS', 'ROTAR_TURNOS', 'Turnos', 'turnos', params, res);
        return { ok: true, actionExecuted: 'ROTAR_TURNOS', result: res };
      }
      case 'regenerar_turnos': {
        if (!params.subpuesto_id || !asignarTurnos) return { ok: false, error: 'Requiere subpuesto_id.' };
        const res = await asignarTurnos.regenerarTurnos(Number(params.subpuesto_id), uid, params.fecha_inicio);
        this.catorceBrain.invalidateTelemetryCache();
        this.auditBg(user, 'CATORCE-TURNOS', 'REGENERAR_TURNOS', 'Turnos', 'turnos', params, res);
        return { ok: true, actionExecuted: 'REGENERAR_TURNOS', result: res };
      }
      default:
        return { ok: false, error: `Acción no reconocida en rondas/supervisión: ${action}` };
    }
  }

  // =========================================================================
  // 5. RADIO-OPERACIÓN, COMUNICACIONES, NOTIFICACIONES, CORREOS & CALENDARIO
  // =========================================================================
  public async handleRadioYComunicaciones(action: string, params: Record<string, any>, user: any): Promise<Record<string, any>> {
    const radio = this.resolveService<RadioOperacionService>(RadioOperacionService);
    const comms = this.resolveService<ComunicacionesService>(ComunicacionesService);
    const notif = this.resolveService<NotificacionesService>(NotificacionesService);
    const cal = this.resolveService<CalendarioService>(CalendarioService);
    const admin = this.supabase.getSupabaseAdminClient();
    const uid = this.getUserId(user);

    switch (action) {
      case 'estadisticas_radio': {
        if (radio) return { ok: true, stats: await radio.getDashboardStats() };
        const { data } = await admin.from('reportes_puestos_operativos').select('*').order('created_at', { ascending: false }).limit(15);
        return { ok: true, reportes: data || [] };
      }
      case 'listar_reportes_radio': {
        if (radio) return { ok: true, reportes: await radio.findAllReportes(params as any) };
        const { data } = await admin.from('reportes_puestos_operativos').select('*').order('created_at', { ascending: false }).limit(20);
        return { ok: true, reportes: data || [] };
      }
      case 'crear_reporte_radio': {
        if (!radio) return { ok: false, error: 'Servicio de radio-operación no disponible.' };
        const res = await radio.createReporte(params as any, uid);
        this.auditBg(user, 'CATORCE-RADIO', 'CREAR_REPORTE_RADIO', 'Radio Operación', 'reportes_puestos_operativos', params, res);
        return { ok: true, actionExecuted: 'CREAR_REPORTE_RADIO', reporte: res };
      }
      case 'marcar_chequeo_radio': {
        if (!params.reporte_id || !radio) return { ok: false, error: 'Requiere reporte_id y datos del chequeo.' };
        const res = await radio.marcarChequeo(Number(params.reporte_id), params as any, uid);
        this.auditBg(user, 'CATORCE-RADIO', 'MARCAR_CHEQUEO_RADIO', 'Radio Operación', 'reporte_puestos_chequeos', params, res);
        return { ok: true, actionExecuted: 'MARCAR_CHEQUEO_RADIO', result: res };
      }
      case 'cerrar_reporte_radio': {
        if (!params.reporte_id || !radio) return { ok: false, error: 'Requiere reporte_id.' };
        const res = await radio.cerrarReporte(Number(params.reporte_id), String(params.firma || 'CATORCE-IA'), uid);
        this.auditBg(user, 'CATORCE-RADIO', 'CERRAR_REPORTE_RADIO', 'Radio Operación', 'reportes_puestos_operativos', params, res);
        return { ok: true, actionExecuted: 'CERRAR_REPORTE_RADIO', result: res };
      }
      case 'enviar_email': {
        if (!comms || !params.destinatarios || !params.asunto || !params.cuerpo) {
          return { ok: false, error: 'Requiere destinatarios (array o string), asunto y cuerpo.' };
        }
        const dest = Array.isArray(params.destinatarios)
          ? params.destinatarios
          : String(params.destinatarios).split(',').map((s) => s.trim()).filter(Boolean);
        const res = await comms.enviarEmail(dest, String(params.asunto), String(params.cuerpo));
        this.auditBg(user, 'CATORCE-COMMS', 'ENVIAR_EMAIL', 'Comunicaciones', 'comunicaciones_historial', { dest, asunto: params.asunto }, res);
        return { ok: true, actionExecuted: 'ENVIAR_EMAIL', result: res };
      }
      case 'enviar_whatsapp': {
        if (!comms || !params.numero || !params.mensaje) {
          return { ok: false, error: 'Requiere numero y mensaje para WhatsApp.' };
        }
        const res = await comms.enviarWhatsApp(String(params.numero), String(params.mensaje));
        this.auditBg(user, 'CATORCE-COMMS', 'ENVIAR_WHATSAPP', 'Comunicaciones', 'comunicaciones_historial', { numero: params.numero }, res);
        return { ok: true, actionExecuted: 'ENVIAR_WHATSAPP', result: res };
      }
      case 'disparar_notificacion': {
        if (!notif || !params.codigo_evento) return { ok: false, error: 'Requiere codigo_evento y datos.' };
        const res = await notif.dispararEvento(String(params.codigo_evento), params.datos || params);
        this.auditBg(user, 'CATORCE-NOTIF', 'DISPARAR_NOTIFICACION', 'Notificaciones', 'notificaciones_envios', params, res);
        return { ok: true, actionExecuted: 'DISPARAR_NOTIFICACION', result: res };
      }
      case 'listar_eventos_calendario': {
        if (cal) return { ok: true, eventos: await cal.findEventos(params.usuario_id ? Number(params.usuario_id) : undefined) };
        const { data } = await admin.from('calendario_eventos').select('*').order('fecha_inicio', { ascending: true }).limit(25);
        return { ok: true, eventos: data || [] };
      }
      case 'crear_evento_calendario': {
        if (!cal) return { ok: false, error: 'Servicio de calendario no disponible.' };
        const res = await cal.createEvento({ ...params, usuario_id: params.usuario_id || uid } as any);
        this.auditBg(user, 'CATORCE-CALENDARIO', 'CREAR_EVENTO_CALENDARIO', 'Calendario', 'calendario_eventos', params, res);
        return { ok: true, actionExecuted: 'CREAR_EVENTO_CALENDARIO', evento: res };
      }
      case 'festivos': {
        if (cal) return { ok: true, festivos: await cal.findFestivos(params.anio ? Number(params.anio) : undefined) };
        const { data } = await admin.from('festivos_colombia').select('*').limit(30);
        return { ok: true, festivos: data || [] };
      }
      case 'listar_correos_corporativos': {
        const { data } = await admin.from('correos_corporativos').select('*').limit(50);
        return { ok: true, correos: data || [] };
      }
      default:
        return { ok: false, error: `Acción no reconocida en radio/comunicaciones: ${action}` };
    }
  }

  // =========================================================================
  // 6. VISITANTES, RESIDENTES, LISTAS DE ACCESO, VISITAS TÉCNICAS & SEDES
  // =========================================================================
  public async handleVisitantesResidentesYListas(action: string, params: Record<string, any>, user: any): Promise<Record<string, any>> {
    const listas = this.resolveService<ListasAccesoService>(ListasAccesoService);
    const visitantes = this.resolveService<VisitantesService>(VisitantesService);
    const visitasReg = this.resolveService<VisitasRegistroService>(VisitasRegistroService);
    const residentes = this.resolveService<ResidentesService>(ResidentesService);
    const admin = this.supabase.getSupabaseAdminClient();
    const uid = this.getUserId(user);

    switch (action) {
      case 'verificar_documento_lista': {
        if (!params.documento) return { ok: false, error: 'Requiere documento.' };
        if (listas) return { ok: true, resultado: await listas.verificarDocumento(String(params.documento), params.puesto_id ? Number(params.puesto_id) : undefined) };
        const { data } = await admin.from('listas_acceso').select('*').eq('documento', String(params.documento)).eq('activo', true);
        return { ok: true, coincidencias: data || [] };
      }
      case 'verificar_placa_lista': {
        if (!params.placa) return { ok: false, error: 'Requiere placa.' };
        if (listas) return { ok: true, resultado: await listas.verificarPlaca(String(params.placa), params.puesto_id ? Number(params.puesto_id) : undefined) };
        const { data } = await admin.from('listas_acceso').select('*').ilike('placa', String(params.placa)).eq('activo', true);
        return { ok: true, coincidencias: data || [] };
      }
      case 'listar_listas_acceso': {
        if (listas) return { ok: true, registros: await listas.findAll(params as any) };
        const { data } = await admin.from('listas_acceso').select('*').eq('activo', true).limit(40);
        return { ok: true, registros: data || [] };
      }
      case 'crear_lista_acceso': {
        if (!listas) return { ok: false, error: 'Servicio de listas de acceso no disponible.' };
        const res = await listas.create(params as any, uid);
        this.auditBg(user, 'CATORCE-ACCESO', 'CREAR_LISTA_ACCESO', 'Listas de Acceso', 'listas_acceso', params, res);
        return { ok: true, actionExecuted: 'CREAR_LISTA_ACCESO', registro: res };
      }
      case 'desactivar_lista_acceso': {
        if (!params.id || !listas) return { ok: false, error: 'Requiere id.' };
        const res = await listas.desactivar(Number(params.id));
        this.auditBg(user, 'CATORCE-ACCESO', 'DESACTIVAR_LISTA_ACCESO', 'Listas de Acceso', 'listas_acceso', params, res);
        return { ok: true, actionExecuted: 'DESACTIVAR_LISTA_ACCESO', result: res };
      }
      case 'listar_visitantes': {
        if (visitantes) return { ok: true, visitantes: await visitantes.findAll(params.search) };
        const { data } = await admin.from('visitantes').select('*').limit(30);
        return { ok: true, visitantes: data || [] };
      }
      case 'registrar_visitante': {
        if (!visitantes) return { ok: false, error: 'Servicio de visitantes no disponible.' };
        const res = await visitantes.createOrUpdate(params as any);
        this.auditBg(user, 'CATORCE-ACCESO', 'REGISTRAR_VISITANTE', 'Visitantes', 'visitantes', params, res);
        return { ok: true, actionExecuted: 'REGISTRAR_VISITANTE', visitante: res };
      }
      case 'visitas_activas_puesto': {
        let puestoId = Number(params.puesto_id);
        if (!puestoId && params.puesto_nombre) {
          const r = await this.catorceBrain.resolveEntityIds({ puesto_nombre: String(params.puesto_nombre) });
          puestoId = Number(r.puesto?.id);
        }
        if (visitasReg && puestoId) {
          return { ok: true, activas: await visitasReg.getVisitasActivas(puestoId) };
        }
        const { data } = await admin.from('visitas_registro').select('*').is('fecha_salida', null).limit(30);
        return { ok: true, activas: data || [] };
      }
      case 'registrar_visita_ingreso': {
        if (!visitasReg) return { ok: false, error: 'Servicio de visitas-registro no disponible.' };
        const res = await visitasReg.create(params as any, uid);
        this.auditBg(user, 'CATORCE-ACCESO', 'REGISTRAR_VISITA_INGRESO', 'Visitas Registro', 'visitas_registro', params, res);
        return { ok: true, actionExecuted: 'REGISTRAR_VISITA_INGRESO', visita: res };
      }
      case 'registrar_visita_salida': {
        if (!visitasReg || !params.id) return { ok: false, error: 'Requiere id de la visita.' };
        const res = await visitasReg.registrarSalida(Number(params.id), uid, params as any);
        this.auditBg(user, 'CATORCE-ACCESO', 'REGISTRAR_VISITA_SALIDA', 'Visitas Registro', 'visitas_registro', params, res);
        return { ok: true, actionExecuted: 'REGISTRAR_VISITA_SALIDA', visita: res };
      }
      case 'listar_residentes': {
        if (residentes) return { ok: true, residentes: await residentes.findAll(params) };
        const { data } = await admin.from('residentes').select('*').limit(40);
        return { ok: true, residentes: data || [] };
      }
      case 'crear_residente': {
        if (!residentes) return { ok: false, error: 'Servicio de residentes no disponible.' };
        const res = await residentes.create(params as any);
        this.auditBg(user, 'CATORCE-RESIDENTES', 'CREAR_RESIDENTE', 'Residentes', 'residentes', params, res);
        return { ok: true, actionExecuted: 'CREAR_RESIDENTE', residente: res };
      }
      case 'visitas_tecnicas': {
        const { data } = await admin.from('visitas_tecnicas_puesto').select('*').order('created_at', { ascending: false }).limit(25);
        return { ok: true, visitas_tecnicas: data || [] };
      }
      case 'visitas_preliminares': {
        const { data } = await admin.from('visitas_preliminares').select('*').order('created_at', { ascending: false }).limit(25);
        return { ok: true, visitas_preliminares: data || [] };
      }
      case 'estudios_seguridad': {
        const { data } = await admin.from('puestos_estudios_seguridad').select('*').order('created_at', { ascending: false }).limit(25);
        return { ok: true, estudios_seguridad: data || [] };
      }
      case 'listar_sedes': {
        const { data } = await admin.from('sedes').select('*').limit(50);
        return { ok: true, sedes: data || [] };
      }
      default:
        return { ok: false, error: `Acción no reconocida en visitantes/residentes/listas: ${action}` };
    }
  }

  // =========================================================================
  // 7. TALENTO HUMANO: ASPIRANTES, MEMORANDOS, CAPACITACIONES & CONTRATOS LAB.
  // =========================================================================
  public async handleTalentoHumanoYMemorandos(action: string, params: Record<string, any>, user: any): Promise<Record<string, any>> {
    const aspirantes = this.resolveService<AspirantesService>(AspirantesService);
    const memorandos = this.resolveService<MemorandosService>(MemorandosService);
    const capacitaciones = this.resolveService<CapacitacionesService>(CapacitacionesService);
    const contratosPers = this.resolveService<ContratosPersonalService>(ContratosPersonalService);
    const admin = this.supabase.getSupabaseAdminClient();
    const uid = this.getUserId(user);

    switch (action) {
      case 'listar_aspirantes': {
        if (aspirantes) return { ok: true, aspirantes: await aspirantes.findAllAspirantes() };
        const { data } = await admin.from('aspirantes').select('*').order('created_at', { ascending: false }).limit(30);
        return { ok: true, aspirantes: data || [] };
      }
      case 'aspirantes_pendientes': {
        if (aspirantes) return { ok: true, pendientes: await aspirantes.listarPendientesCalificar() };
        const { data } = await admin.from('aspirantes_intentos_prueba').select('*').limit(30);
        return { ok: true, pendientes: data || [] };
      }
      case 'registrar_aspirante': {
        if (!aspirantes) return { ok: false, error: 'Servicio de aspirantes no disponible.' };
        const res = await aspirantes.registerAspirante(params as any);
        this.auditBg(user, 'CATORCE-RRHH', 'REGISTRAR_ASPIRANTE', 'Aspirantes', 'aspirantes', params, res);
        return { ok: true, actionExecuted: 'REGISTRAR_ASPIRANTE', aspirante: res };
      }
      case 'contratar_aspirante': {
        if (!params.aspirante_id || !aspirantes) return { ok: false, error: 'Requiere aspirante_id.' };
        const res = await aspirantes.hireAspirante(Number(params.aspirante_id), uid);
        this.catorceBrain.invalidateTelemetryCache();
        this.auditBg(user, 'CATORCE-RRHH', 'CONTRATAR_ASPIRANTE', 'Aspirantes', 'empleados', params, res);
        return { ok: true, actionExecuted: 'CONTRATAR_ASPIRANTE', result: res };
      }
      case 'listar_memorandos': {
        if (memorandos) return { ok: true, memorandos: await memorandos.findAll(params) };
        const { data } = await admin.from('memorandos').select('*').order('created_at', { ascending: false }).limit(25);
        return { ok: true, memorandos: data || [] };
      }
      case 'crear_memorando': {
        if (!memorandos) return { ok: false, error: 'Servicio de memorandos no disponible.' };
        const res = await memorandos.create(params as any, uid);
        this.auditBg(user, 'CATORCE-RRHH', 'CREAR_MEMORANDO', 'Memorandos', 'memorandos', params, res);
        return { ok: true, actionExecuted: 'CREAR_MEMORANDO', memorando: res };
      }
      case 'asignar_memorando': {
        if (!params.memorando_id || !memorandos) return { ok: false, error: 'Requiere memorando_id y empleados_ids.' };
        const res = await memorandos.assign(Number(params.memorando_id), params as any, uid);
        this.auditBg(user, 'CATORCE-RRHH', 'ASIGNAR_MEMORANDO', 'Memorandos', 'memorandos_empleados', params, res);
        return { ok: true, actionExecuted: 'ASIGNAR_MEMORANDO', result: res };
      }
      case 'enviar_memorando': {
        if (!params.memorando_id || !memorandos) return { ok: false, error: 'Requiere memorando_id.' };
        const res = await memorandos.send(Number(params.memorando_id), uid);
        this.auditBg(user, 'CATORCE-RRHH', 'ENVIAR_MEMORANDO', 'Memorandos', 'memorandos', params, res);
        return { ok: true, actionExecuted: 'ENVIAR_MEMORANDO', result: res };
      }
      case 'cerrar_memorando': {
        if (!params.memorando_id || !memorandos) return { ok: false, error: 'Requiere memorando_id.' };
        const res = await memorandos.close(Number(params.memorando_id), uid);
        this.auditBg(user, 'CATORCE-RRHH', 'CERRAR_MEMORANDO', 'Memorandos', 'memorandos', params, res);
        return { ok: true, actionExecuted: 'CERRAR_MEMORANDO', result: res };
      }
      case 'listar_capacitaciones': {
        if (capacitaciones) return { ok: true, capacitaciones: await capacitaciones.findAll() };
        const { data } = await admin.from('capacitaciones').select('*').eq('activa', true);
        return { ok: true, capacitaciones: data || [] };
      }
      case 'asignar_capacitacion': {
        if (!capacitaciones) return { ok: false, error: 'Servicio de capacitaciones no disponible.' };
        const res = await capacitaciones.asignarCapacitacion(params);
        this.auditBg(user, 'CATORCE-RRHH', 'ASIGNAR_CAPACITACION', 'Capacitaciones', 'empleado_capacitaciones', params, res);
        return { ok: true, actionExecuted: 'ASIGNAR_CAPACITACION', result: res };
      }
      case 'contratos_personal_vencimientos': {
        const hoy = new Date().toISOString().slice(0, 10);
        const en30d = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
        const { data } = await admin
          .from('contratos_personal')
          .select('*, empleado:empleado_id(id, nombre_completo, cedula)')
          .eq('estado', 'activo')
          .gte('fecha_fin', hoy)
          .lte('fecha_fin', en30d);
        return { ok: true, proximos_a_vencer: data || [] };
      }
      case 'terminar_contrato_personal': {
        if (!contratosPers || !params.contrato_id) return { ok: false, error: 'Requiere contrato_id y motivo.' };
        const res = await contratosPers.terminate(params as any, uid);
        this.catorceBrain.invalidateTelemetryCache();
        this.auditBg(user, 'CATORCE-RRHH', 'TERMINAR_CONTRATO_PERSONAL', 'Contratos Personal', 'contratos_personal', params, res);
        return { ok: true, actionExecuted: 'TERMINAR_CONTRATO_PERSONAL', result: res };
      }
      default:
        return { ok: false, error: `Acción no reconocida en talento humano: ${action}` };
    }
  }

  // =========================================================================
  // 8. INVENTARIO, DOTACIONES, ENTREGAS, PROVEEDORES & VEHÍCULOS
  // =========================================================================
  public async handleInventarioDotacionesYVehiculos(action: string, params: Record<string, any>, user: any): Promise<Record<string, any>> {
    const inv = this.resolveService<InventarioService>(InventarioService);
    const entregas = this.resolveService<EntregasInventarioService>(EntregasInventarioService);
    const vehiculos = this.resolveService<VehiculosService>(VehiculosService);
    const admin = this.supabase.getSupabaseAdminClient();
    const uid = this.getUserId(user);

    switch (action) {
      case 'alertas_stock': {
        if (inv) return { ok: true, alertas: await inv.getAlertas() };
        const { data } = await admin.from('articulos_dotacion_variantes').select('*, articulo:articulo_id(nombre)').limit(50);
        return { ok: true, variantes: (data || []).filter((v: any) => Number(v.stock_actual) <= Number(v.stock_minimo)) };
      }
      case 'registrar_movimiento_inventario': {
        if (!inv) return { ok: false, error: 'Servicio de inventario no disponible.' };
        const res = await inv.createMovimiento({ ...params, usuario_id: uid } as any);
        this.auditBg(user, 'CATORCE-LOGISTICA', 'MOVIMIENTO_INVENTARIO', 'Inventario', 'inventario_movimientos', params, res);
        return { ok: true, actionExecuted: 'MOVIMIENTO_INVENTARIO', result: res };
      }
      case 'listar_entregas_inventario': {
        if (entregas) return { ok: true, entregas: await entregas.findAll() };
        const { data } = await admin.from('entregas_inventario').select('*').order('created_at', { ascending: false }).limit(25);
        return { ok: true, entregas: data || [] };
      }
      case 'comodatos_cliente': {
        if (!params.cliente_id) return { ok: false, error: 'Requiere cliente_id.' };
        if (entregas) return { ok: true, comodatos: await entregas.findComodatosByCliente(Number(params.cliente_id)) };
        const { data } = await admin.from('inventario_cliente').select('*').eq('cliente_id', Number(params.cliente_id));
        return { ok: true, comodatos: data || [] };
      }
      case 'listar_proveedores': {
        const { data } = await admin.from('proveedores').select('*').limit(50);
        return { ok: true, proveedores: data || [] };
      }
      case 'listar_vehiculos': {
        if (vehiculos) return { ok: true, vehiculos: await vehiculos.findAll() };
        const { data } = await admin.from('vehiculos').select('*').eq('activo', true);
        return { ok: true, vehiculos: data || [] };
      }
      case 'alertas_vencimiento_vehiculos': {
        const en30d = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
        const { data } = await admin
          .from('vehiculos')
          .select('*')
          .eq('activo', true)
          .or(`soat_vencimiento.lte.${en30d},tecnomecanica_vencimiento.lte.${en30d}`);
        return { ok: true, vehiculos_por_vencer: data || [] };
      }
      default:
        return { ok: false, error: `Acción no reconocida en logística/vehículos: ${action}` };
    }
  }

  // =========================================================================
  // 9. PQRSF & ENCUESTAS
  // =========================================================================
  public async handlePqrsfYEncuestas(action: string, params: Record<string, any>, user: any): Promise<Record<string, any>> {
    const pqrsf = this.resolveService<PqrsfService>(PqrsfService);
    const admin = this.supabase.getSupabaseAdminClient();
    const uid = this.getUserId(user);

    switch (action) {
      case 'listar_pqrsf': {
        if (pqrsf) return { ok: true, pqrsf: await pqrsf.findAll(params as any) };
        const { data } = await admin.from('pqrsf').select('*').order('created_at', { ascending: false }).limit(25);
        return { ok: true, pqrsf: data || [] };
      }
      case 'crear_pqrsf': {
        if (pqrsf) {
          const res = await pqrsf.create(params as any, uid);
          this.auditBg(user, 'CATORCE-PQRSF', 'CREAR_PQRSF', 'PQRSF', 'pqrsf', params, res);
          return { ok: true, actionExecuted: 'CREAR_PQRSF', pqrsf: res };
        }
        return await this.catorceBrain.executeUniversalPlatformOperation(
          { operationType: 'INSERT', table: 'pqrsf', payload: params, comandoOriginal: 'Crear PQRSF vía CATORCE' },
          user,
        );
      }
      case 'asignar_pqrsf': {
        if (!params.id || !pqrsf) return { ok: false, error: 'Requiere id de PQRSF.' };
        const res = await pqrsf.asignar(Number(params.id), params as any, uid);
        this.auditBg(user, 'CATORCE-PQRSF', 'ASIGNAR_PQRSF', 'PQRSF', 'pqrsf_asignaciones', params, res);
        return { ok: true, actionExecuted: 'ASIGNAR_PQRSF', result: res };
      }
      case 'responder_pqrsf': {
        if (!params.id || !pqrsf) return { ok: false, error: 'Requiere id y mensaje/respuesta.' };
        const res = await pqrsf.addRespuesta(Number(params.id), { respuesta: params.respuesta || params.mensaje, ...params } as any, uid);
        this.auditBg(user, 'CATORCE-PQRSF', 'RESPONDER_PQRSF', 'PQRSF', 'pqrsf_respuestas', params, res);
        return { ok: true, actionExecuted: 'RESPONDER_PQRSF', result: res };
      }
      case 'cerrar_pqrsf': {
        if (!params.id || !pqrsf) return { ok: false, error: 'Requiere id de PQRSF.' };
        const res = await pqrsf.cerrar(Number(params.id), uid);
        this.auditBg(user, 'CATORCE-PQRSF', 'CERRAR_PQRSF', 'PQRSF', 'pqrsf', params, res);
        return { ok: true, actionExecuted: 'CERRAR_PQRSF', result: res };
      }
      case 'reabrir_pqrsf': {
        if (!params.id || !pqrsf) return { ok: false, error: 'Requiere id de PQRSF.' };
        const res = await pqrsf.reabrir(Number(params.id), uid);
        this.auditBg(user, 'CATORCE-PQRSF', 'REABRIR_PQRSF', 'PQRSF', 'pqrsf', params, res);
        return { ok: true, actionExecuted: 'REABRIR_PQRSF', result: res };
      }
      case 'listar_encuestas': {
        const { data } = await admin.from('encuestas').select('*').order('created_at', { ascending: false }).limit(20);
        return { ok: true, encuestas: data || [] };
      }
      default:
        return { ok: false, error: `Acción no reconocida en PQRSF/Encuestas: ${action}` };
    }
  }

  // =========================================================================
  // 10. BI, ANALYTICS, DOCUMENTOS, JOBS, FEATURE FLAGS & SISTEMA
  // =========================================================================
  public async handleBiReportesYSistema(action: string, params: Record<string, any>, user: any): Promise<Record<string, any>> {
    const bi = this.resolveService<BiService>(BiService);
    const analytics = this.resolveService<AnalyticsService>(AnalyticsService);
    const flags = this.resolveService<FeatureFlagsService>(FeatureFlagsService);
    const jobs = this.resolveService<JobsService>(JobsService);
    const admin = this.supabase.getSupabaseAdminClient();

    switch (action) {
      case 'kpis_bi': {
        if (bi) return { ok: true, kpis: await bi.getKpisGenerales() };
        return { ok: true, kpis: (await this.catorceBrain.getRealtimeBrainTelemetry(user)).kpis };
      }
      case 'ausentismo': {
        if (bi) return { ok: true, ausentismo: await bi.getAusentismo(params.periodo === 'semana' ? 'semana' : 'mes') };
        return { ok: false, error: 'Servicio BI no disponible.' };
      }
      case 'cumplimiento_turnos': {
        if (analytics) return { ok: true, cumplimiento: await analytics.getCumplimientoTurnos(params as any) };
        return { ok: false, error: 'Servicio Analytics no disponible.' };
      }
      case 'rondas_stats': {
        if (bi) return { ok: true, rondas: await bi.getRondasStats() };
        return { ok: false, error: 'Servicio BI no disponible.' };
      }
      case 'incidentes_stats': {
        if (bi) return { ok: true, incidentes: await bi.getIncidentesStats() };
        return { ok: false, error: 'Servicio BI no disponible.' };
      }
      case 'listar_documentos_generados': {
        const { data } = await admin.from('documentos_generados').select('*').order('created_at', { ascending: false }).limit(25);
        return { ok: true, documentos: data || [] };
      }
      case 'listar_plantillas': {
        const { data } = await admin.from('plantillas_documentos').select('id, nombre, categoria, tipo, activa').limit(40);
        return { ok: true, plantillas: data || [] };
      }
      case 'auditoria_reciente': {
        const { data } = await admin.from('auditoria').select('*').order('created_at', { ascending: false }).limit(25);
        return { ok: true, auditoria: data || [] };
      }
      case 'jobs_estado': {
        if (jobs) return { ok: true, stats: await jobs.obtenerEstadisticas(), fallidos: await jobs.listarJobs({ estado: 'failed', limit: 20 }) };
        const { data } = await admin.from('jobs').select('*').order('created_at', { ascending: false }).limit(20);
        return { ok: true, jobs: data || [] };
      }
      case 'feature_flags': {
        if (flags) return { ok: true, flags: await flags.findAll() };
        const { data } = await admin.from('feature_flags').select('*');
        return { ok: true, flags: data || [] };
      }
      case 'toggle_feature_flag': {
        if (!params.key || !flags) return { ok: false, error: 'Requiere key y enabled (boolean).' };
        const res = await flags.update(String(params.key), { enabled: Boolean(params.enabled) } as any);
        this.auditBg(user, 'CATORCE-SISTEMA', 'TOGGLE_FEATURE_FLAG', 'Feature Flags', 'feature_flags', params, res);
        return { ok: true, actionExecuted: 'TOGGLE_FEATURE_FLAG', result: res };
      }
      case 'vps_status': {
        return { ok: true, vps: await this.catorceBrain.getSystemAndVpsStatus(user) };
      }
      default:
        return { ok: false, error: `Acción no reconocida en BI/Sistema: ${action}` };
    }
  }
}
