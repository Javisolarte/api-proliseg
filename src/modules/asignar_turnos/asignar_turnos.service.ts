import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import { AsignarTurnosDto } from './dto/asignar_turnos.dto';
import { TurnosHelperService } from '../../common/helpers/turnos-helper.service';

interface Empleado {
  id: number;
  nombre_completo: string;
  [key: string]: any;
}

interface EmpleadoInfo {
  id: number; // ID de la asignacion
  empleado_id: number;
  rol_puesto: 'titular' | 'relevante';
  patron_descanso: string | null; // "4-2", "5-2"
  fecha_inicio_patron: string;
  fase_inicial: number | null; // Índice de la fase del ciclo donde empieza (0=primera fase)
  created_at: string;
  empleado: {
    id: number;
    nombre_completo: string;
    orden?: number;
    activo: boolean;
  };
}

interface DetalleTurno {
  id: number;
  plazas: number;
  hora_inicio: string | null;
  hora_fin: string | null;
  tipo: string;
  orden: number;
  dias_semana?: number[];
  aplica_festivos?: 'indiferente' | 'no_aplica' | 'solo_festivos';
  [key: string]: any;
}

@Injectable()
export class AsignarTurnosService {
  private readonly logger = new Logger(AsignarTurnosService.name);

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly turnosHelper: TurnosHelperService,
  ) { }

  /**
   * 🛠️ Helper: Normalizar etiquetas de tipos de turno (DIA -> D, NOCHE -> N, etc.)
   */
  private normalizarTipoTurno(tipo: string): string {
    const t = (tipo || '').toUpperCase().trim();
    if (t === 'D' || t === 'DIA' || t === 'DÍA' || t === 'DIURNO' || t === 'D12' || t === 'TRABAJO' || t === 'NORMAL' || t === 'OFICINA' || t === 'D9H' || t === '9H') return 'D';
    if (t === 'N' || t === 'NOCHE' || t === 'NOCTURNO' || t === 'N12' || t === 'NOCHE_FINDE' || t === 'NOCHE_FESTIVO') return 'N';
    if (t === 'M' || t === 'MAÑANA' || t === 'MANANA') return 'M';
    if (t === 'T' || t === 'TARDE') return 'T';
    if (t === 'MT' || t === 'MEDIO TIEMPO' || t === 'SABADO_CORTO' || t === '6H' || t === 'D6H' || t === '7H') return 'MT';
    if (t === 'DIS' || t === 'DISPONIBLE') return 'DIS';
    if (t === 'Z' || t === 'DESCANSO' || t === 'OFF' || t === 'Z_RELEVO') return 'Z';
    return t;
  }

  private calcularFasesAutomaticas(detalles: DetalleTurno[], guardasActivos: number): number[] {
    const guardasPorBloque = Math.max(1, Number(guardasActivos) || 1);
    const bloques: { inicio: number; largo: number; tipo: string }[] = [];

    detalles.forEach((detalle, index) => {
      const tipo = this.normalizarTipoTurno(detalle.tipo);
      const ultimo = bloques[bloques.length - 1];

      if (ultimo && ultimo.tipo === tipo) {
        ultimo.largo++;
      } else {
        bloques.push({ inicio: index, largo: 1, tipo });
      }
    });

    const fases: number[] = [];

    bloques.forEach((bloque) => {
      for (let plaza = 0; plaza < guardasPorBloque; plaza++) {
        fases.push(bloque.inicio + (plaza % bloque.largo));
      }
    });

    return fases.length > 0 ? fases : [0];
  }

  private obtenerFaseAutomatica(
    indexTitular: number,
    detalles: DetalleTurno[],
    guardasActivos: number,
  ): number {
    const fases = this.calcularFasesAutomaticas(detalles, guardasActivos);
    const cicloLength = Math.max(1, detalles.length);
    return fases[indexTitular % fases.length] % cicloLength;
  }

  /** YYYY-MM-DD en fecha local sin desfase UTC */
  private formatDateLocal(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  /**
   * 🔍 Detectar la fase correcta del ciclo leyendo el último turno REAL del mes anterior.
   * Garantiza continuidad perfecta entre meses sin depender de metadatos almacenados.
   * @returns El offset (posición en el ciclo) para el día 1 del nuevo mes, o null si no hay historial.
   */
  private async detectarFaseDesdeHistorial(
    empleadoId: number,
    subpuestoId: number,
    fechaBaseMes: Date, // Día 1 del mes a generar
    detalles: DetalleTurno[], // Array ordenado de detalles del ciclo
    configuracionId?: number,
  ): Promise<number | null> {
    const supabase = this.supabaseService.getClient();
    const cicloLength = detalles.length;

    // Calcular rango del mes anterior
    const mesAnterior = new Date(fechaBaseMes);
    mesAnterior.setMonth(mesAnterior.getMonth() - 1);
    const primerDiaMesAnt = `${mesAnterior.getFullYear()}-${String(mesAnterior.getMonth() + 1).padStart(2, '0')}-01`;
    const ultimoDiaMesAnt = new Date(fechaBaseMes.getFullYear(), fechaBaseMes.getMonth(), 0);
    const ultimoDiaMesAntStr = this.formatDateLocal(ultimoDiaMesAnt);

    // Buscar los últimos turnos del mes anterior (solo de la misma configuración para no mezclar ciclos distintos)
    let query = supabase
      .from('turnos')
      .select('fecha, tipo_turno, orden_en_ciclo')
      .eq('empleado_id', empleadoId)
      .eq('subpuesto_id', subpuestoId)
      .gte('fecha', primerDiaMesAnt)
      .lte('fecha', ultimoDiaMesAntStr)
      .order('fecha', { ascending: false })
      .limit(cicloLength * 2);

    if (configuracionId) {
      query = query.eq('configuracion_id', configuracionId);
    }

    const { data: turnosRaw, error } = await query;

    if (error || !turnosRaw || turnosRaw.length === 0) {
      return null;
    }

    // 1. Deduplicar por fecha (quedarnos con el último por día si hay varios)
    const turnosUnicosPorFecha = new Map<string, string>();
    turnosRaw.forEach(t => {
      const f = t.fecha?.split('T')[0];
      if (f && !turnosUnicosPorFecha.has(f)) {
        turnosUnicosPorFecha.set(f, this.normalizarTipoTurno(t.tipo_turno));
      }
    });

    // 2. Construir historial cronológico de los últimos N días
    // Si faltan días entre medio, el patrón igual se puede alinear
    const fechasEnRango: string[] = [];
    const tempDate = new Date(ultimoDiaMesAnt);
    for (let i = 0; i < cicloLength * 1.5; i++) {
      fechasEnRango.push(tempDate.toISOString().split('T')[0]);
      tempDate.setDate(tempDate.getDate() - 1);
      if (tempDate < new Date(primerDiaMesAnt)) break;
    }

    const historialTipos = fechasEnRango
      .reverse() // Orden cronológico
      .map(f => turnosUnicosPorFecha.get(f) || null); // null si no hubo turno ese día

    // 3. Normalizar tipos del ciclo
    const tiposCiclo = detalles.map(d => this.normalizarTipoTurno(d.tipo));

    // 4. Buscar la mejor alineación de este historial contra el ciclo
    let mejorOffset = -1;
    let mejorCoincidencias = -1;
    let totalDiasValidos = historialTipos.filter(t => t !== null).length;

    if (totalDiasValidos === 0) return null;

    for (let offset = 0; offset < cicloLength; offset++) {
      let coincidencias = 0;
      for (let j = 0; j < historialTipos.length; j++) {
        if (historialTipos[j] === null) continue; // Saltar huecos en historial
        
        const posEnCiclo = (offset + j) % cicloLength;
        if (tiposCiclo[posEnCiclo] === historialTipos[j]) {
          coincidencias++;
        }
      }
      
      if (coincidencias > mejorCoincidencias) {
        mejorCoincidencias = coincidencias;
        mejorOffset = offset;
      }
    }

    // Si la coincidencia es muy baja, no es confiable (ej: menos del 50% de los días con turno)
    if (mejorOffset === -1 || (totalDiasValidos > 1 && mejorCoincidencias < totalDiasValidos * 0.5)) {
      this.logger.warn(`⚠️ Alineación de baja confianza para empleado ${empleadoId}: ${mejorCoincidencias}/${totalDiasValidos}`);
      return null;
    }

    // El offset para el día 1 del nuevo mes es la posición siguiente a la del último día del mes anterior
    // El último día del historial es historialTipos[historialTipos.length - 1]
    const posUltimoDia = (mejorOffset + historialTipos.length - 1) % cicloLength;
    const offsetNuevoMes = (posUltimoDia + 1) % cicloLength;

    this.logger.log(`🎯 [OK] Empleado ${empleadoId} -> Historial: ${mejorCoincidencias}/${totalDiasValidos} coincid. -> OFFSET ABRIL: ${offsetNuevoMes}`);
    return offsetNuevoMes;
  }

  /**
   * 📅 Helper: Obtener festivos de Colombia
   */
  private async obtenerFestivos(fechaInicio: Date, fechaFin: Date): Promise<string[]> {
    const supabase = this.supabaseService.getClient();
    const inicioStr = fechaInicio.toISOString().split('T')[0];
    const finStr = fechaFin.toISOString().split('T')[0];

    const { data, error } = await supabase
      .from('festivos_colombia')
      .select('fecha')
      .gte('fecha', inicioStr)
      .lte('fecha', finStr);

    if (error) {
      this.logger.warn('Error obteniendo festivos, se asume calendario sin festivos.');
      return [];
    }
    return (data || []).map((f: any) => f.fecha);
  }

  /**
   * 🧠 Helper: Lógica Biológica (4-2, 5-2, 6-1)
   * Decide si el titular debe trabajar hoy basado en matemáticas de fechas.
   */
  private titularDebeTrabajar(asignacion: EmpleadoInfo, fechaObjetivo: Date): boolean {
    // Si no tiene patrón asignado, trabaja siempre que la regla del puesto lo diga.
    if (!asignacion.patron_descanso || !asignacion.fecha_inicio_patron) return true;

    const partes = asignacion.patron_descanso.split('-').map(Number);
    if (partes.length < 2) return true;

    const diasTrabajo = partes[0];
    const diasDescanso = partes[1];
    const cicloTotal = diasTrabajo + diasDescanso;

    // Normalizar a media noche para evitar errores de horas
    const fechaInicio = new Date(asignacion.fecha_inicio_patron);
    fechaInicio.setHours(0, 0, 0, 0);
    const fechaObj = new Date(fechaObjetivo);
    fechaObj.setHours(0, 0, 0, 0);

    const diffTime = fechaObj.getTime() - fechaInicio.getTime();
    const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));

    if (diffDays < 0) {
      this.logger.debug(`📅 Empleado ${asignacion.empleado_id} aún no iniciaba su patrón en fecha ${fechaObj.toISOString()}`);
      return false; // Fecha anterior al inicio del patrón
    }

    // La magia matemática:
    const diaEnCiclo = diffDays % cicloTotal;

    // Si el residuo es menor a los días de trabajo, trabaja. Si no, descansa.
    return diaEnCiclo < diasTrabajo;
  }

  /**
   * 🧩 Generar turnos basados en SUBPUESTO
   * IMPORTANTE: Ahora usa subpuesto.configuracion_id y subpuesto.guardas_activos
   * @param dto Datos de generación
   * @param empleadosManual (Opcional) Lista explícita de empleados para usar (ignora DB)
   * @param fillFromMonthStart (Opcional, default true) Si true, inserta desde el día 1. Si false, inserta solo desde fecha_inicio.
   */
  async asignarTurnos(
    dto: AsignarTurnosDto,
    empleadosManual?: Empleado[],
    fillFromMonthStart: boolean = true,
    usarHistorialPrevio: boolean = true,
  ) {
    const supabase = this.supabaseService.getClient();
    const { subpuesto_id, fecha_inicio, asignado_por } = dto;

    this.logger.log(`🔄 Iniciando generación de turnos para subpuesto ${subpuesto_id}`);

    // 🛡️ PREVENCIÓN DE DUPLICADOS — Solo limpia si el mes objetivo es FUTURO.
    // El mes actual y los meses pasados NUNCA se limpian automáticamente
    // para proteger los turnos ya ejecutados, observaciones y novedades.
    try {
      const [y_c, m_c] = fecha_inicio.split('-').map(Number);
      const hoy = new Date();
      const mesActualYear = hoy.getFullYear();
      const mesActualMes  = hoy.getMonth() + 1; // 1-indexed

      const esMesFuturo = (y_c > mesActualYear) || (y_c === mesActualYear && m_c > mesActualMes);

      if (esMesFuturo) {
        const start_c = `${y_c}-${String(m_c).padStart(2, '0')}-01`;
        const ultimoDia = new Date(y_c, m_c, 0).getDate();
        const end_c   = `${y_c}-${String(m_c).padStart(2, '0')}-${String(ultimoDia).padStart(2, '0')}`;
        const { eliminados } = await this.eliminarTurnos(subpuesto_id, start_c, end_c);
        if (eliminados > 0) {
          this.logger.log(`🧹 Limpieza previa (mes futuro ${m_c}/${y_c}): ${eliminados} turnos programados eliminados para evitar duplicados`);
        }
      } else {
        this.logger.log(`🔒 Mes ${m_c}/${y_c} es actual o pasado — NO se limpian turnos existentes. Insertando sin borrar.`);
      }
    } catch (err) {
      this.logger.warn(`⚠️ No se pudo realizar la limpieza previa: ${err.message}. Continuando generación...`);
    }

    // ✅ 0. Pre-cargar conceptos de turno para mapear
    const { data: conceptos, error: conError } = await supabase
      .from('conceptos_turno')
      .select('id, codigo, nombre');
    
    if (conError) {
      this.logger.error('Error pre-cargando conceptos de turno');
      throw conError;
    }

    const mapaConceptos = new Map<string, {id: number, nombre: string}>();
    (conceptos || []).forEach(c => mapaConceptos.set(c.codigo, {id: c.id, nombre: c.nombre}));

    // Helper interno para inferencia
    const inferirConcepto = (tipo: string) => {
      const code = this.normalizarTipoTurno(tipo);
      const conc = mapaConceptos.get(code);
      return conc ? { id: conc.id, nombre: conc.nombre } : { id: null, nombre: tipo };
    };

    // ✅ 1. Obtener subpuesto con su configuración
    const { data: subpuesto, error: subpuestoError } = await supabase
      .from('subpuestos_trabajo')
      .select(`
        *,
        puesto:puesto_id (
          id,
          nombre,
          contrato_id
        ),
        configuracion:configuracion_id (
          id,
          nombre,
          dias_ciclo,
          activo,
          tipo_proyeccion
        )
      `)
      .eq('id', subpuesto_id)
      .single();

    if (subpuestoError || !subpuesto) {
      this.logger.error(`❌ Subpuesto ${subpuesto_id} no encontrado`);
      throw new NotFoundException('Subpuesto no encontrado');
    }

    if (!subpuesto.configuracion_id) {
      throw new BadRequestException('El subpuesto no tiene configuración de turnos asignada');
    }

    if (!subpuesto.configuracion?.activo) {
      throw new BadRequestException('La configuración de turnos no está activa');
    }

    let empleados: Empleado[] = [];
    let empleadosRaw: EmpleadoInfo[] = [];

    if (empleadosManual && empleadosManual.length > 0) {
      // Usar empleados manuales si se proveen (ej: para rotación)
      empleados = empleadosManual;
      this.logger.log(`👥 Usando lista manual de ${empleados.length} empleados`);
    } else {
      // ✅ 2. Obtener empleados asignados al SUBPUESTO desde DB
      const { data: asignaciones, error: asignError } = await supabase
        .from('asignacion_guardas_puesto')
        .select(`
        id,
        empleado_id,
        rol_puesto,
        patron_descanso,
        fecha_inicio_patron,
        fase_inicial,
        created_at,
        empleado:empleado_id (
          id,
          nombre_completo,
          orden,
          activo
        )
      `)
        .eq('subpuesto_id', subpuesto_id)
        .eq('activo', true);

      if (asignError) {
        this.logger.error(`❌ Error al obtener empleados: ${asignError.message}`);
        throw asignError;
      }

      empleadosRaw = (asignaciones || [])
        .filter((a: any) => a.empleado && a.empleado.activo)
        .map((a: any) => a as EmpleadoInfo);

      empleados = empleadosRaw.map(e => e.empleado as Empleado);
    }

    if (empleados.length === 0) {
      this.logger.warn(`⚠️ No hay empleados activos asignados al subpuesto ${subpuesto.nombre}. No se generaron turnos.`);
      return {
        message: 'No hay empleados activos asignados. Se eliminaron turnos futuros pero no se generaron nuevos.',
        total_turnos: 0,
        empleados: 0,
        detalle: []
      };
    }

    // ✅ 3. VALIDAR estado de la asignación antes de generar turnos
    const validacion = await this.turnosHelper.validarAsignacionCompleta(
      subpuesto_id,
      subpuesto.guardas_activos,
      subpuesto.configuracion_id
    );

    if (!empleadosManual && !validacion.valido) {
      this.logger.warn(
        `⚠️ ${validacion.mensaje}. Se generarán turnos con los ${empleados.length} empleado(s) activo(s) asignado(s) en ${subpuesto.nombre}.`
      );
    } else {
      this.logger.log(`✅ Validación completa: ${empleados.length} empleados asignados correctamente`);
    }

    // ✅ 4. Obtener detalles de la configuración de turnos
    const { data: detalles, error: detallesError } = await supabase
      .from('turnos_detalle_configuracion')
      .select('*')
      .eq('configuracion_id', subpuesto.configuracion_id)
      .order('orden', { ascending: true });

    if (detallesError || !detalles || detalles.length === 0) {
      throw new BadRequestException('La configuración de turnos no tiene detalles definidos');
    }

    // ✅ 5. Generar turnos para el MES COMPLETO
    // Calcular el primer día del mes de la fecha de inicio para asegurar mes completo
    // fecha_inicio viene formato YYYY-MM-DD
    const [year, month, day] = fecha_inicio.split('-').map(Number);
    // Nota: month en Date es 0-indexed (0 = Enero, 11 = Diciembre)
    const fechaBase = new Date(year, month - 1, 1);

    // Calcular el último día del mes para saber cuántos días generar
    const ultimoDiaMes = new Date(year, month, 0);
    const numeroDeDiasAGenerar = ultimoDiaMes.getDate();

    // Fecha desde donde queremos INSERTAR realmente (parseo local sin desfase UTC)
    const fechaInicioInsert = new Date(year, month - 1, day, 0, 0, 0, 0);

    const festivos = await this.obtenerFestivos(fechaBase, ultimoDiaMes);
    const tipoProyeccion = subpuesto.configuracion?.tipo_proyeccion || 'ciclico';

    const turnosParaInsertar: any[] = [];

    // Detectar si es horario de oficina
    const isOficina = subpuesto.configuracion?.nombre?.toLowerCase().includes('oficina');

    const cicloLength = detalles.length;
    const guardasActivos = subpuesto.guardas_activos;

    this.logger.log(`📅 Generando turnos MENSUALES para ${empleados.length} empleados durante ${numeroDeDiasAGenerar} días (Mes: ${month}/${year})`);
    if (!fillFromMonthStart) {
      this.logger.log(`ℹ️ Modo Inserción Parcial: Solo se guardarán turnos desde ${fecha_inicio}`);
    }

    if (isOficina) {
      this.logger.log(`🏢 MODO OFICINA DETECTADO: Lunes a Viernes (8-12, 14-18) + Sábados (8-12)`);
    } else {
      this.logger.log(`🔄 Ciclo de ${cicloLength} días: ${detalles.map(d => d.tipo).join(' → ')}`);
    }
    this.logger.log(`👥 Guardas activos simultáneos: ${guardasActivos}`);
    this.logger.log(`⚙️ Estrategia: ${tipoProyeccion}`);

    if (tipoProyeccion === 'ciclico') {
      this.logger.log('🔄 Usando Estrategia Cíclica (Rotativa)');

      // 1. Separar equipo por roles
      const equipo = (empleadosRaw || []).sort((a, b) => {
        const ordenA = Number(a.empleado?.orden);
        const ordenB = Number(b.empleado?.orden);
        const tieneOrdenA = Number.isFinite(ordenA);
        const tieneOrdenB = Number.isFinite(ordenB);

        if (tieneOrdenA && tieneOrdenB && ordenA !== ordenB) return ordenA - ordenB;
        if (tieneOrdenA !== tieneOrdenB) return tieneOrdenA ? -1 : 1;
        return a.id - b.id;
      });
      const titulares = equipo.filter(e => !e.rol_puesto || e.rol_puesto === 'titular');
      const relevantes = equipo.filter(e => e.rol_puesto === 'relevante');

      const fasesAutomaticas = this.calcularFasesAutomaticas(detalles, guardasActivos);
      this.logger.log(`Fases automaticas por configuracion: ${fasesAutomaticas.join(', ')}`);

      // Mapa para rastrear huecos por día: { "[fecha]_[plaza]": { horaInc, horaFin, tipo, orden } }
      const huecosPorDia = new Map<string, any>();

      // 🔍 PRE-CALCULAR offsets desde historial real del mes anterior (solo si usarHistorialPrevio = true)
      const offsetsDesdeHistorial = new Map<number, number>();
      if (usarHistorialPrevio) {
        for (const empRaw of titulares) {
          const offsetHistorial = await this.detectarFaseDesdeHistorial(
            empRaw.empleado_id, subpuesto_id, fechaBase, detalles, subpuesto.configuracion_id
          );
          if (offsetHistorial !== null) {
            offsetsDesdeHistorial.set(empRaw.empleado_id, offsetHistorial);
          }
        }
      }

      if (offsetsDesdeHistorial.size > 0) {
        this.logger.log(`✅ Offsets detectados desde historial para ${offsetsDesdeHistorial.size}/${titulares.length} titulares`);
      }

      // 2. Generar turnos para TITULARES
      const targetYearMonth = year * 12 + (month - 1);

      // Precalcular fases y evitar colisiones causadas por historial viejo cuando hay reasignaciones/nuevos titulares
      const offsetsCalculados = titulares.map((empRaw, index) => {
        const faseManual = (empRaw.fase_inicial !== null && empRaw.fase_inicial !== undefined)
          ? parseInt(empRaw.fase_inicial.toString(), 10)
          : null;
        const tieneFaseManual = typeof faseManual === 'number' && Number.isFinite(faseManual);

        const anchorDateStr = empRaw.fecha_inicio_patron ||
                             (empRaw.created_at ? empRaw.created_at.split('T')[0].substring(0, 8) + '01' : '2026-03-01');
        const [y, mon, anchorDay] = anchorDateStr.split('-').map(Number);
        const anchorYearMonth = y * 12 + (mon - 1);

        const faseIni = tieneFaseManual
          ? faseManual!
          : this.obtenerFaseAutomatica(index, detalles, guardasActivos);

        const anchorDate = new Date(y, mon - 1, anchorDay);
        anchorDate.setHours(0, 0, 0, 0);
        const diffTime = fechaBase.getTime() - anchorDate.getTime();
        const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
        const offsetPorAncla = ((faseIni + diffDays) % cicloLength + cicloLength) % cicloLength;

        const usarFaseManualExplicita = tieneFaseManual && anchorYearMonth >= targetYearMonth;
        const offsetHistorial = (usarHistorialPrevio && !usarFaseManualExplicita)
          ? offsetsDesdeHistorial.get(empRaw.empleado_id)
          : undefined;

        return {
          offsetHistorial,
          offsetPorAncla,
          usarFaseManualExplicita,
          anchorDateStr,
          faseIni,
        };
      });

      // Si usar historial genera colisión entre titulares en el mismo ciclo (ej. un guarda nuevo y otro con historial previo),
      // descartar el historial para todo el equipo y usar las fases configuradas/automáticas limpias.
      const offsetsFinalesSiHistorial = offsetsCalculados.map(c =>
        c.offsetHistorial !== undefined ? c.offsetHistorial : c.offsetPorAncla
      );
      const hayColisionHistorial = offsetsCalculados.some(c => c.offsetHistorial !== undefined) &&
        new Set(offsetsFinalesSiHistorial).size < Math.min(titulares.length, cicloLength) &&
        new Set(offsetsCalculados.map(c => c.offsetPorAncla)).size > new Set(offsetsFinalesSiHistorial).size;

      if (hayColisionHistorial) {
        this.logger.warn(`⚠️ Colisión detectada al mezclar historial previo con fases nuevas en subpuesto ${subpuesto_id}. Usando ancla/fase limpia para evitar turnos duplicados.`);
      }

      titulares.forEach((empRaw, index) => {
        const empleado = empRaw.empleado;
        const calc = offsetsCalculados[index];
        let offsetPersonalizado: number;

        if (!hayColisionHistorial && calc.offsetHistorial !== undefined) {
          offsetPersonalizado = calc.offsetHistorial;
          this.logger.log(`👤 TITULAR: ${empleado.nombre_completo} -> OFFSET DESDE HISTORIAL: ${offsetPersonalizado} (continuidad garantizada)`);
        } else {
          offsetPersonalizado = calc.offsetPorAncla;
          this.logger.log(`👤 TITULAR: ${empleado.nombre_completo} -> ANCLA: ${calc.anchorDateStr} -> FASE: ${calc.faseIni} -> OFFSET MES: ${offsetPersonalizado} (${calc.usarFaseManualExplicita ? 'fase manual explícita' : 'cálculo por ancla/ciclo'})`);
        }

        const offsetInicial = offsetPersonalizado;

        for (let dia = 0; dia < numeroDeDiasAGenerar; dia++) {
          const fechaTurno = new Date(fechaBase);
          fechaTurno.setDate(fechaTurno.getDate() + dia);
          const fechaStr = this.formatDateLocal(fechaTurno);

          // Detección de salto de día para inserción parcial
          let skipInsert = false;
          if (!fillFromMonthStart) {
            const check = new Date(fechaTurno); check.setHours(0, 0, 0, 0);
            if (check < fechaInicioInsert) skipInsert = true;
          }

          const diaSemana = fechaTurno.getDay();
          const esFestivo = festivos.includes(fechaStr);
          const diaDelCiclo = (dia + offsetInicial) % cicloLength;
          const detalle = detalles[diaDelCiclo];
          let tipoTurno = detalle.tipo?.toUpperCase() || 'NORMAL';
          if (detalle.aplica_festivos === 'no_aplica' && (diaSemana === 0 || esFestivo)) {
            tipoTurno = 'DESCANSO';
          }
          const esDescanso = tipoTurno === 'DESCANSO' || tipoTurno === 'Z';
          const plazaNo = (index % guardasActivos) + 1;

          if (isOficina) {
            if (!skipInsert) {
              const esDescansoOficina = diaSemana === 0 || esFestivo;
              const esMedioTiempoEmp = empRaw.patron_descanso === 'MT' || (empleado.nombre_completo || '').toUpperCase().includes('OSCAR JAVIER SOLARTE');
              const esSabado = diaSemana === 6;

              let tipoOficina = 'DIA';
              let hIni: string | null = '08:00:00';
              let hFin: string | null = '18:00:00';
              if (esDescansoOficina) {
                tipoOficina = 'DESCANSO';
                hIni = null;
                hFin = null;
              } else if (esSabado || esMedioTiempoEmp) {
                tipoOficina = 'MEDIO TIEMPO';
                hIni = '08:00:00';
                hFin = '12:00:00';
              }

              const conceptoInfoOficina = inferirConcepto(tipoOficina);
              turnosParaInsertar.push({
                empleado_id: empleado.id,
                puesto_id: subpuesto.puesto_id,
                subpuesto_id: subpuesto_id,
                fecha: fechaStr,
                hora_inicio: hIni,
                hora_fin: hFin,
                tipo_turno: conceptoInfoOficina.nombre,
                concepto_id: conceptoInfoOficina.id,
                configuracion_id: subpuesto.configuracion_id,
                orden_en_ciclo: diaSemana,
                plaza_no: 1,
                grupo: 'OFICINA',
                asignado_por,
                estado_turno: 'programado',
              });
            }
          } else {
            // LÓGICA CÍCLICA REGULAR
            if (esDescanso && detalle.aplica_festivos !== 'no_aplica') {
              const key = `${fechaStr}_${index}`;
              if (!huecosPorDia.has(key)) {
                huecosPorDia.set(key, {
                  fecha: fechaStr,
                  plaza: plazaNo,
                  titularNombre: empleado.nombre_completo,
                  hora_inicio: detalle.hora_inicio,
                  hora_fin: detalle.hora_fin,
                  orden: detalle.orden
                });
              }
            }

            if (!skipInsert) {
              const conceptoInfoCiclo = inferirConcepto(tipoTurno);
              turnosParaInsertar.push({
                empleado_id: empleado.id,
                puesto_id: subpuesto.puesto_id,
                subpuesto_id: subpuesto_id,
                fecha: fechaStr,
                hora_inicio: esDescanso ? null : detalle.hora_inicio,
                hora_fin: esDescanso ? null : detalle.hora_fin,
                tipo_turno: conceptoInfoCiclo.nombre,
                concepto_id: conceptoInfoCiclo.id,
                configuracion_id: subpuesto.configuracion_id,
                orden_en_ciclo: detalle.orden,
                plaza_no: plazaNo,
                grupo: `GRUPO_${Math.floor(index / guardasActivos) + 1}`,
                asignado_por,
                estado_turno: 'programado',
              });
            }
          }
        }
      });

      // 3. Generar turnos para RELEVANTES (Llenar huecos reales no cubiertos por otros titulares)
      if (relevantes.length > 0 && huecosPorDia.size > 0 && !isOficina) {
        this.logger.log(`🔍 Evaluando ${huecosPorDia.size} descansos con ${relevantes.length} relevantes`);

        // Identificar qué tipos de turnos laborales existen en el ciclo (D, N, M, T) y sus horarios base
        const turnosLaboralesCiclo = new Map<string, { hora_inicio: string | null; hora_fin: string | null; rawTipo: string }>();
        detalles.forEach(d => {
          const norm = this.normalizarTipoTurno(d.tipo);
          if (norm !== 'Z' && !turnosLaboralesCiclo.has(norm)) {
            turnosLaboralesCiclo.set(norm, { hora_inicio: d.hora_inicio, hora_fin: d.hora_fin, rawTipo: d.tipo });
          }
        });

        const huecosOrdenados = Array.from(huecosPorDia.values()).sort((a, b) => {
          if (a.fecha !== b.fecha) return a.fecha.localeCompare(b.fecha);
          return a.plaza - b.plaza;
        });

        let relCounter = 0;
        huecosOrdenados.forEach((hueco) => {
          const fechaHueco = new Date(hueco.fecha + 'T00:00:00');
          if (!fillFromMonthStart && fechaHueco < fechaInicioInsert) return;

          // Verificar qué turnos laborales ya están cubiertos en hueco.fecha en este subpuesto
          const cubiertosHoy = new Set<string>();
          turnosParaInsertar.forEach(t => {
            if (t.fecha === hueco.fecha) {
              const norm = this.normalizarTipoTurno(t.tipo_turno);
              if (norm !== 'Z') cubiertosHoy.add(norm);
            }
          });

          // Buscar cuál turno laboral del ciclo falta cubrir hoy
          let turnoFaltante: { norm: string; hora_inicio: string | null; hora_fin: string | null; rawTipo: string } | null = null;
          for (const [norm, info] of turnosLaboralesCiclo.entries()) {
            if (!cubiertosHoy.has(norm)) {
              turnoFaltante = { norm, ...info };
              break;
            }
          }

          // Si todos los turnos laborales del ciclo ya están cubiertos hoy por los demás titulares, no se requiere relevo hoy
          if (!turnoFaltante) return;

          const relevante = relevantes[relCounter % relevantes.length];
          relCounter++;

          const conceptoInfoVisual = inferirConcepto(turnoFaltante.rawTipo);

          turnosParaInsertar.push({
            empleado_id: relevante.empleado_id,
            puesto_id: subpuesto.puesto_id,
            subpuesto_id: subpuesto_id,
            fecha: hueco.fecha,
            hora_inicio: turnoFaltante.hora_inicio || hueco.hora_inicio,
            hora_fin: turnoFaltante.hora_fin || hueco.hora_fin,
            tipo_turno: conceptoInfoVisual.nombre,
            concepto_id: conceptoInfoVisual.id,
            configuracion_id: subpuesto.configuracion_id,
            orden_en_ciclo: hueco.orden,
            plaza_no: hueco.plaza,
            grupo: 'RELEVO',
            asignado_por,
            estado_turno: 'programado',
            observaciones: `Cubre descanso de ${hueco.titularNombre || 'Titular'}`
          });
        });
      }
    } else {
      // ===========================================================================
      // 🟢 ESTRATEGIA NUEVA (REGLAS SEMANALES + INTELIGENCIA BIOLÓGICA)
      // ===========================================================================
      this.logger.log('🧠 Usando Estrategia Inteligente (Reglas + Turneros)');

      const equipo = (empleadosRaw || []).sort((a, b) => {
        const ordenA = Number(a.empleado?.orden);
        const ordenB = Number(b.empleado?.orden);
        const tieneOrdenA = Number.isFinite(ordenA);
        const tieneOrdenB = Number.isFinite(ordenB);

        if (tieneOrdenA && tieneOrdenB && ordenA !== ordenB) return ordenA - ordenB;
        if (tieneOrdenA !== tieneOrdenB) return tieneOrdenA ? -1 : 1;
        return a.id - b.id;
      });
      const titulares = equipo.filter(e => !e.rol_puesto || e.rol_puesto === 'titular');
      const relevantes = equipo.filter(e => e.rol_puesto === 'relevante');

      for (let dia = 0; dia < numeroDeDiasAGenerar; dia++) {
        const fechaActual = new Date(fechaBase);
        fechaActual.setDate(fechaActual.getDate() + dia);

        if (!fillFromMonthStart) {
          const check = new Date(fechaActual); check.setHours(0, 0, 0, 0);
          if (check < fechaInicioInsert) continue;
        }

        const fechaStr = fechaActual.toISOString().split('T')[0];
        const diaSemana = fechaActual.getDay(); // 0=Dom
        const esFestivo = festivos.includes(fechaStr);

        // PASO A: ¿Qué reglas aplican hoy?
        const reglasDeHoy = detalles.filter(regla => {
          if (regla.aplica_festivos === 'no_aplica' && esFestivo) return false;
          if (regla.aplica_festivos === 'solo_festivos' && !esFestivo) return false;
          if (regla.dias_semana && Array.isArray(regla.dias_semana)) {
            if (!regla.dias_semana.includes(diaSemana)) return false;
          }
          return true;
        });

        // PASO B: Llenar plazas
        reglasDeHoy.forEach((regla) => {
          for (let plaza = 0; plaza < guardasActivos; plaza++) {
            let candidato: EmpleadoInfo | null = null;
            let grupo = 'TITULAR';
            let observaciones: string | null = null;
            let asignado = false;

            const titular = titulares.length > 0 ? titulares[plaza % titulares.length] : null;

            if (titular) {
              if (this.titularDebeTrabajar(titular, fechaActual)) {
                candidato = titular;
                grupo = 'TITULAR';
                asignado = true;
              } else if (relevantes.length > 0) {
                const indexTurnero = (dia + plaza) % relevantes.length;
                candidato = relevantes[indexTurnero];
                grupo = 'RELEVO';
                observaciones = `Cubre descanso de ${titular.empleado.nombre_completo}`;
                asignado = true;
              }
            } else if (relevantes.length > 0) {
              candidato = relevantes[(dia + plaza) % relevantes.length];
              grupo = 'RELEVO_PURO';
              asignado = true;
            }

            if (asignado && candidato) {
              const conceptoInfoRegla = inferirConcepto(regla.tipo);
              turnosParaInsertar.push({
                empleado_id: candidato.empleado_id,
                puesto_id: subpuesto.puesto_id,
                subpuesto_id: subpuesto_id,
                fecha: fechaStr,
                hora_inicio: regla.hora_inicio,
                hora_fin: regla.hora_fin,
                tipo_turno: conceptoInfoRegla.nombre,
                concepto_id: conceptoInfoRegla.id,
                configuracion_id: subpuesto.configuracion_id,
                orden_en_ciclo: diaSemana,
                plaza_no: plaza + 1,
                grupo: grupo,
                asignado_por,
                estado_turno: 'programado',
                observaciones: observaciones
              });
            }
          }
        });
      }
    }

    // ✅ 6. DEDUPLICACIÓN EN MEMORIA antes de insertar (capa de seguridad en aplicación)
    // Clave única: empleado_id + subpuesto_id + fecha
    // Si el mismo par ya se generó en el loop (por bug de configuración), se descarta el segundo.
    const keyTurnoEmpleadoDia = (t: any) =>
      `${t.empleado_id}_${t.subpuesto_id ?? 'null'}_${String(t.fecha).split('T')[0]}`;

    const dedupMap = new Map<string, any>();
    for (const t of turnosParaInsertar) {
      const key = keyTurnoEmpleadoDia(t);
      if (!dedupMap.has(key)) {
        dedupMap.set(key, t);
      } else {
        this.logger.warn(`⚠️ Turno duplicado descartado en memoria: emp=${t.empleado_id} sub=${t.subpuesto_id} fecha=${t.fecha}`);
      }
    }
    const turnosUnicos = Array.from(dedupMap.values());

    if (turnosUnicos.length < turnosParaInsertar.length) {
      this.logger.warn(`🔒 Deduplicación: ${turnosParaInsertar.length - turnosUnicos.length} turnos duplicados eliminados antes de insertar`);
    }

    let turnosAInsertar = turnosUnicos;
    let omitidosPorExistir = 0;

    if (turnosUnicos.length > 0) {
      const fechas = turnosUnicos.map(t => String(t.fecha).split('T')[0]).sort();
      const fechaMin = fechas[0];
      const fechaMax = fechas[fechas.length - 1];

      const { data: turnosExistentes, error: existentesError } = await supabase
        .from('turnos')
        .select('empleado_id, subpuesto_id, fecha')
        .eq('subpuesto_id', subpuesto_id)
        .gte('fecha', fechaMin)
        .lte('fecha', fechaMax)
        .not('empleado_id', 'is', null);

      if (existentesError) {
        this.logger.error(`❌ Error verificando turnos existentes: ${existentesError.message}`);
        throw existentesError;
      }

      const existentesSet = new Set((turnosExistentes || []).map(keyTurnoEmpleadoDia));
      turnosAInsertar = turnosUnicos.filter(t => !existentesSet.has(keyTurnoEmpleadoDia(t)));
      omitidosPorExistir = turnosUnicos.length - turnosAInsertar.length;

      if (omitidosPorExistir > 0) {
        this.logger.warn(`ℹ️ ${omitidosPorExistir} turnos ya existian y no se duplicaron`);
      }
    }

    // Insertar en lotes de 500 para evitar timeouts
    const INSERT_BATCH = 500;
    let turnosInsertados = 0;
    if (turnosAInsertar.length > 0) {
      for (let i = 0; i < turnosAInsertar.length; i += INSERT_BATCH) {
        const batch = turnosAInsertar.slice(i, i + INSERT_BATCH);
        const { error: insertError } = await supabase
          .from('turnos')
          .insert(batch);

        if (insertError) {
          this.logger.error(`❌ Error insertando turnos (lote ${Math.floor(i/INSERT_BATCH)+1}): ${insertError.message}`);
          throw insertError;
        }

        turnosInsertados += batch.length;
      }
    }

    // ✅ 7. Registrar en log de generación
    try {
      await supabase.from('turnos_generacion_log').insert({
        puesto_id: subpuesto.puesto_id,
        subpuesto_id: subpuesto_id,
        configuracion_id: subpuesto.configuracion_id,
        mes: fechaBase.getMonth() + 1,
        año: fechaBase.getFullYear(),
        generado_por: asignado_por,
        descripcion: `Generados ${turnosInsertados} turnos para ${empleados.length} empleados con ${guardasActivos} activos (incluye descansos)`,
      });
    } catch (logError) {
      this.logger.warn('⚠️ No se pudo registrar el log de generación, pero los turnos se insertaron.');
    }

    this.logger.log(`✅ ${turnosInsertados} turnos generados exitosamente`);
    this.logger.log(`📊 Distribución: ${empleados.length} empleados en ${Math.ceil(empleados.length / guardasActivos)} grupos`);

    return {
      message: 'Turnos generados exitosamente',
      total_turnos: turnosInsertados,
      omitidos_por_existir: omitidosPorExistir,
      empleados: empleados.length,
      dias: numeroDeDiasAGenerar,
      guardas_activos: guardasActivos,
      grupos: Math.ceil(empleados.length / guardasActivos),
      subpuesto: subpuesto.nombre,
      configuracion: subpuesto.configuracion?.nombre
    };
  }

  /**
   * 🧠 Generación automática mensual
   * Genera turnos para todos los subpuestos que tengan configuración
   * @param mes Opcional: Mes específico a generar
   * @param año Opcional: Año específico a generar
   */
  async generarTurnosAutomaticos(mes?: number, año?: number, asignadoPor: number = 203) {
    const supabase = this.supabaseService.getClient();
    this.logger.log('🤖 Iniciando generación automática de turnos...');

    const fechaActual = new Date();
    const periodos: { mes: number, año: number }[] = [];

    if (mes && año) {
      // Si se especifica un periodo, usar ese
      periodos.push({ mes, año });
    } else {
      // Por defecto, siempre intentar generar el mes actual (por si faltan)
      periodos.push({
        mes: fechaActual.getMonth() + 1,
        año: fechaActual.getFullYear()
      });

      // Si es 25 o más, intentar generar también el mes siguiente
      if (fechaActual.getDate() >= 25) {
        const fechaProximoMes = new Date(fechaActual.getFullYear(), fechaActual.getMonth() + 1, 1);
        periodos.push({
          mes: fechaProximoMes.getMonth() + 1,
          año: fechaProximoMes.getFullYear()
        });
        this.logger.log('📅 Fin de mes detectado (>= 25). Se incluirá generación para el próximo mes.');
      }
    }

    // Obtener todos los subpuestos activos con configuración
    const { data: subpuestos, error } = await supabase
      .from('subpuestos_trabajo')
      .select(`
        id,
        nombre,
        puesto_id,
        configuracion_id,
        configuracion:configuracion_id (
          id,
          nombre,
          activo
        )
      `)
      .eq('activo', true)
      .not('configuracion_id', 'is', null);

    if (error || !subpuestos) {
      this.logger.error('❌ Error al obtener subpuestos para generación automática');
      return;
    }

    let generadosTotal = 0;
    let omitidosTotal = 0;

    for (const periodo of periodos) {
      const { mes: m, año: a } = periodo;
      this.logger.log(`📅 Procesando periodo ${m}/${a}...`);

      for (const subpuesto of subpuestos) {
        // 🔍 VERIFICACIÓN ROBUSTA: No solo ver el log, sino también si hay turnos reales
        const { data: yaGenerado } = await supabase
          .from('turnos_generacion_log')
          .select('id')
          .eq('subpuesto_id', subpuesto.id)
          .eq('mes', m)
          .eq('año', a)
          .maybeSingle();

        // Calcular fechas del periodo para verificar en la tabla de turnos
        const fechaInicioPeriodo = `${a}-${String(m).padStart(2, '0')}-01`;
        // El fin de mes no es estrictamente necesario si filtramos por subpuesto y mes/año en la query si existiera esa col, 
        // pero como 'turnos' usa 'fecha', buscaremos si hay al menos un turno en ese mes.
        const fechaFinPeriodo = `${a}-${String(m).padStart(2, '0')}-28`; // Suficiente para detectar presencia

        const ultimoDiaPeriodo = new Date(a, m, 0).getDate();
        const fechaFinPeriodoMax = `${a}-${String(m).padStart(2, '0')}-${String(ultimoDiaPeriodo).padStart(2, '0')}`;

        const { count: turnosExistentes } = await supabase
          .from('turnos')
          .select('id', { count: 'exact', head: true })
          .eq('subpuesto_id', subpuesto.id)
          .gte('fecha', fechaInicioPeriodo)
          .lte('fecha', fechaFinPeriodoMax);

        if (yaGenerado && (turnosExistentes && turnosExistentes > 10)) {
          omitidosTotal++;
          continue;
        }

        if (yaGenerado && (!turnosExistentes || turnosExistentes === 0)) {
          this.logger.warn(`⚠️ Log existe para subpuesto ${subpuesto.nombre} (${m}/${a}) pero NO se encontraron turnos. Reintentando generación...`);
        }

        try {
          // 🕒 CORRECCIÓN: Formatear fecha sin desfase de zona horaria
          const fechaInicio = `${a}-${String(m).padStart(2, '0')}-01`;

          const dto = {
            subpuesto_id: subpuesto.id,
            fecha_inicio: fechaInicio,
            asignado_por: asignadoPor, // 🔥 Usar el ID proporcionado (o 203 por defecto)
          };

          this.logger.log(`⏳ Iniciando asignación para ${subpuesto.nombre} con fecha inicio: ${fechaInicio}`);
          await this.asignarTurnos(dto as any);
          generadosTotal++;
          this.logger.log(`✅ Turnos generados para subpuesto ${subpuesto.nombre} (${m}/${a})`);
        } catch (error: any) {
          this.logger.error(`❌ Error generando turnos para subpuesto ${subpuesto.nombre} (${m}/${a}): ${error.message}`);
        }
      }
    }

    this.logger.log(`🎯 Generación automática completada: ${generadosTotal} generados, ${omitidosTotal} omitidos`);
    return { generados: generadosTotal, omitidos: omitidosTotal, periodos_procesados: periodos.length };
  }

  /**
   * 📋 Listar turnos por subpuesto
   */
  async listarTurnos(subpuesto_id: number, desde?: string, hasta?: string) {
    const supabase = this.supabaseService.getClient();

    let query = supabase
      .from('turnos')
      .select(`
        *,
        empleado:empleado_id (
          id,
          nombre_completo,
          cedula
        ),
        subpuesto:subpuesto_id (
          id,
          nombre
        )
      `)
      .eq('subpuesto_id', subpuesto_id)
      .order('fecha', { ascending: true })
      .order('hora_inicio', { ascending: true });

    if (desde) query = query.gte('fecha', desde);
    if (hasta) query = query.lte('fecha', hasta);

    const { data, error } = await query;

    if (error) {
      this.logger.error(`❌ Error listando turnos: ${error.message}`);
      throw error;
    }

    return data || [];
  }

  /**
   * 🗑️ Eliminar turnos programados de un subpuesto
   */
  async eliminarTurnos(subpuesto_id: number, desde: string, hasta: string) {
    const supabase = this.supabaseService.getClient();

    // 🛡️ RESTRICCIÓN DE SEGURIDAD: Identificar turnos con observaciones para NO borrarlos
    const { count: obsCount } = await supabase
      .from('turnos')
      .select('id', { count: 'exact', head: true })
      .eq('subpuesto_id', subpuesto_id)
      .gte('fecha', desde)
      .lte('fecha', hasta)
      .not('observaciones', 'is', null)
      .neq('observaciones', '');

    if (obsCount && obsCount > 0) {
      this.logger.warn(`⚠️ Se detectaron ${obsCount} turnos con observaciones. Estos registros NO serán eliminados para preservar la información.`);
    }

    // 0. LIMPIEZA DE DEPENDENCIAS: Desvincular de rutas de supervisión para evitar error FK
    try {
      const { data: turnosAEliminar } = await supabase
        .from('turnos')
        .select('id')
        .eq('subpuesto_id', subpuesto_id)
        .gte('fecha', desde)
        .lte('fecha', hasta)
        .or('observaciones.is.null,observaciones.eq.""'); // 🛡️ SOLO los que NO tienen observaciones


      if (turnosAEliminar && turnosAEliminar.length > 0) {
        const ids = turnosAEliminar.map(t => t.id);
        // DELETE en lugar de UPDATE NULL por constraint NOT NULL en la DB
        await supabase
          .from('rutas_supervision_asignacion')
          .delete()
          .in('turno_id', ids);

        this.logger.log(`🔗 Eliminadas ${ids.length} asignaciones de rutas vinculadas`);
      }
    } catch (err) {
      this.logger.warn(`⚠️ Error al desvincular rutas de supervisión: ${err.message}`);
    }

    // 1. Identificar turnos que tienen dependencias (rutas, asistencias, minutas, etc.)
    // Estos turnos NO se eliminarán para evitar errores de FK y pérdida de datos
    const { data: turnosConDeps } = await supabase
      .from('turnos')
      .select('id')
      .eq('subpuesto_id', subpuesto_id)
      .gte('fecha', desde)
      .lte('fecha', hasta)
      .or('estado_turno.in.(cumplido,parcial),observaciones.neq."",observaciones.not.is.null');

    // También buscar los que tienen rutas de supervisión vinculadas
    const { data: turnosConRutas } = await supabase
      .from('rutas_supervision_asignacion')
      .select('turno_id')
      .in('turno_id', (await supabase.from('turnos').select('id').eq('subpuesto_id', subpuesto_id).gte('fecha', desde).lte('fecha', hasta)).data?.map(t => t.id) || []);

    const idsBloqueados = new Set([
      ...(turnosConDeps?.map(t => t.id) || []),
      ...(turnosConRutas?.map(t => t.turno_id) || [])
    ]);

    if (idsBloqueados.size > 0) {
      this.logger.warn(`🛡️ Se omitirá la eliminación de ${idsBloqueados.size} turnos con dependencias activas (rutas, asistencias o notas).`);
    }

    // 2. Ejecutar eliminación filtrada
    const query = supabase
      .from('turnos')
      .delete()
      .eq('subpuesto_id', subpuesto_id)
      .gte('fecha', desde)
      .lte('fecha', hasta)
      .neq('tipo_turno', 'RET');

    if (idsBloqueados.size > 0) {
      query.not('id', 'in', Array.from(idsBloqueados));
    }

    const { data, error } = await query.select();

    if (error) {
      this.logger.error(`❌ Error eliminando turnos: ${error.message}`);
      throw error;
    }

    const eliminados = data?.length || 0;
    this.logger.log(`✅ ${eliminados} turnos eliminados del subpuesto ${subpuesto_id}`);

    return {
      message: `Se eliminaron ${eliminados} turnos`,
      eliminados
    };
  }

  /**
   * 🔄 Rotar turnos entre empleados (REESCRITO - REGENERACIÓN SANA)
   * 1. Obtiene empleados activos.
   * 2. Rota el orden de los empleados.
   * 3. Elimina turnos "programados" en el rango.
   * 4. Regenera turnos usando el nuevo orden pero respetando el ciclo del mes.
   */
  async rotarTurnos(subpuesto_id: number, asignado_por: number, desde?: string, hasta?: string) {
    const supabase = this.supabaseService.getClient();
    this.logger.log(`🔄 Iniciando rotación de turnos INTELIGENTE para subpuesto ${subpuesto_id}`);

    const fechaInicio = desde || new Date().toISOString().split('T')[0];
    // Si no hay fecha fin, usar fin de mes de la fecha inicio? O un valor seguro lejano?
    // Usaremos un valor lejano por defecto para limpiar todo el futuro si no se especifica 'hasta'
    const fechaFin = hasta || '2099-12-31';

    // 1. Obtener empleados activos ACTUALMENTE
    const { data: asignaciones, error: asignError } = await supabase
      .from('asignacion_guardas_puesto')
      .select(`
        empleado_id,
        empleado:empleado_id (
          id,
          nombre_completo,
          activo
        )
      `)
      .eq('subpuesto_id', subpuesto_id)
      .eq('activo', true);

    if (asignError) throw new BadRequestException('Error al obtener empleados para rotar');

    // Obtener y ordenar por ID para tener el orden base determinista
    const empleadosBase: Empleado[] = (asignaciones || [])
      .filter((a: any) => a.empleado && a.empleado.activo)
      .map((a: any) => a.empleado as Empleado)
      .sort((a, b) => a.id - b.id);

    if (empleadosBase.length < 2) {
      throw new BadRequestException('Se necesitan al menos 2 empleados para rotar turnos');
    }

    // 2. Rotar el array: El primero pasa al final, todos suben uno.
    // [A, B, C] -> [B, C, A]
    // A toma el horario de C? No.
    // En la lógica de generación: Index 0 tiene offset 0.
    // Si pasamos [B, C, A]:
    // B (idx 0) tendrá offset 0 (El horario que antes tenía A).
    // C (idx 1) tendrá offset 1 (El horario que antes tenía B).
    // A (idx 2) tendrá offset 2 (El horario que antes tenía C).
    // Resultado: B toma horario de A. C toma horario de B. A toma horario de C.
    // Esto es una rotación "hacia atrás" en asignación? O "hacia adelante"?
    // Si A quiere tomar el turno de B...
    // Si el usuario quiere "Rotar", generalmente quiere que cambien de puesto ciclicamente.
    // Esta rotación básica es suficiente.

    const primerEmpleado = empleadosBase.shift();
    if (primerEmpleado) empleadosBase.push(primerEmpleado);
    const empleadosRotados = empleadosBase;

    this.logger.log(`🔀 Orden de empleados rotado. Nuevo líder: ${empleadosRotados[0].nombre_completo}`);

    // 3. Eliminar turnos existentes en el rango
    const { eliminados } = await this.eliminarTurnos(subpuesto_id, fechaInicio, fechaFin);
    this.logger.log(`🧹 Eliminados ${eliminados} turnos antiguos para preparar regeneración rotada`);

    // 4. Regenerar con la nueva lista manual
    // IMPORTANTE: Usamos fillFromMonthStart = false para NO sobrescribir el pasado (días < fechaInicio)
    // Pero la lógica interna calculará el ciclo desde el día 1, garantizando continuidad de patrón (evita "Z Z Z")

    const resultado = await this.asignarTurnos({
      subpuesto_id,
      fecha_inicio: fechaInicio,
      asignado_por: asignado_por // Usar ID pasado por parámetro
    }, empleadosRotados, false); // false = Partial Insert

    return {
      message: '✅ Turnos rotados y regenerados exitosamente',
      turnos_regenerados: resultado.total_turnos,
      eliminados_anteriores: eliminados,
      nuevo_orden_ciclo: empleadosRotados.map(e => e.nombre_completo)
    };
  }

  /**
   * 🔄 Regenerar turnos para un subpuesto
   * Elimina y vuelve a generar los turnos desde el día 1 del mes (o desde fechaInicio si se indica)
   */
  async regenerarTurnos(subpuesto_id: number, userId: number, fechaInicio?: string) {
    this.logger.log(`♻️ Regenerando turnos para subpuesto ${subpuesto_id}`);

    const hoy = new Date();
    const primerDiaMesActual = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, '0')}-01`;
    const fechaReferencia = fechaInicio || primerDiaMesActual;

    // 🛡️ RESTRICCIÓN DE INTEGRIDAD: Validar observaciones antes de proceder a la regeneración
    const supabase = this.supabaseService.getClient();
    const { count: obsCount } = await supabase
      .from('turnos')
      .select('id', { count: 'exact', head: true })
      .eq('subpuesto_id', subpuesto_id)
      .gte('fecha', fechaReferencia)
      .lte('fecha', '2099-12-31')
      .not('observaciones', 'is', null)
      .neq('observaciones', '');

    if (obsCount && obsCount > 0) {
      this.logger.warn(`🚫 Regeneración bloqueada: ${obsCount} turnos tienen observaciones desde ${fechaReferencia}`);
      throw new BadRequestException('No es posible regenerar los turnos porque existen registros con observaciones o cambios manuales. Procesa estos cambios individualmente o elimínalos manualmente si es correcto.');
    }

    // 1. Eliminar turnos desde la fecha de referencia (por defecto día 1 del mes) en adelante
    const { eliminados } = await this.eliminarTurnos(
      subpuesto_id,
      fechaReferencia,
      '2099-12-31' // Fecha lejana
    );

    this.logger.log(`🗑️ Se eliminaron ${eliminados} turnos (desde ${fechaReferencia})`);

    // 2. Generar nuevos turnos desde fechaReferencia hasta el máximo entre (mes actual + 1) y el mes solicitado
    try {
      const [startYear, startMonth, startDay] = fechaReferencia.split('-').map(Number);
      const nextMonthDate = new Date(hoy.getFullYear(), hoy.getMonth() + 1, 1);
      const nextMonthYM = nextMonthDate.getFullYear() * 12 + (nextMonthDate.getMonth() + 1);
      const startYM = startYear * 12 + startMonth;
      const maxYM = Math.max(nextMonthYM, startYM);

      const endYear = Math.floor((maxYM - 1) / 12);
      const targetEndMonth = ((maxYM - 1) % 12) + 1;

      let currentYear = startYear;
      let currentMonth = startMonth;
      let totalGenerados = 0;
      const detallesGeneracion: { mes: string; generados: number }[] = [];

      this.logger.log(`📅 Iniciando ciclo de generación desde ${currentMonth}/${currentYear} hasta ${targetEndMonth}/${endYear}`);

      while (currentYear < endYear || (currentYear === endYear && currentMonth <= targetEndMonth)) {
        const fechaInicioMes = `${currentYear}-${String(currentMonth).padStart(2, '0')}-01`;
        
        // Para el primer mes, usamos la fechaReferencia exacta. Para los demás, el día 1.
        const isFirstMonth = currentYear === startYear && currentMonth === startMonth;
        const fechaIteracion = isFirstMonth ? fechaReferencia : fechaInicioMes;
        const shouldFillMonth = !isFirstMonth || startDay === 1;

        this.logger.log(` month 🚀 Generando mes: ${currentMonth}/${currentYear} (desde ${fechaIteracion}, fill: ${shouldFillMonth})`);

        const resultadoGeneracion = await this.asignarTurnos({
          subpuesto_id,
          fecha_inicio: fechaIteracion,
          asignado_por: userId
        }, undefined, shouldFillMonth, false); // Al regenerar manualmente, ignorar historial viejo para no arrastrar ciclos dañados

        totalGenerados += resultadoGeneracion.total_turnos;
        detallesGeneracion.push({
          mes: `${currentMonth}/${currentYear}`,
          generados: resultadoGeneracion.total_turnos
        });

        // Avanzar al siguiente mes
        if (currentMonth === 12) {
          currentMonth = 1;
          currentYear++;
        } else {
          currentMonth++;
        }
      }

      return {
        message: 'Turnos regenerados exitosamente para el periodo solicitado',
        eliminados,
        generados: totalGenerados,
        periodos: detallesGeneracion
      };

    } catch (error: any) {
      this.logger.error(`❌ Error al regenerar turnos en lote: ${error.message}`);
      throw new BadRequestException(`Error al regenerar periodos: ${error.message}`);
    }
  }

  /**
   * 🚨 ELIMINA TODOS LOS TURNOS DE UN SUBPUESTO
   * Borrado definitivo sin importar fecha ni estado
   */
  async eliminarTodosTurnos(subpuesto_id: number) {
    const supabase = this.supabaseService.getClient();
    this.logger.warn(`🚨 ELIMINANDO TODOS LOS TURNOS DEL SUBPUESTO ${subpuesto_id}`);

    // 0. LIMPIEZA DE DEPENDENCIAS
    try {
      const { data: turnosAEliminar } = await supabase
        .from('turnos')
        .select('id')
        .eq('subpuesto_id', subpuesto_id);

      if (turnosAEliminar && turnosAEliminar.length > 0) {
        const ids = turnosAEliminar.map(t => t.id);
        // DELETE asignaciones para evitar error FK (NOT NULL constraint)
        await supabase
          .from('rutas_supervision_asignacion')
          .delete()
          .in('turno_id', ids);
      }
    } catch (err) {
      this.logger.warn(`⚠️ Error al desvincular rutas de supervisión: ${err.message}`);
    }

    const { data, error } = await supabase
      .from('turnos')
      .delete()
      .eq('subpuesto_id', subpuesto_id)
      .select();

    if (error) {
      this.logger.error(`❌ Error eliminando todos los turnos: ${error.message}`);
      throw new BadRequestException(`Error eliminando turnos: ${error.message}`);
    }

    const eliminados = data?.length || 0;
    return {
      message: `Se eliminaron DEFINITIVAMENTE ${eliminados} turnos.`,
      eliminados
    };
  }

  /**
   * ⏭️ Genera los turnos del PRÓXIMO MES
   * Lo hace con base en la fecha actual (si hoy es Enero, genera Febrero)
   */
  async generarTurnosProximoMes(subpuesto_id: number, asignado_por: number) {
    // Calcular el 1 del mes siguiente
    const hoy = new Date();
    const proximoMes = new Date(hoy.getFullYear(), hoy.getMonth() + 1, 1);
    const fechaInicioStr = proximoMes.toISOString().split('T')[0];

    this.logger.log(`⏭️ Generando turnos para el próximo mes (Inicio: ${fechaInicioStr})`);

    return this.asignarTurnos({
      subpuesto_id: subpuesto_id,
      fecha_inicio: fechaInicioStr,
      asignado_por: asignado_por
    });
  }

  /**
   * 🗑️ Elimina una lista específica de turnos por sus IDs
   */
  async eliminarTurnosBatch(ids: number[]) {
    const supabase = this.supabaseService.getSupabaseAdminClient();
    this.logger.log(`🗑️ Eliminando batch de ${ids.length} turnos.`);

    // 1. Limpiar dependencias (DELETE por constraint NOT NULL)
    try {
      await supabase
        .from('rutas_supervision_asignacion')
        .delete()
        .in('turno_id', ids);
    } catch (err) {
      this.logger.warn(`⚠️ Error eliminando rutas en batch: ${err.message}`);
    }

    // 2. Eliminar
    const { data, error } = await supabase
      .from('turnos')
      .delete()
      .in('id', ids)
      .select('id');

    if (error) {
      this.logger.error(`❌ Error en borrado batch: ${error.message}`);
      throw new BadRequestException(`Error eliminando turnos: ${error.message}`);
    }

    return {
      message: `Se eliminaron exitosamente ${data?.length || 0} turnos.`,
      eliminados: data?.length || 0
    };
  }

  /**
   * ✏️ Actualiza el tipo de turno y observaciones de un turno específico
   */
  async actualizarTipoTurno(id: number, tipo_turno: string, observaciones?: string) {
    const supabase = this.supabaseService.getSupabaseAdminClient();
    
    // Buscar concepto para vincular ID y Estandarizar nombre Textual
    const { data: concepto } = await supabase
      .from('conceptos_turno')
      .select('id, nombre')
      .eq('codigo', tipo_turno)
      .single();

    const concepto_id = concepto?.id || null;
    const tipo_turno_final = concepto?.nombre || tipo_turno; // Reemplazar la letra por el nombre oficial

    const { data, error } = await supabase
      .from('turnos')
      .update({ tipo_turno: tipo_turno_final, observaciones, concepto_id })
      .eq('id', id)
      .select()
      .single();

    if (error) {
      this.logger.error(`❌ Error actualizando tipo de turno: ${error.message}`);
      throw new BadRequestException(`Error actualizando turno: ${error.message}`);
    }

    return data;
  }
}
