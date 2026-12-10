import { Controller, Get, Post, Put, Delete, Body, Param, Query, UseGuards, Request, UseInterceptors, UploadedFile } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiQuery, ApiConsumes } from '@nestjs/swagger';
import { AutoservicioService } from './autoservicio.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
    RegistrarMiAsistenciaEntradaDto,
    RegistrarMiAsistenciaSalidaDto
} from './dto/autoservicio-empleado.dto';
import {
    MiRutaAsignadaResponseDto,
    IniciarSupervisionDto,
    IniciarSupervisionResponseDto,
    RegistrarUbicacionDto as RegistrarUbicacionSupervisorDto,
    ValidarLlegadaPuestoDto,
    CrearMinutaRutaDto,
    FinalizarSupervisionDto,
    FinalizarSupervisionResponseDto,
    ConsultarHistorialDto,
    HistorialEjecucionDto,
    ReporteRutaDto,
    TipoChequeoDto,
    IniciarVisitaDto,
    FinalizarVisitaDto,
    RegistrarCheckeoDto,
    VehiculoAsignadoResponseDto,
    HeartbeatDto,
    SyncDataDto,
    PausarReanudarRutaDto,
    ReportarNovedadDto,
    ConfirmacionAckDto,
    DispositivoInfoDto,
    MisHorariosResponseDto,
    CargarEvidenciaDto,
    ResolverNovedadDto
} from './dto/autoservicio-supervisor.dto';

@ApiTags('Autoservicio - Supervisor (Móvil)')
@Controller('supervisor') // Prefix changed to match request
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('JWT-auth')
export class AutoservicioSupervisorController {
    constructor(private readonly autoservicioService: AutoservicioService) { }

    // 1. Perfil Operativo del Supervisor
    @Get('perfil')
    @ApiOperation({ summary: 'Perfil Operativo del Supervisor' })
    getPerfil(@Request() req) {
        const userId = req.user.id;
        return this.autoservicioService.getPerfilSupervisor(userId);
    }

    // 2. Turno Activo
    @Get('turno-activo')
    @ApiOperation({
        summary: 'Obtener Turno Activo',
        description: 'Retorna el turno programado para el supervisor en la fecha actual'
    })
    @ApiResponse({
        status: 200,
        description: 'Turno encontrado',
        schema: {
            example: {
                id: 123,
                empleado_id: 45,
                fecha: '2026-01-16',
                hora_inicio: '07:00',
                hora_fin: '19:00',
                tipo_turno: 'diurno'
            }
        }
    })
    @ApiResponse({ status: 404, description: 'No tienes turno programado para hoy' })
    getTurnoActivo(@Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.obtenerSupervisionActiva(supervisorId);
    }

    // 3. Ruta Actual del Turno
    @Get('ruta-actual')
    @ApiOperation({
        summary: 'Obtener Ruta Asignada',
        description: 'Retorna la ruta asignada al turno del supervisor, incluyendo todos los puntos a visitar, vehículo asignado y estado de ejecución (iniciada o pendiente)'
    })
    @ApiResponse({
        status: 200,
        description: 'Ruta asignada',
        schema: {
            example: {
                turno: { id: 123, fecha: '2026-01-16' },
                ruta: {
                    id: 5,
                    nombre: 'Ruta Norte',
                    puntos: [
                        { orden: 1, puesto: { nombre: 'Puesto A', direccion: '...' } },
                        { orden: 2, puesto: { nombre: 'Puesto B', direccion: '...' } }
                    ]
                },
                vehiculo: { placa: 'ABC123', tipo: 'carro' },
                estado: 'no_iniciada',
                ejecucion: null
            }
        }
    })
    @ApiResponse({ status: 404, description: 'Sin turno o ruta asignada' })
    getRutaActual(@Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.obtenerRutaAsignadaHoy(supervisorId);
    }

    // 4. Iniciar Ejecución de Ruta
    @Post('ruta/iniciar')
    @ApiOperation({ summary: 'Iniciar Ejecución de Ruta' })
    iniciarRuta(@Body() dto: IniciarSupervisionDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.iniciarSupervision(dto, supervisorId);
    }

    // 5. Finalizar Ejecución de Ruta
    @Post('ruta/finalizar')
    @ApiOperation({ summary: 'Finalizar Ejecución de Ruta' })
    finalizarRuta(@Body() dto: FinalizarSupervisionDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.finalizarSupervision(dto, supervisorId);
    }

