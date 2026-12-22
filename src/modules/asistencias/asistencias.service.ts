import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import { RegistrarEntradaDto } from './dto/registrar_entrada.dto';
import { RegistrarSalidaDto } from './dto/registrar_salida.dto';
import { UpdateAsistenciaDto, CerrarTurnoManualDto, RegistrarEntradaManualDto, RegistrarSalidaManualDto } from './dto/asistencias.dto';
import { calcularDistancia } from './utils/distancia.util';
import { GeminiService } from '../ia/gemini.service';
import { UbicacionesService } from '../ubicaciones/ubicaciones.service';
import { analizarAsistenciaIA } from './utils/ia.util';
import { getColombiaTime } from '../../common/helpers/time.helper';

@Injectable()
export class AsistenciasService {
  private readonly logger = new Logger(AsistenciasService.name);

  constructor(
    private readonly supabase: SupabaseService,
    private readonly gemini: GeminiService,
    private readonly ubicaciones: UbicacionesService,
  ) { }

  /**
   * Verificar si un empleado puede registrar asistencia.
   * El turno asignado habilita la asistencia aunque sea un reemplazo por un dia.
   */
  async verificarPermisoAsistencia(empleado_id: number, turno_id: number) {
    const db = this.supabase.getClient();

    // Obtener el turno con su subpuesto
    const { data: turno, error: turnoError } = await db
      .from('turnos')
      .select(`
        id,
        subpuesto_id,
        empleado_id,
        fecha,
        hora_inicio,
        hora_fin,
        tipo_turno,
        empleado:empleado_id(nombre_completo)
      `)
      .eq('id', turno_id)
      .single();

    if (turnoError || !turno) {
      throw new NotFoundException('Turno no encontrado');
    }

    // Verificar que el turno pertenece al empleado
    if (turno.empleado_id !== empleado_id) {
      throw new BadRequestException('Este turno no pertenece al empleado');
    }

    // La asignacion fija es informativa: un turno del dia tambien habilita reemplazos.
    const { data: asignacion, error: asignError } = await db
      .from('asignacion_guardas_puesto')
      .select('id, activo')
      .eq('empleado_id', empleado_id)
      .eq('subpuesto_id', turno.subpuesto_id)
      .eq('activo', true)
      .limit(1)
      .maybeSingle();

    if (asignError) {
      this.logger.error(`Error verificando asignaciÃ³n: ${asignError.message}`);
      throw asignError;
    }
    // Normalizar empleado (por si Supabase devuelve array)
    const empData = Array.isArray(turno.empleado) ? turno.empleado[0] : turno.empleado;
    const empleadoInfo = {
      id: turno.empleado_id,
      nombre: empData?.nombre_completo || 'Empleado'
    };

    return { turno, asignacion: asignacion || null, empleado: empleadoInfo };
  }

