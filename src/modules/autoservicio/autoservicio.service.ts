import { Injectable, NotFoundException, ForbiddenException, BadRequestException, Logger } from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import { PqrsfService } from '../pqrsf/pqrsf.service';
import { GeminiService } from '../ia/gemini.service';
import { calcularDistancia } from '../asistencias/utils/distancia.util';
import { analizarAsistenciaIA } from '../asistencias/utils/ia.util';
import { BotonPanicoService } from '../boton-panico/boton-panico.service';
import { UbicacionesService } from '../ubicaciones/ubicaciones.service';
import { ControlRondasService } from '../control-rondas/control-rondas.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
    ActivarMiPanicoDto,
    RegistrarMiUbicacionDto,
    RegistrarMiAsistenciaEntradaDto,
    RegistrarMiAsistenciaSalidaDto
} from './dto/autoservicio-empleado.dto';
import {
    FinalizarMiRondaDto,
    IniciarMiRondaDto,
    RegistrarCheckQrRondaDto,
    TrackingMiRondaDto
} from './dto/autoservicio-rondas.dto';
import { getColombiaTime } from '../../common/helpers/time.helper';
import {
    IniciarSupervisionDto,
    RegistrarUbicacionDto as RegistrarUbicacionSupervisorDto,
    ValidarLlegadaPuestoDto,
    CrearMinutaRutaDto,
    FinalizarSupervisionDto,
    ConsultarHistorialDto,
    IniciarVisitaDto,
    FinalizarVisitaDto,
    RegistrarCheckeoDto,
    CargarEvidenciaDto,
    HeartbeatDto,
    SyncDataDto,
    PausarReanudarRutaDto,
    ReportarNovedadDto,
    ConfirmacionAckDto,
    DispositivoInfoDto,
    MisHorariosResponseDto,
    ResolverNovedadDto
} from './dto/autoservicio-supervisor.dto';

@Injectable()
export class AutoservicioService {
    private readonly logger = new Logger(AutoservicioService.name);

    constructor(
        private readonly supabaseService: SupabaseService,
        private readonly pqrsfService: PqrsfService,
        private readonly gemini: GeminiService,
        private readonly panicoService: BotonPanicoService,
        private readonly ubicacionesService: UbicacionesService,
        private readonly controlRondasService: ControlRondasService,
        private readonly events: EventEmitter2
    ) { }

    // ------------------------------------------------------------------
    // HELPERS
    // ------------------------------------------------------------------
    async getEmpleadoByUserId(userId: number) {
        const supabase = this.supabaseService.getClient();
        const { data: empleado } = await supabase.from('empleados').select('*').eq('usuario_id', userId).single();
        if (!empleado) throw new NotFoundException('No se encontrÃ³ registro de empleado asociado a este usuario');
        return empleado;
    }

    async getClienteByUserId(userId: number) {
        const supabase = this.supabaseService.getClient();
        let { data: cliente } = await supabase.from('clientes').select('*').eq('usuario_id', userId).maybeSingle();
        if (!cliente) {
            // Soporte integral para residentes vinculados a la copropiedad/cliente
            const { data: residente } = await supabase.from('residentes').select('cliente_id, puesto_id').eq('usuario_id', userId).maybeSingle();
            if (residente?.cliente_id) {
                const { data: clienteRes } = await supabase.from('clientes').select('*').eq('id', residente.cliente_id).maybeSingle();
                if (clienteRes) {
                    cliente = { ...clienteRes, isResidente: true, puesto_id: residente.puesto_id };
                }
            }
        }
        if (!cliente) throw new NotFoundException('No se encontró registro de cliente o copropiedad asociado a este usuario');
        return cliente;
    }

    // ------------------------------------------------------------------
    // EMPLEADO
    // ------------------------------------------------------------------
    async getPerfilEmpleado(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        // Retornar objeto limpio sin mÃ©tricas sensibles
        const {
            nivel_confianza,
            riesgo_ausencia,
            rendimiento_promedio,
            ultima_evaluacion,
            ...perfilSeguro
        } = empleado;
        return perfilSeguro;
    }

    async getMiInformacionCompleta(userId: number) {
        const supabase = this.supabaseService.getClient();

        // Primero buscamos el ID del empleado asociado al usuario_id
        const { data: empBasic, error: errorBasic } = await supabase
            .from('empleados')
            .select('id')
            .eq('usuario_id', userId)
            .single();

        if (errorBasic || !empBasic) {
            throw new NotFoundException('No se encontrÃ³ registro de empleado asociado a este usuario');
        }

        const sql = `
          SELECT e.*,
                 eps.nombre AS eps_nombre,
                 arl.nombre AS arl_nombre,
                 fp.nombre AS fondo_pension_nombre,
                 cp.tipo_contrato AS contrato_personal_nombre,
                 u.nombre_completo AS creado_por_nombre,
                 uv.nombre_completo AS actualizado_por_nombre,
                 tcv.nombre AS tipo_curso_vigilancia_nombre
          FROM empleados e
          LEFT JOIN eps ON e.eps_id = eps.id
          LEFT JOIN arl ON e.arl_id = arl.id
          LEFT JOIN fondos_pension fp ON e.fondo_pension_id = fp.id
          LEFT JOIN contratos_personal cp ON e.contrato_personal_id = cp.id
          LEFT JOIN usuarios_externos u ON e.creado_por = u.id
          LEFT JOIN usuarios_externos uv ON e.actualizado_por = uv.id
          LEFT JOIN tipos_curso_vigilancia tcv ON e.tipo_curso_vigilancia_id = tcv.id
          WHERE e.id = ${empBasic.id}
          LIMIT 1
        `;

        const { data, error } = await supabase.rpc("exec_sql", { query: sql });

        if (error) {
            throw error;
        }

        const empleados = Array.isArray(data) ? data : [];
        if (!empleados.length) {
            throw new NotFoundException(`Empleado no encontrado`);
        }

        // Retornar informaciÃ³n sin mÃ©tricas sensibles (similar a getMiPerfil)
        const {
            nivel_confianza,
            riesgo_ausencia,
            rendimiento_promedio,
            ultima_evaluacion,
            ...perfilCompleto
        } = empleados[0];

        return perfilCompleto;
    }

    async getMiNomina(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();

        const { data, error } = await supabase
            .from('nomina_empleado')
            .select(`
                *,
                nomina_periodos(anio, mes, fecha_inicio, fecha_fin)
            `)
            .eq('empleado_id', empleado.id)
            .eq('generado', true)
            .order('periodo_id', { ascending: false });

        if (error) throw error;
        return data;
    }

    async getMiNominaHistorial(userId: number) {
        // Alias for getMiNomina basically, or could be paginated
        return this.getMiNomina(userId);
    }

    async getMiDesprendible(periodoId: number, userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();

        // Check if nomina exists for this employee and period
        const { data: nomina } = await supabase
            .from('nomina_empleado')
            .select('*, nomina_periodos(*)')
            .eq('periodo_id', periodoId)
            .eq('empleado_id', empleado.id)
            .single();

        if (!nomina) throw new NotFoundException('No se encontrÃ³ nomina para este periodo');

        // TODO: Generate PDF
        // Mocking return
        return {
            url: `https://api.proliseg.com/downloads/nomina/${empleado.id}/${periodoId}/desprendible.pdf`, // Mock
            mensaje: "La generaciÃ³n de PDF real requiere integraciÃ³n con librerÃ­a PDF"
        };
    }

    async getMiContrato(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();

        const { data, error } = await supabase
            .from('contratos_personal')
            .select('*, salarios(nombre_salario, valor)')
            .eq('empleado_id', empleado.id)
            .eq('estado', 'activo')
            .single();

        if (error && error.code !== 'PGRST116') throw error; // Allow null if no active contract
        return data || { message: 'No tiene contrato activo' };
    }

    async getMiContratoHistorial(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();

        const { data, error } = await supabase
            .from('contratos_personal')
            .select('*')
            .eq('empleado_id', empleado.id)
            .order('fecha_inicio', { ascending: false });

        if (error) throw error;
        return data;
    }

    async getMiPuesto(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();

        const { data, error } = await supabase
            .from('asignacion_guardas_puesto')
            .select(`
                *,
                puestos_trabajo(nombre, direccion, ciudad, contratos(id, cliente_id)),
                subpuestos_trabajo(nombre)
            `)
            .eq('empleado_id', empleado.id)
            .eq('activo', true)
            .single(); // Assuming single assignment at a time

        if (error && error.code !== 'PGRST116') throw error;
        if (data) return data;

        const today = new Date().toISOString().slice(0, 10);
        const { data: turno, error: turnoError } = await supabase
            .from('turnos')
            .select(`
                id,
                puesto_id,
                subpuesto_id,
                fecha,
                hora_inicio,
                hora_fin,
                estado_turno,
                es_reemplazo,
                puestos_trabajo(nombre, direccion, ciudad, latitud, longitud, contratos(id, cliente_id)),
                subpuestos_trabajo(nombre)
            `)
            .eq('empleado_id', empleado.id)
            .eq('fecha', today)
            .not('hora_inicio', 'is', null)
            .order('hora_inicio', { ascending: true })
            .limit(1)
            .maybeSingle();

        if (turnoError && turnoError.code !== 'PGRST116') throw turnoError;
        return turno ? { ...turno, origen: 'turno_dia' } : { message: 'No tiene puesto asignado actualmente' };
    }

    async getMisTurnos(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();

        const { data, error } = await supabase
            .from('turnos')
            .select(`
                *,
                puestos_trabajo(nombre, latitud, longitud, direccion),
                subpuestos_trabajo(nombre)
            `)
            .eq('empleado_id', empleado.id)
            // Mostrar futuros y recientes (ej: ultimos 7 dias + futuros)
            .or(`fecha.gte.${new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]}`)
            .order('fecha', { ascending: true });

        if (error) throw error;
        return data;
    }

    async getMisMinutas(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();

        const { data, error } = await supabase
            .from('minutas')
            .select('*')
            .eq('creada_por', userId)
            .order('created_at', { ascending: false });

        if (error) throw error;
        return data;
    }

    async getMinutasPuesto(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();

        const puestoActual = await this.getPuestoOperativoActual(empleado.id);
        if (!puestoActual?.id) return [];

        // 2. Ver historial completo del puesto
        const { data, error } = await supabase
            .from('minutas')
            .select(`
                *,
                creador:creada_por(nombre_completo) 
            `)
            .eq('puesto_id', puestoActual.id)
            .order('created_at', { ascending: false })
            .limit(100);

        if (error) throw error;
        return data;
    }

    async createMinuta(userId: number, minutaDto: any) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();

        // VALIDACIÃ“N: Solo puede crear si tiene turno ACTIVO ('parcial' es el estado "En Curso" segÃºn DB)
        const { data: turnoActivo } = await supabase
            .from('turnos')
            .select('id, puesto_id')
            .eq('empleado_id', empleado.id)
            .eq('estado_turno', 'parcial') // Changed from 'en_curso'
            .single();

        if (!turnoActivo) {
            throw new ForbiddenException('Solo puedes crear minutas cuando tienes un turno activo (en curso/parcial).');
        }

        // Crear minuta vinculada al turno y puesto
        const { data, error } = await supabase
            .from('minutas')
            .insert({
                ...minutaDto,
                creada_por: userId,
                turno_id: turnoActivo.id,
                puesto_id: turnoActivo.puesto_id,
                fecha: new Date().toISOString().split('T')[0], // Fecha actual
                hora: new Date().toLocaleTimeString('en-US', { hour12: false }) // Hora actual
            })
            .select()
            .single();