    // 6. Registrar GPS (Tracking)
    @Post('gps')
    @ApiOperation({ summary: 'Registrar GPS (Tracking)' })
    registrarGps(@Body() dto: RegistrarUbicacionSupervisorDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.registrarUbicacion(dto, supervisorId);
    }

    // 7. Ubicación Actual
    @Get('ubicacion-actual')
    @ApiOperation({ summary: 'Obtener mi Ubicación Actual' })
    getUbicacionActual(@Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.getUltimaUbicacion(supervisorId);
    }

    // 8. Ubicaciones Activas (Central)
    @Get('ubicaciones-activas')
    @ApiOperation({ summary: 'Ubicaciones Activas de otros supervisores (Central)' })
    getUbicacionesActivas() {
        return this.autoservicioService.getUbicacionesActivasSupervisores();
    }

    @Get('estado-flota')
    @ApiOperation({ summary: 'Estado en tiempo real de toda la flota de supervisores' })
    getEstadoFlota() {
        return this.autoservicioService.getUbicacionesActivasSupervisores();
    }

    // 9. Iniciar Visita a Puesto
    @Post('visitas/iniciar')
    @ApiOperation({ summary: 'Iniciar Visita a Puesto' })
    iniciarVisita(@Body() dto: IniciarVisitaDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.iniciarVisitaPuesto(dto, supervisorId);
    }

    // 10. Finalizar Visita a Puesto
    @Post('visitas/finalizar')
    @ApiOperation({ summary: 'Finalizar Visita a Puesto' })
    finalizarVisita(@Body() dto: FinalizarVisitaDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.finalizarVisitaPuesto(dto, supervisorId);
    }

    // 11. Checkeos Pendientes
    @Get('checkeos/pendientes')
    @ApiOperation({ summary: 'Consultar Checkeos Pendientes en la ruta' })
    getCheckeosPendientes(@Query('ejecucion_id') ejecucionId: number) {
        return this.autoservicioService.getPuntosPendientes(ejecucionId);
    }

    // 12. Registrar Checkeo
    @Post('checkeos')
    @ApiOperation({ summary: 'Registrar Checkeo Operativo' })
    registrarCheckeo(@Body() dto: RegistrarCheckeoDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.registrarCheckeo(dto, supervisorId);
    }

    // 13. Minutas Pendientes
    @Get('minutas/pendientes')
    @ApiOperation({ summary: 'Consultar Minutas Pendientes' })
    getMinutasPendientes(@Query('ejecucion_id') ejecucionId: number) {
        return this.autoservicioService.getMinutasPendientes(ejecucionId);
    }

    // 14. Registrar Minuta
    @Post('minutas')
    @ApiOperation({ summary: 'Registrar Minuta de Puesto' })
    registrarMinuta(@Body() dto: CrearMinutaRutaDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.crearMinutaRuta(dto, supervisorId);
    }

    // 15. Cargar Evidencia (JSON o Multipart)
    @Post('evidencias')
    @ApiOperation({ summary: 'Cargar Evidencia (URL JSON)' })
    cargarEvidencia(@Body() dto: CargarEvidenciaDto) {
        return this.autoservicioService.cargarEvidencia(dto);
    }

