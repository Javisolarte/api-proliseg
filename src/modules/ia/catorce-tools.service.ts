import { Injectable, Logger, Optional } from '@nestjs/common';
import { FunctionDeclaration, SchemaType } from '@google/generative-ai';
import { CatorceBrainService } from './catorce-brain.service';
import { CatorcePlatformBridgeService } from './catorce-platform-bridge.service';

export interface CatorceToolContext {
  user: any;
  userQuery: string;
  canal: string;
  isAffirmative: boolean;
  wasAwaitingConfirmation: boolean;
  activatedNodes: string[];
  toolsUsed: string[];
  executedSql: string;
  sqlRows: any[];
  auditCode?: string;
  actionExecuted?: string;
  resultData?: any[];
  doorControlResult?: any;
  awaitingFollowUp?: boolean;
}

@Injectable()
export class CatorceToolsService {
  private readonly logger = new Logger(CatorceToolsService.name);

  constructor(
    private readonly catorceBrain: CatorceBrainService,
    @Optional() private readonly platformBridge?: CatorcePlatformBridgeService,
  ) {}

  /**
   * Declaraciones de herramientas nativas para Gemini Function Calling.
   */
  public getFunctionDeclarations(): FunctionDeclaration[] {
    return [
      {
        name: 'ejecutar_sql_consulta',
        description:
          'Ejecuta una consulta PostgreSQL de SOLO LECTURA (SELECT o WITH ... SELECT) contra Prolicontrol para obtener datos exactos (IPs, puestos, empleados, cumpleaños, turnos, contratos, minutas, dispositivos_iot, etc.). Si devuelve un error de PostgreSQL, corrige el SQL e inténtalo de nuevo.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            sql: {
              type: SchemaType.STRING,
              description: 'Sentencia SQL SELECT válida para PostgreSQL sin punto y coma ni DML/DDL.',
            },
          },
          required: ['sql'],
        },
      },
      {
        name: 'buscar_segundo_cerebro',
        description:
          'Busca en el Segundo Cerebro (ia_brain + runbooks Obsidian) protocolos técnicos, procedimientos operativos, reglas aprendidas y manuales de contingencia.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            query: {
              type: SchemaType.STRING,
              description: 'Términos o tema a buscar en el Segundo Cerebro.',
            },
          },
          required: ['query'],
        },
      },
      {
        name: 'controlar_puerta',
        description:
          'Opera físicamente una puerta o control de acceso Hikvision/Dahua (abrir, cerrar, siempre-abierta, siempre-cerrada, reiniciar).',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            command: {
              type: SchemaType.STRING,
              description: 'Comando: abrir | cerrar | siempre-abierta | siempre-cerrada | reiniciar',
            },
            targetQuery: {
              type: SchemaType.STRING,
              description: 'Nombre de la puerta, dispositivo, puesto o dirección IP destino.',
            },
            doorId: {
              type: SchemaType.INTEGER,
              description: 'Número de puerta (por defecto 1).',
            },
          },
          required: ['command', 'targetQuery'],
        },
      },
      {
        name: 'crear_minuta_novedad',
        description:
          'Registra una minuta o novedad operativa en Prolicontrol asociada a un edificio o puesto de vigilancia.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            edificio_o_puesto: {
              type: SchemaType.STRING,
              description: 'Nombre del puesto o edificio.',
            },
            detalle_novedad: {
              type: SchemaType.STRING,
              description: 'Descripción clara de la novedad ocurrida.',
            },
            persona_involucrada: {
              type: SchemaType.STRING,
              description: 'Nombre de la persona involucrada si aplica.',
            },
            tipo_novedad: {
              type: SchemaType.STRING,
              description: 'Tipo de novedad (ej. Novedad Radio-Operación, Ingreso).',
            },
            nivel_riesgo: {
              type: SchemaType.STRING,
              description: 'Nivel de riesgo: bajo | medio | alto | critico',
            },
          },
          required: ['edificio_o_puesto', 'detalle_novedad'],
        },
      },
      {
        name: 'operacion_bd_prolicontrol',
        description:
          'Inserta o actualiza registros en cualquier tabla operativa permitida de Prolicontrol (minutas, novedades, empleados, puestos_trabajo, subpuestos_trabajo, clientes, contratos, turnos, asignacion_guardas_puesto, turnos_reemplazos, vacaciones, incidentes, capacitaciones, vehiculos, inventario, articulos_dotacion, dotaciones_empleado, pqrsf, visitantes, residentes, eps, fondos_pension, arl, etc.). NUNCA usar para DELETE ni para crear usuarios/credenciales.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            operationType: {
              type: SchemaType.STRING,
              description: 'INSERT o UPDATE',
            },
            table: {
              type: SchemaType.STRING,
              description: 'Nombre exacto de la tabla de Prolicontrol.',
            },
            payloadJson: {
              type: SchemaType.STRING,
              description: 'Objeto JSON serializado como string con los campos y valores a insertar/actualizar.',
            },
            matchFilterJson: {
              type: SchemaType.STRING,
              description: 'Objeto JSON serializado como string con el filtro WHERE para UPDATE (ej. {"id": 10}).',
            },
            empleado_nombre_o_cedula: { type: SchemaType.STRING },
            puesto_nombre: { type: SchemaType.STRING },
            subpuesto_nombre: { type: SchemaType.STRING },
            cliente_nombre_o_nit: { type: SchemaType.STRING },
            humanSummary: {
              type: SchemaType.STRING,
              description: 'Resumen claro de la operación para auditoría.',
            },
          },
          required: ['operationType', 'table', 'payloadJson'],
        },
      },
      {
        name: 'consultar_camaras_desconectadas',
        description: 'Lista cámaras o dispositivos de control de acceso desconectados o con fallas de enlace.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            filtro: {
              type: SchemaType.STRING,
              description: 'Filtro opcional de puesto o marca.',
            },
          },
        },
      },
      {
        name: 'consultar_documentos_vencidos',
        description: 'Consulta empleados activos con documentos, cursos o afiliaciones (EPS/ARL) vencidos o próximos a vencer.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            filtro: {
              type: SchemaType.STRING,
              description: 'Filtro opcional.',
            },
          },
        },
      },
      {
        name: 'consultar_contrato',
        description: 'Busca y detalla el contrato de un cliente o puesto específico.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            query: {
              type: SchemaType.STRING,
              description: 'Nombre del cliente, NIT o puesto a consultar.',
            },
          },
          required: ['query'],
        },
      },
      {
        name: 'aprender_conocimiento',
        description:
          'Guarda una regla permanente, procedimiento operativo, dato estable o preferencia enseñada por el usuario en el Segundo Cerebro.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            titulo: { type: SchemaType.STRING },
            contenido: { type: SchemaType.STRING },
            tipoAprendizaje: {
              type: SchemaType.STRING,
              description: 'regla_comportamiento | procedimiento_operativo | dato_operativo | preferencia_usuario',
            },
            categoria: { type: SchemaType.STRING },
            reemplazaTema: { type: SchemaType.STRING },
          },
          required: ['titulo', 'contenido'],
        },
      },
      {
        name: 'olvidar_conocimiento',
        description: 'Desactiva una regla o aprendizaje previo del Segundo Cerebro cuando el usuario pide olvidarlo.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            topicQuery: { type: SchemaType.STRING },
          },
          required: ['topicQuery'],
        },
      },
      {
        name: 'listar_conocimiento',
        description: 'Lista las reglas y conocimientos que CATORCE ha aprendido y recuerda.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            filterText: { type: SchemaType.STRING },
          },
        },
      },
      {
        name: 'gestionar_alarmas_y_panico',
        description:
          'Opera Central de Alarmas y Botón de Pánico: cola de monitoreo, paneles, historial, atender/cerrar alarmas, armar/desarmar panel, controlar sirena, ver/atender/cerrar botones de pánico activos y métricas.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            action: {
              type: SchemaType.STRING,
              description:
                'cola_alarmas | paneles | historial_alarmas | atender_alarma | cerrar_alarma | armar_panel | desarmar_panel | controlar_sirena | panico_activos | panico_metricas | panico_historial | atender_panico | cerrar_panico | marcar_panico_falso',
            },
            paramsJson: {
              type: SchemaType.STRING,
              description: 'JSON serializado con parámetros (ej. {"evento_id":"...","panel_id":"...","particion":1,"pin":"1234","accion":"encender","comentarios":"..."}).',
            },
          },
          required: ['action'],
        },
      },
      {
        name: 'gestionar_comercial_y_facturacion',
        description:
          'Gestiona Cotizaciones, Facturación electrónica, Clientes Potenciales y Catálogo de Servicios: listar, crear, aprobar, enviar, convertir cotización a contrato, emitir facturas y ver clientes potenciales.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            action: {
              type: SchemaType.STRING,
              description:
                'listar_cotizaciones | detalle_cotizacion | crear_cotizacion | aprobar_cotizacion | enviar_cotizacion | convertir_cotizacion_contrato | listar_facturas | detalle_factura | emitir_factura | listar_clientes_potenciales | crear_cliente_potencial | listar_servicios',
            },
            paramsJson: { type: SchemaType.STRING, description: 'JSON serializado con parámetros según la acción.' },
          },
          required: ['action'],
        },
      },
      {
        name: 'gestionar_nomina_y_salarios',
        description:
          'Gestiona Nómina y Salarios: listar periodos, resumen mensual, detalle de periodo, calcular nómina de un empleado, generar/recalcular/cerrar nómina, registrar novedad, listar deducciones y gestionar salarios.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            action: {
              type: SchemaType.STRING,
              description:
                'listar_periodos | resumen_nomina | detalle_periodo | calcular_empleado | generar_nomina | recalcular_nomina | cerrar_periodo | registrar_novedad_nomina | listar_deducciones | listar_salarios | crear_salario',
            },
            paramsJson: { type: SchemaType.STRING, description: 'JSON serializado (ej. {"anio":2026,"mes":12,"periodo_id":5,"empleado_nombre_o_cedula":"..."}).' },
          },
          required: ['action'],
        },
      },
      {
        name: 'gestionar_rondas_rutas_y_supervision',
        description:
          'Supervisa Rondas, Rutas de Supervisión, Asistencias en vivo, Ubicaciones GPS, Geocercas y Rotación/Regeneración de Turnos.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            action: {
              type: SchemaType.STRING,
              description:
                'dashboard_rondas | rondas_en_curso | rondas_puesto | rotar_qr_ronda | listar_rutas | ejecuciones_rutas | ultima_ubicacion_empleado | listar_geocercas | evaluar_geocerca | asistencias_hoy | rotar_turnos | regenerar_turnos',
            },
            paramsJson: { type: SchemaType.STRING, description: 'JSON serializado con parámetros (puesto_nombre, empleado_nombre_o_cedula, subpuesto_id, etc.).' },
          },
          required: ['action'],
        },
      },
      {
        name: 'gestionar_radio_y_comunicaciones',
        description:
          'Opera Radio-Operación (reportes y chequeos de puestos), envío de Email y WhatsApp operativo, Notificaciones, Correos Corporativos y Calendario/Festivos.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            action: {
              type: SchemaType.STRING,
              description:
                'estadisticas_radio | listar_reportes_radio | crear_reporte_radio | marcar_chequeo_radio | cerrar_reporte_radio | enviar_email | enviar_whatsapp | disparar_notificacion | listar_eventos_calendario | crear_evento_calendario | festivos | listar_correos_corporativos',
            },
            paramsJson: { type: SchemaType.STRING, description: 'JSON serializado con los datos requeridos.' },
          },
          required: ['action'],
        },
      },
      {
        name: 'gestionar_visitantes_residentes_y_listas',
        description:
          'Gestiona Listas de Acceso (verificar cédula/placa, crear, desactivar), Visitantes, Registro de Ingresos/Salidas, Residentes, Visitas Técnicas/Preliminares, Estudios de Seguridad y Sedes.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            action: {
              type: SchemaType.STRING,
              description:
                'verificar_documento_lista | verificar_placa_lista | listar_listas_acceso | crear_lista_acceso | desactivar_lista_acceso | listar_visitantes | registrar_visitante | visitas_activas_puesto | registrar_visita_ingreso | registrar_visita_salida | listar_residentes | crear_residente | visitas_tecnicas | visitas_preliminares | estudios_seguridad | listar_sedes',
            },
            paramsJson: { type: SchemaType.STRING, description: 'JSON serializado con los filtros o datos.' },
          },
          required: ['action'],
        },
      },
      {
        name: 'gestionar_talento_humano_y_memorandos',
        description:
          'Gestiona Aspirantes (listar, registrar, pendientes, contratar), Memorandos (listar, crear, asignar, enviar, cerrar), Capacitaciones y Contratos Laborales (vencimientos, terminación).',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            action: {
              type: SchemaType.STRING,
              description:
                'listar_aspirantes | aspirantes_pendientes | registrar_aspirante | contratar_aspirante | listar_memorandos | crear_memorando | asignar_memorando | enviar_memorando | cerrar_memorando | listar_capacitaciones | asignar_capacitacion | contratos_personal_vencimientos | terminar_contrato_personal',
            },
            paramsJson: { type: SchemaType.STRING, description: 'JSON serializado con los datos requeridos.' },
          },
          required: ['action'],
        },
      },
      {
        name: 'gestionar_inventario_dotaciones_y_vehiculos',
        description:
          'Gestiona Inventario, Alertas de Stock Bajo, Entregas/Comodatos, Dotaciones, Proveedores y Vehículos (SOAT y tecnomecánica próximos a vencer).',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            action: {
              type: SchemaType.STRING,
              description:
                'alertas_stock | registrar_movimiento_inventario | listar_entregas_inventario | comodatos_cliente | listar_proveedores | listar_vehiculos | alertas_vencimiento_vehiculos',
            },
            paramsJson: { type: SchemaType.STRING, description: 'JSON serializado con los filtros o datos.' },
          },
          required: ['action'],
        },
      },
      {
        name: 'gestionar_pqrsf_y_encuestas',
        description: 'Gestiona PQRSF (listar, crear, asignar, responder, cerrar, reabrir) y Encuestas de satisfacción.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            action: {
              type: SchemaType.STRING,
              description: 'listar_pqrsf | crear_pqrsf | asignar_pqrsf | responder_pqrsf | cerrar_pqrsf | reabrir_pqrsf | listar_encuestas',
            },
            paramsJson: { type: SchemaType.STRING, description: 'JSON serializado con los filtros o datos.' },
          },
          required: ['action'],
        },
      },
      {
        name: 'consultar_bi_reportes_y_sistema',
        description:
          'Consulta KPIs de BI (ausentismo, cumplimiento de turnos, rondas, incidentes), Documentos Generados, Plantillas, Auditoría del sistema, Jobs en cola, Feature Flags y estado de VPS.',
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            action: {
              type: SchemaType.STRING,
              description:
                'kpis_bi | ausentismo | cumplimiento_turnos | rondas_stats | incidentes_stats | listar_documentos_generados | listar_plantillas | auditoria_reciente | jobs_estado | feature_flags | toggle_feature_flag | vps_status',
            },
            paramsJson: { type: SchemaType.STRING, description: 'JSON serializado con filtros opcionales.' },
          },
          required: ['action'],
        },
      },
    ];
  }

  /**
   * Poda dinámica de herramientas según intención/palabras de la consulta para acelerar la decisión de Gemini.
   */
  public getRelevantFunctionDeclarations(qNorm: string = ''): FunctionDeclaration[] {
    const all = this.getFunctionDeclarations();
    const q = (qNorm || '').toLowerCase();
    if (!q) return all;

    const coreNames = new Set([
      'ejecutar_sql_consulta',
      'controlar_puerta',
      'crear_minuta_novedad',
      'operacion_bd_prolicontrol',
      'buscar_segundo_cerebro',
    ]);
    const selected = new Set<string>(coreNames);

    const rules: Array<[RegExp, string[]]> = [
      [/\b(alarma|alarmas|panico|sirena|panel|particion|monitoreo)\b/, ['gestionar_alarmas_y_panico']],
      [/\b(cotizacion|cotizaciones|factura|facturas|facturacion|servicio|servicios|potencial|comercial)\b/, ['gestionar_comercial_y_facturacion']],
      [/\b(contrato|contratos|cliente|clientes|nit)\b/, ['consultar_contrato', 'gestionar_comercial_y_facturacion']],
      [/\b(nomina|salario|salarios|deduccion|deducciones|pago|pagos|hora extra|periodo)\b/, ['gestionar_nomina_y_salarios']],
      [/\b(ronda|rondas|ruta|rutas|supervis|geocerca|asistencia|turno|turnos|relevo|guarda|puesto)\b/, ['gestionar_rondas_rutas_y_supervision']],
      [/\b(radio|whatsapp|email|correo|notificacion|calendario|festivo|mensaje|minuta|minutas|novedad|novedades|bitacora)\b/, ['gestionar_radio_y_comunicaciones']],
      [/\b(visitante|visitantes|residente|residentes|lista|listas|placa|cedula|visita|visitas|sede)\b/, ['gestionar_visitantes_residentes_y_listas']],
      [/\b(aspirante|memorando|capacitacion|empleo|empleado|contrato|renuncia|despido|talento)\b/, ['gestionar_talento_humano_y_memorandos', 'consultar_documentos_vencidos']],
      [/\b(vencid|eps|arl|pension|curso|seguridad social|afiliacion)\b/, ['consultar_documentos_vencidos']],
      [/\b(camara|camaras|desconectad|offline|iot|dispositivo)\b/, ['consultar_camaras_desconectadas']],
      [/\b(inventario|stock|dotacion|comodato|proveedor|vehiculo|vehiculos|soat|tecnomecanica|moto)\b/, ['gestionar_inventario_dotaciones_y_vehiculos']],
      [/\b(pqrs|pqrsf|queja|reclamo|encuesta|satisfaccion)\b/, ['gestionar_pqrsf_y_encuestas']],
      [/\b(kpi|bi|ausentismo|cumplimiento|auditoria|reporte|informe|estadistica|job|flag|vps|servidor|documento)\b/, ['consultar_bi_reportes_y_sistema']],
      [/\b(aprende|aprender|recuerda|regla|olvida|aprendido|memoria|corrige)\b/, ['aprender_conocimiento', 'olvidar_conocimiento', 'listar_conocimiento']],
    ];

    for (const [rx, names] of rules) {
      if (rx.test(q)) {
        for (const n of names) selected.add(n);
      }
    }

    // Si la consulta es amplia o genérica (no coincidió ningún filtro específico), incluir herramientas frecuentes operativas
    if (selected.size === coreNames.size) {
      [
        'consultar_camaras_desconectadas',
        'consultar_documentos_vencidos',
        'consultar_contrato',
        'gestionar_rondas_rutas_y_supervision',
        'consultar_bi_reportes_y_sistema',
      ].forEach((n) => selected.add(n));
    }

    return all.filter((f) => selected.has(f.name));
  }

  /**
   * Ejecuta una llamada de herramienta invocada por Gemini Function Calling y actualiza el contexto de auditoria.
   */
  public async executeTool(
    name: string,
    args: Record<string, any>,
    ctx: CatorceToolContext,
  ): Promise<Record<string, any>> {
    this.logger.debug(`🔧 [CATORCE-TOOL] ${name}(${JSON.stringify(args).slice(0, 180)})`);

    switch (name) {
      case 'ejecutar_sql_consulta': {
        const sql = String(args?.sql || '').trim().replace(/;+$/, '');
        if (!sql || !this.catorceBrain.isReadOnlySelect(sql)) {
          return {
            ok: false,
            error: 'Solo se permiten consultas SELECT o WITH ... SELECT de lectura sin DML ni DDL.',
          };
        }
        const { rows, error } = await this.catorceBrain.runSqlWithError(sql);
        ctx.toolsUsed.push('CATORCE-SQL:runSql');
        if (error) {
          return {
            ok: false,
            error,
            hint: 'Revisa los nombres de tablas o columnas en PostgreSQL y vuelve a llamar ejecutar_sql_consulta corregido.',
          };
        }
        ctx.executedSql = sql;
        ctx.sqlRows = rows || [];
        if (ctx.sqlRows.length > 0) {
          this.catorceBrain.recordSuccessfulResolutionPattern(ctx.userQuery, 'SQL', sql, ctx.user);
        }
        return {
          ok: true,
          rowCount: ctx.sqlRows.length,
          rows: ctx.sqlRows.slice(0, 30),
        };
      }

      case 'buscar_segundo_cerebro': {
        const query = String(args?.query || ctx.userQuery).trim();
        const matches = await this.catorceBrain.searchCorporateBrain(query, true);
        ctx.activatedNodes.push('brain');
        ctx.toolsUsed.push('CATORCE-BRAIN:searchCorporateBrain');
        return {
          ok: true,
          count: matches.length,
          matches: matches.slice(0, 5).map((b: any) => ({
            titulo: b.titulo,
            categoria: b.categoria,
            resumen: b.resumen,
            extracto: String(b.fragmento || '').slice(0, 900),
          })),
        };
      }

      case 'controlar_puerta': {
        const command = (args?.command || 'abrir') as
          | 'abrir'
          | 'cerrar'
          | 'siempre-abierta'
          | 'siempre-cerrada'
          | 'reiniciar';
        const targetQuery = String(args?.targetQuery || ctx.userQuery);
        const doorId = Number(args?.doorId) || undefined;
        const doorRes: any = await this.catorceBrain.toolControlarPuerta(
          { targetQuery, doorId, command },
          ctx.user,
        );
        ctx.activatedNodes.push('accesos');
        ctx.toolsUsed.push(`CATORCE-IOT:controlPuerta(${command})`);
        ctx.doorControlResult = doorRes;
        ctx.auditCode = doorRes?.auditCode || ctx.auditCode;
        ctx.actionExecuted = doorRes?.ambiguous || doorRes?.notFound
          ? 'SELECCIONAR_PUERTA_ACCESO'
          : `CONTROL_PUERTA_${command.toUpperCase().replace(/-/g, '_')}`;
        ctx.awaitingFollowUp = Boolean(doorRes?.ambiguous || doorRes?.notFound);
        if (doorRes?.ok) {
          const dName = doorRes?.device?.nombre || doorRes?.door?.nombre || targetQuery;
          this.catorceBrain.recordSuccessfulResolutionPattern(
            ctx.userQuery,
            'IOT_PUERTA',
            `command=${command} | device=${dName}`,
            ctx.user,
          );
        }
        return { ok: Boolean(doorRes?.ok), doorResult: doorRes };
      }

      case 'crear_minuta_novedad': {
        ctx.activatedNodes.push('minutas', 'puestos');
        ctx.toolsUsed.push('CATORCE-RADIO:executeAutonomousMinutaOrNovedad');
        const res = await this.catorceBrain.executeAutonomousMinutaOrNovedad(
          {
            edificio_o_puesto: String(args?.edificio_o_puesto || 'Sede Principal'),
            persona_involucrada: String(args?.persona_involucrada || ''),
            detalle_novedad: String(args?.detalle_novedad || ctx.userQuery),
            tipo_novedad: String(args?.tipo_novedad || 'Novedad Radio-Operación'),
            nivel_riesgo: String(args?.nivel_riesgo || 'bajo'),
            comando_original: ctx.userQuery,
            canal: ctx.canal,
          },
          ctx.user,
        );
        ctx.auditCode = res.auditCode;
        ctx.actionExecuted = res.actionExecuted;
        ctx.resultData = res.minuta ? [res.minuta] : undefined;
        if (res?.minuta) {
          this.catorceBrain.recordSuccessfulResolutionPattern(
            ctx.userQuery,
            'MINUTA_NOVEDAD',
            `puesto=${args?.edificio_o_puesto || 'Sede Principal'} | tipo=${args?.tipo_novedad || 'Novedad Radio-Operación'}`,
            ctx.user,
          );
        }
        return { ok: true, auditCode: res.auditCode, summary: res.summaryMessage, minuta: res.minuta };
      }

      case 'operacion_bd_prolicontrol': {
        const table = String(args?.table || '').toLowerCase().trim();
        const opType = (String(args?.operationType || 'INSERT').toUpperCase() === 'UPDATE' ? 'UPDATE' : 'INSERT') as
          | 'INSERT'
          | 'UPDATE';

        let payload: Record<string, any> = {};
        let matchFilter: Record<string, any> | undefined;
        try {
          if (args?.payloadJson) payload = JSON.parse(String(args.payloadJson));
        } catch {
          return { ok: false, error: 'payloadJson no es un JSON válido.' };
        }
        try {
          if (args?.matchFilterJson) matchFilter = JSON.parse(String(args.matchFilterJson));
        } catch {}

        const isSchedulingTable = ['turnos', 'asignacion_guardas_puesto', 'turnos_reemplazos'].includes(table);
        if (isSchedulingTable && !ctx.isAffirmative && !ctx.wasAwaitingConfirmation) {
          ctx.actionExecuted = 'PROPUESTA_PENDIENTE_CONFIRMACION';
          ctx.awaitingFollowUp = true;
          ctx.toolsUsed.push('CATORCE-SCHEDULE:proposeShift');
          return {
            ok: false,
            requiresConfirmation: true,
            message:
              'Debes presentar primero la propuesta detallada (puesto, guarda, fecha, horario y tipo de turno) y preguntar exactamente: "¿Me confirma si procedo con el registro oficial en la base de datos de Prolicontrol?" sin insertar aún.',
          };
        }

        ctx.toolsUsed.push(`CATORCE-CRUD:${opType}_${table}`);
        const crudRes = await this.catorceBrain.executeUniversalPlatformOperation(
          {
            operationType: opType,
            table,
            payload,
            matchFilter,
            entityHints: {
              empleado_nombre_o_cedula: args?.empleado_nombre_o_cedula,
              puesto_nombre: args?.puesto_nombre,
              subpuesto_nombre: args?.subpuesto_nombre,
              cliente_nombre_o_nit: args?.cliente_nombre_o_nit,
            },
            humanSummary: args?.humanSummary,
            comandoOriginal: ctx.userQuery,
            canal: ctx.canal,
          },
          ctx.user,
        );
        ctx.auditCode = crudRes.auditCode;
        ctx.actionExecuted = crudRes.actionExecuted;
        if (crudRes.data) ctx.resultData = [crudRes.data];
        return { ok: !crudRes.blockedDelete, result: crudRes };
      }

      case 'consultar_camaras_desconectadas': {
        ctx.activatedNodes.push('accesos');
        ctx.toolsUsed.push('CATORCE-IOT:toolConsultarCamarasDesconectadas');
        const res = await this.catorceBrain.toolConsultarCamarasDesconectadas(ctx.user);
        return { ok: true, result: res };
      }

      case 'consultar_documentos_vencidos': {
        ctx.activatedNodes.push('empleados');
        ctx.toolsUsed.push('CATORCE-OPS:toolConsultarDocumentosVencidos');
        const res = await this.catorceBrain.toolConsultarDocumentosVencidos(ctx.user);
        return { ok: true, result: res };
      }

      case 'consultar_contrato': {
        ctx.activatedNodes.push('clientes');
        ctx.toolsUsed.push('CATORCE-COMERCIAL:toolConsultarContrato');
        const res = await this.catorceBrain.toolConsultarContrato(String(args?.query || ctx.userQuery), ctx.user);
        return { ok: true, result: res };
      }

      case 'aprender_conocimiento': {
        ctx.activatedNodes.push('brain');
        ctx.toolsUsed.push('CATORCE-BRAIN:teachCatorce');
        const res = await this.catorceBrain.teachCatorce(
          {
            titulo: String(args?.titulo || 'Regla Operativa'),
            contenido: String(args?.contenido || ctx.userQuery),
            tipoAprendizaje: (args?.tipoAprendizaje as any) || 'procedimiento_operativo',
            categoria: args?.categoria,
            reemplazaTema: args?.reemplazaTema,
          },
          ctx.user,
        );
        ctx.actionExecuted = 'APRENDIZAJE_CATORCE_GUARDADO';
        return { ok: true, result: res };
      }

      case 'olvidar_conocimiento': {
        ctx.activatedNodes.push('brain');
        ctx.toolsUsed.push('CATORCE-BRAIN:forgetLearnedKnowledge');
        const res = await this.catorceBrain.forgetLearnedKnowledge(String(args?.topicQuery || ctx.userQuery), ctx.user);
        ctx.actionExecuted = 'APRENDIZAJE_CATORCE_OLVIDADO';
        return { ok: true, result: res };
      }

      case 'listar_conocimiento': {
        ctx.activatedNodes.push('brain');
        ctx.toolsUsed.push('CATORCE-BRAIN:listLearnedKnowledge');
        const items = await this.catorceBrain.listLearnedKnowledge(ctx.user, String(args?.filterText || ''));
        return { ok: true, total: items.length, items: items.slice(0, 12) };
      }

      case 'gestionar_alarmas_y_panico':
      case 'gestionar_comercial_y_facturacion':
      case 'gestionar_nomina_y_salarios':
      case 'gestionar_rondas_rutas_y_supervision':
      case 'gestionar_radio_y_comunicaciones':
      case 'gestionar_visitantes_residentes_y_listas':
      case 'gestionar_talento_humano_y_memorandos':
      case 'gestionar_inventario_dotaciones_y_vehiculos':
      case 'gestionar_pqrsf_y_encuestas':
      case 'consultar_bi_reportes_y_sistema': {
        if (!this.platformBridge) {
          return { ok: false, error: 'Puente de plataforma Prolicontrol no inicializado.' };
        }
        const action = String(args?.action || '').trim();
        let params: Record<string, any> = {};
        if (args?.paramsJson) {
          try {
            params = JSON.parse(String(args.paramsJson));
          } catch {
            return { ok: false, error: 'paramsJson debe ser un objeto JSON válido.' };
          }
        }
        const domainNodeMap: Record<string, string> = {
          gestionar_alarmas_y_panico: 'accesos',
          gestionar_comercial_y_facturacion: 'clientes',
          gestionar_nomina_y_salarios: 'empleados',
          gestionar_rondas_rutas_y_supervision: 'puestos',
          gestionar_radio_y_comunicaciones: 'minutas',
          gestionar_visitantes_residentes_y_listas: 'accesos',
          gestionar_talento_humano_y_memorandos: 'empleados',
          gestionar_inventario_dotaciones_y_vehiculos: 'puestos',
          gestionar_pqrsf_y_encuestas: 'clientes',
          consultar_bi_reportes_y_sistema: 'core',
        };
        ctx.activatedNodes.push(domainNodeMap[name] || 'core');
        ctx.toolsUsed.push(`CATORCE-BRIDGE:${name}:${action}`);

        const handlerMap: Record<string, (a: string, p: Record<string, any>, u: any) => Promise<Record<string, any>>> = {
          gestionar_alarmas_y_panico: (a, p, u) => this.platformBridge!.handleAlarmasYPanico(a, p, u),
          gestionar_comercial_y_facturacion: (a, p, u) => this.platformBridge!.handleComercialYFacturacion(a, p, u),
          gestionar_nomina_y_salarios: (a, p, u) => this.platformBridge!.handleNominaYSalarios(a, p, u),
          gestionar_rondas_rutas_y_supervision: (a, p, u) => this.platformBridge!.handleRondasRutasYSupervision(a, p, u),
          gestionar_radio_y_comunicaciones: (a, p, u) => this.platformBridge!.handleRadioYComunicaciones(a, p, u),
          gestionar_visitantes_residentes_y_listas: (a, p, u) => this.platformBridge!.handleVisitantesResidentesYListas(a, p, u),
          gestionar_talento_humano_y_memorandos: (a, p, u) => this.platformBridge!.handleTalentoHumanoYMemorandos(a, p, u),
          gestionar_inventario_dotaciones_y_vehiculos: (a, p, u) => this.platformBridge!.handleInventarioDotacionesYVehiculos(a, p, u),
          gestionar_pqrsf_y_encuestas: (a, p, u) => this.platformBridge!.handlePqrsfYEncuestas(a, p, u),
          consultar_bi_reportes_y_sistema: (a, p, u) => this.platformBridge!.handleBiReportesYSistema(a, p, u),
        };
        const res = await handlerMap[name](action, params, ctx.user);
        if (res?.actionExecuted) ctx.actionExecuted = res.actionExecuted;
        return res;
      }

      default:
        return { ok: false, error: `Herramienta desconocida: ${name}` };
    }
  }
}