  // ============================================================
  // ðŸšª REGISTRAR ENTRADA
  // ============================================================
  // ============================================================
  // ðŸšª REGISTRAR ENTRADA
  // ============================================================
  async registrarEntrada(dto: RegistrarEntradaDto) {
    const db = this.supabase.getClient();

    // 1. Verificar permiso y datos bÃ¡sicos
    const { turno, empleado } = await this.verificarPermisoAsistencia(dto.empleado_id, dto.turno_id);

    // 2. Verificar duplicados en turnos_asistencia
    const { data: asistenciaExistente } = await db
      .from('turnos_asistencia')
      .select('id, hora_entrada')
      .eq('turno_id', dto.turno_id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (asistenciaExistente && asistenciaExistente.hora_entrada) {
      throw new BadRequestException('Ya existe un registro de entrada para este turno.');
    }

    // 3. Verificar ventana de tiempo (20 minutos antes)
    const now = getColombiaTime();
    const [h, m, s] = (turno.hora_inicio || '00:00:00').split(':');
    const turnoFechaInicio = new Date(turno.fecha);
    turnoFechaInicio.setHours(parseInt(h), parseInt(m), parseInt(s || '0'));

    const diffMinutos = (turnoFechaInicio.getTime() - now.getTime()) / (1000 * 60);

    if (diffMinutos > 20) {
      throw new BadRequestException('AÃºn no puedes marcar entrada. Se habilita 20 minutos antes del inicio del turno.');
    }

    // 4. Validar distancia (1000m)
    const { data: subpuesto } = await db.from('subpuestos_trabajo').select('*, puesto:puesto_id(*)').eq('id', turno.subpuesto_id).single();
    if (!subpuesto) throw new NotFoundException('Subpuesto no encontrado');

    const puesto = Array.isArray(subpuesto.puesto) ? subpuesto.puesto[0] : subpuesto.puesto;
    let distancia = 0;
    if (puesto?.latitud && puesto?.longitud && dto.latitud && dto.longitud) {
      distancia = calcularDistancia(parseFloat(dto.latitud), parseFloat(dto.longitud), parseFloat(puesto.latitud), parseFloat(puesto.longitud));
    }

    if (distancia > 1000) {
      throw new BadRequestException(`EstÃ¡s fuera del rango permitido (${Math.round(distancia)}m). MÃ¡ximo 1000m.`);
    }

    // 5. Calcular ObservaciÃ³n de Puntualidad
    let observaciones_calculadas = '';
    // Si now > turnoFechaInicio -> Tarde
    // diffMinutos es positivo si faltan minutos (temprano), negativo si ya pasÃ³ (tarde)
    const minutosTarde = Math.floor((now.getTime() - turnoFechaInicio.getTime()) / (1000 * 60));

    if (minutosTarde > 0) {
      observaciones_calculadas = `Llegada tarde: ${minutosTarde} min.`;
    } else {
      observaciones_calculadas = 'Entrada Normal.';
    }
    if (dto.observaciones) observaciones_calculadas += ` Nota: ${dto.observaciones}`;

    // 6. IA Analysis
    try {
      const iaRes = await analizarAsistenciaIA(this.gemini, empleado, puesto, distancia, 'entrada', dto.foto_url);
      observaciones_calculadas += ` | IA: ${iaRes}`;
    } catch (e) {
      this.logger.warn(`IA Analysis failed: ${e.message}`);
    }

    // 7. Registrar en turnos_asistencia
    // Si ya existÃ­a registro sin entrada (raro, pero posible si se creÃ³ el registro antes), update. Si no, insert.
    let asistenciaId = asistenciaExistente?.id;

    if (asistenciaId) {
      await db.from('turnos_asistencia').update({
        hora_entrada: now.toISOString(),
        observaciones: observaciones_calculadas,
        foto_entrada: dto.foto_url, // Guardar foto entrada
        latitud_entrada: dto.latitud,
        longitud_entrada: dto.longitud
      }).eq('id', asistenciaId);
    } else {
      const { data: newAsis, error: errAsis } = await db.from('turnos_asistencia').insert({
        turno_id: dto.turno_id,
        empleado_id: dto.empleado_id,
        estado_asistencia: 'pendiente',
        foto_entrada: dto.foto_url, // Guardar foto entrada
        latitud_entrada: dto.latitud,
        longitud_entrada: dto.longitud
      }).select().single();
      if (errAsis) throw new BadRequestException(errAsis.message);
      asistenciaId = newAsis.id;
    }

    // 7. TambiÃ©n insertar en tabla histÃ³rica 'asistencias' (para logs de GPS y legacy support)
    const { data: logAsistencia } = await db.from('asistencias').insert({
      empleado_id: dto.empleado_id,
      turno_id: dto.turno_id,
      tipo_marca: 'entrada',
      timestamp: now.toISOString(),
      latitud_entrada: dto.latitud,
      longitud_entrada: dto.longitud,
      registrada_por: dto.empleado_id,
      evidencia_foto_url: dto.foto_url // Guardar foto en histÃ³rico
    }).select().single();
    void logAsistencia; // evitar warning de variable no usada

    // 8. Actualizar ESTADO DEL TURNO a 'parcial' (Significa En Curso segÃºn lÃ³gica usuario)
    await db.from('turnos').update({
      estado_turno: 'parcial',
      // No cambiamos hora_inicio del turno, esa es la programada. Solo estado.
    }).eq('id', dto.turno_id);

    // 9. IA Analysis (Optional hook)
    // ... (Mantener lÃ³gica IA existente si se desea, o simplificar)

    return {
      message: 'âœ… Entrada registrada. Turno en curso.',
      observaciones_generadas: observaciones_calculadas,
      distancia_metros: distancia,
      turnos_asistencia_id: asistenciaId
    };
  }

  // ============================================================
  // ðŸš¶â€â™‚ï¸ REGISTRAR SALIDA
  // ============================================================
  // ============================================================
  // ðŸš¶â€â™‚ï¸ REGISTRAR SALIDA
  // ============================================================
  async registrarSalida(dto: RegistrarSalidaDto) {
    const db = this.supabase.getClient();

    const { turno, empleado } = await this.verificarPermisoAsistencia((dto as any).empleado_id, dto.turno_id);

    // 1. Buscar registro en turnos_asistencia
    const { data: asistencia, error: asisError } = await db
      .from('turnos_asistencia')
      .select('*')
      .eq('turno_id', dto.turno_id)
      .eq('empleado_id', (dto as any).empleado_id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (asisError || !asistencia) {
      throw new BadRequestException('No se encontrÃ³ registro de entrada para este turno en turnos_asistencia.');
    }
    if (asistencia.hora_salida) {
      throw new BadRequestException('Ya se ha registrado la salida para este turno.');
    }

    // 2. Validar Distancia
    const { data: subpuesto } = await db.from('subpuestos_trabajo').select('*, puesto:puesto_id(*)').eq('id', turno.subpuesto_id).single();
    const puesto = Array.isArray(subpuesto?.puesto) ? subpuesto.puesto[0] : subpuesto?.puesto;

    let distancia = 0;
    if (puesto?.latitud && puesto?.longitud && dto.latitud && dto.longitud) {
      distancia = calcularDistancia(parseFloat(dto.latitud), parseFloat(dto.longitud), parseFloat(puesto.latitud), parseFloat(puesto.longitud));
    }
    if (distancia > 1000) {
      throw new BadRequestException(`EstÃ¡s demasiado lejos (${Math.round(distancia)}m). MÃ¡ximo 1000m.`);
    }

    // 3. Calcular Observaciones de Salida
    const now = getColombiaTime();
    const [hFin, mFin, sFin] = (turno.hora_fin || '23:59:59').split(':');
    const turnoFechaFin = new Date(turno.fecha);
    turnoFechaFin.setHours(parseInt(hFin), parseInt(mFin), parseInt(sFin || '0'));
    // Ajuste turno noche
    if (turno.hora_inicio && turno.hora_fin && turno.hora_fin < turno.hora_inicio) {
      turnoFechaFin.setDate(turnoFechaFin.getDate() + 1);
    }

    const minutosParaFin = (turnoFechaFin.getTime() - now.getTime()) / (1000 * 60);
    // Si minutosParaFin > 0 -> SaliÃ³ antes
    // Si minutosParaFin < 0 -> SaliÃ³ despuÃ©s (extras/tarde)

    // Validar salida muy temprana (mÃ¡s de 10 mins antes)
    if (minutosParaFin > 10) {
      throw new BadRequestException('Muy temprano para salir. Solo se permite 10 minutos antes del fin.');
    }

    let observaciones_salida = '';
    const minutosDespues = Math.floor((now.getTime() - turnoFechaFin.getTime()) / (1000 * 60));

    if (minutosDespues >= 5) {
      // MarcÃ³ mÃ¡s de 5 mins tarde
      observaciones_salida = `Salida Tarde / Tiempo Extra: ${minutosDespues} min.`;
    } else {
      observaciones_salida = 'Salida Normal.';
    }

    // append a observaciones existentes
    let nuevasObservaciones = (asistencia.observaciones || '') + ' | Salida: ' + observaciones_salida;
    if (dto.observaciones) nuevasObservaciones += ` Nota: ${dto.observaciones}`;

    // IA Analysis
    try {
      const iaRes = await analizarAsistenciaIA(this.gemini, empleado, puesto, distancia, 'salida');
      nuevasObservaciones += ` | IA: ${iaRes}`;
    } catch (e) {
      this.logger.warn(`IA Analysis failed: ${e.message}`);
    }

    // 4. Actualizar turnos_asistencia
    await db.from('turnos_asistencia').update({
      hora_salida: now.toISOString(),
      observaciones: nuevasObservaciones,
      estado_asistencia: 'cumplido',
      foto_salida: dto.foto_url, // Guardar foto salida
      latitud_salida: dto.latitud,
      longitud_salida: dto.longitud
    }).eq('id', asistencia.id);

    // 5. Insertar en log 'asistencias' legacy
    await db.from('asistencias').insert({
      empleado_id: (dto as any).empleado_id,
      turno_id: dto.turno_id,
      tipo_marca: 'salida',
      timestamp: now.toISOString(),
      latitud_salida: dto.latitud,
      longitud_salida: dto.longitud,
      registrada_por: (dto as any).empleado_id,
      evidencia_foto_url: dto.foto_url // Guardar foto en histÃ³rico
    });
    // Log guardado, continÃºa flujo

    // 6. Actualizar ESTADO DEL TURNO a 'cumplido'
    // La DB se encargarÃ¡ de calcular horas_reportadas y duracion_horas vÃ­a trigger en turnos_asistencia
    await db.from('turnos').update({
      estado_turno: 'cumplido',
    }).eq('id', dto.turno_id);

    return {
      message: 'âœ… Salida registrada. Turno Finalizado.',
      observaciones_salida: observaciones_salida,
      distancia_metros: distancia
    };
  }

  /**
   * ðŸ“‹ Obtener turnos con asistencias habilitadas para un empleado
   * Solo retorna turnos de subpuestos donde el empleado estÃ¡ asignado
   */
  async obtenerTurnosHabilitados(empleado_id: number, fecha?: string) {
    const db = this.supabase.getClient();

    let query = db
      .from('turnos')
      .select(`
        id,
        fecha,
        hora_inicio,
        hora_fin,
        tipo_turno,
        estado_turno,
        subpuesto:subpuesto_id (
          id,
          nombre,
          puesto:puesto_id (
            id,
            nombre,
            direccion,
            ciudad
          )
        ),
        asistencias:asistencias (
          id,
          tipo_marca,
          timestamp
        )
      `)
      .eq('empleado_id', empleado_id);

    if (fecha) {
      query = query.eq('fecha', fecha);
    } else {
      // Por defecto, Ãºltimos 7 dÃ­as
      const hace7Dias = new Date();
      hace7Dias.setDate(hace7Dias.getDate() - 7);
      query = query.gte('fecha', hace7Dias.toISOString().split('T')[0]);
    }

    const { data: turnos, error } = await query.order('fecha', { ascending: false });

    if (error) {
      throw new BadRequestException(error.message);
    }

    return (turnos || []).map((turno) => ({
      ...turno,
      asistencia_habilitada: true,
    }));
  }

  // ============================================================
  // ðŸ“Š MÃ‰TRICAS DE CUMPLIMIENTO
  // ============================================================
  async obtenerMetricaCumplimiento() {
    const db = this.supabase.getClient();

    // Obtener turnos con sus asistencias
    const { data: turnos, error } = await db
      .from('turnos')
      .select(`
        id,
        fecha,
        empleado_id,
        estado_turno,
        asistencias:asistencias (
          id,
          tipo_marca,
          timestamp
        )
      `)
      .gte('fecha', new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]);

    if (error) {
      throw new BadRequestException(error.message);
    }

    const totalTurnos = turnos?.length || 0;
    const turnosConEntrada = turnos?.filter(t =>
      t.asistencias?.some((a: any) => a.tipo_marca === 'entrada')
    ).length || 0;
    const turnosConSalida = turnos?.filter(t =>
      t.asistencias?.some((a: any) => a.tipo_marca === 'salida')
    ).length || 0;

    // Calcular mÃ©tricas adicionales desde turnos_asistencia (Ãºltimos 30 dÃ­as)
    const { data: turnosAsis } = await db
      .from('turnos_asistencia')
      .select('tiempo_total_horas, horas_extras, horas_nocturnas, horas_dominicales, horas_festivas, estado_asistencia')
      .gte('created_at', new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());

    const totalHoras = turnosAsis?.reduce((sum, t) => sum + (t.tiempo_total_horas || 0), 0) || 0;
    const totalExtras = turnosAsis?.reduce((sum, t) => sum + (t.horas_extras || 0), 0) || 0;
    const totalNocturnas = turnosAsis?.reduce((sum, t) => sum + (t.horas_nocturnas || 0), 0) || 0;
    const totalDominicales = turnosAsis?.reduce((sum, t) => sum + (t.horas_dominicales || 0), 0) || 0;
    const incumplimientos = turnosAsis?.filter(t => t.estado_asistencia === 'no_cumplido').length || 0;

    const cumplimiento = totalTurnos > 0 ? (turnosConEntrada / totalTurnos) * 100 : 0;

    return {
      message: 'ðŸ“ˆ MÃ©trica de cumplimiento generada correctamente',
      cumplimiento: {
        total_turnos: totalTurnos,
        turnos_con_entrada: turnosConEntrada,
        turnos_con_salida: turnosConSalida,
        porcentaje_cumplimiento: cumplimiento.toFixed(2),
        metricas_legales: {
          total_horas_mes: totalHoras.toFixed(2),
          total_horas_extras: totalExtras.toFixed(2),
          total_horas_nocturnas: totalNocturnas.toFixed(2),
          total_horas_dominicales: totalDominicales.toFixed(2),
          incumplimientos_conteo: incumplimientos,
          porcentaje_nocturnas: totalHoras > 0 ? ((totalNocturnas / totalHoras) * 100).toFixed(2) : "0.00",
          porcentaje_dominicales: totalHoras > 0 ? ((totalDominicales / totalHoras) * 100).toFixed(2) : "0.00"
        }
      },
    };
  }

  // ============================================================
  // ðŸ¤– Registrar resultados de IA
  // ============================================================
  private async registrarAnalisisIA(
    db: any,
    empleado_id: number,
    turno_id: number,
    analisis: string,
  ) {
    if (!analisis) return;

    // Obtener el puesto_id del turno
    const { data: turno } = await db
      .from('turnos')
      .select('puesto_id')
      .eq('id', turno_id)
      .single();

    const nivel = analisis.toLowerCase().includes('alto')
      ? 'alto'
      : analisis.toLowerCase().includes('medio')
        ? 'medio'
        : 'bajo';

    const { error } = await db.from('ia_comportamiento_anomalo').insert({
      empleado_id,
      puesto_id: turno?.puesto_id,
      tipo_anomalia: 'asistencia',
      descripcion: analisis.slice(0, 500),
      nivel_alerta: nivel,
      procesado: false,
    });

    if (error) {
      this.logger.warn(`âš ï¸ No se pudo guardar anÃ¡lisis IA: ${error.message}`);
    } else {
      this.logger.log(`ðŸ§  [IA] AnÃ¡lisis registrado (nivel: ${nivel}) para empleado ${empleado_id}`);
    }
  }

  // ============================================================
  // ðŸ“‹ LISTAR ASISTENCIAS POR EMPLEADO
  // ============================================================
  async findAllByEmpleado(empleado_id: number) {
    const db = this.supabase.getClient();

    // Consultamos la tabla principal usada ahora: turnos_asistencia
    const { data, error } = await db
      .from('turnos_asistencia')
      .select(`
            *,
            turno:turno_id(
                id,
                fecha,
                hora_inicio,
                hora_fin,
                subpuesto:subpuesto_id(
                  id,
                  nombre,
                  puesto:puesto_id(id, nombre)
                )
            )
        `)
      .eq('empleado_id', empleado_id)
      .order('created_at', { ascending: false });

    if (error) throw new BadRequestException(error.message);

    return data;
  }

  // ============================================================
  // ðŸ“ ACTUALIZAR ASISTENCIA
  // ============================================================
  async update(id: number, dto: UpdateAsistenciaDto) {
    const db = this.supabase.getClient();

    const { data, error } = await db
      .from('turnos_asistencia')
      .update({
        ...dto,
        updated_at: new Date().toISOString()
      })
      .eq('id', id)
      .select()
      .single();

    if (error) throw new BadRequestException(error.message);
    return data;
  }

  // ============================================================
  // ðŸ—‘ï¸ ELIMINAR ASISTENCIA
  // ============================================================
  async remove(id: number) {
    const db = this.supabase.getClient();

    const { error } = await db
      .from('turnos_asistencia')
      .delete()
      .eq('id', id);

    if (error) throw new BadRequestException(error.message);
    return { message: `Asistencia con ID ${id} eliminada correctamente` };
  }

  // ============================================================
  // ðŸ”’ CERRAR TURNO MANUALMENTE
  // ============================================================
  async cerrarTurnoManual(dto: CerrarTurnoManualDto) {
    const db = this.supabase.getClient();

    // 1. Buscar registro de entrada
    const { data: asistencia, error: asisError } = await db
      .from('turnos_asistencia')
      .select('*')
      .eq('turno_id', dto.turno_id)
      .eq('empleado_id', dto.empleado_id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (asisError) throw new BadRequestException(asisError.message);

    // FIX: Usar standard ISO string para evitar desfases de zona horaria en la DB
    const now = dto.hora_salida || new Date().toISOString();

    if (asistencia) {
      // 2. Actualizar salida
      await db.from('turnos_asistencia')
        .update({
          hora_salida: now,
          observaciones: (asistencia.observaciones || '') + ' | Cierre manual admin: ' + (dto.observaciones || ''),
          estado_asistencia: 'cumplido'
        })
        .eq('id', asistencia.id);
    } else {
      // Si no hay entrada, creamos registro
      await db.from('turnos_asistencia').insert({
        turno_id: dto.turno_id,
        empleado_id: dto.empleado_id,
        hora_salida: now,
        observaciones: 'Cierre manual sin registro previo de entrada. ' + (dto.observaciones || ''),
        estado_asistencia: 'cumplido',
        metodo_registro: 'manual'
      });
    }

    // 3. Actualizar estado del turno
    await db.from('turnos').update({
      estado_turno: 'cumplido'
    }).eq('id', dto.turno_id);

    return { message: 'âœ… Turno cerrado manualmente.' };
  }

  // ============================================================
  // ðŸ”“ REABRIR TURNO
  // ============================================================
  async reabrirTurno(asistencia_id: number) {
    const db = this.supabase.getClient();

    // 1. Obtener la asistencia
    const { data: asistencia, error } = await db
      .from('turnos_asistencia')
      .select('id, turno_id')
      .eq('id', asistencia_id)
      .single();

    if (error || !asistencia) throw new NotFoundException('No se encontrÃ³ el registro de asistencia');

    // 2. Limpiar hora_salida y resetear estado
    await db.from('turnos_asistencia')
      .update({
        hora_salida: null,
        estado_asistencia: 'pendiente',
        updated_at: new Date().toISOString()
      })
      .eq('id', asistencia_id);

    // 3. Regresar el turno a estado 'parcial' (En curso)
    await db.from('turnos')
      .update({ estado_turno: 'parcial' })
      .eq('id', asistencia.turno_id);

    return { message: 'âœ… Turno reabierto con Ã©xito. El guarda puede marcar salida de nuevo.' };
  }

  // ============================================================
  // ðŸ“Š RESUMEN DEL TURNO (Calculado por DB)
  // ============================================================
  async getTurnoResumen(turno_id: number) {
    const db = this.supabase.getClient();

    const { data, error } = await db
      .from('turnos_asistencia')
      .select(`
        id,
        hora_entrada,
        hora_salida,
        estado_asistencia,
        tiempo_total_minutos,
        tiempo_total_horas,
        horas_normales,
        horas_extras,
        horas_nocturnas,
        horas_diurnas,
        horas_dominicales,
        horas_festivas,
        minutos_tolerancia
      `)
      .eq('turno_id', turno_id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) throw new BadRequestException(error.message);
    if (!data) throw new NotFoundException('No se encontrÃ³ resumen de asistencia para este turno');

    return {
      horas_totales: data.tiempo_total_horas,
      minutos_totales: data.tiempo_total_minutos,
      horas_nocturnas: data.horas_nocturnas,
      horas_diurnas: data.horas_diurnas,
      horas_extras: data.horas_extras,
      horas_normales: data.horas_normales,
      dominical: (data.horas_dominicales || 0) > 0,
      festivo: (data.horas_festivas || 0) > 0,
      minutos_tolerancia: data.minutos_tolerancia,
      estado: data.estado_asistencia
    };
  }

  // ============================================================
  // ðŸ“œ HISTORIAL LABORAL POR EMPLEADO
  // ============================================================
  async getHistorialLaboral(empleado_id: number) {
    const db = this.supabase.getClient();

    const { data, error } = await db
      .from('turnos_asistencia')
      .select(`
        id,
        turno_id,
        hora_entrada,
        hora_salida,
        estado_asistencia,
        tiempo_total_horas,
        horas_extras,
        horas_nocturnas,
        horas_dominicales,
        horas_festivas,
        turno:turno_id (
          fecha,
          subpuesto:subpuesto_id (nombre)
        )
      `)
      .eq('empleado_id', empleado_id)
      .order('hora_entrada', { ascending: false });

    if (error) throw new BadRequestException(error.message);

    return data;
  }

  // ============================================================
  // ðŸ¢ OBTENER PUESTOS CON ASISTENCIA
  // ============================================================
  private esPuestoFlexible(puesto: any, tipoTurno?: string): boolean {
    if (String(tipoTurno || '').toUpperCase() === 'FLEXIBLE') return true;
    const codigo = String(puesto?.codigo_puesto || '').trim().toUpperCase();
    const nombre = String(puesto?.nombre || '').trim();
    return codigo === 'OP-TEC' || /OPERACIONES\s+T[EÉ]CNICAS/i.test(nombre);
  }

  async getPuestosConAsistencia() {
    const db = this.supabase.getClient();
    const hoyColombia = getColombiaTime().toISOString().split('T')[0];

    const { data: puestos, error: pErr } = await db
      .from('puestos_trabajo')
      .select('id, nombre, direccion, ciudad, codigo_puesto')
      .is('deleted_at', null)
      .order('nombre', { ascending: true });

    if (pErr) throw new BadRequestException(pErr.message);

    // Consultar directamente turnos_asistencia con su turno/puesto (evita la tabla inexistente 'puestos' y límites de 1000 turnos)
    const { data: registros, error: rErr } = await db
      .from('turnos_asistencia')
      .select(`
        id,
        hora_entrada,
        hora_salida,
        turno:turno_id (
          puesto_id,
          subpuesto:subpuesto_id (
            puesto_id
          )
        )
      `);

    if (rErr) throw new BadRequestException(rErr.message);

    const conteos = new Map<number, { total: number; hoy: number; enSitioHoy: number }>();
    for (const reg of registros || []) {
      const turno = Array.isArray((reg as any).turno) ? (reg as any).turno[0] : (reg as any).turno;
      const sub = turno ? (Array.isArray(turno.subpuesto) ? turno.subpuesto[0] : turno.subpuesto) : null;
      const puestoId = Number(turno?.puesto_id || sub?.puesto_id || 0);
      if (!puestoId) continue;

      const current = conteos.get(puestoId) || { total: 0, hoy: 0, enSitioHoy: 0 };
      current.total += 1;
      const fechaEnt = String((reg as any).hora_entrada || '').slice(0, 10);
      if (fechaEnt === hoyColombia) {
        current.hoy += 1;
        if (!(reg as any).hora_salida) {
          current.enSitioHoy += 1;
        }
      }
      conteos.set(puestoId, current);
    }

    return (puestos || [])
      .map((p: any) => {
        const stats = conteos.get(Number(p.id)) || { total: 0, hoy: 0, enSitioHoy: 0 };
        return {
          id: p.id,
          nombre: p.nombre,
          direccion: p.direccion,
          ciudad: p.ciudad,
          codigo_puesto: p.codigo_puesto,
          total_asistencias: stats.total,
          registros_hoy: stats.hoy,
          en_sitio_hoy: stats.enSitioHoy,
        };
      })
      .filter((p: any) => p.total_asistencias > 0);
  }

  // ============================================================
  // ðŸ“ LISTAR ASISTENCIAS POR PUESTO (Con filtros de fecha)
  // ============================================================
  async getAsistenciasByPuesto(puesto_id: number, fecha_inicio?: string, fecha_fin?: string) {
    const db = this.supabase.getClient();

    const { data: puestoInfo } = await db
      .from('puestos_trabajo')
      .select('id, nombre, codigo_puesto')
      .eq('id', puesto_id)
      .maybeSingle();

    const { data: subpuestos, error: subpuestosError } = await db
      .from('subpuestos_trabajo')
      .select('id, nombre, puesto:puesto_id(id, nombre, codigo_puesto)')
      .eq('puesto_id', puesto_id);
    if (subpuestosError) throw new BadRequestException(subpuestosError.message);

    const subpuestoIds = (subpuestos || []).map((s: any) => s.id);

    let turnosQuery = db
      .from('turnos')
      .select('id, fecha, hora_inicio, hora_fin, tipo_turno, subpuesto_id, puesto_id');

    if (subpuestoIds.length) {
      turnosQuery = turnosQuery.or(`puesto_id.eq.${puesto_id},subpuesto_id.in.(${subpuestoIds.join(',')})`);
    } else {
      turnosQuery = turnosQuery.eq('puesto_id', puesto_id);
    }

    const { data: turnos, error: turnosError } = await turnosQuery;
    if (turnosError) throw new BadRequestException(turnosError.message);

    const turnoIds = (turnos || []).map((t: any) => t.id);
    if (!turnoIds.length) return [];

    let query = db
      .from('turnos_asistencia')
      .select('*, empleado:empleado_id(id,nombre_completo,cedula)')
      .in('turno_id', turnoIds);
    if (fecha_inicio) query = query.gte('hora_entrada', fecha_inicio.length === 10 ? `${fecha_inicio}T00:00:00` : fecha_inicio);
    if (fecha_fin) query = query.lte('hora_entrada', fecha_fin.length === 10 ? `${fecha_fin}T23:59:59` : fecha_fin);

    const { data, error } = await query.order('hora_entrada', { ascending: false });
    if (error) throw new BadRequestException(error.message);

    let legacyQuery = db
      .from('asistencias')
      .select('*, empleado:empleado_id(id,nombre_completo,cedula)')
      .in('turno_id', turnoIds);
    if (fecha_inicio) legacyQuery = legacyQuery.gte('timestamp', fecha_inicio.length === 10 ? `${fecha_inicio}T00:00:00` : fecha_inicio);
    if (fecha_fin) legacyQuery = legacyQuery.lte('timestamp', fecha_fin.length === 10 ? `${fecha_fin}T23:59:59` : fecha_fin);
    const { data: legacy } = await legacyQuery.order('timestamp', { ascending: false });

    const principales = new Set((data || []).map((a: any) => `${a.turno_id}:${a.empleado_id}`));
    const legacyNormalizadas = (legacy || [])
      .filter((a: any) => !principales.has(`${a.turno_id}:${a.empleado_id}`))
      .map((a: any) => ({
        id: `legacy-${a.id}`,
        legacy_id: a.id,
        turno_id: a.turno_id,
        empleado_id: a.empleado_id,
        empleado: a.empleado,
        hora_entrada: a.tipo_marca === 'entrada' ? a.timestamp : null,
        hora_salida: a.tipo_marca === 'salida' ? a.timestamp : null,
        estado_asistencia: 'registrado_legacy',
        foto_entrada: a.tipo_marca === 'entrada' ? a.evidencia_foto_url : null,
        foto_salida: a.tipo_marca === 'salida' ? a.evidencia_foto_url : null,
        latitud_entrada: a.latitud_entrada,
        longitud_entrada: a.longitud_entrada,
        latitud_salida: a.latitud_salida,
        longitud_salida: a.longitud_salida,
        created_at: a.created_at
      }));

    const turnosMap = new Map((turnos || []).map((t: any) => [t.id, t]));
    const subpuestosMap = new Map((subpuestos || []).map((s: any) => [s.id, s]));

    const todosRegistros = [...(data || []), ...legacyNormalizadas];
    const tramosPorTurno = new Map<string, any[]>();
    for (const item of todosRegistros) {
      const k = `${item.turno_id}:${item.empleado_id}`;
      const arr = tramosPorTurno.get(k) || [];
      arr.push(item);
      tramosPorTurno.set(k, arr);
    }
    for (const arr of tramosPorTurno.values()) {
      arr.sort((a, b) => new Date(a.hora_entrada || a.created_at || 0).getTime() - new Date(b.hora_entrada || b.created_at || 0).getTime());
    }

    return todosRegistros.map((asis: any) => {
      const turno = turnosMap.get(asis.turno_id) as any;
      const subpuesto = turno ? subpuestosMap.get(turno.subpuesto_id) : null;
      const puestoDelRegistro = subpuesto?.puesto
        ? (Array.isArray(subpuesto.puesto) ? subpuesto.puesto[0] : subpuesto.puesto)
        : puestoInfo;
      const esFlexible = this.esPuestoFlexible(puestoDelRegistro, turno?.tipo_turno);
      const grupoTramos = tramosPorTurno.get(`${asis.turno_id}:${asis.empleado_id}`) || [];
      const indiceTramo = grupoTramos.findIndex((x) => x.id === asis.id) + 1;

      let detalle_ingreso = 'A tiempo';
      let minutos_retraso = 0;

      if (esFlexible) {
        detalle_ingreso = grupoTramos.length > 1
          ? `Flexible (Tramo #${indiceTramo})`
          : 'Horario Flexible';
        minutos_retraso = 0;
      } else if (asis.hora_entrada && turno?.hora_inicio) {
        const entrada = new Date(asis.hora_entrada);
        const [h, m] = turno.hora_inicio.split(':');
        const programada = new Date(turno.fecha);
        programada.setHours(parseInt(h), parseInt(m), 0);
        minutos_retraso = Math.floor((entrada.getTime() - programada.getTime()) / (1000 * 60));
        detalle_ingreso = minutos_retraso > 0 ? `Tarde (${minutos_retraso} min)` : 'Correcto / Temprano';
      }

      return {
        ...asis,
        tramo_numero: indiceTramo || 1,
        total_tramos_dia: grupoTramos.length || 1,
        detalle_ingreso,
        minutos_retraso,
        turno: turno ? { ...turno, subpuesto } : null
      };
    });
  }

  // ============================================================
  // ðŸ–¥ï¸ MONITOREO DE HOY
  // ============================================================
  async getMonitoreoHoy() {
    const db = this.supabase.getClient();
    const ahoraColombia = getColombiaTime();
    const hoy = ahoraColombia.toISOString().split('T')[0];

    // 1. Obtener todos los turnos programados para hoy (en hora Colombia)
    const { data: turnos, error } = await db
      .from('turnos')
      .select(`
        id,
        puesto_id,
        hora_inicio,
        hora_fin,
        tipo_turno,
        estado_turno,
        empleado:empleado_id (id, nombre_completo),
        puesto:puesto_id (id, nombre, codigo_puesto),
        subpuesto:subpuesto_id (
          id,
          nombre,
          puesto:puesto_id (id, nombre, codigo_puesto)
        ),
        asistencia:turnos_asistencia (
          id,
          hora_entrada,
          hora_salida,
          estado_asistencia,
          foto_entrada,
          foto_salida
        )
      `)
      .eq('fecha', hoy);

    if (error) throw new BadRequestException(error.message);

    const resumen = {
      total: turnos?.length || 0,
      en_sitio: 0,
      completados: 0,
      tarde: 0,
      ausentes: 0,
      pendientes_iniciar: 0,
      novedades: [] as any[]
    };

    try {
      const detalle = turnos?.map(t => {
        const tramos = (Array.isArray(t.asistencia) ? [...t.asistencia] : (t.asistencia ? [t.asistencia] : []))
          .sort((a: any, b: any) => new Date(a.hora_entrada || 0).getTime() - new Date(b.hora_entrada || 0).getTime());
        const tramoActivo = tramos.find((a: any) => !a.hora_salida);
        const ultimoTramo = tramos.length > 0 ? tramos[tramos.length - 1] : null;
        const asistenciaRef = tramoActivo || ultimoTramo;
        const empleado = Array.isArray(t.empleado) ? t.empleado[0] : t.empleado;
        const subpuesto = Array.isArray(t.subpuesto) ? t.subpuesto[0] : t.subpuesto;
        const puestoDirecto = Array.isArray((t as any).puesto) ? (t as any).puesto[0] : (t as any).puesto;
        const subpuestoPuesto = (Array.isArray(subpuesto?.puesto) ? subpuesto.puesto[0] : subpuesto?.puesto) || puestoDirecto;
        const esFlexible = this.esPuestoFlexible(subpuestoPuesto, (t as any).tipo_turno);

        let status = 'pendiente';

        if (tramoActivo) {
          status = 'en_sitio';
          resumen.en_sitio++;
        } else if (ultimoTramo) {
          status = 'completado';
          resumen.completados++;
        } else if (esFlexible) {
          status = 'pendiente';
          resumen.pendientes_iniciar++;
        } else {
          if (t.hora_inicio) {
            const [h, m] = t.hora_inicio.split(':');
            const start = new Date(`${hoy}T${h.padStart(2, '0')}:${m.padStart(2, '0')}:00.000Z`);

            if (ahoraColombia > start) {
              status = 'ausente';
              resumen.ausentes++;
            } else {
              status = 'pendiente';
              resumen.pendientes_iniciar++;
            }
          } else {
            status = 'pendiente';
            resumen.pendientes_iniciar++;
          }
        }

        if (status === 'ausente') {
          resumen.novedades.push({
            empleado: empleado?.nombre_completo || 'Desconocido',
            puesto: subpuestoPuesto?.nombre || 'No especificado',
            tipo: 'Inasistencia',
            desde: t.hora_inicio || '--:--'
          });
        }

        return {
          turno_id: t.id,
          puesto_id: subpuestoPuesto?.id || (t as any).puesto_id,
          empleado_id: empleado?.id,
          empleado: empleado?.nombre_completo || 'Desconocido',
          puesto: subpuestoPuesto?.nombre || 'No especificado',
          subpuesto: subpuesto?.nombre || 'Sin subpuesto',
          hora_inicio: esFlexible ? 'Horario Flexible' : t.hora_inicio,
          hora_fin: esFlexible ? `${tramos.length} ${tramos.length === 1 ? 'tramo' : 'tramos'}` : t.hora_fin,
          status,
          tramos_hoy: tramos.length,
          hora_entrada: asistenciaRef?.hora_entrada || null,
          foto_entrada: asistenciaRef?.foto_entrada || null
        };
      });

      return { resumen, detalle };
    } catch (e) {
      this.logger.error(`Error procesando monitoreo: ${e.message}`, e.stack);
      throw new BadRequestException("Error procesando el monitoreo de hoy");
    }
  }

  // ============================================================
  // ðŸšª REGISTRAR ENTRADA MANUAL (Sin GPS)
  // ============================================================
  async registrarEntradaManual(dto: RegistrarEntradaManualDto) {
    const db = this.supabase.getClient();
    const now = getColombiaTime();

    // 1. Verificar permiso
    await this.verificarPermisoAsistencia(dto.empleado_id, dto.turno_id);

    // 2. Registrar en turnos_asistencia
    const { data: attendance, error } = await db.from('turnos_asistencia').insert({
      turno_id: dto.turno_id,
      empleado_id: dto.empleado_id,
      hora_entrada: now.toISOString(),
      observaciones: `Registro manual (Super Usuario). ${dto.observaciones || ''}`,
      registrado_por: dto.empleado_id,
      metodo_registro: 'manual',
      estado_asistencia: 'pendiente'
    }).select().single();

    if (error) throw new BadRequestException(error.message);

    // 3. Registrar en log legacy
    await db.from('asistencias').insert({
      empleado_id: dto.empleado_id,
      turno_id: dto.turno_id,
      tipo_marca: 'entrada',
      timestamp: now.toISOString(),
      registrada_por: dto.empleado_id
    });

    // 4. Actualizar turno
    await db.from('turnos').update({
      estado_turno: 'parcial'
    }).eq('id', dto.turno_id);

    return {
      message: 'âœ… Entrada manual registrada exitosamente.',
      asistencia: attendance
    };
  }

  // ============================================================
  // ðŸš¶â€â™‚ï¸ REGISTRAR SALIDA MANUAL (Sin GPS)
  // ============================================================
  async registrarSalidaManual(dto: RegistrarSalidaManualDto) {
    const db = this.supabase.getClient();
    // Usar hora colombiana (UTC-5) en lugar de hora UTC del servidor
    const now = getColombiaTime();

    // 1. Buscar registro de entrada â€” usar maybeSingle para no lanzar error si no existe
    const { data: asistencia, error: asisError } = await db
      .from('turnos_asistencia')
      .select('*')
      .eq('turno_id', dto.turno_id)
      .eq('empleado_id', dto.empleado_id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (asisError) throw new BadRequestException(asisError.message);

    let updated: any;

    if (asistencia) {
      // 2a. Existe registro previo â€” solo actualizar la salida
      const { data, error } = await db.from('turnos_asistencia').update({
        hora_salida: now.toISOString(),
        observaciones: (asistencia.observaciones || '') + ` | Salida manual (Super Usuario). ${dto.observaciones || ''}`,
        estado_asistencia: 'cumplido'
      }).eq('id', asistencia.id).select().single();
      if (error) throw new BadRequestException(error.message);
      updated = data;
    } else {
      // 2b. No existe registro previo â€” crear uno con solo salida (turno forzado)
      const { data, error } = await db.from('turnos_asistencia').insert({
        turno_id: dto.turno_id,
        empleado_id: dto.empleado_id,
        hora_salida: now.toISOString(),
        observaciones: `Salida manual sin registro de entrada (Super Usuario). ${dto.observaciones || ''}`,
        estado_asistencia: 'cumplido',
        metodo_registro: 'manual',
        registrado_por: dto.empleado_id,
      }).select().single();
      if (error) throw new BadRequestException(error.message);
      updated = data;
      this.logger.warn(`âš ï¸ Salida manual registrada sin entrada previa para turno ${dto.turno_id}, empleado ${dto.empleado_id}`);
    }

    // 3. Registrar en log legacy
    await db.from('asistencias').insert({
      empleado_id: dto.empleado_id,
      turno_id: dto.turno_id,
      tipo_marca: 'salida',
      timestamp: now.toISOString(),
      registrada_por: dto.empleado_id
    });

    // 4. Actualizar estado del turno
    await db.from('turnos').update({
      estado_turno: 'cumplido'
    }).eq('id', dto.turno_id);

    return {
      message: 'âœ… Salida manual registrada exitosamente.',
      asistencia: updated
    };
  }

  // ============================================================
  // ðŸ“¸ SUBIR FOTO EVIDENCIA
  // ============================================================
  async uploadFoto(file: any, empleado_id: number) {
    if (!file) throw new BadRequestException("No se ha subido ningÃºn archivo");

    const db = this.supabase.getClient();
    const timestamp = Date.now();
    // Clean filename
    const name = file.originalname.split('.')[0].replace(/[^a-z0-9]/gi, '_').toLowerCase();
    const ext = file.originalname.split('.').pop();
    const path = `${empleado_id}/${timestamp}_${name}.${ext}`;

    const { data, error } = await db.storage
      .from('asistencias-fotos')
      .upload(path, file.buffer, {
        contentType: file.mimetype,
        upsert: false
      });

    if (error) {
      this.logger.error(`Error subiendo foto asistencia: ${error.message}`);
      throw new BadRequestException("Error al subir la evidencia fotogrÃ¡fica");
    }

    // Get Public URL
    const { data: { publicUrl } } = db.storage
      .from('asistencias-fotos')
      .getPublicUrl(path);

    return { url: publicUrl };
  }

  /**
   * ðŸ—ºï¸ Obtener el recorrido GPS de un empleado para su turno actual o mÃ¡s reciente de hoy
   */
  private colombiaWallClockToUtcIso(rawTs: string, bufferMinutes = 0): string {
    const clean = String(rawTs).trim().replace(' ', 'T').replace(/Z$/i, '').replace(/[+-]\d{2}:\d{2}$/, '');
    const dt = new Date(`${clean}-05:00`);
    if (Number.isNaN(dt.getTime())) {
      return new Date().toISOString();
    }
    if (bufferMinutes !== 0) {
      dt.setMinutes(dt.getMinutes() + bufferMinutes);
    }
    return dt.toISOString();
  }

  async getTrackingHoy(empleado_id: number, fecha?: string, asistencia_id?: number) {
    const db = this.supabase.getClient();

    let targetFecha = fecha ? fecha.slice(0, 10) : '';

    if (asistencia_id) {
      const { data: asisTarget } = await db
        .from('turnos_asistencia')
        .select('id, hora_entrada')
        .eq('id', asistencia_id)
        .eq('empleado_id', empleado_id)
        .maybeSingle();
      if (asisTarget?.hora_entrada) {
        targetFecha = String(asisTarget.hora_entrada).slice(0, 10);
      }
    }

    if (!targetFecha) {
      const { data: ultimaAsis, error: errUlt } = await db
        .from('turnos_asistencia')
        .select('id, hora_entrada')
        .eq('empleado_id', empleado_id)
        .not('hora_entrada', 'is', null)
        .order('hora_entrada', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (errUlt) {
        this.logger.error(`Error buscando asistencia para tracking: ${errUlt.message}`);
        throw new BadRequestException("No se pudo obtener la información de asistencia");
      }
      if (!ultimaAsis?.hora_entrada) {
        throw new NotFoundException("No hay registros de asistencia para este empleado.");
      }
      targetFecha = String(ultimaAsis.hora_entrada).slice(0, 10);
    }

    const { data: tramosRaw, error } = await db
      .from('turnos_asistencia')
      .select('id, hora_entrada, hora_salida, latitud_entrada, longitud_entrada, latitud_salida, longitud_salida')
      .eq('empleado_id', empleado_id)
      .gte('hora_entrada', `${targetFecha}T00:00:00`)
      .lte('hora_entrada', `${targetFecha}T23:59:59`)
      .order('hora_entrada', { ascending: true });

    if (error) {
      this.logger.error(`Error consultando tramos de asistencia: ${error.message}`);
      throw new BadRequestException("No se pudieron consultar los tramos de asistencia");
    }

    const tramos = tramosRaw || [];
    if (!tramos.length) {
      return [];
    }

    const consolidatedPoints: any[] = [];

    for (let i = 0; i < tramos.length; i++) {
      const tramo = tramos[i];
      const tramoNum = i + 1;
      const desdeUtc = this.colombiaWallClockToUtcIso(tramo.hora_entrada, -2);
      const hastaUtc = tramo.hora_salida
        ? this.colombiaWallClockToUtcIso(tramo.hora_salida, 2)
        : new Date().toISOString();

      const latE = parseFloat(tramo.latitud_entrada);
      const lngE = parseFloat(tramo.longitud_entrada);
      if (!Number.isNaN(latE) && !Number.isNaN(lngE) && latE !== 0 && lngE !== 0) {
        consolidatedPoints.push({
          id: `entrada-${tramo.id}`,
          empleado_id,
          latitud: latE,
          longitud: lngE,
          evento: 'entrada_asistencia',
          tramo_numero: tramoNum,
          asistencia_id: tramo.id,
          created_at: this.colombiaWallClockToUtcIso(tramo.hora_entrada, 0),
        });
      }

      const puntosTramo = await this.ubicaciones.getHistorial(empleado_id, {
        desde: desdeUtc,
        hasta: hastaUtc,
      });

      for (const p of puntosTramo || []) {
        consolidatedPoints.push({
          ...p,
          tramo_numero: tramoNum,
          asistencia_id: tramo.id,
        });
      }

      if (tramo.hora_salida) {
        const latS = parseFloat(tramo.latitud_salida);
        const lngS = parseFloat(tramo.longitud_salida);
        if (!Number.isNaN(latS) && !Number.isNaN(lngS) && latS !== 0 && lngS !== 0) {
          consolidatedPoints.push({
            id: `salida-${tramo.id}`,
            empleado_id,
            latitud: latS,
            longitud: lngS,
            evento: 'salida_asistencia',
            tramo_numero: tramoNum,
            asistencia_id: tramo.id,
            created_at: this.colombiaWallClockToUtcIso(tramo.hora_salida, 0),
          });
        }
      }
    }

    return consolidatedPoints;
  }
}