    @Post('evidencias/upload')
    @ApiOperation({ summary: 'Subir archivo de evidencia o anexo (foto, audio, video, PDF/doc)' })
    @ApiConsumes('multipart/form-data')
    @UseInterceptors(FileInterceptor('file'))
    subirArchivoRevista(
        @UploadedFile() file: any,
        @Query('tipo') tipo: string,
        @Body('tipo') bodyTipo: string,
        @Request() req
    ) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.subirArchivoRevista(file, supervisorId, tipo || bodyTipo);
    }

    // 16. Vehículo Asignado
    @Get('vehiculo')
    @ApiOperation({
        summary: 'Ver Vehículo Asignado',
        description: 'Obtiene el vehículo asignado al turno del supervisor. Busca primero en asignación del turno, luego en asignación permanente.'
    })
    @ApiResponse({
        status: 200,
        description: 'Vehículo encontrado',
        schema: {
            example: {
                vehiculo: { id: 1, placa: 'ABC123', tipo: 'carro', marca: 'Toyota', modelo: 'Hilux' },
                asignacion_tipo: 'turno',
                tiene_asignacion: true
            }
        }
    })
    @ApiResponse({ status: 200, description: 'Sin vehículo asignado', schema: { example: { mensaje: 'No tienes vehículo asignado', vehiculo: null, tiene_asignacion: false } } })
    getVehiculoAsignado(@Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.getVehiculoAsignadoHoy(supervisorId);
    }

    // 17. Documentos del Vehículo (NUEVO)
    @Get('vehiculo/documentos')
    @ApiOperation({
        summary: 'Ver Documentos del Vehículo',
        description: 'Obtiene los documentos del vehículo asignado: SOAT, tecnomecánica y tarjeta de propiedad con estado de vigencia y URLs para visualización'
    })
    @ApiResponse({
        status: 200,
        description: 'Documentos del vehículo',
        schema: {
            example: {
                vehiculo: { placa: 'ABC123', tipo: 'carro', marca: 'Toyota', modelo: 'Hilux' },
                asignacion_tipo: 'turno',
                documentos: {
                    soat: {
                        url: 'https://bucket.com/soat.pdf',
                        vencimiento: '2026-12-31',
                        vigente: true,
                        dias_para_vencer: 349
                    },
                    tecnomecanica: {
                        url: 'https://bucket.com/tecno.pdf',
                        vencimiento: '2026-06-30',
                        vigente: true,
                        dias_para_vencer: 165
                    },
                    tarjeta_propiedad: {
                        url: 'https://bucket.com/tarjeta.pdf',
                        numero: 'TP123456789'
                    }
                }
            }
        }
    })
    @ApiResponse({ status: 404, description: 'No tiene vehículo asignado' })
    getVehiculoDocumentos(@Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.getVehiculoDocumentos(supervisorId);
    }

    // --- NUEVOS ENDPOINTS AVANZADOS ---

    @Post('heartbeat')
    @ApiOperation({ summary: 'Mantiene viva la sesión y reporta estado del dispositivo' })
    heartbeat(@Body() dto: HeartbeatDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.registrarHeartbeat(dto, supervisorId);
    }

    @Post('sync')
    @ApiOperation({ summary: 'Sincronización masiva de datos offline' })
    sync(@Body() dto: SyncDataDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.sincronizarOffline(dto, supervisorId);
    }

    @Post('ruta/pausar')
    @ApiOperation({ summary: 'Pausar temporalmente la ruta' })
    pausarRuta(@Body() dto: PausarReanudarRutaDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.pausarRuta(dto, supervisorId);
    }

    @Post('ruta/reanudar')
    @ApiOperation({ summary: 'Reanudar ruta pausada' })
    reanudarRuta(@Body() dto: PausarReanudarRutaDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.reanudarRuta(dto, supervisorId);
    }

    @Post('novedades')
    @ApiOperation({ summary: 'Reportar novedad crítica inmediata' })
    reportarNovedad(@Body() dto: ReportarNovedadDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.reportarNovedadInmediata(dto, supervisorId);
    }

    @Put('novedades/resolver')
    @ApiOperation({ summary: 'Resolver novedad desde Central (Admin/Operador)' })
    resolverNovedad(@Body() dto: ResolverNovedadDto, @Request() req) {
        const userId = req.user.id;
        return this.autoservicioService.resolverNovedad(dto, userId);
    }

    @Get('geocerca/validar')
    @ApiOperation({ summary: 'Validar geocerca antes de visita' })
    validarGeocerca(
        @Query('puesto_id') puestoId: number,
        @Query('lat') lat: number,
        @Query('lng') lng: number
    ) {
        return this.autoservicioService.validarGeocercaPreVisita(puestoId, lat, lng);
    }

    @Get('ruta/detalle')
    @ApiOperation({ summary: 'Detalle completo de ruta para mapa' })
    getRutaDetalleMapa(@Query('ejecucion_id') ejecucionId: number) {
        return this.autoservicioService.getDetalleRutaMapa(ejecucionId);
    }

    @Post('ack')
    @ApiOperation({ summary: 'Confirmación de recepción de datos (ACK)' })
    confirmarRecepcion(@Body() dto: ConfirmacionAckDto) {
        return { status: 'confirmado', data: dto };
    }

    @Get('dispositivo')
    @ApiOperation({ summary: 'Ver información del dispositivo / Registrar dispositivo' })
    getDeviceInfo(@Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.getDispositivoInfo(supervisorId); // Nota: implementar getDispositivoInfo o registrar
    }

    @Post('dispositivo')
    @ApiOperation({ summary: 'Registrar información del dispositivo móvil' })
    registrarDispositivo(@Body() dto: DispositivoInfoDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.registrarDispositivo(dto, supervisorId);
    }

    @Get('mis-horarios')
    @ApiOperation({ summary: 'Consultar horarios y rutas asignadas (Calendario)' })
    getMisHorarios(@Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.getMisHorariosYRutas(supervisorId);
    }

    // --- ASISTENCIA (Reutilizado de Empleado) ---

    @Post('asistencia/entrada')
    @ApiOperation({ summary: 'Marcar Entrada del Supervisor' })
    marcarEntrada(@Body() dto: RegistrarMiAsistenciaEntradaDto, @Request() req) {
        const userId = req.user.id;
        return this.autoservicioService.marcarAsistenciaEntrada(userId, dto);
    }

    @Post('asistencia/salida')
    @ApiOperation({ summary: 'Marcar Salida del Supervisor' })
    marcarSalida(@Body() dto: RegistrarMiAsistenciaSalidaDto, @Request() req) {
        const userId = req.user.id;
        return this.autoservicioService.marcarAsistenciaSalida(userId, dto);
    }

    @Get('minutas-puestos')
    @ApiOperation({ summary: 'Ver revistas/minutas realizadas por el supervisor o en una ejecución' })
    @ApiQuery({ name: 'ejecucion_id', required: false, type: Number })
    getMinutasPuestos(@Query('ejecucion_id') ejecucionId: number, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.getMinutasRutaAsignada(ejecucionId ? +ejecucionId : undefined, supervisorId);
    }

    @Get('puestos/:puesto_id/vigilantes')
    @ApiOperation({ summary: 'Obtener vigilantes asignados o en turno en un puesto' })
    getVigilantesPuesto(@Param('puesto_id') puestoId: string) {
        return this.autoservicioService.getVigilantesEnPuesto(+puestoId);
    }

    @Get('revistas')
    @ApiOperation({ summary: 'Listar revistas de supervisión con filtros (Central)' })
    listarRevistas(
        @Query('fecha_desde') fechaDesde?: string,
        @Query('fecha_hasta') fechaHasta?: string,
        @Query('supervisor_id') supervisorId?: number,
        @Query('puesto_id') puestoId?: number,
        @Query('estado') estado?: string,
        @Query('ejecucion_id') ejecucionId?: number,
        @Query('limit') limit?: number
    ) {
        return this.autoservicioService.listarRevistas({
            fecha_desde: fechaDesde,
            fecha_hasta: fechaHasta,
            supervisor_id: supervisorId ? +supervisorId : undefined,
            puesto_id: puestoId ? +puestoId : undefined,
            estado,
            ejecucion_id: ejecucionId ? +ejecucionId : undefined,
            limit: limit ? +limit : undefined
        });
    }

    @Get('revistas/:id')
    @ApiOperation({ summary: 'Detalle completo (dossier) de una revista de supervisión' })
    getRevistaDetalle(@Param('id') id: string) {
        return this.autoservicioService.getRevistaDetalle(+id);
    }

    @Put('revistas/:id/resolver')
    @ApiOperation({ summary: 'Marcar como resuelta una revista con novedad desde Central' })
    resolverRevista(@Param('id') id: string, @Body() body: { resolucion: string }, @Request() req) {
        return this.autoservicioService.resolverRevista(+id, body.resolucion, req.user.id);
    }

    // Métodos Adicionales Útiles
    @Get('historial')
    @ApiOperation({ summary: 'Historial de Supervisiones' })
    getHistorial(@Query() dto: ConsultarHistorialDto, @Request() req) {
        const supervisorId = req.user.empleadoId;
        return this.autoservicioService.consultarHistorialSupervisor(supervisorId, dto);
    }

    @Get('tipos-chequeo')
    @ApiOperation({ summary: 'Tipos de Chequeo Disponibles' })
    getTiposChequeo() {
        return this.autoservicioService.obtenerTiposChequeo();
    }

    @Get('checkeos/preguntas')
    @ApiOperation({ summary: 'Obtener preguntas específicas del checklist por tipo' })
    @ApiQuery({ name: 'tipo_chequeo_id', required: true, type: Number })
    getChecklistItems(@Query('tipo_chequeo_id') tipoChequeoId: number) {
        return this.autoservicioService.getChecklistItems(tipoChequeoId);
    }
}