        if (error) throw error;
        return data;
    }

    // ------------------------------------------------------------------
    // CLIENTE
    // ------------------------------------------------------------------
    async getMiContratoCliente(userId: number) {
        const cliente = await this.getClienteByUserId(userId);
        const supabase = this.supabaseService.getClient();

        // Obtener historial completo de contratos (activos e inactivos)
        const { data, error } = await supabase
            .from('contratos')
            .select(`
                *,
                tipo_servicio(nombre),
                puestos_trabajo(nombre, direccion, ciudad)
            `)
            .eq('cliente_id', cliente.id)
            .order('fecha_inicio', { ascending: false });

        if (error) throw error;
        return data;
    }

    async getDetalleContratoCliente(userId: number, contratoId: number) {
        const cliente = await this.getClienteByUserId(userId);
        const supabase = this.supabaseService.getClient();

        // 1. Verificar que el contrato pertenezca al cliente
        const { data: contrato, error: contratoError } = await supabase
            .from('contratos')
            .select(`
                *,
                tipo_servicio(nombre)
            `)
            .eq('id', contratoId)
            .eq('cliente_id', cliente.id)
            .single();

        if (contratoError || !contrato) {
            throw new ForbiddenException('Contrato no encontrado o no autorizado');
        }

        // 2. Obtener puestos asociados al contrato
        const { data: puestos, error: puestosError } = await supabase
            .from('puestos_trabajo')
            .select('*')
            .eq('contrato_id', contrato.id);

        if (puestosError) throw puestosError;

        // 3. Para cada puesto, obtener los vigilantes asignados ACTIVOS
        const puestosConVigilantes = await Promise.all(puestos.map(async (puesto) => {
            const { data: asignaciones } = await supabase
                .from('asignacion_guardas_puesto')
                .select(`
                    id,
                    empleado:empleado_id(
                        id,
                        nombre_completo,
                        documento
                    ),
                    cargo
                `)
                .eq('puesto_id', puesto.id)
                .eq('activo', true);

            return {
                ...puesto,
                vigilantes_asignados: asignaciones ? asignaciones.map(a => ({
                    empleado: a.empleado,
                    cargo: a.cargo
                })) : []
            };
        }));

        return {
            contrato,
            puestos: puestosConVigilantes
        };
    }

    async getHorariosContratoCliente(userId: number, contratoId: number, fechaInicio?: string, fechaFin?: string) {
        const cliente = await this.getClienteByUserId(userId);
        const supabase = this.supabaseService.getClient();

        // 1. Verificar contrato
        const { data: contrato } = await supabase
            .from('contratos')
            .select('id')
            .eq('id', contratoId)
            .eq('cliente_id', cliente.id)
            .single();

        if (!contrato) throw new ForbiddenException('Contrato no encontrado o no autorizado');

        // 2. Obtener IDs de puestos
        const { data: puestos } = await supabase
            .from('puestos_trabajo')
            .select('id, nombre')
            .eq('contrato_id', contratoId);

        if (!puestos || puestos.length === 0) return [];

        const puestoIds = puestos.map(p => p.id);
        const puestosMap = puestos.reduce((acc, p) => ({ ...acc, [p.id]: p.nombre }), {});

        // 3. Consultar turnos
        let query = supabase
            .from('turnos')
            .select(`
                id,
                fecha,
                hora_inicio,
                hora_fin,
                puesto_id,
                subpuestos_trabajo(nombre),
                empleado:empleado_id(nombre_completo)
            `)
            .in('puesto_id', puestoIds)
            .order('fecha', { ascending: true });

        if (fechaInicio) {
            query = query.gte('fecha', fechaInicio);
        } else {
            // Default: desde inicio de mes actual
            const startOfMonth = new Date();
            startOfMonth.setDate(1);
            query = query.gte('fecha', startOfMonth.toISOString().split('T')[0]);
        }

        if (fechaFin) {
            query = query.lte('fecha', fechaFin);
        }

        const { data: turnos, error } = await query;

        if (error) throw error;

        // Formatear respuesta para que sea amigable
        return turnos.map(t => ({
            ...t,
            puesto_nombre: puestosMap[t.puesto_id]
        }));
    }

    async getMinutasCliente(userId: number) {
        const cliente = await this.getClienteByUserId(userId);
        const supabase = this.supabaseService.getClient();

        // Logic: Contracts -> Puestos -> Minutas
        const { data: contratos } = await supabase.from('contratos').select('id').eq('cliente_id', cliente.id);
        if (!contratos || contratos.length === 0) return [];
        const contratoIds = contratos.map(c => c.id);

        const { data: puestos } = await supabase.from('puestos_trabajo').select('id').in('contrato_id', contratoIds);
        if (!puestos || puestos.length === 0) return [];
        const puestoIds = puestos.map(p => p.id);

        if (puestoIds.length === 0) return [];

        const { data, error } = await supabase
            .from('minutas')
            .select(`
                *,
                puestos_trabajo(nombre)
            `)
            .in('puesto_id', puestoIds)
            .eq('visible_para_cliente', true)
            .order('created_at', { ascending: false });

        if (error) throw error;
        return data;
    }

    async getNovedadesCliente(userId: number) {
        const cliente = await this.getClienteByUserId(userId);
        const supabase = this.supabaseService.getClient();

        // Logic: Contracts -> Typo -> Turnos -> Novedades? Or linked via Puesto?
        // Schema check: 'novedades' has 'turno_id'. Turno has 'puesto_id'.

        const { data: contratos } = await supabase.from('contratos').select('id').eq('cliente_id', cliente.id);
        if (!contratos || contratos.length === 0) return [];
        const contratoIds = contratos.map(c => c.id);

        const { data: puestos } = await supabase.from('puestos_trabajo').select('id').in('contrato_id', contratoIds);
        if (!puestos || puestos.length === 0) return [];
        const puestoIds = puestos.map(p => p.id);

        if (puestoIds.length === 0) return [];

        // Find turnos in these puestos
        // Be careful with large datasets. Maybe limit date?
        // A better schema would link Novedad directly to Puesto or have materialized view.
        // For now: JOIN query

        const { data, error } = await supabase
            .from('novedades')
            .select(`
                *,
                turnos!inner(puesto_id)
            `)
            .in('turnos.puesto_id', puestoIds) // Filter by related
            .order('created_at', { ascending: false });

        if (error) throw error;
        return data;
    }

    async getEmpleadosAsignadosCliente(userId: number) {
        const cliente = await this.getClienteByUserId(userId);
        const supabase = this.supabaseService.getClient();

        // 1. Obtener todos los contratos del cliente
        const { data: contratos } = await supabase
            .from('contratos')
            .select('id')
            .eq('cliente_id', cliente.id);

        if (!contratos || contratos.length === 0) return [];
        const contratoIds = contratos.map(c => c.id);

        // 2. Obtener puestos de esos contratos
        const { data: puestos } = await supabase
            .from('puestos_trabajo')
            .select('id, nombre')
            .in('contrato_id', contratoIds)
            .eq('activo', true);

        if (!puestos || puestos.length === 0) return [];
        const puestoIds = puestos.map(p => p.id);

        // 3. Obtener asignaciones activas
        const { data: asignaciones, error } = await supabase
            .from('asignacion_guardas_puesto')
            .select(`
                puesto_id,
                empleado:empleado_id(
                    id,
                    nombre_completo,
                    cedula,
                    telefono,
                    experiencia,
                    foto_perfil_url
                )
            `)
            .in('puesto_id', puestoIds)
            .eq('activo', true);

        if (error) throw error;

        // 4. Mapear con informaciÃ³n del puesto
        const puestosMap = puestos.reduce((acc, p) => ({ ...acc, [p.id]: p.nombre }), {});

        return asignaciones.map(a => ({
            puesto_nombre: puestosMap[a.puesto_id],
            empleado: a.empleado
        }));
    }

    // ------------------------------------------------------------------
    // PQRSF (CLIENTE)
    // ------------------------------------------------------------------
    async getPqrsCliente(userId: number, filters?: { estado?: string; fechaInicio?: string; fechaFin?: string }) {
        const cliente = await this.getClienteByUserId(userId);
        const supabase = this.supabaseService.getClient();

        let query = supabase
            .from('pqrsf')
            .select(`
                *,
                contrato:contrato_id(id),
                puesto:puesto_id(nombre)
            `)
            .eq('cliente_id', cliente.id)
            .neq('estado', 'cancelado') // Excluir soft-deleted por defecto
            .order('created_at', { ascending: false });

        if (filters?.estado) query = query.eq('estado', filters.estado);
        if (filters?.fechaInicio) query = query.gte('created_at', filters.fechaInicio);
        if (filters?.fechaFin) query = query.lte('created_at', filters.fechaFin);
        if ((cliente as any).isResidente) {
            query = query.eq('usuario_cliente_id', userId);
        }

        const { data, error } = await query;

        if (error) throw error;
        return data;
    }

    async getPqrsDetalleCliente(userId: number, pqrsfId: number) {
        const cliente = await this.getClienteByUserId(userId);
        const supabase = this.supabaseService.getClient();

        const { data, error } = await supabase
            .from('pqrsf')
            .select(`
                *,
                contrato:contrato_id(id),
                puesto:puesto_id(nombre),
                respuestas:pqrsf_respuestas(
                    id, mensaje, created_at, visible_para_cliente,
                    respondido_por:respondido_por(nombre_completo, rol)
                ),
                adjuntos:pqrsf_adjuntos(*)
            `)
            .eq('id', pqrsfId)
            // Ensure client owns this PQRS
            .eq('cliente_id', cliente.id)
            .single();

        if (error) throw error;
        if (!data) throw new NotFoundException('PQRSF no encontrado o no autorizado');

        // Filtrar respuestas visibles para cliente
        data.respuestas = data.respuestas.filter(r => r.visible_para_cliente);

        return data;
    }

    async createPqrsCliente(userId: number, dto: any) {
        const cliente: any = await this.getClienteByUserId(userId);
        const supabase = this.supabaseService.getClient();

        // Extraer archivos o propiedades no serializables en tabla pqrsf
        const { archivos, file, files, ...safeDto } = dto;

        // Validar si contrato/puesto pertenecen al cliente si se envían
        if (safeDto.contrato_id) {
            const { data: contrato } = await supabase
                .from('contratos')
                .select('id')
                .eq('id', safeDto.contrato_id)
                .eq('cliente_id', cliente.id)
                .single();
            if (!contrato) throw new ForbiddenException('El contrato especificado no pertenece a su cuenta');
        }

        const insertPayload: any = {
            ...safeDto,
            cliente_id: cliente.id,
            usuario_cliente_id: userId,
            puesto_id: safeDto.puesto_id || cliente.puesto_id || undefined,
            fecha_creacion: new Date().toISOString()
        };

        const { data, error } = await supabase
            .from('pqrsf')
            .insert(insertPayload)
            .select()
            .single();

        if (error) throw error;
        return data;
    }

    async addAdjuntoCliente(userId: number, pqrsId: number, file: any) {
        const cliente = await this.getClienteByUserId(userId);
        const supabase = this.supabaseService.getClient();

        // 1. Verificar que PQRS pertenezca al cliente
        const { data: pqrs, error } = await supabase
            .from('pqrsf')
            .select('id')
            .eq('id', pqrsId)
            .eq('cliente_id', cliente.id)
            .single();

        if (error || !pqrs) {
            throw new NotFoundException('PQRSF no encontrado o no autorizado');
        }

        // 2. Usar servicio de PQRSF para subir archivo
        // Determinar tipo bÃ¡sico
        let tipo = 'otro';
        if (file.mimetype.startsWith('image/')) tipo = 'imagen';
        else if (file.mimetype === 'application/pdf') tipo = 'pdf';

        return this.pqrsfService.addAdjunto(pqrsId, userId, file, tipo);
    }

    // ------------------------------------------------------------------
    // AUTO-ASISTENCIA (SELF-SERVICE CLOCK-IN/OUT)
    // ------------------------------------------------------------------

    async getMiAsistenciaActiva(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();

        const { data, error } = await supabase
            .from('turnos_asistencia')
            .select(`
                *,
                turno:turno_id (
                    id,
                    fecha,
                    hora_inicio,
                    hora_fin,
                    subpuesto:subpuesto_id (
                        id,
                        nombre,
                        puesto:puesto_id (
                            id,
                            nombre
                        )
                    )
                )
            `)
            .eq('empleado_id', empleado.id)
            .is('hora_salida', null)
            .order('hora_entrada', { ascending: false })
            .limit(1)
            .maybeSingle();

        if (error) throw error;
        return data;
    }

    async getMiHistorialAsistencia(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();

        const { data, error } = await supabase
            .from('turnos_asistencia')
            .select(`
                *,
                turno:turno_id (
                    id,
                    fecha,
                    hora_inicio,
                    hora_fin,
                    subpuesto:subpuesto_id (
                        id,
                        nombre,
                        puesto:puesto_id (
                            id,
                            nombre
                        )
                    )
                )
            `)
            .eq('empleado_id', empleado.id)
            .order('hora_entrada', { ascending: false })
            .limit(20);

        if (error) throw error;
        return data;
    }

    private esPersonalTecnico(empBasic: any, usuarioRol?: string): boolean {
        return [empBasic?.rol, empBasic?.cargo_oficial, usuarioRol]
            .some((r) => /tecnic|técnic/i.test(String(r || '')));
    }

    private esPuestoOperacionesTecnicas(puesto: any): boolean {
        const codigo = String(puesto?.codigo_puesto || '').trim().toUpperCase();
        const nombre = String(puesto?.nombre || '').trim();
        return codigo === 'OP-TEC' || /OPERACIONES\s+T[EÉ]CNICAS/i.test(nombre);
    }

    /**
     * Busca o aprovisiona el puesto operativo "OPERACIONES TÉCNICAS" y su subpuesto base.
     */
    private async obtenerPuestoOperacionesTecnicas(fechaColombia: string) {
        const supabase = this.supabaseService.getClient();

        let { data: puesto } = await supabase
            .from('puestos_trabajo')
            .select('id, nombre, codigo_puesto, contrato_id')
            .or('codigo_puesto.eq.OP-TEC,nombre.ilike.%OPERACIONES TÉCNICAS%,nombre.ilike.%OPERACIONES TECNICAS%')
            .is('deleted_at', null)
            .eq('activo', true)
            .order('id', { ascending: true })
            .limit(1)
            .maybeSingle();

        if (!puesto) {
            let { data: cliente } = await supabase
                .from('clientes')
                .select('id')
                .ilike('nombre_empresa', '%PROLISEG%')
                .order('id', { ascending: true })
                .limit(1)
                .maybeSingle();

            if (!cliente) {
                const { data: nuevoCliente } = await supabase
                    .from('clientes')
                    .insert({
                        nombre_empresa: 'PROLISEG LTDA - OPERACIÓN INTERNA',
                        direccion: 'Itinerario Móvil / Campo',
                        activo: true
                    })
                    .select('id')
                    .single();
                cliente = nuevoCliente;
            }

            let { data: contrato } = await supabase
                .from('contratos')
                .select('id')
                .eq('cliente_id', cliente!.id)
                .eq('estado', true)
                .order('id', { ascending: true })
                .limit(1)
                .maybeSingle();

            if (!contrato) {
                const { data: nuevoContrato } = await supabase
                    .from('contratos')
                    .insert({
                        cliente_id: cliente!.id,
                        valor: 0,
                        guardas_activos: 0,
                        fecha_inicio: fechaColombia,
                        estado: true,
                        estado_firma: 'firmado'
                    })
                    .select('id')
                    .single();
                contrato = nuevoContrato;
            }

            const { data: nuevoPuesto, error: errPuesto } = await supabase
                .from('puestos_trabajo')
                .insert({
                    contrato_id: contrato!.id,
                    nombre: 'OPERACIONES TÉCNICAS',
                    direccion: 'Ubicación Variable / Campo',
                    ciudad: 'Cali',
                    activo: true,
                    codigo_puesto: 'OP-TEC'
                })
                .select('id, nombre, codigo_puesto, contrato_id')
                .single();

            if (errPuesto) throw new BadRequestException(`No se pudo preparar puesto técnico: ${errPuesto.message}`);
            puesto = nuevoPuesto;
        }

        let { data: subpuesto } = await supabase
            .from('subpuestos_trabajo')
            .select('id, nombre')
            .eq('puesto_id', puesto!.id)
            .eq('activo', true)
            .order('id', { ascending: true })
            .limit(1)
            .maybeSingle();

        if (!subpuesto) {
            const { data: nuevoSub } = await supabase
                .from('subpuestos_trabajo')
                .insert({
                    puesto_id: puesto!.id,
                    nombre: 'Técnicos en Campo',
                    descripcion: 'Personal técnico con horario y ubicación flexible',
                    activo: true,
                    guardas_activos: 1
                })
                .select('id, nombre')
                .single();
            subpuesto = nuevoSub;
        } else if (subpuesto.nombre === 'General') {
            await supabase
                .from('subpuestos_trabajo')
                .update({
                    nombre: 'Técnicos en Campo',
                    descripcion: 'Personal técnico con horario y ubicación flexible'
                })
                .eq('id', subpuesto.id);
        }

        return { puesto: puesto!, subpuesto: subpuesto! };
    }

    /**
     * Asegura que exista el puesto operativo "OPERACIONES TÉCNICAS" (y su subpuesto)
     * y retorna o crea automáticamente el turno del día para el técnico dentro de ESE puesto,
     * evitando reutilizar turnos antiguos de "PUESTO GENERICO".
     */
    private async asegurarTurnoFlexibleTecnico(empleadoId: number, fechaColombia: string) {
        const supabase = this.supabaseService.getClient();

        // 1. Resolver siempre primero el puesto operativo "OPERACIONES TÉCNICAS"
        const { puesto, subpuesto } = await this.obtenerPuestoOperacionesTecnicas(fechaColombia);

        // 2. Buscar si el técnico ya tiene turno hoy DENTRO de "OPERACIONES TÉCNICAS"
        const { data: turnosHoyOpTec } = await supabase
            .from('turnos')
            .select('id, puesto_id, subpuesto_id, empleado_id, fecha, hora_inicio, hora_fin, tipo_turno, estado_turno')
            .eq('empleado_id', empleadoId)
            .eq('fecha', fechaColombia)
            .eq('puesto_id', puesto.id)
            .order('id', { ascending: true });

        if (turnosHoyOpTec && turnosHoyOpTec.length > 0) {
            const operativo = turnosHoyOpTec.find(
                (t) => t.hora_inicio !== null && String(t.tipo_turno || '').toUpperCase() !== 'DESCANSO'
            );
            return operativo || turnosHoyOpTec[0];
        }

        // 3. Crear turno flexible del día para el técnico en OPERACIONES TÉCNICAS
        const { data: nuevoTurno, error: errTurno } = await supabase
            .from('turnos')
            .insert({
                empleado_id: empleadoId,
                puesto_id: puesto.id,
                subpuesto_id: subpuesto.id,
                fecha: fechaColombia,
                hora_inicio: '07:00:00',
                hora_fin: '18:00:00',
                tipo_turno: 'FLEXIBLE',
                estado_turno: 'parcial',
                duracion_horas: 8,
                observaciones: 'Jornada técnica flexible con ubicación variable'
            })
            .select('id, puesto_id, subpuesto_id, empleado_id, fecha, hora_inicio, hora_fin, tipo_turno, estado_turno')
            .single();

        if (errTurno) throw new BadRequestException(`No se pudo generar turno flexible: ${errTurno.message}`);
        return nuevoTurno;
    }

    async marcarAsistenciaEntrada(userId: number, dto: RegistrarMiAsistenciaEntradaDto) {
        const supabase = this.supabaseService.getClient();

        // 1. Obtener datos del empleado y su rol real (empleados + usuarios_externos)
        const { data: empBasic } = await supabase
            .from('empleados')
            .select('id, nombre_completo, rol, cargo_oficial, sede_id, usuario:usuario_id(rol)')
            .eq('usuario_id', userId)
            .single();
        if (!empBasic) throw new NotFoundException('Empleado no encontrado');

        const usuarioObj = Array.isArray((empBasic as any).usuario) ? (empBasic as any).usuario[0] : (empBasic as any).usuario;
        const esTecnico = this.esPersonalTecnico(empBasic, usuarioObj?.rol);

        const now = getColombiaTime();
        const hoyColombia = now.toISOString().slice(0, 10);

        // 2. Verificar si existe algún tramo de asistencia sin cerrar
        const { data: abierta } = await supabase
            .from('turnos_asistencia')
            .select('id, turno_id, hora_entrada, observaciones')
            .eq('empleado_id', empBasic.id)
            .is('hora_salida', null)
            .order('hora_entrada', { ascending: false })
            .limit(1)
            .maybeSingle();

        if (abierta) {
            const fechaAbierta = String(abierta.hora_entrada || '').slice(0, 10);
            if (fechaAbierta === hoyColombia) {
                throw new BadRequestException('Ya tienes una entrada activa hoy. Marca la salida primero para abrir un nuevo tramo.');
            } else if (esTecnico && fechaAbierta) {
                // Autocerrar tramo olvidado de un día anterior para jamás bloquear el inicio de jornada del técnico
                const cierrePrevioIso = `${fechaAbierta}T23:59:00.000Z`;
                await supabase
                    .from('turnos_asistencia')
                    .update({
                        hora_salida: cierrePrevioIso,
                        estado_asistencia: 'cumplido',
                        observaciones: `${abierta.observaciones || ''} | Cierre automático fin de día previo`.trim()
                    })
                    .eq('id', abierta.id);
                if (abierta.turno_id) {
                    await supabase.from('turnos').update({ estado_turno: 'cumplido' }).eq('id', abierta.turno_id);
                }
            }
        }

        // 3. Resolver turno del empleado (para técnicos siempre priorizar OPERACIONES TÉCNICAS y jamás caer en PUESTO GENERICO)
        let turno: any = null;
        if (dto.turno_id && dto.turno_id > 0) {
            const { data: tData } = await supabase
                .from('turnos')
                .select('id, puesto_id, subpuesto_id, empleado_id, fecha, hora_inicio, hora_fin, tipo_turno, puesto:puesto_id(id, nombre, codigo_puesto)')
                .eq('id', dto.turno_id)
                .maybeSingle();

            if (tData) {
                if (tData.empleado_id !== empBasic.id) throw new ForbiddenException('Este turno no te pertenece');
                const puestoTurno = Array.isArray((tData as any).puesto) ? (tData as any).puesto[0] : (tData as any).puesto;
                const esHoy = String(tData.fecha || '').slice(0, 10) === hoyColombia;
                if (!esTecnico) {
                    turno = tData;
                } else if (esHoy && this.esPuestoOperacionesTecnicas(puestoTurno)) {
                    turno = tData;
                }
            }
        }

        if (!turno && esTecnico) {
            turno = await this.asegurarTurnoFlexibleTecnico(empBasic.id, hoyColombia);
        }

        const effectiveTurnoId: number | undefined = turno?.id || dto.turno_id || undefined;
        dto.foto_url = await this.ensureAsistenciaFotoUrl(dto.foto_url, (dto as any).foto, userId, effectiveTurnoId, 'entrada');
        console.log(`📥 [AutoservicioService] Intentando registrar ENTRADA para usuario ${userId}:`, {
            turno_id: effectiveTurnoId,
            esTecnico,
            lat: dto.latitud,
            lng: dto.longitud,
            tiene_foto: !!dto.foto_url
        });

        const esFlexible = esTecnico || String(turno?.tipo_turno || '').toUpperCase() === 'FLEXIBLE';
        let observaciones_calculadas = 'Entrada Normal.';

        // 4. Ventana de horario (solo aplica a turnos fijos; técnicos tienen horario 100% flexible)
        if (turno && !esFlexible) {
            const [h, m, s] = (turno.hora_inicio || '00:00:00').split(':');
            const turnoFechaInicio = new Date(turno.fecha);
            turnoFechaInicio.setHours(parseInt(h), parseInt(m), parseInt(s || '0'));

            const diffMinutos = (turnoFechaInicio.getTime() - now.getTime()) / (1000 * 60);
            if (diffMinutos > 20) {
                throw new ForbiddenException('Aún no puedes marcar entrada. Se habilita 20 minutos antes del inicio.');
            }

            const minutosTarde = Math.floor((now.getTime() - turnoFechaInicio.getTime()) / (1000 * 60));
            if (minutosTarde > 0) {
                observaciones_calculadas = `Llegada tarde: ${minutosTarde} min.`;
            } else {
                observaciones_calculadas = 'Entrada Normal.';
            }
        } else if (esFlexible) {
            let numeroTramo = 1;
            if (effectiveTurnoId) {
                const { count } = await supabase
                    .from('turnos_asistencia')
                    .select('id', { count: 'exact', head: true })
                    .eq('turno_id', effectiveTurnoId)
                    .eq('empleado_id', empBasic.id);
                numeroTramo = (count || 0) + 1;
            }
            observaciones_calculadas = `Horario Flexible - Entrada #${numeroTramo}.`;
        }

        // 5. Validar distancia (1000m solo para guardas de puesto fijo; técnicos tienen ubicación variable)
        let subpuesto: any = null;
        if (turno?.subpuesto_id) {
            const { data } = await supabase.from('subpuestos_trabajo').select('*, puesto:puesto_id(*)').eq('id', turno.subpuesto_id).maybeSingle();
            subpuesto = data;
        }

        let puesto = subpuesto ? (Array.isArray(subpuesto.puesto) ? subpuesto.puesto[0] : subpuesto.puesto) : null;
        if (!puesto && empBasic.sede_id) {
            const { data: sData } = await supabase.from('sedes').select('id, nombre, latitud, longitud').eq('id', empBasic.sede_id).maybeSingle();
            if (sData) puesto = sData;
        }

        let distancia = 0;
        if (puesto?.latitud && puesto?.longitud && dto.latitud && dto.longitud) {
            distancia = calcularDistancia(parseFloat(dto.latitud), parseFloat(dto.longitud), parseFloat(puesto.latitud), parseFloat(puesto.longitud));
        }

        const rolNorm = (empBasic.rol || empBasic.cargo_oficial || '').toString().toLowerCase();
        const esMovil = esFlexible || rolNorm.includes('supervisor');

        if (puesto && distancia > 1000 && !esMovil) {
            throw new ForbiddenException(`Estás fuera del rango permitido (${Math.round(distancia)}m). Máximo 1000m.`);
        }

        const notaUsuario = (dto.observaciones || (dto as any).observacion || '').toString().trim();
        if (notaUsuario) observaciones_calculadas += ` Nota: ${notaUsuario}`;

        if (!esFlexible) {
            try {
                const empleadoIA = { nombre: empBasic.nombre_completo };
                const puestoIA = puesto || { nombre: 'Itinerario Técnico / Móvil' };
                const iaRes = await analizarAsistenciaIA(this.gemini, empleadoIA, puestoIA, distancia, 'entrada', dto.foto_url);
                observaciones_calculadas += ` | IA: ${iaRes}`;
            } catch (e) {
                console.warn(`IA Analysis failed: ${e.message}`);
            }
        }

        // 6. Registrar tramo en turnos_asistencia
        const { data: newAsis, error: errAsis } = await supabase.from('turnos_asistencia').insert({
            turno_id: effectiveTurnoId || null,
            empleado_id: empBasic.id,
            hora_entrada: now.toISOString(),
            observaciones: observaciones_calculadas,
            registrado_por: userId,
            metodo_registro: 'app',
            estado_asistencia: 'parcial',
            foto_entrada: dto.foto_url,
            latitud_entrada: String(dto.latitud),
            longitud_entrada: String(dto.longitud)
        }).select().single();

        if (errAsis) throw errAsis;

        // 7. Insertar en log histórico 'asistencias'
        await supabase.from('asistencias').insert({
            empleado_id: empBasic.id,
            turno_id: effectiveTurnoId || null,
            tipo_marca: 'entrada',
            timestamp: now.toISOString(),
            latitud_entrada: String(dto.latitud),
            longitud_entrada: String(dto.longitud),
            registrada_por: userId,
            evidencia_foto_url: dto.foto_url
        });

        if (effectiveTurnoId) {
            await supabase.from('turnos').update({ estado_turno: 'parcial' }).eq('id', effectiveTurnoId);
        }

        // 8. Registrar punto inicial de tracking en empleado_ubicaciones
        const latNum = parseFloat(dto.latitud);
        const lngNum = parseFloat(dto.longitud);
        if (!Number.isNaN(latNum) && !Number.isNaN(lngNum)) {
            this.ubicacionesService.registrar({
                empleado_id: empBasic.id,
                usuario_id: userId,
                latitud: latNum,
                longitud: lngNum,
                evento: 'entrada_asistencia',
                timestamp: Date.now(),
            } as any).catch((err) => this.logger.warn(`No se pudo registrar punto GPS inicial: ${err?.message}`));
        }

        return {
            message: '✅ Entrada registrada con éxito',
            distancia_metros: distancia,
            asistencia_id: newAsis.id,
            turno_id: effectiveTurnoId || null
        };
    }

    async marcarAsistenciaSalida(userId: number, dto: RegistrarMiAsistenciaSalidaDto) {
        const supabase = this.supabaseService.getClient();

        // 1. Obtener datos del empleado y su rol real
        const { data: empBasic } = await supabase
            .from('empleados')
            .select('id, nombre_completo, rol, cargo_oficial, sede_id, usuario:usuario_id(rol)')
            .eq('usuario_id', userId)
            .single();
        if (!empBasic) throw new NotFoundException('Empleado no encontrado');

        const usuarioObj = Array.isArray((empBasic as any).usuario) ? (empBasic as any).usuario[0] : (empBasic as any).usuario;
        const esTecnico = this.esPersonalTecnico(empBasic, usuarioObj?.rol);

        // 2. Buscar registro de entrada activo
        let asisId = dto.asistencia_id || dto.id;
        let asistencia: any = null;

        if (asisId) {
            const { data } = await supabase
                .from('turnos_asistencia')
                .select('*')
                .eq('id', asisId)
                .eq('empleado_id', empBasic.id)
                .maybeSingle();
            asistencia = data;
        }

        if (!asistencia || asistencia.hora_salida) {
            const { data } = await supabase
                .from('turnos_asistencia')
                .select('*')
                .eq('empleado_id', empBasic.id)
                .is('hora_salida', null)
                .order('hora_entrada', { ascending: false })
                .limit(1)
                .maybeSingle();
            if (data) asistencia = data;
        }

        if (!asistencia) throw new NotFoundException('No se encontró registro de entrada activo para esta salida');
        if (asistencia.hora_salida) throw new ForbiddenException('La salida ya fue registrada');

        asisId = asistencia.id;
        const targetTurnoId = dto.turno_id || asistencia.turno_id;

        dto.foto_url = await this.ensureAsistenciaFotoUrl(dto.foto_url, (dto as any).foto, userId, targetTurnoId, 'salida');
        console.log(`📥 [AutoservicioService] Intentando registrar SALIDA para usuario ${userId}:`, {
            turno_id: targetTurnoId,
            asistencia_id: asisId,
            esTecnico,
            lat: dto.latitud,
            lng: dto.longitud,
            tiene_foto: !!dto.foto_url
        });

        // 3. Verificar turno si aplica
        let turno: any = null;
        if (targetTurnoId) {
            const { data: tData } = await supabase.from('turnos').select('*').eq('id', targetTurnoId).maybeSingle();
            turno = tData;
        }

        const esFlexible = esTecnico || String(turno?.tipo_turno || '').toUpperCase() === 'FLEXIBLE';
        const now = getColombiaTime();
        let obsSalida = esFlexible ? 'Salida Flexible.' : 'Salida Normal.';

        // Solo bloquear salidas anticipadas en turnos fijos (nunca en técnicos)
        if (turno && !esFlexible) {
            const [hFin, mFin, sFin] = (turno.hora_fin || '23:59:59').split(':');
            const turnoFechaFin = new Date(turno.fecha);
            turnoFechaFin.setHours(parseInt(hFin), parseInt(mFin), parseInt(sFin || '0'));
            if (turno.hora_inicio && turno.hora_fin && turno.hora_fin < turno.hora_inicio) {
                turnoFechaFin.setDate(turnoFechaFin.getDate() + 1);
            }

            const minutosParaFin = (turnoFechaFin.getTime() - now.getTime()) / (1000 * 60);
            if (minutosParaFin > 10) {
                throw new ForbiddenException('Aún es muy temprano para registrar la salida.');
            }
            obsSalida = (now.getTime() - turnoFechaFin.getTime()) / (1000 * 60) >= 5 ? 'Salida Tarde.' : 'Salida Normal.';
        }

        // 4. Validar distancia (1000m solo para puestos fijos)
        let subpuesto: any = null;
        if (turno?.subpuesto_id) {
            const { data } = await supabase.from('subpuestos_trabajo').select('*, puesto:puesto_id(*)').eq('id', turno.subpuesto_id).maybeSingle();
            subpuesto = data;
        }
        let puesto = subpuesto ? (Array.isArray(subpuesto.puesto) ? subpuesto.puesto[0] : subpuesto.puesto) : null;
        if (!puesto && empBasic.sede_id) {
            const { data: sData } = await supabase.from('sedes').select('id, nombre, latitud, longitud').eq('id', empBasic.sede_id).maybeSingle();
            if (sData) puesto = sData;
        }

        let distancia = 0;
        if (puesto?.latitud && puesto?.longitud && dto.latitud && dto.longitud) {
            distancia = calcularDistancia(parseFloat(dto.latitud), parseFloat(dto.longitud), parseFloat(puesto.latitud), parseFloat(puesto.longitud));
        }

        const rolNormSalida = (empBasic.rol || empBasic.cargo_oficial || '').toString().toLowerCase();
        const esMovilSalida = esFlexible || rolNormSalida.includes('supervisor');

        if (puesto && distancia > 1000 && !esMovilSalida) {
            throw new ForbiddenException(`Estás demasiado lejos (${Math.round(distancia)}m). Máximo 1000m.`);
        }

        // 5. Observaciones y cálculo de duración del tramo
        let nuevasObservaciones = `${asistencia.observaciones || ''} | Salida: ${obsSalida}`.trim();
        const notaSalida = (dto.observaciones || (dto as any).observacion || '').toString().trim();
        if (notaSalida) nuevasObservaciones += ` Nota: ${notaSalida}`;

        if (!esFlexible) {
            try {
                const empleadoIA = { nombre: empBasic.nombre_completo };
                const puestoIA = puesto || { nombre: 'Lugar no especificado' };
                const iaRes = await analizarAsistenciaIA(this.gemini, empleadoIA, puestoIA, distancia, 'salida');
                nuevasObservaciones += ` | IA: ${iaRes}`;
            } catch (e) {
                console.warn(`IA Analysis failed: ${e.message}`);
            }
        }

        let tiempoTotalMinutos: number | undefined;
        let tiempoTotalHoras: number | undefined;
        if (asistencia.hora_entrada) {
            const entradaMs = new Date(String(asistencia.hora_entrada).replace(' ', 'T').replace(/Z?$/, 'Z')).getTime();
            const diffMin = Math.max(0, Math.round((now.getTime() - entradaMs) / 60000));
            tiempoTotalMinutos = diffMin;
            tiempoTotalHoras = Number((diffMin / 60).toFixed(2));
        }

        // 6. Actualizar turnos_asistencia
        await supabase.from('turnos_asistencia').update({
            hora_salida: now.toISOString(),
            observaciones: nuevasObservaciones,
            estado_asistencia: 'cumplido',
            foto_salida: dto.foto_url || asistencia.foto_salida,
            latitud_salida: String(dto.latitud),
            longitud_salida: String(dto.longitud),
            ...(tiempoTotalMinutos !== undefined ? { tiempo_total_minutos: tiempoTotalMinutos, tiempo_total_horas: tiempoTotalHoras } : {})
        }).eq('id', asisId);

        // 7. Log histórico
        await supabase.from('asistencias').insert({
            empleado_id: empBasic.id,
            turno_id: targetTurnoId || null,
            tipo_marca: 'salida',
            timestamp: now.toISOString(),
            latitud_salida: String(dto.latitud),
            longitud_salida: String(dto.longitud),
            registrada_por: userId,
            evidencia_foto_url: dto.foto_url
        });

        if (targetTurnoId) {
            const { data: tramosTurno } = await supabase
                .from('turnos_asistencia')
                .select('tiempo_total_horas')
                .eq('turno_id', targetTurnoId);
            const sumaHoras = (tramosTurno || []).reduce((acc, row) => acc + Number(row.tiempo_total_horas || 0), 0);
            await supabase
                .from('turnos')
                .update({
                    estado_turno: 'cumplido',
                    horas_reportadas: Number(sumaHoras.toFixed(2))
                })
                .eq('id', targetTurnoId);
        }

        // 8. Registrar punto final del tramo en empleado_ubicaciones
        const latNum = parseFloat(dto.latitud);
        const lngNum = parseFloat(dto.longitud);
        if (!Number.isNaN(latNum) && !Number.isNaN(lngNum)) {
            this.ubicacionesService.registrar({
                empleado_id: empBasic.id,
                usuario_id: userId,
                latitud: latNum,
                longitud: lngNum,
                evento: 'salida_asistencia',
                timestamp: Date.now(),
            } as any).catch((err) => this.logger.warn(`No se pudo registrar punto GPS salida: ${err?.message}`));
        }

        return {
            message: '✅ Salida registrada con éxito.',
            tiempo_total_minutos: tiempoTotalMinutos,
            tiempo_total_horas: tiempoTotalHoras
        };
    }

    // ------------------------------------------------------------------
    // BOTÃ“N DE PÃNICO & UBICACIÃ“N (AUTOSERVICIO)
    // ------------------------------------------------------------------

    async activarMiPanico(userId: number, dto: ActivarMiPanicoDto, ipAddress: string) {
        const empleado = await this.getEmpleadoByUserId(userId);

        return this.panicoService.activar({
            ...dto,
            origen: 'empleado',
            empleado_id: empleado.id,
            usuario_id: userId
        }, ipAddress);
    }

    async registrarMiUbicacion(userId: number, dto: RegistrarMiUbicacionDto) {
        const empleado = await this.getEmpleadoByUserId(userId);

        // Mapeamos explÃ­citamente para evitar enviar campos que la DB no tenga (como timestamp)
        // y asegurar que los nombres coincidan con la tabla empleado_ubicaciones
        return this.ubicacionesService.registrar({
            empleado_id: empleado.id,
            usuario_id: userId,
            latitud: dto.latitud,
            longitud: dto.longitud,
            precision_metros: dto.precision_metros,
            velocidad: dto.velocidad,
            bateria: dto.bateria,
            timestamp: Date.now(),
            evento: dto.evento || 'tracking'
        });
    }

    // ============================================================
    // ðŸ“¸ SUBIR FOTO EVIDENCIA (AUTOSERVICIO)
    // ============================================================
    async uploadFoto(file: any, userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();
        const timestamp = Date.now();

        // Limpiar nombre de archivo
        const name = file.originalname.split('.')[0].replace(/[^a-z0-9]/gi, '_').toLowerCase();
        const ext = file.originalname.split('.').pop();
        const path = `${empleado.id}/${timestamp}_${name}.${ext}`;

        const { data, error } = await supabase.storage
            .from('asistencias-fotos')
            .upload(path, file.buffer, {
                contentType: file.mimetype,
                upsert: false
            });

        if (error) {
            throw new BadRequestException("Error al subir la evidencia fotogrÃ¡fica");
        }

        // Obtener URL PÃºblica
        const { data: { publicUrl } } = supabase.storage
            .from('asistencias-fotos')
            .getPublicUrl(path);

        return { url: publicUrl };
    }

    // ------------------------------------------------------------------
    // CONTROL DE RONDAS - AUTOSERVICIO VIGILANTE / APP FLUTTER
    // ------------------------------------------------------------------

    async getMisRondas(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const puesto = await this.getPuestoOperativoActual(empleado.id);
        if (!puesto) return { empleado_id: empleado.id, puesto: null, rondas: [], activa: null };

        const supabase = this.supabaseService.getClient();
        const { data: configs, error } = await supabase
            .from('rondas_configuracion_puesto')
            .select(`
                *,
                puesto:puestos_trabajo(id,nombre,codigo_puesto,direccion,ciudad,latitud,longitud),
                puntos:rondas_puntos_control(*)
            `)
            .eq('puesto_id', puesto.id)
            .eq('activo', true)
            .order('created_at', { ascending: false });

        if (error) throw new BadRequestException(error.message);
        const activa = await this.getMiRondaActiva(userId);

        return {
            empleado_id: empleado.id,
            puesto,
            activa: activa?.id ? activa : null,
            rondas: (configs || []).map((config) => ({
                ...config,
                puntos: (config.puntos || []).filter((p) => p.activo).sort((a, b) => a.orden - b.orden),
                recordatorio: this.buildRondaReminder(config)
            }))
        };
    }

    async getMisRondasPendientes(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const payload = await this.getMisRondas(userId);
        const supabase = this.supabaseService.getClient();

        const rondas = await Promise.all((payload.rondas || []).map(async (config) => {
            const { data: ultima } = await supabase
                .from('rondas_ejecuciones_control')
                .select('id,estado,inicio_real,fin_real,fin_programado,porcentaje_cumplimiento')
                .eq('configuracion_id', config.id)
                .eq('empleado_id', empleado.id)
                .order('inicio_real', { ascending: false })
                .limit(1)
                .maybeSingle();

            const nextAt = this.calcularProximaRonda(ultima?.inicio_real, Number(config.frecuencia_minutos || 60));
            const vencida = !ultima || nextAt.getTime() <= Date.now();
            return {
                configuracion_id: config.id,
                puesto: payload.puesto,
                nombre: config.nombre,
                frecuencia_minutos: config.frecuencia_minutos,
                duracion_objetivo_minutos: config.duracion_objetivo_minutos,
                puntos_pendientes: config.puntos?.length || 0,
                ultima_ronda: ultima || null,
                proxima_ronda_at: nextAt.toISOString(),
                debe_recordar: vencida,
                mensaje: vencida ? 'Es hora de iniciar la ronda del puesto.' : 'La ronda aun no esta vencida.'
            };
        }));

        return {
            empleado_id: empleado.id,
            activa: payload.activa,
            pendientes: rondas.filter((r) => r.debe_recordar || payload.activa?.configuracion_id === r.configuracion_id),
            todas: rondas
        };
    }

    async getMiRondaActiva(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();
        const { data, error } = await supabase
            .from('rondas_ejecuciones_control')
            .select(`
                *,
                configuracion:rondas_configuracion_puesto(*, puntos:rondas_puntos_control(*)),
                puesto:puestos_trabajo(id,nombre,codigo_puesto,direccion,ciudad,latitud,longitud)
            `)
            .eq('empleado_id', empleado.id)
            .eq('estado', 'en_proceso')
            .order('inicio_real', { ascending: false })
            .limit(1)
            .maybeSingle();

        if (error && error.code !== 'PGRST116') throw new BadRequestException(error.message);
        if (!data) return null;

        let tracking: any = { lecturas: [], evidencias: [] };
        try {
            tracking = await this.controlRondasService.getTracking(data.id);
        } catch (error) {
            this.logger.warn(`No se pudo cargar tracking de ronda activa ${data.id}: ${error?.message || error}`);
        }
        return {
            ...data,
            configuracion: data.configuracion ? {
                ...data.configuracion,
                puntos: (data.configuracion.puntos || []).filter((p) => p.activo).sort((a, b) => a.orden - b.orden)
            } : null,
            lecturas: tracking.lecturas,
            evidencias: await this.addSignedUrlsToEvidence(tracking.evidencias || [])
        };
    }

    async iniciarMiRonda(userId: number, dto: IniciarMiRondaDto) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const activa = await this.getMiRondaActiva(userId);
        if (activa?.id) throw new BadRequestException('Ya tienes una ronda en proceso. Finalizala antes de iniciar otra.');

        const configuracionId = dto.configuracion_id || await this.getConfiguracionRondaActualId(empleado.id);
        const ronda = await this.controlRondasService.iniciar({
            configuracion_id: configuracionId,
            empleado_id: empleado.id,
            dispositivo_id: dto.dispositivo_id
        }, { id: userId, empleado_id: empleado.id });

        if (dto.latitud && dto.longitud) {
            await this.registrarTrackingMiRonda(userId, ronda.id, {
                latitud: dto.latitud,
                longitud: dto.longitud,
                evento: 'inicio',
                dispositivo_id: dto.dispositivo_id
            });
        }

        return this.getTrackingMiRonda(userId, ronda.id);
    }

    async registrarCheckMiRonda(userId: number, ejecucionId: number, dto: RegistrarCheckQrRondaDto) {
        const empleado = await this.getEmpleadoByUserId(userId);
        await this.assertMiRonda(empleado.id, ejecucionId);
        return this.controlRondasService.registrarLectura(ejecucionId, dto, { id: userId, empleado_id: empleado.id });
    }

    async registrarCheckMiRondaConFoto(userId: number, ejecucionId: number, dto: RegistrarCheckQrRondaDto, file: any) {
        const evidencia = file
            ? await this.subirEvidenciaMiRonda(userId, ejecucionId, file, {
                punto_id: dto.punto_id,
                tipo: 'foto_check',
                latitud: dto.latitud,
                longitud: dto.longitud
            })
            : null;

        const lectura = await this.registrarCheckMiRonda(userId, ejecucionId, {
            ...dto,
            punto_id: Number(dto.punto_id),
            latitud: dto.latitud !== undefined ? Number(dto.latitud) : undefined,
            longitud: dto.longitud !== undefined ? Number(dto.longitud) : undefined,
            precision_metros: dto.precision_metros !== undefined ? Number(dto.precision_metros) : undefined,
            evidencia_foto_url: evidencia?.signed_url || dto.evidencia_foto_url,
            evidencia_foto_path: evidencia?.storage_path || dto.evidencia_foto_path
        });

        if (evidencia?.id) {
            await this.supabaseService.getSupabaseAdminClient()
                .from('rondas_evidencias')
                .update({ lectura_id: lectura.id })
                .eq('id', evidencia.id);
        }

        return { lectura, evidencia };
    }

    async subirEvidenciaMiRonda(userId: number, ejecucionId: number, file: any, body: any = {}) {
        if (!file?.buffer) throw new BadRequestException('Debes enviar una foto de evidencia');
        const empleado = await this.getEmpleadoByUserId(userId);
        const ejecucion = await this.assertMiRonda(empleado.id, ejecucionId);
        const ext = (file.originalname?.split('.').pop() || 'jpg').toLowerCase();
        const safeName = (file.originalname || `evidencia.${ext}`).split('.')[0].replace(/[^a-z0-9]/gi, '_').toLowerCase();
        const path = `${empleado.id}/${ejecucionId}/${Date.now()}_${safeName}.${ext}`;
        const bucket = 'evidenciaronda';

        await this.supabaseService.uploadFile(bucket, path, file.buffer, file.mimetype || 'image/jpeg');
        const signedUrl = await this.supabaseService.getSignedUrl(bucket, path, 60 * 60 * 24);
        const supabase = this.supabaseService.getSupabaseAdminClient();
        const { data, error } = await supabase
            .from('rondas_evidencias')
            .insert({
                ejecucion_id: ejecucionId,
                empleado_id: empleado.id,
                tipo: body.tipo || 'foto',
                bucket,
                storage_path: path,
                public_url: signedUrl,
                tomada_at: new Date().toISOString(),
                latitud: body.latitud !== undefined ? Number(body.latitud) : null,
                longitud: body.longitud !== undefined ? Number(body.longitud) : null,
                metadata: {
                    punto_id: body.punto_id ? Number(body.punto_id) : null,
                    originalname: file.originalname,
                    mimetype: file.mimetype,
                    size: file.size,
                    puesto_id: ejecucion.puesto_id,
                    origen: 'app_flutter'
                }
            })
            .select()
            .single();

        if (error) throw new BadRequestException(error.message);
        await this.insertRondaTracking(ejecucionId, empleado.id, 'foto_tomada', {
            latitud: body.latitud !== undefined ? Number(body.latitud) : null,
            longitud: body.longitud !== undefined ? Number(body.longitud) : null,
            punto_id: body.punto_id ? Number(body.punto_id) : null,
            payload: { evidencia_id: data.id, storage_path: path, tipo: body.tipo || 'foto' }
        });

        return { ...data, signed_url: signedUrl };
    }

    private async ensureAsistenciaFotoUrl(fotoUrl: string | undefined, fotoBase64: string | undefined, userId: number, turnoId: number | undefined, tipo: 'entrada' | 'salida') {
        if (fotoUrl) return fotoUrl;
        if (!fotoBase64) return undefined;

        const match = fotoBase64.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (!match) throw new BadRequestException('Formato de foto invalido. Usa data:image/...;base64,...');

        const mimeType = match[1];
        const extension = mimeType.includes('png') ? 'png' : mimeType.includes('webp') ? 'webp' : 'jpg';
        const buffer = Buffer.from(match[2], 'base64');
        if (!buffer.length) throw new BadRequestException('La foto enviada esta vacia');

        const empleado = await this.getEmpleadoByUserId(userId);
        const bucket = 'asistencias-fotos';
        const folderTurno = turnoId && turnoId > 0 ? String(turnoId) : 'flexible';
        const path = `${empleado.id}/${folderTurno}/${tipo}_${Date.now()}.${extension}`;
        await this.supabaseService.uploadFile(bucket, path, buffer, mimeType);

        const supabase = this.supabaseService.getSupabaseAdminClient();
        const { data } = supabase.storage.from(bucket).getPublicUrl(path);
        return data.publicUrl;
    }

    async registrarTrackingMiRonda(userId: number, ejecucionId: number, dto: TrackingMiRondaDto) {
        const empleado = await this.getEmpleadoByUserId(userId);
        await this.assertMiRonda(empleado.id, ejecucionId);
        return this.insertRondaTracking(ejecucionId, empleado.id, this.normalizeRondaEvento(dto.evento || 'ubicacion'), {
            latitud: Number(dto.latitud),
            longitud: Number(dto.longitud),
            precision_metros: dto.precision_metros,
            velocidad_mps: dto.velocidad,
            bateria: dto.bateria,
            dispositivo_id: dto.dispositivo_id,
            payload: {
                precision_metros: dto.precision_metros,
                bateria: dto.bateria,
                velocidad: dto.velocidad,
                origen: 'app_flutter'
            }
        });
    }

    async getTrackingMiRonda(userId: number, ejecucionId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        await this.assertMiRonda(empleado.id, ejecucionId);
        const tracking = await this.controlRondasService.getTracking(ejecucionId);
        return {
            ...tracking,
            evidencias: await this.addSignedUrlsToEvidence(tracking.evidencias || [])
        };
    }

    async finalizarMiRonda(userId: number, ejecucionId: number, dto: FinalizarMiRondaDto) {
        const empleado = await this.getEmpleadoByUserId(userId);
        await this.assertMiRonda(empleado.id, ejecucionId);
        const finalizada = await this.controlRondasService.finalizar(ejecucionId, dto);
        await this.insertRondaTracking(ejecucionId, empleado.id, 'finalizacion', { payload: { estado: finalizada.estado } });
        return finalizada;
    }

    private async getPuestoOperativoActual(empleadoId: number) {
        const supabase = this.supabaseService.getClient();
        const today = new Date().toISOString().slice(0, 10);
        const { data: turno } = await supabase
            .from('turnos')
            .select('puesto_id, puestos_trabajo(id,nombre,codigo_puesto,direccion,ciudad,latitud,longitud)')
            .eq('empleado_id', empleadoId)
            .eq('fecha', today)
            .not('hora_inicio', 'is', null)
            .order('hora_inicio', { ascending: true })
            .limit(1)
            .maybeSingle();

        if (turno?.puestos_trabajo) return this.normalizeSupabaseRelation(turno.puestos_trabajo);

        const { data: asignacion } = await supabase
            .from('asignacion_guardas_puesto')
            .select('puesto_id, puestos_trabajo(id,nombre,codigo_puesto,direccion,ciudad,latitud,longitud)')
            .eq('empleado_id', empleadoId)
            .eq('activo', true)
            .maybeSingle();

        if (asignacion?.puestos_trabajo) return this.normalizeSupabaseRelation(asignacion.puestos_trabajo);
        return null;
    }

    private async getConfiguracionRondaActualId(empleadoId: number): Promise<number> {
        const puesto = await this.getPuestoOperativoActual(empleadoId);
        if (!puesto?.id) throw new BadRequestException('No tienes puesto operativo asignado para iniciar ronda');
        const supabase = this.supabaseService.getClient();
        const { data, error } = await supabase
            .from('rondas_configuracion_puesto')
            .select('id')
            .eq('puesto_id', puesto.id)
            .eq('activo', true)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();

        if (error && error.code !== 'PGRST116') throw new BadRequestException(error.message);
        if (!data?.id) throw new BadRequestException('El puesto actual no tiene control de rondas activo');
        return data.id;
    }

    private async assertMiRonda(empleadoId: number, ejecucionId: number) {
        const supabase = this.supabaseService.getClient();
        const { data, error } = await supabase
            .from('rondas_ejecuciones_control')
            .select('*')
            .eq('id', ejecucionId)
            .eq('empleado_id', empleadoId)
            .maybeSingle();
        if (error && error.code !== 'PGRST116') throw new BadRequestException(error.message);
        if (!data) throw new ForbiddenException('No tienes autorizacion sobre esta ronda');
        return data;
    }

    private normalizeRondaEvento(evento: string) {
        const allowed = new Set([
            'inicio', 'ubicacion', 'qr_escaneado', 'qr_rechazado', 'foto_tomada',
            'punto_validado', 'punto_fallido', 'pausa', 'reanuda', 'finalizacion',
            'alerta_antifraude', 'motivo_incompleta'
        ]);
        const aliases: Record<string, string> = {
            gps: 'ubicacion',
            tracking: 'ubicacion',
            inicio_gps: 'inicio',
            evidencia_foto: 'foto_tomada',
            foto_check: 'foto_tomada',
            foto_cierre: 'foto_tomada',
            finalizacion_app: 'finalizacion',
            cierre: 'finalizacion'
        };
        const normalized = aliases[evento] || evento;
        return allowed.has(normalized) ? normalized : 'ubicacion';
    }

    private async insertRondaTracking(ejecucionId: number, empleadoId: number, evento: string, data: any) {
        const supabase = this.supabaseService.getSupabaseAdminClient();
        const { data: row, error } = await supabase
            .from('rondas_tracking_eventos')
            .insert({
                ejecucion_id: ejecucionId,
                empleado_id: empleadoId,
                evento: this.normalizeRondaEvento(evento),
                punto_id: data.punto_id,
                latitud: data.latitud,
                longitud: data.longitud,
                precision_metros: data.precision_metros,
                velocidad_mps: data.velocidad_mps,
                bateria: data.bateria,
                dispositivo_id: data.dispositivo_id,
                payload: data.payload || {}
            })
            .select()
            .single();
        if (error) throw new BadRequestException(error.message);
        return row;
    }

    private async addSignedUrlsToEvidence(evidencias: any[]) {
        return Promise.all((evidencias || []).map(async (ev) => {
            if (!ev.storage_path) return ev;
            try {
                return {
                    ...ev,
                    signed_url: await this.supabaseService.getSignedUrl(ev.bucket || 'evidenciaronda', ev.storage_path, 60 * 60 * 24)
                };
            } catch {
                return ev;
            }
        }));
    }

    private calcularProximaRonda(ultimaInicio: string | null | undefined, frecuenciaMinutos: number) {
        if (!ultimaInicio) return new Date();
        return new Date(new Date(ultimaInicio).getTime() + frecuenciaMinutos * 60000);
    }

    private buildRondaReminder(config: any) {
        return {
            frecuencia_minutos: config.frecuencia_minutos,
            duracion_objetivo_minutos: config.duracion_objetivo_minutos,
            mensaje_base: `Cada ${config.frecuencia_minutos || 60} minutos debes realizar la ronda ${config.nombre}.`
        };
    }

    private normalizeSupabaseRelation(value: any) {
        return Array.isArray(value) ? value[0] : value;
    }

    // ------------------------------------------------------------------
    // AUTOSERVICIO SUPERVISOR - RUTAS DE SUPERVISIÃ“N
    // ------------------------------------------------------------------

    /**
     * Obtiene la ruta asignada al supervisor para una fecha especÃ­fica
     */
    async obtenerRutaAsignadaFecha(supervisorId: number, fecha: string) {
        const supabase = this.supabaseService.getClient();

        // 1. Buscar asignaciÃ³n activa para la fecha
        const { data: asignacion, error: asigError } = await supabase
            .from('rutas_supervision_asignacion')
            .select(`
                id,
                ruta_id,
                vehiculo_id,
                rutas_supervision (
                    id,
                    nombre,
                    descripcion,
                    tipo_turno
                ),
                turnos (
                    id,
                    fecha,
                    hora_inicio,
                    hora_fin,
                    tipo_turno
                ),
                vehiculos (
                    id,
                    placa,
                    tipo,
                    marca
                )
            `)
            .eq('supervisor_id', supervisorId)
            .eq('activo', true)
            .single();

        if (asigError || !asignacion) {
            throw new NotFoundException(`No tienes ruta asignada para el ${fecha}`);
        }

        const ruta = Array.isArray(asignacion.rutas_supervision) ? asignacion.rutas_supervision[0] : asignacion.rutas_supervision;
        const turno = Array.isArray(asignacion.turnos) ? asignacion.turnos[0] : asignacion.turnos;
        const vehiculo = Array.isArray(asignacion.vehiculos) ? asignacion.vehiculos[0] : asignacion.vehiculos;

        // 2. Obtener puntos de la ruta
        const { data: puntos } = await supabase
            .from('rutas_supervision_puntos')
            .select(`
                id,
                puesto_id,
                orden,
                radio_metros,
                puestos_trabajo (
                    id,
                    nombre,
                    latitud,
                    longitud
                )
            `)
            .eq('ruta_id', asignacion.ruta_id)
            .order('orden', { ascending: true });

        // 3. Verificar si ya tiene ejecuciÃ³n activa
        const { data: ejecucion } = await supabase
            .from('rutas_supervision_ejecucion')
            .select('id, estado, fecha_inicio')
            .eq('ruta_asignacion_id', asignacion.id)
            .in('estado', ['iniciada', 'en_progreso'])
            .maybeSingle();

        //4. Mapear puntos
        const puntosFormateados = (puntos || []).map(p => {
            const puesto = Array.isArray(p.puestos_trabajo) ? p.puestos_trabajo[0] : p.puestos_trabajo;
            return {
                punto_id: p.id,
                puesto_id: p.puesto_id,
                puesto_nombre: puesto?.nombre,
                orden: p.orden,
                radio_metros: p.radio_metros,
                latitud: puesto?.latitud,
                longitud: puesto?.longitud,
                visitado: false // TODO: verificar con minutas
            };
        });

        return {
            asignacion_id: asignacion.id,
            ruta_id: ruta.id,
            ruta_nombre: ruta.nombre,
            ruta_descripcion: ruta.descripcion,
            fecha: turno.fecha,
            hora_inicio: turno.hora_inicio,
            hora_fin: turno.hora_fin,
            tipo_turno: turno.tipo_turno,
            vehiculo_id: vehiculo?.id,
            vehiculo_placa: vehiculo?.placa,
            vehiculo_tipo: vehiculo?.tipo,
            puntos: puntosFormateados,
            ejecucion_id: ejecucion?.id,
            estado_ejecucion: ejecucion?.estado,
            fecha_inicio_ejecucion: ejecucion?.fecha_inicio
        };
    }

    /**
     * Inicia la supervision de ruta
     */
    async iniciarSupervision(dto: IniciarSupervisionDto, supervisorId: number) {
        const supabase = this.supabaseService.getClient();

        // 1. Verificar que no tenga supervision activa
        const { data: activa } = await supabase
            .from('rutas_supervision_ejecucion')
            .select('id')
            .eq('supervisor_id', supervisorId)
            .in('estado', ['iniciada', 'en_progreso', 'pausada'])
            .maybeSingle();

        if (activa) {
            throw new BadRequestException('Ya tienes una supervision en progreso. Finalizala antes de iniciar otra.');
        }

        // 2. Verificar asignacion
        const { data: asignacion } = await supabase
            .from('rutas_supervision_asignacion')
            .select('*, vehiculos(id)')
            .eq('id', dto.asignacion_id)
            .eq('supervisor_id', supervisorId)
            .eq('activo', true)
            .single();

        if (!asignacion) {
            throw new NotFoundException('Asignacion de ruta no encontrada o no autorizada');
        }

        const vehiculo = Array.isArray(asignacion.vehiculos) ? asignacion.vehiculos[0] : asignacion.vehiculos;
        const vehiculoId = dto.vehiculo_id || asignacion.vehiculo_id || vehiculo?.id;

        // 3. Total de puntos de la ruta
        const { count: totalPuntos } = await supabase
            .from('rutas_supervision_puntos')
            .select('*', { count: 'exact', head: true })
            .eq('ruta_id', asignacion.ruta_id);

        // 4. Crear ejecucion
        const { data: ejecucion, error } = await supabase
            .from('rutas_supervision_ejecucion')
            .insert({
                ruta_asignacion_id: dto.asignacion_id,
                supervisor_id: supervisorId,
                vehiculo_id: vehiculoId,
                fecha_inicio: new Date().toISOString(),
                estado: 'en_progreso',
                latitud_inicio: dto.latitud_inicio ?? null,
                longitud_inicio: dto.longitud_inicio ?? null,
                puntos_totales: totalPuntos || 0
            })
            .select()
            .single();

        if (error) throw error;

        // 5. Evento de inicio
        await supabase.from('rutas_supervision_eventos').insert({
            ejecucion_id: ejecucion.id,
            empleado_id: supervisorId,
            tipo_evento: 'inicio_ruta',
            lat: dto.latitud_inicio ?? null,
            lng: dto.longitud_inicio ?? null,
            observacion: 'Supervision iniciada'
        });

        this.events.emit('supervision.ruta_estado', {
            supervisor_id: supervisorId,
            ejecucion_id: ejecucion.id,
            estado: 'en_progreso',
            ruta_id: asignacion.ruta_id,
            vehiculo_id: vehiculoId || null
        });

        return {
            ejecucion_id: ejecucion.id,
            estado: ejecucion.estado,
            fecha_inicio: ejecucion.fecha_inicio,
            mensaje: 'Supervision iniciada correctamente. Buen recorrido!'
        };
    }

    /**
     * Registra ubicacion GPS del supervisor (HTTP / sincronizacion offline).
     * El tiempo real principal viaja por WebSocket (/ubicaciones).
     */
    async registrarUbicacion(dto: RegistrarUbicacionSupervisorDto, supervisorId: number) {
        const supabase = this.supabaseService.getClient();

        let ejecucionId: number | null = dto.ejecucion_id || null;
        if (ejecucionId) {
            const { data: ejecucion } = await supabase
                .from('rutas_supervision_ejecucion')
                .select('id')
                .eq('id', ejecucionId)
                .eq('supervisor_id', supervisorId)
                .maybeSingle();
            if (!ejecucion) throw new NotFoundException('Ejecucion no encontrada');
        } else {
            const { data: activa } = await supabase
                .from('rutas_supervision_ejecucion')
                .select('id')
                .eq('supervisor_id', supervisorId)
                .in('estado', ['iniciada', 'en_progreso', 'pausada'])
                .maybeSingle();
            ejecucionId = activa?.id || null;
        }

        const velKmh = Number(dto.velocidad_kmh || 0);
        const tipo = dto.tipo_evento || 'gps';

        const { data, error } = await supabase
            .from('empleado_ubicaciones')
            .insert({
                empleado_id: supervisorId,
                ejecucion_id: ejecucionId,
                latitud: dto.latitud,
                longitud: dto.longitud,
                precision_metros: dto.precision ?? null,
                velocidad: velKmh / 3.6, // se guarda en m/s (igual que vigilantes)
                bateria: dto.bateria ?? null,
                heading: dto.heading ?? null,
                red: dto.red ?? null,
                origen: 'app',
                evento: tipo === 'gps' ? 'tracking' : tipo,
                ...(dto.timestamp ? { created_at: new Date(dto.timestamp).toISOString() } : {})
            })
            .select('id')
            .single();

        if (error) throw error;

        // Eventos especiales (llegada, salida, detencion, incidencia...) quedan en la linea de tiempo de la ruta
        if (ejecucionId && tipo !== 'gps') {
            await supabase.from('rutas_supervision_eventos').insert({
                ejecucion_id: ejecucionId,
                empleado_id: supervisorId,
                tipo_evento: tipo,
                lat: dto.latitud,
                lng: dto.longitud,
                velocidad_kmh: velKmh,
                bateria: dto.bateria ?? null,
                observacion: dto.observacion ?? null
            });
        }

        // Alerta de exceso de velocidad
        const limite = Number(process.env.SUPERVISION_VELOCIDAD_MAX_KMH || 80);
        if (velKmh > limite) {
            await supabase.from('rutas_supervision_eventos').insert({
                ejecucion_id: ejecucionId,
                empleado_id: supervisorId,
                tipo_evento: 'exceso_velocidad',
                lat: dto.latitud,
                lng: dto.longitud,
                velocidad_kmh: velKmh,
                observacion: `Exceso de velocidad: ${Math.round(velKmh)} km/h (limite ${limite} km/h)`
            });
            this.events.emit('supervision.exceso_velocidad', {
                supervisor_id: supervisorId,
                ejecucion_id: ejecucionId,
                velocidad_kmh: velKmh,
                limite,
                lat: dto.latitud,
                lng: dto.longitud
            });
        }

        return {
            mensaje: 'Ubicacion registrada',
            evento_id: data.id,
            ejecucion_id: ejecucionId
        };
    }


    /**
     * Valida si el supervisor estÃ¡ dentro del radio del puesto (Haversine)
     */
    async validarLlegadaPuesto(dto: ValidarLlegadaPuestoDto) {
        const supabase = this.supabaseService.getClient();

        // 1. Obtener datos del puesto
        const { data: puesto } = await supabase
            .from('puestos_trabajo')
            .select('id, nombre, latitud, longitud')
            .eq('id', dto.puesto_id)
            .single();

        if (!puesto) {
            throw new NotFoundException('Puesto no encontrado');
        }

        // 2. Obtener radio permitido (desde ruta_puntos)
        const { data: punto } = await supabase
            .from('rutas_supervision_puntos')
            .select('radio_metros')
            .eq('puesto_id', dto.puesto_id)
            .maybeSingle();

        const radioPermitido = punto?.radio_metros || 100; // Default 100m

        // 3. Calcular distancia con Haversine
        const distancia = calcularDistancia(
            dto.latitud,
            dto.longitud,
            parseFloat(puesto.latitud),
            parseFloat(puesto.longitud)
        );

        const dentroRadio = distancia <= radioPermitido;

        return {
            dentro_radio: dentroRadio,
            distancia_metros: Math.round(distancia),
            radio_permitido: radioPermitido,
            puesto_id: puesto.id,
            puesto_nombre: puesto.nombre,
            puede_crear_minuta: dentroRadio,
            mensaje: dentroRadio
                ? `Dentro del radio permitido. Puedes crear minuta.`
                : `EstÃ¡s a ${Math.round(distancia)}m del puesto. Debes acercarte a menos de ${radioPermitido}m.`
        };
    }

    /**
     * Crea la REVISTA de un puesto (minuta de ruta) con checklist granular, fotos,
     * anexos, firmas, validacion de geocerca y orden de ruta.
     */
    async crearMinutaRuta(dto: CrearMinutaRutaDto, supervisorId: number) {
        const supabase = this.supabaseService.getClient();

        // 1. Verificar ejecucion
        const { data: ejecucion } = await supabase
            .from('rutas_supervision_ejecucion')
            .select('id, ruta_asignacion_id')
            .eq('id', dto.ejecucion_id)
            .eq('supervisor_id', supervisorId)
            .in('estado', ['iniciada', 'en_progreso', 'pausada'])
            .maybeSingle();

        if (!ejecucion) {
            throw new NotFoundException('Supervision activa no encontrada');
        }

        // 2. Validacion de geocerca / orden (modo flexible con auditoria)
        const ctx = await this.evaluarLlegada(dto.ejecucion_id, dto.puesto_id, dto.latitud, dto.longitud);
        if (!ctx.dentro_geocerca && !dto.motivo_fuera_geocerca) {
            throw new BadRequestException(
                `Estas fuera de la geocerca (${ctx.distancia_metros ?? 'sin GPS'} m, maximo ${ctx.radio_permitido} m). Registra el motivo (motivo_fuera_geocerca) para continuar.`
            );
        }
        if (ctx.fuera_de_orden && !dto.motivo_fuera_orden) {
            throw new BadRequestException(
                `Fuera de orden de ruta: debias visitar primero "${ctx.esperado_puesto_nombre}". Registra el motivo (motivo_fuera_orden) para continuar.`
            );
        }

        // 3. Calificacion del checklist
        const items = dto.check_items || [];
        const norm = (r: string) => {
            const v = String(r || '').toLowerCase();
            if (v === 'na' || v === 'n/a' || v === 'no_aplica') return 'no_aplica';
            if (v === 'no_cumple' || v === 'no' || v === 'falla') return 'no_cumple';
            return 'cumple';
        };
        const cumplen = items.filter(i => norm(i.resultado) === 'cumple').length;
        const noCumplen = items.filter(i => norm(i.resultado) === 'no_cumple').length;
        const evaluables = cumplen + noCumplen;
        const calificacion = evaluables > 0 ? Math.round((cumplen / evaluables) * 10000) / 100 : 100;

        let estadoRevista = String(dto.estado_revista || '').toLowerCase().replace('cr\u00edtico', 'critico').replace('novedad', 'con_novedad').replace('con_con_novedad', 'con_novedad');
        if (!['normal', 'con_novedad', 'critico'].includes(estadoRevista)) {
            estadoRevista = noCumplen > 0 ? 'con_novedad' : 'normal';
        }

        // 4. Firmas
        const [firmaSup, firmaVig] = await Promise.all([
            this.guardarFirma(dto.firma_supervisor_base64, supervisorId, 'supervisor'),
            this.guardarFirma(dto.firma_vigilante_base64, supervisorId, 'vigilante')
        ]);

        // 5. Tiempos
        const ahora = new Date();
        let horaLlegada: Date = dto.hora_llegada ? new Date(dto.hora_llegada) : ahora;
        if (dto.visita_id) {
            const { data: llegada } = await supabase
                .from('rutas_supervision_eventos')
                .select('fecha')
                .eq('id', dto.visita_id)
                .maybeSingle();
            if (llegada?.fecha) {
                const f = String(llegada.fecha);
                horaLlegada = new Date(f.endsWith('Z') || f.includes('+') ? f : f + 'Z');
            }
        }
        const duracionSeg = Math.max(0, Math.round((ahora.getTime() - horaLlegada.getTime()) / 1000));

        // 6. Insertar revista
        const { data: minuta, error } = await supabase
            .from('minutas_rutas')
            .insert({
                ejecucion_id: dto.ejecucion_id,
                supervisor_id: supervisorId,
                puesto_id: dto.puesto_id,
                tipo_chequeo_id: dto.tipo_chequeo_id,
                detalle_operativo: dto.detalle_operativo,
                novedades: dto.novedades,
                mejoras_sugeridas: dto.mejoras_sugeridas,
                hora_llegada: horaLlegada.toISOString(),
                hora_salida: ahora.toISOString(),
                duracion_segundos: duracionSeg,
                latitud: dto.latitud ?? null,
                longitud: dto.longitud ?? null,
                precision_metros: dto.precision_metros ?? null,
                distancia_puesto_metros: ctx.distancia_metros,
                dentro_geocerca: ctx.dentro_geocerca,
                motivo_fuera_geocerca: ctx.dentro_geocerca ? null : dto.motivo_fuera_geocerca,
                orden_esperado: ctx.orden_esperado,
                orden_ejecutado: ctx.orden_ejecutado,
                fuera_de_orden: ctx.fuera_de_orden,
                motivo_fuera_orden: ctx.fuera_de_orden ? dto.motivo_fuera_orden : null,
                vigilante_inspeccionado_id: dto.vigilante_inspeccionado_id ?? null,
                vigilante_nombre: dto.vigilante_nombre ?? null,
                estado_revista: estadoRevista,
                calificacion_porcentaje: calificacion,
                firma_supervisor_url: firmaSup,
                firma_vigilante_url: firmaVig,
                visible_para_cliente: dto.visible_para_cliente ?? false
            })
            .select()
            .single();

        if (error) throw error;

        // 7. Evidencias (fotos, audios, anexos, firmas)
        const evidencias: any[] = [];
        (dto.fotos || []).forEach(url => evidencias.push({ minuta_id: minuta.id, tipo: 'foto', url }));
        (dto.audios || []).forEach(url => evidencias.push({ minuta_id: minuta.id, tipo: 'audio', url }));
        (dto.evidencias || []).forEach(ev => {
            const tipo = ['foto', 'audio', 'video', 'documento', 'firma', 'anexo'].includes(String(ev.tipo)) ? ev.tipo : 'documento';
            evidencias.push({
                minuta_id: minuta.id,
                tipo,
                url: ev.url,
                nombre_archivo: ev.nombre_archivo ?? null,
                mime_type: ev.mime_type ?? null,
                tamano_bytes: ev.tamano_bytes ?? null,
                descripcion: ev.descripcion ?? null,
                latitud: dto.latitud ?? null,
                longitud: dto.longitud ?? null
            });
        });
        if (firmaSup) evidencias.push({ minuta_id: minuta.id, tipo: 'firma', url: firmaSup, descripcion: 'Firma del supervisor' });
        if (firmaVig) evidencias.push({ minuta_id: minuta.id, tipo: 'firma', url: firmaVig, descripcion: 'Firma del vigilante' });
        if (evidencias.length) {
            const { error: evErr } = await supabase.from('minutas_rutas_evidencias').insert(evidencias);
            if (evErr) this.logger.warn(`Error guardando evidencias de revista ${minuta.id}: ${evErr.message}`);
        }

        // 8. Resultados del checklist granular
        if (items.length) {
            const resultados = items.map(res => ({
                minuta_id: minuta.id,
                item_id: res.item_id,
                resultado: norm(res.resultado),
                observacion: res.observacion ?? null
            }));
            const { error: chkErr } = await supabase.from('minutas_rutas_check_resultados').insert(resultados);
            if (chkErr) this.logger.warn(`Error guardando checklist de revista ${minuta.id}: ${chkErr.message}`);
        }

        // 9. Evento de salida (la llegada ya se registro en iniciarVisitaPuesto)
        if (!dto.visita_id) {
            await supabase.from('rutas_supervision_eventos').insert({
                ejecucion_id: dto.ejecucion_id,
                empleado_id: supervisorId,
                puesto_id: dto.puesto_id,
                tipo_evento: 'llegada',
                lat: dto.latitud ?? null,
                lng: dto.longitud ?? null,
                observacion: `Llegada a puesto ${dto.puesto_id}. Revista creada.`
            });
        }
        await supabase.from('rutas_supervision_eventos').insert({
            ejecucion_id: dto.ejecucion_id,
            empleado_id: supervisorId,
            puesto_id: dto.puesto_id,
            tipo_evento: 'salida',
            lat: dto.latitud ?? null,
            lng: dto.longitud ?? null,
            observacion: `Revista #${minuta.id} finalizada (${estadoRevista}, ${calificacion}%)`
        });

        // 10. Espejo en "Minuta General" del puesto
        try {
            const { data: asignacion } = await supabase
                .from('rutas_supervision_asignacion')
                .select('turno_id')
                .eq('id', ejecucion.ruta_asignacion_id)
                .maybeSingle();

            const { data: emp } = await supabase
                .from('empleados')
                .select('usuario_id')
                .eq('id', supervisorId)
                .maybeSingle();

            const urlsFotos = evidencias.filter(e => e.tipo === 'foto').map(e => e.url);
            const urlsAnexos = evidencias.filter(e => ['audio', 'documento', 'anexo', 'video'].includes(e.tipo)).map(e => e.url);

            await supabase.from('minutas').insert({
                creada_por: emp?.usuario_id,
                turno_id: asignacion?.turno_id,
                puesto_id: dto.puesto_id,
                fecha: new Date().toISOString().split('T')[0],
                hora: new Date().toLocaleTimeString('en-US', { hour12: false }),
                novedades: `[REVISTA SUPERVISOR] ${dto.detalle_operativo}. ${dto.novedades || ''} [Checklist: ${cumplen} OK, ${noCumplen} fallos, ${calificacion}%]`,
                fotos: urlsFotos,
                videos: [],
                adjuntos: urlsAnexos,
                visible_para_cliente: dto.visible_para_cliente ?? false
            });
        } catch (e) {
            this.logger.warn(`No se pudo espejar la revista en minutas: ${e.message}`);
        }

        // 11. Notificar a la central en tiempo real
        this.events.emit('supervision.revista_completada', {
            revista_id: minuta.id,
            supervisor_id: supervisorId,
            ejecucion_id: dto.ejecucion_id,
            puesto_id: dto.puesto_id,
            puesto_nombre: ctx.puesto_nombre,
            estado_revista: estadoRevista,
            calificacion,
            dentro_geocerca: ctx.dentro_geocerca,
            fuera_de_orden: ctx.fuera_de_orden,
            fotos: evidencias.filter(e => e.tipo === 'foto').length
        });

        return {
            minuta_id: minuta.id,
            revista_id: minuta.id,
            mensaje: 'Revista registrada correctamente',
            fecha_creacion: minuta.created_at,
            estado_revista: estadoRevista,
            calificacion_porcentaje: calificacion,
            dentro_geocerca: ctx.dentro_geocerca,
            fuera_de_orden: ctx.fuera_de_orden,
            evidencias: evidencias.length
        };
    }

    /**
     * Vigilantes asignados o en turno en un puesto (para seleccionar a quien se pasa revista)
     */
    async getVigilantesEnPuesto(puestoId: number) {
        const supabase = this.supabaseService.getClient();
        const hoy = this.hoyColombia();

        const { data: asignados } = await supabase
            .from('asignacion_guardas_puesto')
            .select('id, cargo, empleado:empleado_id(id, nombre_completo, cedula, telefono, foto_perfil_url)')
            .eq('puesto_id', puestoId)
            .eq('activo', true);

        const { data: turnosHoy } = await supabase
            .from('turnos')
            .select('id, hora_inicio, hora_fin, empleado:empleado_id(id, nombre_completo, cedula, telefono, foto_perfil_url)')
            .eq('puesto_id', puestoId)
            .eq('fecha', hoy);

        const mapa = new Map<number, any>();
        for (const a of asignados || []) {
            const e: any = Array.isArray(a.empleado) ? a.empleado[0] : a.empleado;
            if (e?.id) {
                mapa.set(e.id, { ...e, cargo: a.cargo || 'Vigilante', en_turno_hoy: false });
            }
        }
        for (const t of turnosHoy || []) {
            const e: any = Array.isArray(t.empleado) ? t.empleado[0] : t.empleado;
            if (e?.id) {
                const prev = mapa.get(e.id) || e;
                mapa.set(e.id, {
                    ...prev,
                    en_turno_hoy: true,
                    turno_horario: `${t.hora_inicio || ''} - ${t.hora_fin || ''}`.trim()
                });
            }
        }

        return Array.from(mapa.values());
    }

    /**
     * Lista de revistas para la Central (filtros: fecha, supervisor, puesto, estado, ejecucion)
     */
    async listarRevistas(filtros: { fecha_desde?: string; fecha_hasta?: string; supervisor_id?: number; puesto_id?: number; estado?: string; ejecucion_id?: number; limit?: number }) {
        const supabase = this.supabaseService.getClient();
        let q = supabase
            .from('minutas_rutas')
            .select(`
                id, ejecucion_id, supervisor_id, puesto_id, created_at, hora_llegada, hora_salida, duracion_segundos,
                estado_revista, calificacion_porcentaje, dentro_geocerca, distancia_puesto_metros, fuera_de_orden,
                novedades, detalle_operativo, vigilante_nombre, visible_para_cliente, resuelta,
                supervisor:empleados!supervisor_id(id, nombre_completo, foto_perfil_url),
                puesto:puestos_trabajo(id, nombre, ciudad),
                tipo_chequeo:tipos_chequeo(id, nombre),
                evidencias:minutas_rutas_evidencias(id, tipo)
            `)
            .order('created_at', { ascending: false })
            .limit(filtros.limit || 300);

        if (filtros.supervisor_id) q = q.eq('supervisor_id', filtros.supervisor_id);
        if (filtros.puesto_id) q = q.eq('puesto_id', filtros.puesto_id);
        if (filtros.estado) q = q.eq('estado_revista', filtros.estado);
        if (filtros.ejecucion_id) q = q.eq('ejecucion_id', filtros.ejecucion_id);
        if (filtros.fecha_desde) q = q.gte('created_at', filtros.fecha_desde);
        if (filtros.fecha_hasta) q = q.lte('created_at', `${filtros.fecha_hasta}T23:59:59`);

        const { data, error } = await q;
        if (error) throw error;

        return (data || []).map((r: any) => {
            const evs: any[] = r.evidencias || [];
            return {
                ...r,
                supervisor: Array.isArray(r.supervisor) ? r.supervisor[0] : r.supervisor,
                puesto: Array.isArray(r.puesto) ? r.puesto[0] : r.puesto,
                tipo_chequeo: Array.isArray(r.tipo_chequeo) ? r.tipo_chequeo[0] : r.tipo_chequeo,
                total_fotos: evs.filter(e => e.tipo === 'foto').length,
                total_anexos: evs.filter(e => ['documento', 'anexo', 'audio', 'video'].includes(e.tipo)).length,
                evidencias: undefined
            };
        });
    }

    /**
     * Dossier completo de una revista (checklist, fotos, anexos, firmas, GPS)
     */
    async getRevistaDetalle(id: number) {
        const supabase = this.supabaseService.getClient();
        const { data, error } = await supabase
            .from('minutas_rutas')
            .select(`
                *,
                supervisor:empleados!supervisor_id(id, nombre_completo, foto_perfil_url, telefono),
                puesto:puestos_trabajo(id, nombre, direccion, ciudad, latitud, longitud),
                tipo_chequeo:tipos_chequeo(id, nombre, descripcion),
                evidencias:minutas_rutas_evidencias(*),
                resultados:minutas_rutas_check_resultados(*, item:tipos_chequeo_items(id, pregunta, descripcion, obligatorio, orden))
            `)
            .eq('id', id)
            .maybeSingle();

        if (error) throw error;
        if (!data) throw new NotFoundException('Revista no encontrada');

        const d: any = data;
        d.supervisor = Array.isArray(d.supervisor) ? d.supervisor[0] : d.supervisor;
        d.puesto = Array.isArray(d.puesto) ? d.puesto[0] : d.puesto;
        d.tipo_chequeo = Array.isArray(d.tipo_chequeo) ? d.tipo_chequeo[0] : d.tipo_chequeo;
        (d.resultados || []).sort((a: any, b: any) => (a.item?.orden || 0) - (b.item?.orden || 0));
        return d;
    }

    /** La central resuelve/cierra una revista con novedad */
    async resolverRevista(id: number, resolucion: string, usuarioId: number) {
        const supabase = this.supabaseService.getClient();
        const { data, error } = await supabase
            .from('minutas_rutas')
            .update({ resuelta: true, resolucion_central: resolucion, resuelta_por: usuarioId, resuelta_at: new Date().toISOString() })
            .eq('id', id)
            .select()
            .single();
        if (error) throw error;
        return data;
    }


    /**
     * Finaliza la supervision y calcula estadisticas del recorrido
     */
    async finalizarSupervision(dto: FinalizarSupervisionDto, supervisorId: number) {
        const supabase = this.supabaseService.getClient();

        // 1. Obtener ejecucion
        const { data: ejecucion } = await supabase
            .from('rutas_supervision_ejecucion')
            .select(`
                *,
                rutas_supervision_asignacion (
                    ruta_id,
                    rutas_supervision (
                        nombre
                    )
                )
            `)
            .eq('id', dto.ejecucion_id)
            .eq('supervisor_id', supervisorId)
            .single();

        if (!ejecucion) {
            throw new NotFoundException('No tienes supervision activa');
        }

        const fechaFin = new Date();
        const fechaInicio = new Date(String(ejecucion.fecha_inicio).endsWith('Z') ? ejecucion.fecha_inicio : ejecucion.fecha_inicio + 'Z');
        const duracionMinutos = Math.floor((fechaFin.getTime() - fechaInicio.getTime()) / 60000);
        const horas = Math.floor(duracionMinutos / 60);
        const minutos = duracionMinutos % 60;

        // 2. Conteos
        const asignacion: any = Array.isArray(ejecucion.rutas_supervision_asignacion)
            ? ejecucion.rutas_supervision_asignacion[0]
            : ejecucion.rutas_supervision_asignacion;

        const { count: totalPuntos } = await supabase
            .from('rutas_supervision_puntos')
            .select('*', { count: 'exact', head: true })
            .eq('ruta_id', asignacion.ruta_id);

        const { data: revistas } = await supabase
            .from('minutas_rutas')
            .select('puesto_id')
            .eq('ejecucion_id', dto.ejecucion_id);
        const minutasCreadas = (revistas || []).length;
        const puntosVisitados = new Set((revistas || []).map((r: any) => r.puesto_id)).size;

        // 3. Estadisticas GPS del recorrido
        const { data: ubs } = await supabase
            .from('empleado_ubicaciones')
            .select('latitud, longitud, velocidad, created_at')
            .eq('empleado_id', supervisorId)
            .gte('created_at', ejecucion.fecha_inicio)
            .order('created_at', { ascending: true })
            .limit(10000);

        let distanciaM = 0;
        let vMax = 0;
        let vSum = 0;
        let vCount = 0;
        const puntosGps = ubs || [];
        for (let i = 0; i < puntosGps.length; i++) {
            const kmh = puntosGps[i].velocidad != null ? Number(puntosGps[i].velocidad) * 3.6 : 0;
            vMax = Math.max(vMax, kmh);
            if (kmh > 1) { vSum += kmh; vCount++; }
            if (i > 0) {
                distanciaM += calcularDistancia(
                    parseFloat(puntosGps[i - 1].latitud), parseFloat(puntosGps[i - 1].longitud),
                    parseFloat(puntosGps[i].latitud), parseFloat(puntosGps[i].longitud)
                );
            }
        }
        const distanciaKm = Math.round((distanciaM / 1000) * 100) / 100;
        const vProm = vCount ? Math.round((vSum / vCount) * 10) / 10 : 0;
        const cumplimiento = totalPuntos ? Math.min(100, Math.round((puntosVisitados / totalPuntos) * 10000) / 100) : 0;

        // 4. Actualizar ejecucion
        const { error } = await supabase
            .from('rutas_supervision_ejecucion')
            .update({
                fecha_fin: fechaFin.toISOString(),
                estado: 'finalizada',
                latitud_fin: dto.latitud_fin ?? null,
                longitud_fin: dto.longitud_fin ?? null,
                distancia_total_km: distanciaKm,
                velocidad_maxima_kmh: Math.round(vMax * 10) / 10,
                velocidad_promedio_kmh: vProm,
                puntos_totales: totalPuntos || 0,
                puntos_visitados: puntosVisitados,
                porcentaje_cumplimiento: cumplimiento,
                observaciones_cierre: dto.observaciones ?? null
            })
            .eq('id', dto.ejecucion_id);

        if (error) throw error;

        // 5. Evento de finalizacion
        await supabase.from('rutas_supervision_eventos').insert({
            ejecucion_id: dto.ejecucion_id,
            empleado_id: supervisorId,
            tipo_evento: 'fin_ruta',
            lat: dto.latitud_fin ?? null,
            lng: dto.longitud_fin ?? null,
            observacion: 'Supervision finalizada' + (dto.observaciones ? `: ${dto.observaciones}` : '')
        });

        this.events.emit('supervision.ruta_estado', {
            supervisor_id: supervisorId,
            ejecucion_id: dto.ejecucion_id,
            estado: 'finalizada',
            porcentaje_cumplimiento: cumplimiento
        });

        return {
            ejecucion_id: ejecucion.id,
            estado: 'finalizada',
            fecha_inicio: ejecucion.fecha_inicio,
            fecha_fin: fechaFin.toISOString(),
            duracion_minutos: duracionMinutos,
            duracion_formateada: `${horas}h ${minutos}m`,
            total_puntos: totalPuntos || 0,
            puntos_visitados: puntosVisitados,
            minutas_creadas: minutasCreadas,
            porcentaje_cumplimiento: cumplimiento,
            distancia_total_km: distanciaKm,
            velocidad_maxima_kmh: Math.round(vMax * 10) / 10,
            velocidad_promedio_kmh: vProm,
            mensaje: 'Supervision finalizada correctamente. Buen trabajo!'
        };
    }


    /**
     * Consulta historial de supervisiones del supervisor
     */
    async consultarHistorialSupervisor(supervisorId: number, dto: ConsultarHistorialDto) {
        const supabase = this.supabaseService.getClient();

        let query = supabase
            .from('rutas_supervision_ejecucion')
            .select(`
                id, fecha_inicio, fecha_fin, estado,
                distancia_total_km, velocidad_maxima_kmh, velocidad_promedio_kmh,
                puntos_totales, puntos_visitados, porcentaje_cumplimiento,
                vehiculo:vehiculos(id, placa, tipo),
                asignacion:rutas_supervision_asignacion(
                    ruta:rutas_supervision(id, nombre)
                )
            `)
            .eq('supervisor_id', supervisorId)
            .order('fecha_inicio', { ascending: false });

        if (dto.fecha_desde) query = query.gte('fecha_inicio', dto.fecha_desde);
        if (dto.fecha_hasta) query = query.lte('fecha_inicio', dto.fecha_hasta);
        if (dto.estado) query = query.eq('estado', dto.estado);
        query = query.limit(dto.limit || 20);

        const { data, error } = await query;
        if (error) throw error;

        const ids = (data || []).map((e: any) => e.id);
        const revistasPorEjec = new Map<number, number>();
        if (ids.length) {
            const { data: revs } = await supabase.from('minutas_rutas').select('ejecucion_id').in('ejecucion_id', ids);
            (revs || []).forEach((r: any) => revistasPorEjec.set(r.ejecucion_id, (revistasPorEjec.get(r.ejecucion_id) || 0) + 1));
        }

        return (data || []).map((ej: any) => {
            const asignacion: any = Array.isArray(ej.asignacion) ? ej.asignacion[0] : ej.asignacion;
            const ruta: any = Array.isArray(asignacion?.ruta) ? asignacion.ruta[0] : asignacion?.ruta;
            const veh: any = Array.isArray(ej.vehiculo) ? ej.vehiculo[0] : ej.vehiculo;
            const revistas = revistasPorEjec.get(ej.id) || 0;

            return {
                ejecucion_id: ej.id,
                ruta_nombre: ruta?.nombre || 'N/A',
                fecha: String(ej.fecha_inicio).split('T')[0],
                fecha_inicio: ej.fecha_inicio,
                fecha_fin: ej.fecha_fin,
                hora_inicio: String(ej.fecha_inicio).substring(11, 19),
                hora_fin: ej.fecha_fin ? String(ej.fecha_fin).substring(11, 19) : null,
                estado: ej.estado,
                duracion: ej.fecha_fin ? this.calcularDuracion(ej.fecha_inicio, ej.fecha_fin) : 'En progreso',
                puntos_totales: ej.puntos_totales || 0,
                puntos_visitados: ej.puntos_visitados || revistas,
                minutas_creadas: revistas,
                revistas,
                porcentaje_cumplimiento: ej.porcentaje_cumplimiento || 0,
                distancia_total_km: ej.distancia_total_km || 0,
                velocidad_maxima_kmh: ej.velocidad_maxima_kmh || 0,
                velocidad_promedio_kmh: ej.velocidad_promedio_kmh || 0,
                vehiculo_placa: veh?.placa || null
            };
        });
    }


    /**
     * Generar reporte detallado de una supervisiÃ³n
     */
    async generarReporteRuta(ejecucionId: number, supervisorId: number) {
        const supabase = this.supabaseService.getClient();

        // 1. Obtener ejecuciÃ³n
        const { data: ejecucion } = await supabase
            .from('rutas_supervision_ejecucion')
            .select(`
                *,
                rutas_supervision_asignacion (
                    rutas_supervision (nombre),
                    vehiculos (placa)
                ),
                empleados (nombre_completo)
            `)
            .eq('id', ejecucionId)
            .eq('supervisor_id', supervisorId)
            .single();

        if (!ejecucion) {
            throw new NotFoundException('EjecuciÃ³n no encontrada');
        }

        const asignacion: any = Array.isArray(ejecucion.rutas_supervision_asignacion)
            ? ejecucion.rutas_supervision_asignacion[0]
            : ejecucion.rutas_supervision_asignacion;
        const ruta: any = Array.isArray(asignacion.rutas_supervision)
            ? asignacion.rutas_supervision[0]
            : asignacion.rutas_supervision;
        const vehiculo: any = Array.isArray(asignacion.vehiculos)
            ? asignacion.vehiculos[0]
            : asignacion.vehiculos;
        const supervisor: any = Array.isArray(ejecucion.empleados)
            ? ejecucion.empleados[0]
            : ejecucion.empleados;

        // 2. Obtener eventos GPS para mapa
        const { data: eventos } = await supabase
            .from('rutas_supervision_eventos')
            .select('lat, lng, fecha, tipo_evento')
            .eq('ejecucion_id', ejecucionId)
            .order('fecha', { ascending: true });

        // 3. Obtener minutas
        const { data: minutas } = await supabase
            .from('minutas_rutas')
            .select(`
                *,
                puestos_trabajo (nombre)
            `)
            .eq('ejecucion_id', ejecucionId);

        // 4. Mapear puntos visitados
        const puntosVisitados = (minutas || []).map(m => {
            const puesto: any = Array.isArray(m.puestos_trabajo)
                ? m.puestos_trabajo[0]
                : m.puestos_trabajo;
            return {
                puesto_nombre: puesto?.nombre,
                hora_llegada: new Date(m.created_at).toLocaleTimeString(),
                hora_salida: null, // TODO: calcular con eventos
                minuta_creada: true,
                novedades: m.novedades || 'Sin novedades'
            };
        });

        // 5. Mapa de recorrido
        const mapaRecorrido = (eventos || []).map(e => ({
            lat: parseFloat(e.lat),
            lng: parseFloat(e.lng),
            timestamp: e.fecha
        }));

        return {
            ejecucion_id: ejecucion.id,
            ruta_nombre: ruta.nombre,
            supervisor_nombre: supervisor.nombre_completo,
            vehiculo_placa: vehiculo?.placa,
            fecha: new Date(ejecucion.fecha_inicio).toISOString().split('T')[0],
            hora_inicio: new Date(ejecucion.fecha_inicio).toLocaleTimeString(),
            hora_fin: ejecucion.fecha_fin ? new Date(ejecucion.fecha_fin).toLocaleTimeString() : null,
            duracion_total: ejecucion.fecha_fin
                ? this.calcularDuracion(ejecucion.fecha_inicio, ejecucion.fecha_fin)
                : 'En progreso',
            puntos: puntosVisitados,
            mapa_recorrido: mapaRecorrido,
            distancia_total_km: 0, // TODO: calcular con GPS
            estado: ejecucion.estado
        };
    }

    /**
     * Obtiene tipos de chequeo disponibles
     */
    async obtenerTiposChequeo() {
        const supabase = this.supabaseService.getClient();

        const { data, error } = await supabase
            .from('tipos_chequeo')
            .select('*')
            .eq('activo', true)
            .order('nombre');

        if (error) throw error;
        return data;
    }

    /**
     * Obtiene los Ã­tems (preguntas) de un checklist granular
     */
    async getChecklistItems(tipoChequeoId: number) {
        const supabase = this.supabaseService.getClient();

        const { data: categoria } = await supabase
            .from('tipos_chequeo')
            .select('nombre')
            .eq('id', tipoChequeoId)
            .single();

        const { data: items, error } = await supabase
            .from('tipos_chequeo_items')
            .select('*')
            .eq('tipo_chequeo_id', tipoChequeoId)
            .eq('activo', true)
            .order('orden');

        if (error) throw error;

        return {
            tipo_chequeo_id: tipoChequeoId,
            nombre: categoria?.nombre || 'CategorÃ­a no encontrada',
            items: items || []
        };
    }

    /** Fecha de hoy (YYYY-MM-DD) en zona horaria de Colombia (UTC-5) */
    private hoyColombia(): string {
        return new Date(Date.now() - 5 * 3600 * 1000).toISOString().split('T')[0];
    }

    /**
     * Obtiene el turno activo del supervisor (turno de hoy)
     */
    async obtenerSupervisionActiva(supervisorId: number) {
        const supabase = this.supabaseService.getClient();
        const hoy = this.hoyColombia();

        const { data: turnos, error } = await supabase
            .from('turnos')
            .select('*')
            .eq('empleado_id', supervisorId)
            .eq('fecha', hoy)
            .order('hora_inicio', { ascending: true });

        if (error) throw error;

        if (!turnos || turnos.length === 0) {
            throw new NotFoundException('No tienes turno programado para hoy');
        }

        // Si hay varios turnos hoy, preferir el que tiene ruta asignada activa
        let turno: any = turnos[0];
        if (turnos.length > 1) {
            const ids = turnos.map((t: any) => t.id);
            const { data: asigs } = await supabase
                .from('rutas_supervision_asignacion')
                .select('turno_id')
                .in('turno_id', ids)
                .eq('activo', true);
            const conRuta = new Set((asigs || []).map((a: any) => a.turno_id));
            turno = turnos.find((t: any) => conRuta.has(t.id)) || turnos[0];
        }

        // Asistencia abierta (entrada marcada sin salida) para este turno
        const { data: asistencia } = await supabase
            .from('turnos_asistencia')
            .select('id')
            .eq('empleado_id', supervisorId)
            .eq('turno_id', turno.id)
            .is('hora_salida', null)
            .order('hora_entrada', { ascending: false })
            .limit(1)
            .maybeSingle();

        return { ...turno, asistencia_id: asistencia?.id || null };
    }

    /**
     * Obtiene la ruta asignada al turno de hoy, con el estado de cada punto
     * (completado / siguiente / pendiente) segun las revistas realizadas.
     */
    async obtenerRutaAsignadaHoy(supervisorId: number) {
        const supabase = this.supabaseService.getClient();

        // 1. Turno de hoy
        const turno = await this.obtenerSupervisionActiva(supervisorId);

        // 2. Asignacion de ruta para este turno
        const { data: asignacion, error: errorAsign } = await supabase
            .from('rutas_supervision_asignacion')
            .select(`
                *,
                ruta:rutas_supervision!ruta_id(
                    *,
                    puntos:rutas_supervision_puntos(
                        *,
                        puesto:puestos_trabajo(*)
                    )
                ),
                vehiculo:vehiculos(*)
            `)
            .eq('turno_id', turno.id)
            .eq('activo', true)
            .maybeSingle();

        if (errorAsign) throw errorAsign;

        if (!asignacion) {
            throw new NotFoundException('No tienes ruta asignada para tu turno de hoy');
        }

        // 3. Ejecucion en curso
        const { data: ejecucion } = await supabase
            .from('rutas_supervision_ejecucion')
            .select('*')
            .eq('ruta_asignacion_id', asignacion.id)
            .in('estado', ['iniciada', 'en_progreso', 'pausada'])
            .maybeSingle();

        // 4. Puntos ordenados + estado segun revistas
        let visitados = new Map<number, any>();
        if (ejecucion) {
            const { data: revs } = await supabase
                .from('minutas_rutas')
                .select('id, puesto_id, created_at, estado_revista')
                .eq('ejecucion_id', ejecucion.id);
            (revs || []).forEach((r: any) => visitados.set(r.puesto_id, r));
        }

        const puntosOrdenados = [...(asignacion.ruta?.puntos || [])].sort((a: any, b: any) => a.orden - b.orden);
        let siguienteMarcado = false;
        const puntos = puntosOrdenados.map((p: any) => {
            const rev = visitados.get(p.puesto_id);
            const completado = !!rev;
            let siguiente = false;
            if (!completado && !siguienteMarcado) { siguiente = true; siguienteMarcado = true; }
            return {
                ...p,
                completado,
                visitado: completado,
                siguiente,
                revista_id: rev?.id || null,
                estado_revista: rev?.estado_revista || null,
                hora_revista: rev?.created_at || null
            };
        });

        if (asignacion.ruta) asignacion.ruta.puntos = puntos;

        return {
            turno,
            asignacion,
            ruta: asignacion.ruta,
            vehiculo: asignacion.vehiculo,
            ejecucion: ejecucion || null,
            ejecucion_id: ejecucion?.id || null,
            estado: ejecucion ? (ejecucion.estado || 'en_progreso') : 'no_iniciada',
            puntos,
            puntos_totales: puntos.length,
            puntos_completados: puntos.filter((p: any) => p.completado).length
        };
    }


    /**
     * Obtiene estadÃ­sticas del supervisor
     */
    async obtenerEstadisticasSupervisor(supervisorId: number, mes?: number, anio?: number) {
        const supabase = this.supabaseService.getClient();
        const fecha = new Date();
        const mesActual = mes || (fecha.getMonth() + 1);
        const anioActual = anio || fecha.getFullYear();
        const fechaInicio = `${anioActual}-${String(mesActual).padStart(2, '0')}-01`;
        const ultimoDia = new Date(anioActual, mesActual, 0).getDate();
        const fechaFin = `${anioActual}-${String(mesActual).padStart(2, '0')}-${ultimoDia}`;

        const { data: ejecuciones } = await supabase
            .from('rutas_supervision_ejecucion')
            .select('*')
            .eq('supervisor_id', supervisorId)
            .gte('fecha_inicio', fechaInicio)
            .lte('fecha_inicio', fechaFin);

        const totalSupervisions = ejecuciones?.length || 0;
        let totalMinutas = 0;
        let totalHoras = 0;

        for (const ej of ejecuciones || []) {
            const { count } = await supabase
                .from('minutas_rutas')
                .select('*', { count: 'exact', head: true })
                .eq('ejecucion_id', ej.id);

            totalMinutas += count || 0;
            if (ej.fecha_fin) {
                const duracionMs = new Date(ej.fecha_fin).getTime() - new Date(ej.fecha_inicio).getTime();
                totalHoras += duracionMs / (1000 * 60 * 60);
            }
        }

        return {
            mes: mesActual,
            anio: anioActual,
            total_supervisiones: totalSupervisions,
            promedio_minutas_por_supervision: totalSupervisions > 0
                ? Math.round(totalMinutas / totalSupervisions)
                : 0,
            total_horas_supervision: Math.round(totalHoras),
            total_minutas_creadas: totalMinutas
        };
    }

    /**
     * Obtiene el perfil operativo completo del supervisor
     */
    async getPerfilSupervisor(userId: number) {
        const empleado = await this.getEmpleadoByUserId(userId);
        const supabase = this.supabaseService.getClient();

        // Obtener informaciÃ³n del usuario para incluir correo y rol
        const { data: usuario, error: userError } = await supabase
            .from('usuarios_externos')
            .select('id, correo, rol')
            .eq('id', userId)
            .single();

        if (userError) throw userError;

        // Retornar perfil completo sin mÃ©tricas sensibles
        const {
            nivel_confianza,
            riesgo_ausencia,
            rendimiento_promedio,
            ultima_evaluacion,
            ...perfilSeguro
        } = empleado;

        return {
            ...usuario,
            empleado: perfilSeguro
        };
    }

    /**
     * Obtiene la ultima ubicacion registrada del supervisor
     */
    async getUltimaUbicacion(supervisorId: number) {
        const supabase = this.supabaseService.getClient();

        // 1) Tracking en vivo (empleado_ubicaciones)
        const { data: ub } = await supabase
            .from('empleado_ubicaciones')
            .select('latitud, longitud, velocidad, bateria, heading, created_at')
            .eq('empleado_id', supervisorId)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();

        if (ub) {
            return {
                latitud: parseFloat(ub.latitud),
                longitud: parseFloat(ub.longitud),
                velocidad_kmh: ub.velocidad != null ? Math.round(Number(ub.velocidad) * 3.6 * 10) / 10 : null,
                bateria: ub.bateria,
                heading: ub.heading,
                fecha: ub.created_at,
                tipo_evento: 'gps'
            };
        }

        // 2) Fallback: ultimo evento de la ejecucion activa
        const { data: ejecucion } = await supabase
            .from('rutas_supervision_ejecucion')
            .select('id')
            .eq('supervisor_id', supervisorId)
            .in('estado', ['iniciada', 'en_progreso', 'pausada'])
            .maybeSingle();

        if (!ejecucion) {
            throw new NotFoundException('No tienes supervision activa');
        }

        const { data, error } = await supabase
            .from('rutas_supervision_eventos')
            .select('*')
            .eq('ejecucion_id', ejecucion.id)
            .not('lat', 'is', null)
            .order('fecha', { ascending: false })
            .limit(1)
            .maybeSingle();

        if (error) throw error;
        if (!data) throw new NotFoundException('No se han registrado ubicaciones');

        return {
            latitud: parseFloat(data.lat),
            longitud: parseFloat(data.lng),
            fecha: data.fecha,
            tipo_evento: data.tipo_evento
        };
    }

    /**
     * Flota de supervisores en tiempo real (Central): quien esta activo, donde,
     * a que velocidad, bateria, ruta, vehiculo y progreso.
     */
    async getUbicacionesActivasSupervisores() {
        const supabase = this.supabaseService.getClient();
        const ahora = Date.now();
        const SIN_SENAL_MS = 10 * 60 * 1000;

        // 1. Supervisores activos
        const { data: supervisores } = await supabase
            .from('empleados')
            .select('id, nombre_completo, foto_perfil_url, telefono, rol')
            .eq('rol', 'supervisor')
            .eq('activo', true)
            .is('deleted_at', null);

        const supIds = (supervisores || []).map((s: any) => s.id);
        if (!supIds.length) return [];

        // 2. Ejecuciones en curso
        const { data: ejecuciones } = await supabase
            .from('rutas_supervision_ejecucion')
            .select(`
                id, supervisor_id, estado, fecha_inicio,
                vehiculo:vehiculos(id, placa, tipo, marca, modelo),
                asignacion:rutas_supervision_asignacion(
                    ruta:rutas_supervision(id, nombre, puntos:rutas_supervision_puntos(id))
                )
            `)
            .in('supervisor_id', supIds)
            .in('estado', ['iniciada', 'en_progreso', 'pausada']);

        const ejecPorSup = new Map<number, any>();
        (ejecuciones || []).forEach((e: any) => ejecPorSup.set(e.supervisor_id, e));
        const ejecIds = (ejecuciones || []).map((e: any) => e.id);

        // 3. Progreso (revistas) y revista en curso
        const revistasPorEjec = new Map<number, number>();
        const enRevista = new Set<number>();
        if (ejecIds.length) {
            const { data: revs } = await supabase.from('minutas_rutas').select('ejecucion_id').in('ejecucion_id', ejecIds);
            (revs || []).forEach((r: any) => revistasPorEjec.set(r.ejecucion_id, (revistasPorEjec.get(r.ejecucion_id) || 0) + 1));

            const { data: evs } = await supabase
                .from('rutas_supervision_eventos')
                .select('ejecucion_id, tipo_evento, fecha')
                .in('ejecucion_id', ejecIds)
                .in('tipo_evento', ['llegada', 'salida'])
                .order('fecha', { ascending: false })
                .limit(500);
            const visto = new Set<number>();
            (evs || []).forEach((ev: any) => {
                if (visto.has(ev.ejecucion_id)) return;
                visto.add(ev.ejecucion_id);
                if (ev.tipo_evento === 'llegada') enRevista.add(ev.ejecucion_id);
            });
        }

        // 4. Ultima posicion de cada supervisor (ultimas 24 h)
        const desde = new Date(ahora - 24 * 3600 * 1000).toISOString();
        const { data: ubs } = await supabase
            .from('empleado_ubicaciones')
            .select('empleado_id, latitud, longitud, velocidad, bateria, heading, precision_metros, created_at')
            .in('empleado_id', supIds)
            .gte('created_at', desde)
            .order('created_at', { ascending: false })
            .limit(3000);

        const ultima = new Map<number, any>();
        (ubs || []).forEach((u: any) => { if (!ultima.has(u.empleado_id)) ultima.set(u.empleado_id, u); });

        // 5. Respuesta
        return (supervisores || []).map((s: any) => {
            const ub = ultima.get(s.id);
            const ej = ejecPorSup.get(s.id);
            const asig: any = ej ? (Array.isArray(ej.asignacion) ? ej.asignacion[0] : ej.asignacion) : null;
            const ruta: any = asig ? (Array.isArray(asig.ruta) ? asig.ruta[0] : asig.ruta) : null;
            const veh: any = ej ? (Array.isArray(ej.vehiculo) ? ej.vehiculo[0] : ej.vehiculo) : null;
            const ts = ub ? new Date(String(ub.created_at).endsWith('Z') ? ub.created_at : ub.created_at + 'Z').getTime() : 0;
            const velKmh = ub?.velocidad != null ? Math.round(Number(ub.velocidad) * 3.6 * 10) / 10 : 0;

            let estado = 'desconectado';
            if (ej) {
                if (ej.estado === 'pausada') estado = 'pausado';
                else if (enRevista.has(ej.id)) estado = 'en_revista';
                else if (!ub || ahora - ts > SIN_SENAL_MS) estado = 'sin_senal';
                else estado = velKmh >= 5 ? 'en_movimiento' : 'detenido';
            } else if (ub && ahora - ts <= SIN_SENAL_MS) {
                estado = velKmh >= 5 ? 'en_movimiento' : 'detenido';
            }

            const total = ruta?.puntos?.length || 0;
            const visitados = ej ? (revistasPorEjec.get(ej.id) || 0) : 0;

            return {
                id: s.id,
                supervisor_id: s.id,
                nombre_completo: s.nombre_completo,
                nombre: s.nombre_completo,
                foto: s.foto_perfil_url,
                telefono: s.telefono,
                latitud: ub ? parseFloat(ub.latitud) : null,
                longitud: ub ? parseFloat(ub.longitud) : null,
                lat: ub ? parseFloat(ub.latitud) : null,
                lng: ub ? parseFloat(ub.longitud) : null,
                velocidad_kmh: velKmh,
                bateria: ub?.bateria ?? null,
                heading: ub?.heading ?? null,
                precision_metros: ub?.precision_metros ?? null,
                fecha: ub?.created_at || null,
                ultima_senal: ub?.created_at || null,
                online: !!ub && ahora - ts <= SIN_SENAL_MS,
                estado,
                ejecucion_id: ej?.id || null,
                ejecucion_estado: ej?.estado || null,
                ruta_id: ruta?.id || null,
                ruta_nombre: ruta?.nombre || null,
                puntos_totales: total,
                puntos_visitados: visitados,
                progreso_pct: total ? Math.min(100, Math.round((visitados / total) * 100)) : 0,
                vehiculo: veh ? { id: veh.id, placa: veh.placa, tipo: veh.tipo, marca: veh.marca, modelo: veh.modelo } : null
            };
        });
    }

    // ------------------------------------------------------------------
    // HELPERS DE REVISTAS (geocerca, orden de ruta, firmas, archivos)
    // ------------------------------------------------------------------

    /**
     * Evalua una llegada a un puesto: distancia a la geocerca, radio permitido
     * y si respeta el orden de la ruta asignada.
     */
    private async evaluarLlegada(ejecucionId: number, puestoId: number, lat?: number, lng?: number) {
        const supabase = this.supabaseService.getClient();

        const { data: ejecucion } = await supabase
            .from('rutas_supervision_ejecucion')
            .select('ruta_asignacion_id')
            .eq('id', ejecucionId)
            .maybeSingle();

        let puntos: any[] = [];
        if (ejecucion?.ruta_asignacion_id) {
            const { data: asig } = await supabase
                .from('rutas_supervision_asignacion')
                .select('ruta_id')
                .eq('id', ejecucion.ruta_asignacion_id)
                .maybeSingle();
            if (asig?.ruta_id) {
                const { data: pts } = await supabase
                    .from('rutas_supervision_puntos')
                    .select('id, puesto_id, orden, radio_metros, obligatorio, puesto:puestos_trabajo(id, nombre, latitud, longitud)')
                    .eq('ruta_id', asig.ruta_id)
                    .order('orden', { ascending: true });
                puntos = pts || [];
            }
        }

        const { data: revs } = await supabase
            .from('minutas_rutas')
            .select('puesto_id')
            .eq('ejecucion_id', ejecucionId);
        const visitados = new Set<number>((revs || []).map((r: any) => r.puesto_id));

        const punto: any = puntos.find((p: any) => p.puesto_id === puestoId) || null;
        const esperado: any = puntos.find((p: any) => !visitados.has(p.puesto_id)) || null;

        let puesto: any = punto ? (Array.isArray(punto.puesto) ? punto.puesto[0] : punto.puesto) : null;
        if (!puesto) {
            const { data: p } = await supabase
                .from('puestos_trabajo')
                .select('id, nombre, latitud, longitud')
                .eq('id', puestoId)
                .maybeSingle();
            puesto = p;
        }

        const radio = punto?.radio_metros || 100;
        let distancia: number | null = null;
        if (puesto?.latitud && puesto?.longitud && lat != null && lng != null && !(lat === 0 && lng === 0)) {
            distancia = calcularDistancia(lat, lng, parseFloat(puesto.latitud), parseFloat(puesto.longitud));
        }

        const dentroGeocerca = distancia === null ? false : distancia <= radio;
        const ordenEjecutado = punto?.orden ?? null;
        const ordenEsperado = esperado?.orden ?? null;
        const fueraDeOrden = ordenEjecutado !== null && ordenEsperado !== null && ordenEjecutado !== ordenEsperado
            && !visitados.has(puestoId);

        return {
            puesto_nombre: puesto?.nombre || null,
            distancia_metros: distancia !== null ? Math.round(distancia * 10) / 10 : null,
            radio_permitido: radio,
            dentro_geocerca: dentroGeocerca,
            orden_ejecutado: ordenEjecutado,
            orden_esperado: ordenEsperado,
            fuera_de_orden: fueraDeOrden,
            ya_visitado: visitados.has(puestoId),
            esperado_puesto_id: esperado?.puesto_id ?? null,
            esperado_puesto_nombre: esperado ? (Array.isArray(esperado.puesto) ? esperado.puesto[0]?.nombre : esperado.puesto?.nombre) : null
        };
    }

    /** Guarda una firma base64 (PNG) en el storage y devuelve su URL publica */
    private async guardarFirma(base64: string | undefined, supervisorId: number, prefijo: string): Promise<string | null> {
        if (!base64) return null;
        try {
            const limpio = base64.replace(/^data:image\/\w+;base64,/, '');
            const buffer = Buffer.from(limpio, 'base64');
            const fecha = new Date().toISOString().split('T')[0];
            const path = `supervision/firmas/${supervisorId}_${fecha}/${prefijo}_${Date.now()}.png`;
            const admin = this.supabaseService.getSupabaseAdminClient();
            const { error } = await admin.storage.from('minutas').upload(path, buffer, { contentType: 'image/png', upsert: true });
            if (error) throw error;
            return admin.storage.from('minutas').getPublicUrl(path).data.publicUrl;
        } catch (e) {
            this.logger.warn(`No se pudo guardar firma (${prefijo}): ${e.message}`);
            return null;
        }
    }

    /**
     * Sube un archivo (foto, audio, video, documento) de una revista.
     * Devuelve los metadatos para luego referenciarlos en crearMinutaRuta().
     */
    async subirArchivoRevista(file: any, supervisorId: number, tipoSolicitado?: string) {
        if (!file || !file.buffer) throw new BadRequestException('Archivo no recibido (campo "file")');

        const mime: string = file.mimetype || 'application/octet-stream';
        let tipo = (tipoSolicitado || '').toLowerCase();
        if (!['foto', 'audio', 'video', 'documento', 'firma', 'anexo'].includes(tipo)) {
            if (mime.startsWith('image/')) tipo = 'foto';
            else if (mime.startsWith('audio/')) tipo = 'audio';
            else if (mime.startsWith('video/')) tipo = 'video';
            else tipo = 'documento';
        }

        const fecha = new Date().toISOString().split('T')[0];
        const original = String(file.originalname || 'archivo').replace(/[^a-zA-Z0-9._-]/g, '_');
        const path = `supervision/revistas/${supervisorId}_${fecha}/${Date.now()}_${original}`;

        const admin = this.supabaseService.getSupabaseAdminClient();
        const { error } = await admin.storage.from('minutas').upload(path, file.buffer, { contentType: mime, upsert: true });
        if (error) throw new BadRequestException(`No se pudo guardar el archivo: ${error.message}`);

        const url = admin.storage.from('minutas').getPublicUrl(path).data.publicUrl;
        return {
            url,
            tipo,
            nombre_archivo: file.originalname || original,
            mime_type: mime,
            tamano_bytes: file.size || file.buffer.length
        };
    }

    /**
     * Inicia una visita a un puesto (Marca llegada). Valida geocerca y orden de ruta
     * en modo FLEXIBLE: permite la llegada pero marca la alerta y exige motivo.
     */
    async iniciarVisitaPuesto(dto: IniciarVisitaDto, supervisorId: number) {
        const supabase = this.supabaseService.getClient();

        const { data: ejecucion } = await supabase
            .from('rutas_supervision_ejecucion')
            .select('id, estado')
            .eq('id', dto.ejecucion_id)
            .eq('supervisor_id', supervisorId)
            .maybeSingle();
        if (!ejecucion) throw new NotFoundException('Ejecucion de ruta no encontrada');

        const ctx = await this.evaluarLlegada(dto.ejecucion_id, dto.puesto_id, dto.latitud, dto.longitud);

        const { data: evento, error } = await supabase
            .from('rutas_supervision_eventos')
            .insert({
                ejecucion_id: dto.ejecucion_id,
                empleado_id: supervisorId,
                puesto_id: dto.puesto_id,
                lat: dto.latitud,
                lng: dto.longitud,
                precision_metros: dto.precision_metros ?? null,
                tipo_evento: 'llegada',
                observacion: `Llegada a puesto ID ${dto.puesto_id}` + (dto.motivo ? ` | Motivo: ${dto.motivo}` : ''),
                metadata: ctx
            })
            .select('id, fecha')
            .single();
        if (error) throw error;

        this.events.emit('supervision.visita_iniciada', {
            supervisor_id: supervisorId,
            ejecucion_id: dto.ejecucion_id,
            puesto_id: dto.puesto_id,
            ...ctx
        });

        const requiereMotivo = !ctx.dentro_geocerca || ctx.fuera_de_orden;
        return {
            mensaje: 'Llegada registrada',
            visita_id: evento.id,
            hora_llegada: evento.fecha,
            ...ctx,
            requiere_motivo: requiereMotivo,
            advertencias: [
                ...(!ctx.dentro_geocerca ? [`Estas fuera de la geocerca (${ctx.distancia_metros ?? '?'} m, maximo ${ctx.radio_permitido} m). Debes registrar el motivo.`] : []),
                ...(ctx.fuera_de_orden ? [`Fuera de orden: segun la ruta debias visitar primero "${ctx.esperado_puesto_nombre}".`] : [])
            ]
        };
    }

    /**
     * Finaliza una visita a un puesto (Marca salida)
     */
    async finalizarVisitaPuesto(dto: FinalizarVisitaDto, supervisorId: number) {
        const supabase = this.supabaseService.getClient();
        let ejecucionId = dto.ejecucion_id;
        let puestoId = dto.puesto_id;

        if (dto.visita_id && (!ejecucionId || !puestoId)) {
            const { data: llegada } = await supabase
                .from('rutas_supervision_eventos')
                .select('ejecucion_id, puesto_id')
                .eq('id', dto.visita_id)
                .maybeSingle();
            ejecucionId = ejecucionId || llegada?.ejecucion_id;
            puestoId = puestoId || llegada?.puesto_id;
        }

        const { data, error } = await supabase
            .from('rutas_supervision_eventos')
            .insert({
                ejecucion_id: ejecucionId,
                empleado_id: supervisorId,
                puesto_id: puestoId,
                lat: dto.latitud ?? null,
                lng: dto.longitud ?? null,
                tipo_evento: 'salida',
                observacion: `Salida de puesto ID ${puestoId}`
            })
            .select('id')
            .single();
        if (error) throw error;
        return { mensaje: 'Salida registrada', evento_id: data.id };
    }

    /**
     * Obtiene puntos de la ruta que no han sido visitados
     */
    async getPuntosPendientes(ejecucionId: number) {
        const supabase = this.supabaseService.getClient();
        const { data: ejecucion } = await supabase
            .from('rutas_supervision_ejecucion')
            .select('ruta_asignacion_id')
            .eq('id', ejecucionId)
            .single();

        const { data: asignacion } = await supabase
            .from('rutas_supervision_asignacion')
            .select('ruta_id')
            .eq('id', ejecucion?.ruta_asignacion_id)
            .single();

        const { data: todosPuntos } = await supabase
            .from('rutas_supervision_puntos')
            .select('*, puestos_trabajo (id, nombre, latitud, longitud)')
            .eq('ruta_id', asignacion?.ruta_id)
            .order('orden');

        const { data: minutas } = await supabase
            .from('minutas_rutas')
            .select('puesto_id')
            .eq('ejecucion_id', ejecucionId);

        const visitadosIds = (minutas || []).map(m => m.puesto_id);
        return (todosPuntos || []).filter(p => !visitadosIds.includes(p.puesto_id));
    }

    /**
     * Registra un checkeo operativo simple (sin checklist granular)
     */
    async registrarCheckeo(dto: RegistrarCheckeoDto, supervisorId: number) {
        const supabase = this.supabaseService.getClient();
        const { data, error } = await supabase
            .from('minutas_rutas')
            .insert({
                ejecucion_id: dto.ejecucion_id,
                supervisor_id: supervisorId,
                puesto_id: dto.puesto_id,
                tipo_chequeo_id: dto.tipo_chequeo_id,
                detalle_operativo: dto.resultado,
                novedades: dto.observaciones,
                created_at: new Date()
            })
            .select()
            .single();
        if (error) throw error;
        return data;
    }


    /**
     * Obtiene minutas pendientes
     */
    async getMinutasPendientes(ejecucionId: number) {
        return this.getPuntosPendientes(ejecucionId);
    }

    /**
     * Carga evidencia multimedia
     */
    async cargarEvidencia(dto: CargarEvidenciaDto) {
        const supabase = this.supabaseService.getClient();
        const { data, error } = await supabase
            .from('minutas_rutas_evidencias')
            .insert({
                minuta_id: dto.tipo_referencia === 'minuta' ? dto.referencia_id : null,
                url: dto.url,
                tipo: dto.tipo_archivo
            })
            .select()
            .single();
        if (error) throw error;
        return data;
    }

    // Helper: calcular duraciÃ³n
    private calcularDuracion(inicio: string, fin: string): string {
        const duracionMs = new Date(fin).getTime() - new Date(inicio).getTime();
        const minutos = Math.floor(duracionMs / 60000);
        const horas = Math.floor(minutos / 60);
        const mins = minutos % 60;
        return `${horas}h ${mins}m`;
    }


    /**
     * Registra Heartbeat del supervisor (estado del dispositivo + posicion)
     */
    async registrarHeartbeat(dto: HeartbeatDto, supervisorId: number) {
        const supabase = this.supabaseService.getClient();

        const { data: activa } = await supabase
            .from('rutas_supervision_ejecucion')
            .select('id')
            .eq('supervisor_id', supervisorId)
            .in('estado', ['iniciada', 'en_progreso', 'pausada'])
            .maybeSingle();

        const { error } = await supabase
            .from('empleado_ubicaciones')
            .insert({
                empleado_id: supervisorId,
                ejecucion_id: activa?.id || null,
                latitud: dto.latitud,
                longitud: dto.longitud,
                velocidad: 0,
                bateria: dto.bateria,
                red: dto.red,
                en_movimiento: dto.en_movimiento ?? null,
                origen: 'app',
                evento: 'heartbeat'
            });

        if (error) throw error;
        return { status: 'ok', timestamp: new Date() };
    }

    /**
     * Sincroniza datos offline en batch
     */
    async sincronizarOffline(dto: SyncDataDto, supervisorId: number) {
        const resultadosTotal = {
            gps: 0,
            visitas: 0,
            minutas: 0,
            evidencias: 0,
            errores: [] as string[]
        };

        // Los puntos GPS se envian ordenados por timestamp
        const gpsOrdenado = [...(dto.gps || [])].sort((a: any, b: any) => (a.timestamp || 0) - (b.timestamp || 0));
        for (const g of gpsOrdenado) {
            try { await this.registrarUbicacion(g, supervisorId); resultadosTotal.gps++; } catch (e) { resultadosTotal.errores.push(`GPS: ${e.message}`); }
        }
        for (const v of dto.visitas || []) {
            try { await this.iniciarVisitaPuesto(v, supervisorId); resultadosTotal.visitas++; } catch (e) { resultadosTotal.errores.push(`Visita: ${e.message}`); }
        }
        for (const m of dto.minutas || []) {
            try { await this.crearMinutaRuta(m, supervisorId); resultadosTotal.minutas++; } catch (e) { resultadosTotal.errores.push(`Minuta: ${e.message}`); }
        }
        for (const ev of dto.evidencias || []) {
            try { await this.cargarEvidencia(ev); resultadosTotal.evidencias++; } catch (e) { resultadosTotal.errores.push(`Evidencia: ${e.message}`); }
        }

        return resultadosTotal;
    }

    /**
     * Pausa una ruta en ejecucion
     */
    async pausarRuta(dto: PausarReanudarRutaDto, supervisorId: number) {
        const supabase = this.supabaseService.getClient();
        const { error } = await supabase
            .from('rutas_supervision_ejecucion')
            .update({ estado: 'pausada' })
            .eq('id', dto.ejecucion_id)
            .eq('supervisor_id', supervisorId);

        if (error) throw error;

        await supabase.from('rutas_supervision_eventos').insert({
            ejecucion_id: dto.ejecucion_id,
            empleado_id: supervisorId,
            tipo_evento: 'pausa',
            lat: dto.latitud,
            lng: dto.longitud,
            observacion: `Ruta PAUSADA: ${dto.motivo || 'Sin motivo'}`
        });

        this.events.emit('supervision.ruta_estado', { supervisor_id: supervisorId, ejecucion_id: dto.ejecucion_id, estado: 'pausada', motivo: dto.motivo });
        return { mensaje: 'Ruta pausada' };
    }

    /**
     * Reanuda una ruta pausada
     */
    async reanudarRuta(dto: PausarReanudarRutaDto, supervisorId: number) {
        const supabase = this.supabaseService.getClient();
        const { error } = await supabase
            .from('rutas_supervision_ejecucion')
            .update({ estado: 'en_progreso' })
            .eq('id', dto.ejecucion_id)
            .eq('supervisor_id', supervisorId);

        if (error) throw error;

        await supabase.from('rutas_supervision_eventos').insert({
            ejecucion_id: dto.ejecucion_id,
            empleado_id: supervisorId,
            tipo_evento: 'reanudacion',
            lat: dto.latitud,
            lng: dto.longitud,
            observacion: 'Ruta REANUDADA'
        });

        this.events.emit('supervision.ruta_estado', { supervisor_id: supervisorId, ejecucion_id: dto.ejecucion_id, estado: 'en_progreso' });
        return { mensaje: 'Ruta reanudada' };
    }

    /**
     * Reporta novedad critica inmediata (incluye boton de panico)
     */
    async reportarNovedadInmediata(dto: ReportarNovedadDto, supervisorId: number) {
        const supabase = this.supabaseService.getClient();

        let ejecucionId: number | null = dto.ejecucion_id || null;
        if (!ejecucionId) {
            const { data: activa } = await supabase
                .from('rutas_supervision_ejecucion')
                .select('id')
                .eq('supervisor_id', supervisorId)
                .in('estado', ['iniciada', 'en_progreso', 'pausada'])
                .maybeSingle();
            ejecucionId = activa?.id || null;
        }

        const esPanico = /p[a\u00e1]nico|emergencia/i.test(dto.tipo_novedad || '');
        const { data, error } = await supabase
            .from('rutas_supervision_eventos')
            .insert({
                ejecucion_id: ejecucionId,
                empleado_id: supervisorId,
                tipo_evento: esPanico ? 'panico' : 'incidencia',
                lat: dto.latitud,
                lng: dto.longitud,
                observacion: `NOVEDAD CRITICA: [${dto.tipo_novedad}] ${dto.descripcion}`
            })
            .select()
            .single();

        if (error) throw error;

        if (dto.fotos && dto.fotos.length > 0) {
            const evs = dto.fotos.map(url => ({
                minuta_id: null,
                evento_id: data.id,
                url,
                tipo: 'foto',
                latitud: dto.latitud,
                longitud: dto.longitud
            }));
            await supabase.from('minutas_rutas_evidencias').insert(evs);
        }

        this.events.emit('supervision.novedad', {
            evento_id: data.id,
            supervisor_id: supervisorId,
            ejecucion_id: ejecucionId,
            tipo_novedad: dto.tipo_novedad,
            descripcion: dto.descripcion,
            panico: esPanico,
            lat: dto.latitud,
            lng: dto.longitud
        });

        return data;
    }


    /**
     * Valida geocerca antes de iniciar visita
     */
    async validarGeocercaPreVisita(puestoId: number, lat: number, lng: number) {
        return this.validarLlegadaPuesto({
            ejecucion_id: 0,
            puesto_id: puestoId,
            latitud: lat,
            longitud: lng
        });
    }

    /**
     * Obtiene detalle completo para mapa
     */
    async getDetalleRutaMapa(ejecucionId: number) {
        const supabase = this.supabaseService.getClient();
        const { data: ejecucion } = await supabase
            .from('rutas_supervision_ejecucion')
            .select(`
                *,
                asignacion:ruta_asignacion_id (
                    ruta_id,
                    rutas_supervision (
                        nombre,
                        puntos:rutas_supervision_puntos (
                            *,
                            puesto:puesto_id (*)
                        )
                    )
                ),
                eventos:rutas_supervision_eventos (*)
            `)
            .eq('id', ejecucionId)
            .single();

        return ejecucion;
    }

    /**
     * Obtiene horarios y rutas asignadas (calendario del supervisor)
     */
    async getMisHorariosYRutas(supervisorId: number) {
        const supabase = this.supabaseService.getClient();
        const desde = new Date(Date.now() - 5 * 3600 * 1000 - 14 * 86400000).toISOString().split('T')[0];
        const hasta = new Date(Date.now() - 5 * 3600 * 1000 + 30 * 86400000).toISOString().split('T')[0];

        const { data, error } = await supabase
            .from('rutas_supervision_asignacion')
            .select(`
                id,
                created_at,
                activo,
                ruta_id,
                turno_id,
                vehiculo:vehiculos(id, placa, tipo),
                ruta:ruta_id (
                    id, nombre, descripcion,
                    puntos:rutas_supervision_puntos(
                        id, orden, puesto_id, radio_metros,
                        puesto:puestos_trabajo(id, nombre, latitud, longitud, direccion)
                    )
                ),
                turno:turno_id!inner (
                    id, fecha, hora_inicio, hora_fin, tipo_turno, estado_turno
                )
            `)
            .eq('supervisor_id', supervisorId)
            .eq('activo', true)
            .gte('turno.fecha', desde)
            .lte('turno.fecha', hasta);

        if (error) throw error;

        const ids = (data || []).map((a: any) => a.id);
        const ejecPorAsig = new Map<number, any>();
        if (ids.length) {
            const { data: ejecs } = await supabase
                .from('rutas_supervision_ejecucion')
                .select('id, ruta_asignacion_id, estado, fecha_inicio, fecha_fin')
                .in('ruta_asignacion_id', ids)
                .order('fecha_inicio', { ascending: false });
            (ejecs || []).forEach((e: any) => { if (!ejecPorAsig.has(e.ruta_asignacion_id)) ejecPorAsig.set(e.ruta_asignacion_id, e); });
        }

        const hoy = this.hoyColombia();
        return (data || [])
            .map((a: any) => {
                const turno: any = Array.isArray(a.turno) ? a.turno[0] : a.turno;
                const ruta: any = Array.isArray(a.ruta) ? a.ruta[0] : a.ruta;
                const veh: any = Array.isArray(a.vehiculo) ? a.vehiculo[0] : a.vehiculo;
                if (ruta?.puntos) ruta.puntos.sort((x: any, y: any) => x.orden - y.orden);
                const ej = ejecPorAsig.get(a.id);
                return {
                    id: a.id,
                    asignacion_id: a.id,
                    turno_id: a.turno_id,
                    fecha: turno?.fecha,
                    hora_inicio: turno?.hora_inicio,
                    hora_fin: turno?.hora_fin,
                    tipo_turno: turno?.tipo_turno,
                    estado_turno: turno?.estado_turno,
                    ruta_nombre: ruta?.nombre,
                    nombre_ruta: ruta?.nombre,
                    es_hoy: turno?.fecha === hoy,
                    vehiculo: veh || null,
                    ruta: ruta || null,
                    ejecucion: ej || null,
                    estado: ej ? ej.estado : 'ACTIVA'
                };
            })
            .sort((x: any, y: any) => String(x.fecha).localeCompare(String(y.fecha)));
    }


    /**
     * Revistas (minutas de ruta) de una ejecucion, o del supervisor en los ultimos 30 dias
     */
    async getMinutasRutaAsignada(ejecucionId?: number, supervisorId?: number) {
        const supabase = this.supabaseService.getClient();

        let q = supabase
            .from('minutas_rutas')
            .select(`
                id, ejecucion_id, supervisor_id, puesto_id, created_at, detalle_operativo, novedades,
                estado_revista, calificacion_porcentaje, dentro_geocerca, fuera_de_orden,
                puesto:puestos_trabajo(id, nombre),
                supervisor:empleados!supervisor_id(id, nombre_completo),
                evidencias:minutas_rutas_evidencias(id, tipo, url)
            `)
            .order('created_at', { ascending: false })
            .limit(100);

        if (ejecucionId) {
            q = q.eq('ejecucion_id', ejecucionId);
        } else if (supervisorId) {
            const desde = new Date(Date.now() - 30 * 86400000).toISOString();
            q = q.eq('supervisor_id', supervisorId).gte('created_at', desde);
        } else {
            return [];
        }

        const { data, error } = await q;
        if (error) throw error;

        const estadoLabel: Record<string, string> = { normal: 'Normal', con_novedad: 'Novedad', critico: 'Cr\u00edtico' };
        return (data || []).map((m: any) => {
            const puesto: any = Array.isArray(m.puesto) ? m.puesto[0] : m.puesto;
            const sup: any = Array.isArray(m.supervisor) ? m.supervisor[0] : m.supervisor;
            const evs: any[] = m.evidencias || [];
            return {
                id: m.id,
                ejecucion_id: m.ejecucion_id,
                puesto_id: m.puesto_id,
                nombre_puesto: puesto?.nombre || 'Puesto',
                fecha_hora: m.created_at,
                observaciones: [m.detalle_operativo, m.novedades].filter(Boolean).join(' | '),
                estado_servicio: estadoLabel[m.estado_revista] || 'Normal',
                estado_revista: m.estado_revista,
                calificacion_porcentaje: m.calificacion_porcentaje,
                dentro_geocerca: m.dentro_geocerca,
                fuera_de_orden: m.fuera_de_orden,
                quien_registro: sup?.nombre_completo || 'Supervisor',
                fotos: evs.filter(e => e.tipo === 'foto').map(e => e.url),
                total_fotos: evs.filter(e => e.tipo === 'foto').length,
                total_anexos: evs.filter(e => e.tipo !== 'foto' && e.tipo !== 'firma').length
            };
        });
    }


    /**
     * Registra informacion del dispositivo movil
     */
    async registrarDispositivo(dto: DispositivoInfoDto, supervisorId: number) {
        const supabase = this.supabaseService.getClient();
        await supabase.from('rutas_supervision_eventos').insert({
            empleado_id: supervisorId,
            tipo_evento: 'heartbeat',
            lat: null,
            lng: null,
            observacion: `DISPOSITIVO: ${dto.marca} ${dto.modelo} [${dto.sistema_operativo}] App v${dto.version_app}`
        });

        return { registrado: true, mensaje: 'Dispositivo verificado' };
    }

    /**
     * Obtiene informacion del dispositivo logueado
     */
    async getDispositivoInfo(supervisorId: number) {
        const supabase = this.supabaseService.getClient();
        const { data } = await supabase
            .from('rutas_supervision_eventos')
            .select('*')
            .eq('empleado_id', supervisorId)
            .ilike('observacion', 'DISPOSITIVO:%')
            .order('fecha', { ascending: false })
            .limit(1)
            .maybeSingle();

        return { registrado: !!data, detalle: data?.observacion || 'No registrado' };
    }

    /**
     * Resuelve una novedad critica desde Central (conserva el texto original)
     */
    async resolverNovedad(dto: ResolverNovedadDto, adminId: number) {
        const supabase = this.supabaseService.getClient();
        const { data, error } = await supabase
            .from('rutas_supervision_eventos')
            .update({
                resuelto: true,
                resolucion: dto.resolucion,
                resuelto_por: adminId,
                resuelto_at: new Date().toISOString()
            })
            .eq('id', dto.evento_id)
            .select()
            .single();

        if (error) throw error;
        this.events.emit('supervision.novedad_resuelta', { evento_id: dto.evento_id, resolucion: dto.resolucion });
        return data;
    }


    /**
     * Obtiene el vehÃ­culo asignado al supervisor
     * CORREGIDO: Busca primero en asignaciÃ³n de turno, luego en asignaciÃ³n permanente
     */
    async getVehiculoAsignadoHoy(supervisorId: number) {
        const supabase = this.supabaseService.getClient();

        //  OpciÃ³n 1: Buscar en asignaciÃ³n del turno
        try {
            const turno = await this.obtenerSupervisionActiva(supervisorId);

            const { data: asignacion } = await supabase
                .from('rutas_supervision_asignacion')
                .select('vehiculo_id, vehiculo:vehiculos(*)')
                .eq('turno_id', turno.id)
                .eq('activo', true)
                .not('vehiculo_id', 'is', null)
                .maybeSingle();

            if (asignacion?.vehiculo) {
                return {
                    vehiculo: asignacion.vehiculo,
                    asignacion_tipo: 'turno',
                    turno_id: turno.id,
                    tiene_asignacion: true
                };
            }
        } catch (error) {
            // Si no hay turno hoy, continuar a verificar asignaciÃ³n permanente
        }

        // OpciÃ³n 2: Fallback a asignaciÃ³n permanente
        const { data: vehiculoPermanente, error } = await supabase
            .from('supervisor_vehiculos')
            .select(`
                *,
                vehiculo:vehiculos(*)
            `)
            .eq('supervisor_id', supervisorId)
            .eq('activo', true)
            .maybeSingle();

        if (error) throw error;

        if (!vehiculoPermanente || !vehiculoPermanente.vehiculo) {
            return {
                mensaje: 'No tienes vehÃ­culo asignado',
                vehiculo: null,
                tiene_asignacion: false
            };
        }

        return {
            vehiculo: vehiculoPermanente.vehiculo,
            asignacion_tipo: 'permanente',
            fecha_asignacion: vehiculoPermanente.fecha_asignacion,
            tiene_asignacion: true
        };
    }

    /**
     * Obtiene los documentos del vehÃ­culo asignado
     * NUEVO: Endpoint para ver documentos del vehÃ­culo desde la app mÃ³vil
     */
    async getVehiculoDocumentos(supervisorId: number) {
        const vehiculoData = await this.getVehiculoAsignadoHoy(supervisorId);

        if (!vehiculoData.tiene_asignacion || !vehiculoData.vehiculo) {
            throw new NotFoundException('No tienes vehÃ­culo asignado');
        }

        const v = vehiculoData.vehiculo;
        const hoy = new Date();

        return {
            vehiculo: {
                id: v.id,
                placa: v.placa,
                tipo: v.tipo,
                marca: v.marca,
                modelo: v.modelo,
                cilindraje: v.cilindraje
            },
            asignacion_tipo: vehiculoData.asignacion_tipo,
            documentos: {
                soat: {
                    url: v.url_soat,
                    vencimiento: v.soat_vencimiento,
                    vigente: v.soat_vencimiento ? new Date(v.soat_vencimiento) > hoy : false,
                    dias_para_vencer: v.soat_vencimiento
                        ? Math.ceil((new Date(v.soat_vencimiento).getTime() - hoy.getTime()) / (1000 * 60 * 60 * 24))
                        : null
                },
                tecnomecanica: {
                    url: v.url_tecnomecanica,
                    vencimiento: v.tecnomecanica_vencimiento,
                    vigente: v.tecnomecanica_vencimiento ? new Date(v.tecnomecanica_vencimiento) > hoy : false,
                    dias_para_vencer: v.tecnomecanica_vencimiento
                        ? Math.ceil((new Date(v.tecnomecanica_vencimiento).getTime() - hoy.getTime()) / (1000 * 60 * 60 * 24))
                        : null
                },
                tarjeta_propiedad: {
                    url: v.url_tarjeta_propiedad,
                    numero: v.tarjeta_propietario
                }
            }
        };
    }
}


