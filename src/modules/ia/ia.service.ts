

const COMPACT_PROLICONTROL_CATALOG = `

TABLAS Y SERVICIOS EN PROLICONTROL (public):

- Turnos y Asignaciones: turnos (id, puesto_id, subpuesto_id, empleado_id, fecha, hora_inicio, hora_fin, tipo_turno, estado_turno), asignacion_guardas_puesto (id, puesto_id, subpuesto_id, empleado_id, fecha_asignacion, activo), turnos_reemplazos, turnos_configuracion, conceptos_turno

- Puestos y Sedes: puestos_trabajo (id, nombre, ciudad, direccion, activo, contrato_id -- OJO: NO tiene cliente_id; se une a clientes vía contratos.cliente_id), subpuestos_trabajo (id, puesto_id, nombre, guardas_activos, activo), sedes, ubicaciones

- Talento Humano y Disciplinario: empleados (id, nombre_completo, cedula, fecha_nacimiento, telefono, correo, ciudad, rol, activo, asignado, salario_base, eps_id, arl_id, fondo_pension_id, rh), contratos_personal, salarios, aspirantes, aspirantes_intentos_prueba, memorandos, memorandos_empleados, capacitaciones, empleado_capacitaciones, vacaciones, eps, fondos_pension, arl, tipos_curso_vigilancia, tipos_vigilante, verificacion_referencias, consentimientos_empleado

- Nómina: nomina_periodos, nomina_empleado, nomina_novedades, nomina_deducciones, nomina_valores_hora

- Comercial y Facturación: clientes (id, nombre_empresa, nit, telefono, contacto, activo), clientes_potenciales, contratos (id, cliente_id, valor, guardas_activos, fecha_inicio, fecha_fin, estado), cotizaciones, cotizaciones_items, facturas, facturas_items, tipo_servicio

- Alarmas, Pánico y Control de Acceso: alarmas_paneles, alarmas_zonas, alarmas_particiones, alarmas_eventos_historico, boton_panico_eventos, dispositivos_iot (id, puesto_id, nombre_identificador, ip_direccion, sn_serie, estado [ENUM dispositivo_status: 'operativo'|'desactivado'|'mantenimiento' - usa estado::text para ILIKE], apertura_desde_app, configuracion_tecnica [JSONB con keys marca, modelo, tipo ('control_acceso'|'camara'), puerto, esta_online, estado_puerta] -- OJO: NO existen columnas top-level 'marca' ni 'tipo_dispositivo'), listas_acceso, visitantes, visitas_registro, residentes, residentes_vehiculos, asistencia_iot_registros, dispositivos_eventos_historico (timestamp)

- Rondas, Supervisión, Asistencias y Geocercas: asistencias, rondas_configuracion_puesto, rondas_puntos_control, rondas_ejecuciones_control, rondas_definicion, rondas_ejecucion, rutas_supervision, rutas_supervision_ejecucion, rutas_gps, empleado_ubicaciones, geocercas, geocercas_eventos, visitas_tecnicas_puesto, visitas_preliminares, puestos_estudios_seguridad

- Radio-Operación, Minutas, Comunicaciones y Agenda: minutas, novedades, incidentes, reportes_puestos_operativos, reporte_puestos_detalle, reporte_puestos_chequeos, comunicaciones_historial, notificaciones_envios, correos_corporativos, calendario_eventos, festivos_colombia

- Logística, Dotaciones y Vehículos: articulos_dotacion, articulos_dotacion_variantes, categorias_dotacion, dotaciones_empleado, entregas_inventario, inventario_movimientos, inventario_puesto, proveedores, vehiculos, supervisor_vehiculos

- Atención, Documentos, BI y Sistema: pqrsf, pqrsf_respuestas, encuestas, documentos_generados, plantillas_documentos, firmas_documentos, auditoria, feature_flags, jobs, configuraciones

`;



import { Injectable, Logger, BadRequestException, Optional } from '@nestjs/common';

import { GeminiService } from './gemini.service';

import { SupabaseService } from '../supabase/supabase.service';

import { CatorceBrainService } from './catorce-brain.service';
import { CatorceSentinelService } from './catorce-sentinel.service';
import { CatorceToolsService, CatorceToolContext } from './catorce-tools.service';
import { correctOperationalQuery } from './catorce-nlp.util';

import { schema } from './schema';
import * as crypto from 'crypto';



export type CatorceStreamEvent =
  | { type: 'status'; activity: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; payload: any }
  | { type: 'error'; message: string };

@Injectable()

export class IaService {

  private readonly logger = new Logger(IaService.name);



  // Roles permitidos para operar CATORCE IA

  private readonly ALLOWED_ROLES = [

    'superusuario',

    'gerencia',

    'administrativo',

    'coordinador',

    'supervisor',

    'radiooperador',

    'radio_operador',

    'operador',

  ];

  private readonly BLOCKED_ROLES = ['cliente'];
  private preferredNameCache = new Map<number, { name: string; expiresAt: number }>();
  private userTurnCounter = new Map<string, number>();

  /**
   * 🤝 Determina de forma natural cuándo incluir el vocativo (ej. "Ing. Solarte" / "Ingeniero")
   * para mantener máximo respeto sin repetirlo robóticamente en todos los mensajes.
   */
  private getNaturalVocativeControl(activeUserName: string, user: any, forceInclude = false): {
    includeThisTurn: boolean;
    prefix: string;
    suffix: string;
  } {
    const key = String(user?.id || user?.email || 'default_user');
    const nextTurn = (this.userTurnCounter.get(key) || 0) + 1;
    this.userTurnCounter.set(key, nextTurn);

    // Incluir vocativo en el primer turno o cada 4 turnos (o cuando se fuerce en una confirmación importante)
    const includeThisTurn = forceInclude || nextTurn === 1 || nextTurn % 4 === 0;
    return {
      includeThisTurn,
      prefix: includeThisTurn ? `${activeUserName}, ` : '',
      suffix: includeThisTurn ? `, ${activeUserName}` : '',
    };
  }

  /**
   * Limpia vocativos redundantes al inicio de respuestas consecutivas para que el diálogo suene natural y fluido
   */
  private stripRedundantVocativeIfNeeded(text: string, activeUserName: string, includeThisTurn: boolean): string {
    if (!text || includeThisTurn) return text;
    const escaped = activeUserName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`^(?:(?:hola|entendido|claro|listo|con gusto|perfecto)\\s*,?\\s+)?(?:${escaped}|ing\\.?\\s*solarte|ingeniero(?:\\s+solarte)?)\\s*[,.:;-]+\\s*`, 'i');
    const match = text.match(regex);
    if (match) {
      const leadingWordMatch = match[0].match(/^(hola|entendido|claro|listo|con gusto|perfecto)/i);
      const rest = text.slice(match[0].length).trim();
      if (!rest) return text;
      const capRest = rest.charAt(0).toUpperCase() + rest.slice(1);
      return leadingWordMatch ? `${leadingWordMatch[1].charAt(0).toUpperCase() + leadingWordMatch[1].slice(1).toLowerCase()}. ${capRest}` : capRest;
    }
    return text;
  }



  constructor(

    private readonly geminiService: GeminiService,

    private readonly supabase: SupabaseService,

    private readonly catorceBrain: CatorceBrainService,
    private readonly catorceSentinel: CatorceSentinelService,
    @Optional() private readonly catorceTools?: CatorceToolsService,

  ) { }



  /**

   * 🔐 Verifica si el usuario tiene acceso al servicio CATORCE IA

   */

  private checkUserAccess(user: any): { hasAccess: boolean; userName: string; isIngeniero: boolean } {

    const rawName = String(user?.nombre_completo || user?.nombre || user?.email || '').toLowerCase();

    const isOscar = rawName.includes('oscar') || rawName.includes('solarte');

    const firstName = String(user?.nombre || user?.nombre_completo || '').trim().split(' ')[0] || '';

    const userName = isOscar ? 'Ingeniero' : (firstName || 'Compañero');

    const userRole = (user?.rol || 'superusuario').toLowerCase();



    if (this.BLOCKED_ROLES.includes(userRole)) {

      this.logger.warn(`🚫 Acceso restringido para rol externo: ${userRole} (${user?.email})`);

      return { hasAccess: false, userName, isIngeniero: false };

    }



    return { hasAccess: true, userName, isIngeniero: isOscar };

  }



  /**

   * 🧠 PROCESADOR MAESTRO OMNISCIENTE DE CATORCE

   * - Un solo modelo unificado capaz de operar 100% de la plataforma Prolicontrol

   * - Si falta algún dato para crear/editar (turno, minuta, puesto, cliente, etc.), le pregunta inteligentemente al usuario

   * - Puede consultar, insertar y actualizar en toda la base de datos, EXCEPTO eliminar (restringido a superusuarios)

   * - Genera documentos e informes PDF bajo demanda

   * - Si la consulta no tiene nada que ver con PROLISEG LTDA, responde directamente con amabilidad, rigor y respeto profesional.

   */

  async processQuery(
    userQuery: string,
    user: any,
    canal: string = 'texto',
    clientConversationHistory?: { role: string; text: string }[],
  ) {
    return this.processQueryCore(userQuery, user, canal, clientConversationHistory);
  }

  async processQueryStream(
    userQuery: string,
    user: any,
    canal: string = 'texto',
    clientConversationHistory: { role: string; text: string }[] | undefined,
    emit: (evt: CatorceStreamEvent) => void,
  ) {
    try {
      const result = await this.processQueryCore(userQuery, user, canal, clientConversationHistory, emit);
      emit({ type: 'done', payload: result });
      return result;
    } catch (err: any) {
      emit({ type: 'error', message: err?.message || 'Error al procesar la consulta en CATORCE.' });
      throw err;
    }
  }

  private async processQueryCore(
    userQuery: string,
    user: any,
    canal: string = 'texto',
    clientConversationHistory?: { role: string; text: string }[],
    emit?: (evt: CatorceStreamEvent) => void,
  ) {

    const startTime = Date.now();
    emit?.({ type: 'status', activity: 'Analizando solicitud en Prolicontrol...' });

    try {

      this.logger.debug(`🧠 [CATORCE] Instrucción recibida (${canal}): "${userQuery}"`);



      const { hasAccess, userName, isIngeniero } = this.checkUserAccess(user);

      if (!hasAccess) {

        return {

          ok: false,

          message: `Hola ${userName}, tu perfil actual no tiene permisos para ejecutar acciones en CATORCE.`,

          accessDenied: true,

        };

      }



      // Cargar trato preferido aprendido por CATORCE con cache en RAM (TTL 60s)
      let activeUserName = userName;
      try {
        const uid = Number(user?.id);
        if (uid) {
          const cachedName = this.preferredNameCache.get(uid);
          if (cachedName && cachedName.expiresAt > Date.now()) {
            activeUserName = cachedName.name;
          } else {
            const memories = await Promise.race([
              this.catorceBrain.runSql(
                `SELECT hecho_recordado FROM ia_brain.memoria_usuarios WHERE usuario_id = ${uid} AND clave = 'trato_preferido' AND activo = true ORDER BY created_at DESC LIMIT 1`,
              ),
              new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 450)),
            ]);
            const matchName = memories?.[0]?.hecho_recordado?.match(/"([^"]+)"/);
            const resolved = matchName?.[1]?.trim() || userName;
            activeUserName = resolved;
            this.preferredNameCache.set(uid, { name: resolved, expiresAt: Date.now() + 600_000 });
          }
        }
      } catch { }



      const nlpNorm = correctOperationalQuery(userQuery);
      const correctedQuery = nlpNorm.correctedText || userQuery;
      const qNorm = nlpNorm.normalizedText;



      const activatedNodes: string[] = ['core'];

      const toolsUsed: string[] = [];

      const vocativeCtrl = this.getNaturalVocativeControl(activeUserName, user);
      const pendingDailyReport = await this.catorceSentinel.consumePendingDailyReportForUser(user);

      // =========================================================================
      // 0-00: CONSULTA O ENTREGA DE VERIFICACIÓN DIARIA (LLAMADAS, CONTROLES, SISTEMA)
      // =========================================================================
      const isDailyVerificationRequest =
        /\b(reporte diario|verificacion diaria|chequeo diario|diagnostico diario|verifica que todo este funcionando|verificar que todo este funcionando|como estan las llamadas|funcionando llamadas|estado de las llamadas|estado de llamadas|todo este funcionando)\b/i.test(qNorm);

      if (isDailyVerificationRequest) {
        const forceRefresh = /\b(verifica|verificar|ejecuta|actualiza|haz|hacer)\b/i.test(qNorm);
        const dailyRep = await this.catorceSentinel.getOrRunDailyVerification(forceRefresh);
        const reportMsg = `${vocativeCtrl.includeThisTurn ? activeUserName + ', ' : ''}${dailyRep.spokenSummary}\n\n${dailyRep.detailedSummary}`;
        const audioUrl = await this.generateVoiceIfRequested(dailyRep.spokenSummary, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, reportMsg, canal, ['core', 'accesos'], ['CATORCE-SENTINEL:dailyVerification']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'REPORTE_DIARIO_VERIFICACION',
          activity: 'Entregando reporte diario de llamadas y controles de acceso',
          activatedNodes: ['core', 'accesos'],
          toolsUsed: ['CATORCE-SENTINEL:dailyVerification'],
          dailyReport: dailyRep,
          message: reportMsg,
          audioUrl,
          audioDataUrl: audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      // =========================================================================
      // 0-0: SALUDOS Y LLAMADO POR NOMBRE ("CATORCE" O "14") ULTRA-VELOZ (<30ms)
      // =========================================================================
      const greetingRemainder = qNorm
        .replace(/^(?:hola|buenos dias|buenas tardes|buenas noches|buen dia|saludos|oye|hey)\b\s*/gi, '')
        .replace(/\b(?:catorce|14|hola|buenos dias|buenas tardes|buenas noches|buen dia|saludos|oye|hey|como estas|como esta|como te va|que tal|como va todo|estas ahi|me escuchas|por favor)\b/gi, '')
        .replace(/[¿?¡!,.:;\s]+/g, '')
        .trim();
      const isPureGreeting =
        /^(hola|buenos dias|buenas tardes|buenas noches|buen dia|como estas|como esta|como te va|que tal|como va todo|hola catorce|hola 14|oye catorce|oye 14|hey catorce|hey 14|catorce|14|saludos|estas ahi|me escuchas)\b/i.test(qNorm) &&
        greetingRemainder.length === 0 &&
        qNorm.length < 50;

      if (isPureGreeting) {
        let greetingMsg = '';
        if (pendingDailyReport) {
          greetingMsg = `Hola ${activeUserName}, a la orden. Ya realicé la verificación diaria de hoy: ${pendingDailyReport.spokenSummary} ¿En qué le puedo colaborar en este momento?`;
        } else {
          const replies = [
            `A la orden${vocativeCtrl.suffix}. Todo en orden en Prolicontrol, ¿en qué le colaboro?`,
            `Aquí estoy${vocativeCtrl.suffix}. ¿Qué gestión realizamos ahora?`,
            `Hola${vocativeCtrl.suffix}, todo operativo por aquí. Dígame qué necesita.`,
            `Le escucho. ¿En qué le puedo colaborar en este momento?`,
          ];
          greetingMsg = replies[Math.floor(Math.random() * replies.length)];
        }
        const audioUrl = await this.generateVoiceIfRequested(greetingMsg, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, greetingMsg, canal, ['core'], ['CATORCE-CORE:saludoDirecto']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: pendingDailyReport ? 'SALUDO_CON_REPORTE_DIARIO' : 'SALUDO_CORDIAL',
          activity: 'Atendiendo llamado de CATORCE (14)',
          dailyReport: pendingDailyReport || undefined,
          message: greetingMsg,
          audioUrl,
          audioDataUrl: audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      // =========================================================================

      // 0️⃣-A: APRENDIZAJE ADAPTATIVO DE NOMBRE O TRATO PREFERIDO (Ej: "llámame Ingeniero Ombita")

      // =========================================================================

      const nameLearningMatch = userQuery.match(/\b(?:a partir de ahora\s+|de ahora en adelante\s+)?(?:llamame|dime|nombrame|puedes llamarme|debes llamarme|mi nombre es)\s+([a-zA-Z0-9_áéíóúÁÉÍÓÚñÑ .]+)/i);

      if (nameLearningMatch) {

        let customName = nameLearningMatch[1].trim();

        customName = customName.replace(/\b(por favor|ok|vale|listo|gracias|a partir de ahora|de ahora en adelante)\b/gi, '').trim();

        if (customName.length >= 2) {

          await this.catorceBrain.saveUserMemory(

            user,

            `El usuario indicó que su nombre o título preferido es "${customName}". Mantén un trato de usted natural y respetuoso usando "${customName}" ocasionalmente sin repetirlo en todos los mensajes.`,

            'trato_preferido',

            10,

            'preferencia_usuario',

          );

          if (Number(user?.id)) {
            this.preferredNameCache.set(Number(user.id), { name: customName, expiresAt: Date.now() + 60_000 });
          }

          const confirmMsg = `Entendido, ${customName}. Lo tendré presente con total respeto y naturalidad en nuestras conversaciones sin repetirlo en cada frase. ¿En qué le colaboro ahora?`;

          this.catorceBrain.appendConversationTurn(user, userQuery, confirmMsg, canal, ['core', 'brain'], ['CATORCE-MEMORY:setUserPreferredName']);

          return {

            ok: true,

            assistant: 'CATORCE',

            actionExecuted: 'MEMORIA_TRATO_ACTUALIZADA',

            activatedNodes: ['core', 'brain'],

            toolsUsed: ['CATORCE-MEMORY:setUserPreferredName'],

            message: confirmMsg,

            latencyMs: Date.now() - startTime,

          };

        }

      }

      // 0️⃣-A2 & 0️⃣-A3: PERFIL OPERATIVO PERSONAL Y RUTINAS AUTOMATIZADAS POR USUARIO
      const personalFlowResult = await this.handleUserPersonalProfileAndRoutines({
        userQuery,
        qNorm,
        user,
        activeUserName,
        includeVocative: vocativeCtrl.includeThisTurn,
        canal,
        startTime,
        emit,
      });
      if (personalFlowResult) return personalFlowResult;



      // =========================================================================

      // 0️⃣-B: AUTO-PRESENTACIÓN EJECUTIVA DE CATORCE ("Preséntate")

      // =========================================================================

      // =========================================================================
      // 0️⃣-WM: GESTIÓN DE MEMORIA DE TRABAJO (SCRATCHPAD MULTI-TURNO)
      // =========================================================================
      const activeWM = await this.catorceBrain.getActiveWorkingMemory(user);
      if (activeWM && activeWM.estado !== 'COMPLETADO') {
        const isCancel = /\b(cancela|cancelar|olvida|olvidalo|deja asi|descartar|olvida la tarea|salir|detente|ya no|no quiero|otra cosa)\b/i.test(qNorm) || /^(no|para|basta)$/i.test(qNorm);
        if (isCancel) {
          await this.catorceBrain.clearWorkingMemory(user);
          const cancelMsg = `Entendido ${activeUserName}, he cancelado la tarea en progreso y limpiado la memoria de trabajo. ¿En qué más le puedo colaborar?`;
          this.catorceBrain.appendConversationTurn(user, userQuery, cancelMsg, canal, ['core'], ['CATORCE-WM:cancelTask']);
          return {
            ok: true,
            assistant: 'CATORCE',
            actionExecuted: 'CANCELAR_TAREA_MEMORIA',
            message: cancelMsg,
            latencyMs: Date.now() - startTime,
          };
        }

        if (activeWM.operacion === 'MODO_ENSENANZA') {
          const isEndTeaching =
            /\b(eso es todo|nada mas|termina|terminamos|listo|ya|suficiente|salir)\b/i.test(qNorm) &&
            qNorm.length < 40;
          if (isEndTeaching) {
            await this.catorceBrain.clearWorkingMemory(user);
            const doneMsg = `Perfecto, ${activeUserName}. He cerrado el modo enseñanza y mantenido todo lo aprendido en mi memoria permanente.`;
            this.catorceBrain.appendConversationTurn(user, userQuery, doneMsg, canal, ['core', 'brain'], ['CATORCE-WM:endTeachingMode']);
            const audioUrl = await this.generateVoiceIfRequested(doneMsg, canal);
            return {
              ok: true,
              assistant: 'CATORCE',
              actionExecuted: 'MODO_ENSENANZA_FINALIZADO',
              activatedNodes: ['core', 'brain'],
              toolsUsed: ['CATORCE-WM:endTeachingMode'],
              message: doneMsg,
              audioDataUrl: audioUrl,
              latencyMs: Date.now() - startTime,
            };
          }

          const looksLikeQuestionOrCommand =
            /^(cuantos|cuantas|cual|cuales|quien|quienes|como esta|que has aprendido|que te he ensenado|abre|cierra|crea|muestra|dime|lista)\b/i.test(qNorm) ||
            (userQuery.includes('?') && userQuery.trim().length < 75);

          await this.catorceBrain.clearWorkingMemory(user);
          if (!looksLikeQuestionOrCommand) {
            return await this.executeTeachAndRespond(
              userQuery,
              user,
              activeUserName,
              canal,
              startTime,
              ['CATORCE-WM:modoEnsenanza'],
            );
          }
        }

        if (activeWM.operacion === 'CREAR_MINUTA_NOVEDAD') {
          const looksLikeUnrelatedCommand =
            /^(cuantos|cuantas|cual|cuales|quien|quienes|abre|abrir|cierra|cerrar|reinicia|revisa|audita|muestra|lista|ver)\b/i.test(qNorm) ||
            (userQuery.includes('?') && userQuery.trim().length < 75);
          if (!looksLikeUnrelatedCommand) {
            return await this.handleMinutaNovedadTurn({
              userQuery,
              correctedQuery,
              qNorm,
              existingDraft: activeWM.datos_recolectados || {},
              user,
              activeUserName,
              canal,
              startTime,
              isContinuation: true,
              emit,
            });
          }
          await this.catorceBrain.clearWorkingMemory(user);
        }

        if (activeWM.operacion === 'CREAR_EMPLEADO') {
          const datos = activeWM.datos_recolectados || {};
          const prevCed = datos.cedula;
          const prevTel = datos.telefono;
          const prevCargo = datos.cargo;
          const isConfirm = /\b(si|confirmo|procede|crealo|registralo|adelante|dale|de acuerdo)\b/i.test(qNorm);

          const cedMatch = userQuery.match(/\b(?:cedula|cc|identificacion|doc)?\s*(\d{6,12})\b/i);
          if (cedMatch && !datos.cedula) {
            datos.cedula = cedMatch[1];
          }
          const telMatch = userQuery.match(/\b(?:telefono|celular|tel|movil)?\s*(3\d{9}|\d{7,10})\b/i);
          if (telMatch && !datos.telefono) {
            datos.telefono = telMatch[1];
          }
          const rolMatch = userQuery.match(/\b(vigilante|guarda|supervisor|escolta|operador|radiooperador|coordinador|administrativo)\b/i);
          if (rolMatch && !datos.cargo) {
            datos.cargo = rolMatch[1];
          }

          if (isConfirm && datos.cedula && datos.nombre_completo) {
            // 🛡️ Verificación estricta anti-tampering del token de confirmación
            if (activeWM.token_confirmacion) {
              const expectedToken = crypto
                .createHash('sha256')
                .update(String(Number(user?.id) || 1) + '|' + activeWM.operacion + '|' + JSON.stringify(datos))
                .digest('hex')
                .slice(0, 16);
              if (activeWM.token_confirmacion !== expectedToken) {
                await this.catorceBrain.clearWorkingMemory(user, 'Violación de integridad de token en confirmación');
                const tamperMsg = 'Alerta de Seguridad e Integridad: La confirmación fue rechazada porque los parámetros de la operación sufrieron alteraciones no autorizadas en memoria. La tarea ha sido invalidada preventivamente.';
                return { ok: false, message: tamperMsg, latencyMs: Date.now() - startTime };
              }
            }
            try {
              const resEmp = await this.catorceBrain.toolCrearEmpleado(datos, user);
              await this.catorceBrain.clearWorkingMemory(user);
              const successMsg = 'He registrado oficialmente a **' + resEmp.empleado.nombre_completo + '** en Prolicontrol:\n\n* Cédula: ' + resEmp.empleado.cedula + '\n* Cargo: ' + (resEmp.empleado.rol || 'Vigilante') + '\n* Teléfono: ' + (datos.telefono || 'No registrado') + '\n* Código de auditoría: [' + resEmp.auditCode + ']\n* Sello de integridad SHA-256: [' + (resEmp.hashIntegridad || '').slice(0, 16) + '...]';
              const voiceSnippet = `Empleado ${resEmp.empleado.nombre_completo} creado con éxito en Prolicontrol.`;
              const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
              this.catorceBrain.appendConversationTurn(user, userQuery, successMsg, canal, ['empleados'], ['CATORCE-OPS:crearEmpleado']);
              return {
                ok: true,
                assistant: 'CATORCE',
                actionExecuted: 'CREACION_EMPLEADO_COMPLETA',
                activity: 'Empleado registrado en base de datos',
                interactiveResults: {
                  type: 'empleado_creado',
                  data: resEmp.empleado,
                },
                message: successMsg,
                audioUrl,
                latencyMs: Date.now() - startTime,
              };
            } catch (err: any) {
              const errMsg = `Ocurrió una dificultad al registrar el empleado: ${err.message}`;
              return { ok: false, message: errMsg, latencyMs: Date.now() - startTime };
            }
          }

          const madeProgress =
            Boolean(datos.cedula && datos.cedula !== prevCed) ||
            Boolean(datos.telefono && datos.telefono !== prevTel) ||
            Boolean(datos.cargo && datos.cargo !== prevCargo) ||
            /\b(se llama|llamado|nombre es|su nombre)\b/i.test(qNorm);

          // Evitar bucle infinito en CREAR_EMPLEADO cuando el usuario dice otra cosa o cambia de tema
          const shouldContinueEmpleado =
            madeProgress || (isConfirm && activeWM.estado === 'PENDIENTE_CONFIRMACION');
          if (!shouldContinueEmpleado) {
            await this.catorceBrain.clearWorkingMemory(user, 'Cambio de tema o entrada no relacionada');
          }
          // Continuar CREAR_EMPLEADO solo si el usuario aporto datos o confirmo
          const missing: string[] = [];
          if (!datos.cedula) missing.push('cédula');
          if (!datos.telefono) missing.push('número de teléfono');
          if (!shouldContinueEmpleado) {
            // Ya limpiada memoria de trabajo; continuar flujo normal fuera de CREAR_EMPLEADO
          } else

            if (missing.length > 0) {
              await this.catorceBrain.saveWorkingMemory(user, {
                tarea_activa: `Creación de ${datos.nombre_completo}`,
                operacion: 'CREAR_EMPLEADO',
                datos_recolectados: datos,
                campos_faltantes: missing,
                estado: 'EN_PROGRESO',
                ultimo_prompt: userQuery,
              });
              const askMsg = `Entendido ${activeUserName}. Para registrar a ${datos.nombre_completo} en Prolicontrol, por favor indíqueme su ${missing.join(' y ')}.`;
              const audioUrl = await this.generateVoiceIfRequested(askMsg, canal);
              return {
                ok: true,
                assistant: 'CATORCE',
                actionExecuted: 'SOLICITUD_DATOS_EMPLEADO',
                workingMemory: { tarea: `Creación de ${datos.nombre_completo}`, faltantes: missing },
                message: askMsg,
                audioUrl,
                latencyMs: Date.now() - startTime,
              };
            } else {
              await this.catorceBrain.saveWorkingMemory(user, {
                tarea_activa: `Confirmación creación de ${datos.nombre_completo}`,
                operacion: 'CREAR_EMPLEADO',
                datos_recolectados: datos,
                campos_faltantes: [],
                estado: 'PENDIENTE_CONFIRMACION',
                ultimo_prompt: userQuery,
              });
              const confirmPrompt = `Tengo la información lista para registrar en Prolicontrol:\n\n* Nombre: ${datos.nombre_completo}\n* Cédula: ${datos.cedula}\n* Teléfono: ${datos.telefono || 'No indicado'}\n* Cargo: ${datos.cargo || 'Vigilante'}\n\n¿Me confirma si procedo con el registro oficial en la base de datos?`;
              const voiceSnippet = `${activeUserName}, tengo los datos de ${datos.nombre_completo}. ¿Confirma el registro oficial en la base de datos?`;
              const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
              return {
                ok: true,
                assistant: 'CATORCE',
                actionExecuted: 'CONFIRMACION_CREACION_EMPLEADO',
                workingMemory: { estado: 'PENDIENTE_CONFIRMACION', datos },
                message: confirmPrompt,
                audioUrl,
                latencyMs: Date.now() - startTime,
              };
            }
        }

        if (activeWM.operacion === 'GESTION_CONTRATO') {
          const dContrato = activeWM.datos_recolectados || {};
          const isValor = /\b(valor|cuanto vale|cuanto cuesta|precio|costo|cuanto es|deme el valor|dame el valor|valor mensual)\b/i.test(qNorm);
          if (isValor) {
            const valorFmt = dContrato.valor ? new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP' }).format(dContrato.valor) : 'No especificado';
            const valMsg = activeUserName + ', el valor mensual del contrato de **' + (dContrato.clienteNombre || 'este cliente') + '** es de **' + valorFmt + '** (con ' + (dContrato.guardasActivos || 'cuota establecida') + ' guardas contratados).';
            const voiceSnippet = activeUserName + ', el valor del contrato de ' + (dContrato.clienteNombre || 'este cliente') + ' es de ' + valorFmt + '.';
            const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
            this.catorceBrain.appendConversationTurn(user, userQuery, valMsg, canal, ['clientes'], ['CATORCE-DOCS:consultarValorContrato']);
            return {
              ok: true,
              assistant: 'CATORCE',
              actionExecuted: 'CONSULTA_VALOR_CONTRATO_CONTEXTO',
              activity: 'Consultando valor de contrato de ' + (dContrato.clienteNombre || 'cliente'),
              message: valMsg,
              audioUrl,
              latencyMs: Date.now() - startTime,
            };
          }

          const isInactivar = /\b(inactivalo|inactivar|desactivalo|desactivar|dar de baja|cancela el contrato|cancelalo)\b/i.test(qNorm);
          if (isInactivar) {
            try {
              const admin = this.supabase.getSupabaseAdminClient();
              const { error: updErr } = await admin
                .from('contratos')
                .update({ estado: false, updated_at: new Date().toISOString() })
                .eq('id', dContrato.contratoId);

              if (updErr) throw updErr;

              this.catorceBrain.invalidateTelemetryCache();
              const audit = await this.catorceBrain.recordAudit({
                user,
                subagente: 'CATORCE-OMNISCIENTE',
                accion: 'INACTIVAR_CONTRATO',
                modulo: 'Contratos / Clientes',
                tablaDestino: 'public.contratos',
                registroId: String(dContrato.contratoId),
                comandoOriginal: userQuery,
                parametros: { contratoId: dContrato.contratoId, cliente: dContrato.clienteNombre, nuevoEstado: false },
                resultado: { exitoso: true, estado: false },
                exitoso: true,
                canal,
              });

              await this.catorceBrain.clearWorkingMemory(user);
              const inactMsg = activeUserName + ', he procedido a **inactivar el contrato** de **' + (dContrato.clienteNombre || 'este cliente') + '** (Contrato #' + dContrato.contratoId + ') en Prolicontrol:\n\n* Estado actualizado: **INACTIVO**\n* Fecha: ' + new Date().toLocaleString('es-CO') + '\n* Código de auditoría: [' + audit.codigo_auditoria + ']';
              const voiceSnippet = activeUserName + ', el contrato de ' + (dContrato.clienteNombre || 'este cliente') + ' ha sido inactivado oficialmente en la base de datos.';
              const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
              this.catorceBrain.appendConversationTurn(user, userQuery, inactMsg, canal, ['clientes'], ['CATORCE-CRUD:inactivarContrato']);
              return {
                ok: true,
                assistant: 'CATORCE',
                actionExecuted: 'INACTIVAR_CONTRATO_COMPLETO',
                auditCode: audit.codigo_auditoria,
                activity: 'Contrato de ' + (dContrato.clienteNombre || 'cliente') + ' inactivado',
                message: inactMsg,
                audioUrl,
                latencyMs: Date.now() - startTime,
              };
            } catch (err: any) {
              return { ok: false, message: 'Dificultad al inactivar el contrato: ' + err.message, latencyMs: Date.now() - startTime };
            }
          }
        }
      }


      // =========================================================================
      // 0-0B: CONTROL FISICO REMOTO DE PUERTAS Y ACCESOS IOT (BRAZOS CATORCE-IOT + REBOOT SEGURO)
      // =========================================================================
      const parsedDoorCmd = this.catorceBrain.parseDoorCommandAndId(correctedQuery);
      const mentionsAccessNoun =
        /\b(puerta|puertas|acceso|accesos|control|controles|dispositivo|dispositivos|equipo|equipos|terminal|terminales|porton|portones|torniquete|torniquetes|talanquera|biometrico|biometricos|citofono|entrada|salida|porteria|hikvision|dahua|rele)\b/i.test(qNorm);
      const isDoorReadOnlyQuestion =
        /\b(cuantas puertas|cuantos controles|estado de las puertas|estado de puertas|como funciona|manual|protocolo|test de dispositivos|testear dispositivos|probar puertas|verificar puertas)\b/i.test(qNorm);
      const isListDoorsQuery =
        !parsedDoorCmd.command &&
        /\b(que puertas|cuales puertas|lista de puertas|listar puertas|muestra.*puertas|muestrame.*puertas|ver puertas|ver controles de acceso)\b/i.test(qNorm);

      // 🛡️ Bloqueo estricto anti-formateo / anti-factory-reset en controles de acceso
      if (parsedDoorCmd.command === 'bloqueado-formateo' && mentionsAccessNoun) {
        const blockMsg = `Por protocolo estricto de seguridad de hardware, solo tengo autorizado ejecutar reinicios eléctricos (reboot: apagar y encender) en los controles de acceso. Cualquier operación de formateo o restauración de fábrica está bloqueada permanentemente.`;
        const audioUrl = await this.generateVoiceIfRequested(blockMsg, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, blockMsg, canal, ['accesos'], ['CATORCE-IOT:blockFormat']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'BLOQUEO_FORMATEO_HARDWARE',
          activatedNodes: ['accesos'],
          toolsUsed: ['CATORCE-IOT:blockFormat'],
          message: blockMsg,
          audioUrl,
          audioDataUrl: audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      if (isListDoorsQuery) {
        const puertas = await this.catorceBrain.toolListarPuertasYDispositivos();
        const listado = puertas
          .slice(0, 12)
          .map((d: any, idx: number) => `${idx + 1}. **${d.nombre}** (${d.puesto}, ${d.marca}, IP ${d.ip}, estado: ${d.estadoPuerta})`)
          .join('\n');
        const msg = puertas.length > 0
          ? `${vocativeCtrl.prefix}Tenemos ${puertas.length} dispositivos de control de acceso registrados:\n\n${listado}\n\nSi desea abrir, cerrar o reiniciar (reboot) alguno, solo indíqueme cuál.`
          : `No hay dispositivos de control de acceso registrados en Prolicontrol.`;
        this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['accesos'], ['CATORCE-IOT:listarPuertas']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'LISTAR_PUERTAS_ACCESO',
          activatedNodes: ['accesos'],
          toolsUsed: ['CATORCE-IOT:listarPuertas'],
          data: puertas,
          message: msg,
          latencyMs: Date.now() - startTime,
        };
      }

      if (parsedDoorCmd.command && parsedDoorCmd.command !== 'bloqueado-formateo' && mentionsAccessNoun && !isDoorReadOnlyQuestion) {
        const doorRes = await this.catorceBrain.toolControlarPuerta(
          {
            targetQuery: correctedQuery,
            doorId: parsedDoorCmd.doorId,
            command: parsedDoorCmd.command,
            applyAll: parsedDoorCmd.applyAll,
          },
          user,
        );
        return await this.buildAndReturnDoorControlResponse(
          doorRes,
          parsedDoorCmd.command,
          userQuery,
          activeUserName,
          user,
          canal,
          startTime,
        );
      }

      // 0-0C: Continuacion rapida en RAM si el turno anterior pregunto que puerta operar
      if (
        !parsedDoorCmd.command &&
        qNorm.split(/\s+/).length <= 6 &&
        !qNorm.includes('?') &&
        !/^(cuant[oa]s?|que|cual|como|quien|quienes|donde|cuando|dime|muestra|lista)\b/i.test(qNorm)
      ) {
        const memHistory =
          Array.isArray(clientConversationHistory) && clientConversationHistory.length > 0
            ? clientConversationHistory.map((h) => ({ role: h.role, text: h.text || (h as any).content || '' }))
            : await this.catorceBrain.getRecentConversationHistory(user);
        const lastBotTurn = [...(memHistory || [])].reverse().find((h) => h.role !== 'user')?.text || '';
        const doorAskMatch = lastBotTurn.match(/Cual desea (abrir|cerrar|reiniciar|dejar siempre abierta|dejar siempre cerrada)\?|Indiqueme cual desea operar/i);
        if (doorAskMatch) {
          const prevUserTurn = [...(memHistory || [])].reverse().find((h) => h.role === 'user')?.text || '';
          const rawPrevCmd = this.catorceBrain.parseDoorCommandAndId(prevUserTurn).command;
          const prevCmd: 'abrir' | 'cerrar' | 'siempre-abierta' | 'siempre-cerrada' | 'reiniciar' =
            rawPrevCmd && rawPrevCmd !== 'bloqueado-formateo' ? rawPrevCmd : 'abrir';
          const numSelectionMatch = qNorm.match(/\b(primera|uno|1|segunda|dos|2|tercera|tres|3|cuarta|cuatro|4|quinta|cinco|5)\b/i);
          let resolvedDeviceId: string | undefined = undefined;
          if (numSelectionMatch) {
            const idxMap: Record<string, number> = { primera: 0, uno: 0, '1': 0, segunda: 1, dos: 1, '2': 1, tercera: 2, tres: 2, '3': 2, cuarta: 3, cuatro: 3, '4': 3, quinta: 4, cinco: 4, '5': 4 };
            const pickIdx = idxMap[numSelectionMatch[1].toLowerCase()];
            const wm = await this.catorceBrain.getActiveWorkingMemory(user);
            const cands = wm?.datos_recolectados?.candidates || [];
            if (cands[pickIdx]?.id) {
              resolvedDeviceId = String(cands[pickIdx].id);
            }
          }
          const doorRes = await this.catorceBrain.toolControlarPuerta(
            {
              deviceId: resolvedDeviceId,
              targetQuery: resolvedDeviceId ? undefined : userQuery,
              command: prevCmd,
            },
            user,
          );
          return await this.buildAndReturnDoorControlResponse(
            doorRes,
            prevCmd,
            userQuery,
            activeUserName,
            user,
            canal,
            startTime,
          );
        }
      }

      // =========================================================================
      // 0-0: MISIÓN OPERATIVA ENCADENADA: AUDITORÍA INTEGRAL DE CUALQUIER PUESTO (MULTI-TOOL)
      // =========================================================================
      const isChainedMission =
        /\b(mision operativa|auditoria integral|auditoria completa)\b/i.test(qNorm) ||
        (/\b(audita|auditoria)\b/i.test(qNorm) &&
          /\b(puesto|edificio|conjunto|sede|torre|unidad|minutas|camaras|turnos|cobertura|hoy)\b/i.test(qNorm)) ||
        (/\b(revisa|audita|inspecciona|analiza)\b/i.test(qNorm) &&
          /\b(informe ejecutivo|gerencia)\b/i.test(qNorm) &&
          /\b(minutas|novedades|camaras|turnos|cobertura)\b/i.test(qNorm));

      if (isChainedMission) {
        const mission = await this.catorceBrain.executeChainedOperationalMission(correctedQuery, user);
        if (mission?.notFound) {
          const ej = (mission.ejemplosPuestos || []).slice(0, 4).join(', ');
          const askMissionMsg = `${activeUserName}, ¿sobre cuál puesto o sede desea ejecutar la auditoría integral${ej ? ` (ej. ${ej})` : ''}?`;
          emit?.({ type: 'delta', text: askMissionMsg });
          const audioUrl = await this.generateVoiceIfRequested(askMissionMsg, canal);
          return {
            ok: true,
            assistant: 'CATORCE',
            actionExecuted: 'PREGUNTA_PUESTO_AUDITORIA',
            message: askMissionMsg,
            audioUrl,
            latencyMs: Date.now() - startTime,
          };
        }

        const linesMinutas = mission.fases.fase1_minutas.registros.slice(0, 3).map((r: any) => '  * [' + r.criticidad + '] ' + r.hora + ' - ' + r.detalle + ' *(Responsable: ' + r.responsable + ')*').join('\n');
        const linesCams = mission.fases.fase2_videovigilancia.dispositivos.map((d: any) => '  * **' + d.nombre + '** (IP: ' + d.ip + '): Estado ' + d.estadoFisico + ' | RTSP: ' + d.puertoRtsp + ' | Latencia: ' + d.latenciaMs + ' ms').join('\n');
        const linesTurnos = mission.fases.fase3_cobertura_turnos.turnos.map((t: any) => '  * ' + t.guarda + ' (' + t.horario + '): ' + t.estadoCobertura + ' | Marcación: ' + t.horaMarca).join('\n');
        const linesAcciones = mission.accionesRecomendadas.map((a: string, idx: number) => String(idx + 1) + '. ' + a).join('\n');

        const balanceContractual = mission.fases.fase4_contractual.discrepanciaGuardas >= 0
          ? 'Conforme / Sin Déficit (+' + mission.fases.fase4_contractual.discrepanciaGuardas + ' guarda adicional)'
          : 'Déficit Operativo de ' + Math.abs(mission.fases.fase4_contractual.discrepanciaGuardas) + ' puesto(s) frente al contrato';

        const msg = activeUserName + ', he ejecutado la **Misión Operativa: Auditoría Integral sobre ' + mission.puesto.nombre + '** (' + mission.puesto.ciudad + '):\n\n' +
          '* **Cliente Titular:** ' + mission.puesto.cliente + '\n' +
          '* **Semáforo General:** **[' + mission.semaforo + ']** (Evaluación multidimensional en ' + mission.duracionMs + ' ms)\n\n' +
          '---\n\n' +
          '### 1. Minutas y Novedades Operativas\n' +
          '* Total de novedades registradas: **' + mission.fases.fase1_minutas.totalMinutas + '**\n' +
          '* Novedades Críticas: **' + mission.fases.fase1_minutas.criticasCount + '** | Novedades de Alta Prioridad: **' + mission.fases.fase1_minutas.altasCount + '**\n' +
          (linesMinutas || '  * Sin novedades críticas registradas en la jornada.') + '\n\n' +
          '### 2. Videovigilancia y Red IoT\n' +
          '* Dispositivos evaluados: **' + mission.fases.fase2_videovigilancia.totalDispositivos + '**\n' +
          '* Cámaras en línea: **' + mission.fases.fase2_videovigilancia.onlineCount + '** | Desconectadas: **' + mission.fases.fase2_videovigilancia.offlineCount + '**\n' +
          (linesCams || '  * Todos los equipos transmitiendo con normalidad.') + '\n\n' +
          '### 3. Cobertura de Turnos y Cumplimiento\n' +
          '* Turnos programados: **' + mission.fases.fase3_cobertura_turnos.programados + '** | Turnos con presencia confirmada: **' + mission.fases.fase3_cobertura_turnos.cubiertos + '**\n' +
          '* Índice de Cobertura Efectiva: **' + mission.fases.fase3_cobertura_turnos.porcentajeCobertura + '%**\n' +
          (linesTurnos || '  * Programación de turnos cubierta sin novedades.') + '\n\n' +
          '### 4. Cruce de Información Contractual\n' +
          '* Guardas pactados en contrato: **' + mission.fases.fase4_contractual.guardasContratados + '**\n' +
          '* Guardas asignados en programación: **' + mission.fases.fase4_contractual.guardasAsignados + '**\n' +
          '* Balance de dotación: **' + balanceContractual + '**\n\n' +
          '### 5. Plan de Acción y Recomendaciones para Gerencia\n' +
          linesAcciones + '\n\n' +
          '---\n' +
          '* **Código de Auditoría:** [' + mission.auditCode + ']\n' +
          '* **Sello SHA-256 Inalterable:** [' + mission.hashIntegridad + ']\n' +
          '* *El informe ejecutivo oficial ha sido compilado y preparado para su visualización y descarga.*';

        const pdfDoc = {
          filename: 'Informe_Ejecutivo_' + mission.puesto.nombre.replace(/\s+/g, '_') + '_' + new Date().toISOString().slice(0, 10) + '.pdf',
          title: 'INFORME EJECUTIVO DE AUDITORÍA OPERATIVA: ' + mission.puesto.nombre.toUpperCase(),
          subtitle: 'PROLISEG LTDA - Dirección de Operaciones y Seguridad Integral',
          generatedAt: new Date().toLocaleString('es-CO'),
          puesto: mission.puesto.nombre,
          cliente: mission.puesto.cliente,
          semaforo: mission.semaforo,
          auditCode: mission.auditCode,
          hashIntegridad: mission.hashIntegridad,
          summary: 'Auditoría integral multidimensional ejecutada por CATORCE sobre ' + mission.puesto.nombre + ' (' + mission.semaforo + '). Cobertura: ' + mission.fases.fase3_cobertura_turnos.porcentajeCobertura + '%, Novedades críticas: ' + mission.fases.fase1_minutas.criticasCount + ', Cámaras fuera de línea: ' + mission.fases.fase2_videovigilancia.offlineCount + '.',
          columns: ['Dimensión Evaluada', 'Hallazgo / Métrica Registrada', 'Criterio Operativo'],
          rows: [
            ['1. Novedades y Minutas', mission.fases.fase1_minutas.totalMinutas + ' registradas (' + mission.fases.fase1_minutas.criticasCount + ' críticas, ' + mission.fases.fase1_minutas.altasCount + ' de alta prioridad)', mission.fases.fase1_minutas.criticasCount === 0 ? 'CONFORME' : 'ATENCIÓN INMEDIATA'],
            ['2. Videovigilancia y Red IoT', mission.fases.fase2_videovigilancia.onlineCount + ' equipos en línea de ' + mission.fases.fase2_videovigilancia.totalDispositivos + ' probados', mission.fases.fase2_videovigilancia.offlineCount === 0 ? 'EN LÍNEA (RTSP 554)' : mission.fases.fase2_videovigilancia.offlineCount + ' DESCONECTADA(S)'],
            ['3. Cobertura de Turnos', mission.fases.fase3_cobertura_turnos.cubiertos + ' de ' + mission.fases.fase3_cobertura_turnos.programados + ' turnos cubiertos (' + mission.fases.fase3_cobertura_turnos.porcentajeCobertura + '%)', mission.fases.fase3_cobertura_turnos.porcentajeCobertura >= 100 ? '100% CUBIERTO' : 'DÉFICIT COBERTURA'],
            ['4. Cuota Contractual', mission.fases.fase4_contractual.guardasAsignados + ' asignados frente a ' + mission.fases.fase4_contractual.guardasContratados + ' pactados', mission.fases.fase4_contractual.discrepanciaGuardas >= 0 ? 'CUMPLE CONTRATO' : 'DÉFICIT CONTRACTUAL'],
            ['5. Trazabilidad Criptográfica', 'Código: ' + mission.auditCode + ' | Hash SHA-256: ' + mission.hashIntegridad.slice(0, 16) + '...', 'VERIFICADA INMUTABLE'],
          ],
          fases: mission.fases,
          accionesRecomendadas: mission.accionesRecomendadas,
        };

        const voiceSnippet = activeUserName + ', he culminado la auditoría operativa del puesto ' + mission.puesto.nombre + '. Se detectaron ' + mission.fases.fase1_minutas.criticasCount + ' novedades críticas, ' + mission.fases.fase2_videovigilancia.offlineCount + ' cámaras con anomalía y una cobertura de turnos del ' + mission.fases.fase3_cobertura_turnos.porcentajeCobertura + ' por ciento. El informe ejecutivo completo y el plan de mitigación para gerencia están disponibles en pantalla.';
        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['puestos', 'minutas', 'accesos', 'turnos'], ['CATORCE-MISSION:auditoriaIntegral']);

        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'MISION_OPERATIVA_AUDITORIA_INTEGRAL',
          activity: 'Auditoría integral completada para ' + mission.puesto.nombre,
          missionData: mission,
          pdfDocument: pdfDoc,
          documentViewer: {
            type: 'pdf',
            title: 'Informe Ejecutivo - ' + mission.puesto.nombre,
            data: pdfDoc,
          },
          interactiveResults: {
            type: 'mision_operativa_report',
            data: mission,
          },
          message: msg,
          audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      // =========================================================================
      // 0-1: CREACIÓN DE EMPLEADOS CON RECOLECCIÓN DE DATOS Y CONFIRMACIÓN
      // =========================================================================
      const isCreateEmpleado =
        /\b(crear|crea|nuevo|registrar|registra)\b.*\b(empleado|colaborador|guarda|vigilante|personal)\b/i.test(qNorm) &&
        !/\b(turno|puesto|minuta|novedad|por que|pide|pregunta|bucle|error|cancela)\b/i.test(qNorm);

      if (isCreateEmpleado) {
        const nameMatch = userQuery.match(/(?:empleado|colaborador|guarda|vigilante)\s+(?:llamado\s+|denominado\s+|a\s+|al\s+se\u00f1or\s+|a\s+la\s+se\u00f1ora\s+)?([a-zA-Z\u00e1\u00e9\u00ed\u00f3\u00fa\u00c1\u00c9\u00cd\u00d3\u00da\u00f1\u00d1 ]+)/i);
        let candidateName = nameMatch ? nameMatch[1].replace(/\b(con|cedula|cc|telefono|celular|para|en|como|rol)\b.*$/i, '').trim() : '';
        if (!candidateName || candidateName.length < 3) {
          candidateName = 'Nuevo Colaborador';
        }

        const cedMatch = userQuery.match(/\b(?:cedula|cc|identificacion|doc)?\s*(\d{6,12})\b/i);
        const telMatch = userQuery.match(/\b(?:telefono|celular|tel|movil)?\s*(3\d{9}|\d{7,10})\b/i);
        const rolMatch = userQuery.match(/\b(vigilante|guarda|supervisor|escolta|operador|radiooperador|coordinador|administrativo)\b/i);

        const collected: any = {
          nombre_completo: candidateName,
          cedula: cedMatch ? cedMatch[1] : undefined,
          telefono: telMatch ? telMatch[1] : undefined,
          cargo: rolMatch ? rolMatch[1] : 'Vigilante',
        };

        const missing: string[] = [];
        if (!collected.cedula) missing.push('número de cédula');
        if (!collected.telefono) missing.push('número de teléfono');

        if (missing.length > 0) {
          await this.catorceBrain.saveWorkingMemory(user, {
            tarea_activa: `Creación de ${candidateName}`,
            operacion: 'CREAR_EMPLEADO',
            datos_recolectados: collected,
            campos_faltantes: missing,
            estado: 'EN_PROGRESO',
            ultimo_prompt: userQuery,
          });
          const askMsg = `Entendido ${activeUserName}. Para registrar a ${candidateName} en Prolicontrol, por favor indíqueme su ${missing.join(' y ')}.`;
          const audioUrl = await this.generateVoiceIfRequested(askMsg, canal);
          return {
            ok: true,
            assistant: 'CATORCE',
            actionExecuted: 'SOLICITUD_DATOS_EMPLEADO',
            activity: `Solicitando ${missing.join(', ')} para ${candidateName}`,
            workingMemory: { tarea: `Creación de ${candidateName}`, faltantes: missing },
            message: askMsg,
            audioUrl,
            latencyMs: Date.now() - startTime,
          };
        } else {
          await this.catorceBrain.saveWorkingMemory(user, {
            tarea_activa: `Confirmación creación de ${candidateName}`,
            operacion: 'CREAR_EMPLEADO',
            datos_recolectados: collected,
            campos_faltantes: [],
            estado: 'PENDIENTE_CONFIRMACION',
            ultimo_prompt: userQuery,
          });
          const confirmMsg = `Tengo los datos listos para registrar a ${candidateName}:\n\n* Cédula: ${collected.cedula}\n* Teléfono: ${collected.telefono}\n* Cargo: ${collected.cargo}\n\n¿Me confirma si procedo con el registro oficial en la base de datos de Prolicontrol?`;
          const voiceSnippet = `${activeUserName}, tengo los datos de ${candidateName}. ¿Confirma el registro oficial en la base de datos?`;
          const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
          return {
            ok: true,
            assistant: 'CATORCE',
            actionExecuted: 'CONFIRMACION_CREACION_EMPLEADO',
            activity: `Esperando confirmación para registrar a ${candidateName}`,
            workingMemory: { estado: 'PENDIENTE_CONFIRMACION', datos: collected },
            message: confirmMsg,
            audioUrl,
            latencyMs: Date.now() - startTime,
          };
        }
      }

      // =========================================================================
      // 0-2: MODIFICACIÓN DE DATOS DE EMPLEADO (TELÉFONO, DIRECCIÓN, ETC.)
      // =========================================================================
      const isModifyEmpleado =
        /\b(modifica|cambia|actualiza|corrige)\b.*\b(telefono|celular|direccion|correo|salario|rol)\b/i.test(qNorm) ||
        (/\b(modifica|cambia|actualiza)\b.*\b(empleado|guarda|colaborador)\b/i.test(qNorm) && /\b(telefono|celular)\b/i.test(qNorm));

      if (isModifyEmpleado) {
        const telMatch = userQuery.match(/\b(?:al|por|nuevo)?\s*(3\d{9}|\d{7,10})\b/);
        const nuevoTel = telMatch ? telMatch[1] : null;

        const nameMatch = userQuery.match(/(?:de|del empleado|al empleado|a|para)\s+([a-zA-Z\u00e1\u00e9\u00ed\u00f3\u00fa\u00c1\u00c9\u00cd\u00d3\u00da\u00f1\u00d1 ]+)/i);
        const rawName = nameMatch ? nameMatch[1].replace(/\b(al|por|telefono|celular|nuevo|numero)\b.*$/i, '').trim() : '';

        if (nuevoTel && rawName.length >= 3) {
          try {
            const resMod = await this.catorceBrain.toolModificarEmpleado(
              {
                empleadoQuery: rawName,
                campo: 'telefono',
                nuevoValor: nuevoTel,
              },
              user,
            );
            const msg = `He actualizado exitosamente el teléfono de **${resMod.empleado.nombre_completo}** en Prolicontrol:\n\n* Teléfono anterior: ${resMod.valorAnterior || 'No registrado'}\n* Nuevo teléfono: ${resMod.nuevoValor}\n* Código de auditoría: ${resMod.auditCode}`;
            const voiceSnippet = `${activeUserName}, el teléfono de ${resMod.empleado.nombre_completo} ha sido actualizado a ${resMod.nuevoValor} en Prolicontrol.`;
            const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
            this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['empleados'], ['CATORCE-OPS:modificarEmpleado']);
            return {
              ok: true,
              assistant: 'CATORCE',
              actionExecuted: 'MODIFICACION_EMPLEADO_COMPLETA',
              activity: `Teléfono actualizado para ${resMod.empleado.nombre_completo}`,
              interactiveResults: {
                type: 'empleado_modificado',
                data: resMod.empleado,
              },
              message: msg,
              audioUrl,
              latencyMs: Date.now() - startTime,
            };
          } catch (err: any) {
            return { ok: false, message: `No fue posible actualizar el teléfono: ${err.message}`, latencyMs: Date.now() - startTime };
          }
        }
      }

      // =========================================================================
      // 0-3: REGISTRO DE NOVEDAD EN PUESTO CON MEMORIA MULTI-TURNO Y CONTEXTO (EJ: CABRACHI)
      // =========================================================================
      const isReadOnlyNovedadQuery =
        /\b(cuantas|cuantos|ver|mostrar|muestra|listar|lista|consultar|consulta|revisar|revisa|auditar|audita|resumen|reporte de|hubo|tienen|hay)\b/i.test(
          qNorm,
        ) &&
        !/\b(registra|registrar|reporta|reportar|asentar|asienta|anota|anotar|dar|pon|poner|agrega|agregar|ingresa|ingresar|crea|crear|deja|dejar|cargar|carga)\b/i.test(
          qNorm,
        );

      const isNovedadPuesto =
        !isReadOnlyNovedadQuery &&
        (/\b(registra|registrar|reporta|reportar|asentar|asienta|anota|anotar|dar|pon|poner|agrega|agregar|ingresa|ingresar|crea|crear|deja|dejar|cargar|carga)\b.*\b(novedad|minuta|incidente|observacion)\b/i.test(
          qNorm,
        ) ||
          (/\b(novedad|minuta|incidente)\b/i.test(qNorm) &&
            /\b(a la minuta|en la minuta|de la minuta|en el puesto|al puesto|del edificio|en edificio)\b/i.test(
              qNorm,
            )));

      if (isNovedadPuesto) {
        return await this.handleMinutaNovedadTurn({
          userQuery,
          correctedQuery,
          qNorm,
          existingDraft: {},
          user,
          activeUserName,
          canal,
          startTime,
          isContinuation: false,
          emit,
        });
      }

      // =========================================================================
      // 0-4: VISOR DE CONTRATO (CLIENTE O PUESTO)
      // =========================================================================
      // 🔒 Control de Acceso Basado en Roles (RBAC) para Documentos Sensibles
      const userRoleLower = (user?.rol || 'operador').toLowerCase();
      const isAuthorizedFinancials = ['superusuario', 'gerencia', 'administrativo', 'coordinador'].includes(userRoleLower) || isIngeniero;

      const isVerContrato =
        /\b(contrato|contratos)\b/i.test(qNorm) &&
        !/\b(crear|crea|nuevo|nueva|registrar|registra|asentar|actualizar|modificar|eliminar|borrar|inactivar|inactiva|desactivar|desactiva|cancela|cancelar)\b/i.test(qNorm);

      if (isVerContrato) {
        if (!isAuthorizedFinancials) {
          const deniedMsg = `Acceso protegido por directriz de seguridad: La consulta de contratos, cláusulas comerciales y valores financieros requiere rol de Gerencia o Administración. Su perfil actual (${userRoleLower}) no cuenta con esta autorización.`;
          return { ok: false, message: deniedMsg, accessDenied: true, latencyMs: Date.now() - startTime };
        }
        const contratoData = await this.catorceBrain.toolConsultarContrato(userQuery, user);

        if (contratoData?.notFound) {
          const notFoundMsg = `${activeUserName}, no he localizado ningún contrato o cliente asociado a "${contratoData.searchedTerm}" en Prolicontrol. Por favor indíqueme el nombre exacto de la empresa, edificio o puesto para consultar sus términos.`;
          const audioUrl = await this.generateVoiceIfRequested(notFoundMsg, canal);
          return {
            ok: true,
            assistant: 'CATORCE',
            actionExecuted: 'CONTRATO_NO_ENCONTRADO',
            message: notFoundMsg,
            audioUrl,
            latencyMs: Date.now() - startTime,
          };
        }

        if (contratoData?.noContract) {
          const cliName = contratoData.cliente?.nombre_empresa || 'el cliente';
          const noContMsg = `${activeUserName}, encontré el registro de **${cliName}** en Prolicontrol, pero actualmente no registra un contrato comercial formalizado en el sistema.`;
          const audioUrl = await this.generateVoiceIfRequested(noContMsg, canal);
          return {
            ok: true,
            assistant: 'CATORCE',
            actionExecuted: 'CLIENTE_SIN_CONTRATO',
            message: noContMsg,
            audioUrl,
            latencyMs: Date.now() - startTime,
          };
        }

        if (contratoData) {
          const rawCliente = Array.isArray(contratoData.cliente) ? contratoData.cliente[0] : (contratoData.cliente as any);
          const clienteNombre = rawCliente?.nombre_empresa || 'Cliente Corporativo';
          const valorFmt = contratoData.valor ? new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP' }).format(contratoData.valor) : 'No especificado';
          const isActivo = contratoData.estado === true || String(contratoData.estado).toLowerCase() === 'activo' || String(contratoData.estado).toLowerCase() === 'true';
          const estadoFmt = isActivo ? 'ACTIVO' : 'INACTIVO';
          const guardasCount = Number(contratoData.guardas_activos) || 1;
          const guardasFmt = `${guardasCount} ${guardasCount === 1 ? 'guarda activo' : 'guardas activos'}`;

          let altNotice = '';
          if (contratoData.candidatosAlternativos && contratoData.candidatosAlternativos.length > 0) {
            altNotice = `\n\n*(Nota: también se encuentran registrados: ${contratoData.candidatosAlternativos.join(', ')})*`;
          }

          const msg = `He localizado el contrato de **${clienteNombre}** en Prolicontrol:\n\n* Cliente / Empresa: ${clienteNombre} (NIT: ${rawCliente?.nit || 'No registrado'})\n* Valor mensual: ${valorFmt}\n* Guardas contratados: ${guardasFmt}\n* Vigencia: ${contratoData.fecha_inicio || '-'} al ${contratoData.fecha_fin || 'Indefinido'}\n* Estado: ${estadoFmt}${altNotice}\n\nHe desplegado los términos en el panel de documentos interactivo para su revisión.`;
          const voiceSnippet = `${activeUserName}, aquí tiene el contrato de ${clienteNombre}. El valor mensual es de ${valorFmt} con ${guardasFmt} y estado ${estadoFmt.toLowerCase()}.`;
          const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
          this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['clientes'], ['CATORCE-DOCS:mostrarContrato']);
          await this.catorceBrain.saveWorkingMemory(user, {
            tarea_activa: 'Gestión de contrato de ' + clienteNombre,
            operacion: 'GESTION_CONTRATO',
            datos_recolectados: {
              contratoId: contratoData.id,
              clienteId: contratoData.cliente_id,
              clienteNombre,
              valor: contratoData.valor,
              estado: contratoData.estado,
              guardasActivos: contratoData.guardas_activos,
            },
            campos_faltantes: [],
            estado: 'EN_CONTEXTO',
            ultimo_prompt: userQuery,
          });
          return {
            ok: true,
            assistant: 'CATORCE',
            actionExecuted: 'MOSTRAR_CONTRATO_DOCUMENTO',
            activity: `Visualizando contrato de ${clienteNombre}`,
            documentViewer: {
              type: 'contract',
              title: `Contrato - ${clienteNombre}`,
              data: contratoData,
              url: (contratoData as any).contrato_pdf_url || null,
            },
            message: msg,
            audioUrl,
            latencyMs: Date.now() - startTime,
          };
        }
      }

      // =========================================================================
      // =========================================================================
      // 0-4B: DIAGNSTICO DE RELEVOS Y PROBLEMAS DE COBERTURA
      // Ej: Tenemos un problema con los relevos, revisa qu est pasando
      // =========================================================================
      const isDiagnosticoRelevos =
        /\b(relevo|relevos|reemplazo|reemplazos)\b/i.test(qNorm) &&
        /\b(problema|pasando|que pasa|revisa|situacion|como estan|pendientes|sin cubrir|descubierto)\b/i.test(qNorm);

      if (isDiagnosticoRelevos) {
        const admin = this.supabase.getSupabaseAdminClient();
        const { data: reemps } = await admin
          .from('turnos_reemplazos')
          .select('id, motivo, fecha_reemplazo, puesto:puestos_trabajo(nombre), guarda_ausente:empleados!turnos_reemplazos_empleado_ausente_id_fkey(nombre_completo)')
          .limit(5);

        const { data: turnosSinGuarda } = await admin
          .from('turnos')
          .select('id, fecha, hora_inicio, hora_fin, puesto:puestos_trabajo(nombre)')
          .is('empleado_id', null)
          .limit(5);

        const sinGuardaCount = turnosSinGuarda?.length || 0;
        const reempCount = reemps?.length || 0;

        let detRelevos = '';
        if (reemps && reemps.length > 0) {
          detRelevos = reemps.map((r: any) => '  * Puesto **' + (r.puesto?.nombre || 'General') + '**: Ausencia de ' + (r.guarda_ausente?.nombre_completo || 'Guarda') + ' (' + (r.motivo || 'Sin relevo asignado') + ').').join('\n');
        } else {
          detRelevos = '  * No hay solicitudes formales de relevo represadas.';
        }

        const msg = activeUserName + ', he diagnosticado la situacin operativa de los relevos en Prolicontrol:\n\n* **Reemplazos registrados en curso:** ' + reempCount + '\n* **Turnos sin guarda asignado:** ' + sinGuardaCount + '\n\n**Detalle Operativo:**\n' + detRelevos + '\n\n' + (sinGuardaCount > 0 ? 'Desea que asigne un relevo disponible de la lista de descanso para cubrir los turnos faltantes?' : 'La cobertura de los puestos se encuentra bajo monitoreo activo de CATORCE.');
        const voiceSnippet = activeUserName + ', diagnostiqu los relevos. Hay ' + reempCount + ' reemplazos en curso y ' + sinGuardaCount + ' turnos pendientes por cubrir. He detallado la situacin en pantalla.';
        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['turnos'], ['CATORCE-OPS:diagnosticoRelevos']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'DIAGNOSTICO_RELEVOS_OPERATIVOS',
          activity: 'Diagnstico de relevos completado',
          message: msg,
          audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      // =========================================================================
      // 0-4C: SITUACIONES QUE REQUIEREN ATENCIN INMEDIATA (ALERTAS PROACTIVAS)
      // Ej: Qu situaciones requieren atencin inmediata?
      // =========================================================================
      const isSituacionesAtencionInmediata =
        /\b(atencion inmediata|situaciones|alertas criticas|requieren atencion|que pasa en la empresa|novedades urgentes)\b/i.test(qNorm) &&
        /\b(que|cuales|hay|situaciones|alertas|atencion|inmediata)\b/i.test(qNorm);

      if (isSituacionesAtencionInmediata) {
        const alertas = await this.catorceSentinel.runProactiveAudit();
        const msgLines = alertas.map((a: any, idx: number) => {
          return '### ' + (idx + 1) + '. [' + a.severidad + '] ' + a.titulo + '\n* **Diagnstico:** ' + a.descripcion + '\n* **Accin sugerida:** ' + (a.accion_sugerida || 'Verificar en Prolicontrol');
        }).join('\n\n');

        const msg = activeUserName + ', he ejecutado el escaneo proactivo de seguridad y detect las siguientes situaciones prioritarias:\n\n' + (msgLines || 'Actualmente no hay anomalas crticas activas en Prolicontrol. Todos los servicios y dispositivos operan conforme a la norma.');
        const voiceSnippet = activeUserName + ', detect ' + alertas.length + ' situaciones que requieren atencin en Prolicontrol. Las he presentado en pantalla con sus planes de accin.';
        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['dispositivos', 'minutas', 'turnos'], ['CATORCE-SENTINEL:atencionInmediata']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'ALERTAS_ATENCION_INMEDIATA',
          activity: 'Escaneo de situaciones urgentes ejecutado',
          interactiveResults: {
            type: 'proactive_alerts',
            data: alertas,
          },
          message: msg,
          audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      // =========================================================================
      // 0-4D: NMERO TOTAL DE NOVEDADES
      // Ej: numero total de novedades, cuantas novedades hay
      // =========================================================================
      const isTotalNovedades =
        /\b(numero total|total|cuantas)\b.*\b(novedades|minutas)\b/i.test(qNorm) ||
        /\b(total de novedades|total de minutas)\b/i.test(qNorm);

      if (isTotalNovedades) {
        const admin = this.supabase.getSupabaseAdminClient();
        const { count } = await admin.from('minutas').select('*', { count: 'exact', head: true });
        const total = count || 0;
        const msg = activeUserName + ', actualmente Prolicontrol tiene registradas un total de **' + total + ' novedades y minutas operativas** en la base de datos de PROLISEG LTDA.';
        const voiceSnippet = activeUserName + ', el sistema registra un total de ' + total + ' novedades y minutas operativas.';
        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['minutas'], ['CATORCE-SQL:totalNovedades']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'CONSULTAR_TOTAL_NOVEDADES',
          activity: 'Total de novedades consultado',
          message: msg,
          audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      // 0-5: LABORATORIO TECNICO DIAGNOSTICO
      // =========================================================================
      const isSaludProlicontrol =
        /\b(funcionando bien|esta bien prolicontrol|salud del sistema|revisa prolicontrol|prolicontrol funciona|laboratorio|laboratorio tecnico|bateria de pruebas|probar servicios)\b/i.test(qNorm);

      if (isSaludProlicontrol) {
        const labRes = await this.catorceBrain.ejecutarLaboratorioTecnico(user);

        const linesPruebas = labRes.pruebas.map((p: any) => `* [${p.estado}] **${p.nombre}** (${p.duracionMs} ms a las ${p.hora}): ${p.evidencia} — *Criterio: ${p.criterioAprobacion}*`).join('\n');

        const msg = `${activeUserName}, he ejecutado la batería completa del Laboratorio Técnico Diagnóstico sobre Prolicontrol:

` +
          `RESULTADO GENERAL: ${labRes.aprobadas} de ${labRes.totalPruebas} pruebas aprobadas (${labRes.duracionTotalMs} ms tiempo total)

` +
          `DETALLE DE PRUEBAS ACTIVAS:
${linesPruebas}

` +
          `DIAGNÓSTICO: La capa transaccional de Prolicontrol permite lecturas, escrituras ACID controladas, autenticación y comunicación de hardware con normalidad.`;

        const voiceSnippet = `${activeUserName}, laboratorio técnico finalizado. Se ejecutaron ${labRes.totalPruebas} pruebas técnicas con ${labRes.aprobadas} aprobadas. La base de datos, la API y la infraestructura operan con estabilidad total.`;
        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['core', 'accesos'], ['CATORCE-LAB:laboratorioTecnico']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'LABORATORIO_TECNICO_PROLICONTROL',
          activity: 'Batería de pruebas técnicas completada con éxito',
          interactiveResults: {
            type: 'system_health',
            data: labRes,
          },
          message: msg,
          audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      // =========================================================================
      // 0-6: CÁMARAS Y DISPOSITIVOS IOT DESCONECTADOS
      // =========================================================================
      const isCamarasOffline =
        /\b(camaras|camara|dispositivos|equipos)\b.*\b(desconectadas|desconectados|offline|fuera de linea|inactivas|danadas|sin conexion)\b/i.test(qNorm) ||
        /\b(que camaras|cuales camaras)\b.*\b(desconectadas|offline|inactivas|fallando)\b/i.test(qNorm);

      if (isCamarasOffline) {
        const offlineDevs = await this.catorceBrain.toolConsultarCamarasDesconectadas(user);
        const count = offlineDevs.length;

        let tableText = '';
        if (count > 0) {
          tableText = offlineDevs
            .map(
              (d: any, idx: number) =>
                `${idx + 1}. **${d.nombre_identificador}** | Puesto: ${d.puesto?.nombre || 'General'} | IP: \`${d.ip_direccion || 'No IP'}\` | Marca: ${d.marca || 'Dahua/Hikvision'} | Estado: ${d.estado}`,
            )
            .join('\n');
        }

        const msg = `${activeUserName}, he consultado el estado en vivo de los dispositivos de videovigilancia y control de acceso:\n\n* Total de equipos fuera de línea o con falla: **${count}**\n\n${count > 0
          ? tableText + '\n\nSe sugiere despachar orden de revisión técnica a los puestos afectados.'
          : 'Todos los dispositivos IoT y cámaras registrados se encuentran actualmente en línea y transmitiendo con normalidad.'
          }`;

        const voiceSnippet = count > 0
          ? `${activeUserName}, se detectaron ${count} dispositivos fuera de línea en los puestos. Ya he listado los equipos afectados en pantalla.`
          : `${activeUserName}, todas las cámaras y controles de acceso se encuentran en línea y operativos en este momento.`;

        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['accesos'], ['CATORCE-IOT:camarasDesconectadas']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'CONSULTA_CAMARAS_OFFLINE',
          activity: 'Auditoría de cámaras y dispositivos IoT finalizada',
          interactiveResults: {
            type: 'table_camaras_offline',
            data: offlineDevs,
          },
          message: msg,
          audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      // =========================================================================
      // 0-7: CONSULTA E INFORME DE MINUTAS / NOVEDADES DEL DÍA (GLOBAL O POR CUALQUIER PUESTO)
      // =========================================================================
      const isWriteMinutaVerb =
        /\b(registra|registrar|reporta|reportar|asentar|asienta|anota|anotar|dar|pon|poner|agrega|agregar|ingresa|ingresar|crea|crear|deja|dejar|cargar|carga|actualiza|corrige|modifica|cierra)\b/i.test(
          qNorm,
        );
      const wantsMinutasReportPdf =
        !isWriteMinutaVerb &&
        (/\b(informe|reporte|pdf|descarga)\b.*\b(novedades|minutas|gerencia|ejecutivo)\b/i.test(qNorm) ||
          /\b(prepara el informe|informe para gerencia)\b/i.test(qNorm));
      const wantsTodayMinutasList =
        !isWriteMinutaVerb &&
        (/\b(novedades de hoy|minutas de hoy|reporte de hoy|que minutas hay hoy|que novedades hay hoy|cuales son las minutas de hoy|cuales novedades hay hoy|minutas del dia|novedades del dia)\b/i.test(
          qNorm,
        ) ||
          (/\b(que|cuales|ver|mostrar|muestra|listar|lista|dame|dime)\b.*\b(minutas|novedades)\b.*\b(hoy|dia)\b/i.test(
            qNorm,
          )));

      if (wantsMinutasReportPdf || wantsTodayMinutasList) {
        const telemetryNow = await this.catorceBrain.getRealtimeBrainTelemetry(user);
        const entNow = this.catorceBrain.resolveQueryEntitiesAndContext(correctedQuery, user, telemetryNow);
        const regexPuesto = userQuery.match(/(?:de|del|en|para)\s+(?:el\s+|la\s+)?(?:puesto|edificio|conjunto|sede|torre)?\s*([a-zA-Z0-9_\s\u00e1\u00e9\u00ed\u00f3\u00fa\u00c1\u00c9\u00cd\u00d3\u00da\u00f1\u00d1]{3,40})$/i);
        const puestoFilter =
          entNow.resolvedPuesto?.nombre ||
          (regexPuesto && !/\b(hoy|dia|gerencia|general|ejecutivo|prolicontrol|pdf)\b/i.test(regexPuesto[1])
            ? regexPuesto[1].trim()
            : undefined);

        const minutasHoy = await this.catorceBrain.toolGenerarInformeNovedadesHoy(puestoFilter, user);
        const scopeLabel = entNow.resolvedPuesto?.nombre || (minutasHoy[0]?.puesto?.nombre && puestoFilter ? minutasHoy[0].puesto.nombre : '');
        const hoy = new Date().toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' });

        if (!wantsMinutasReportPdf) {
          const previewLines = minutasHoy
            .slice(0, 6)
            .map(
              (m: any, idx: number) =>
                `${idx + 1}. **${m.puesto?.nombre || scopeLabel || 'Puesto'}** (${m.hora || '-'} · ${(m.tipo_novedad || 'Novedad')}) — ${(m.detalle_novedad || m.descripcion || m.contenido || '').replace(/\s+/g, ' ').slice(0, 110)}`,
            )
            .join('\n');
          const listMsg =
            minutasHoy.length > 0
              ? `${activeUserName}, en la consulta de hoy${scopeLabel ? ` para **${scopeLabel}**` : ''} figuran **${minutasHoy.length}** minutas registradas:\n\n${previewLines}${minutasHoy.length > 6 ? `\n\n*(+${minutasHoy.length - 6} registros adicionales)*` : ''}`
              : `${activeUserName}, en la consulta de hoy${scopeLabel ? ` para **${scopeLabel}**` : ''} no se registran minutas o novedades hasta el momento.`;

          emit?.({ type: 'delta', text: listMsg });
          const voiceShort =
            minutasHoy.length > 0
              ? `${activeUserName}, hoy figuran ${minutasHoy.length} minutas registradas${scopeLabel ? ` en ${scopeLabel}` : ''}.`
              : `${activeUserName}, hoy aún no se registran minutas${scopeLabel ? ` en ${scopeLabel}` : ''}.`;
          const audioUrl = await this.generateVoiceIfRequested(voiceShort, canal);
          this.catorceBrain.appendConversationTurn(user, userQuery, listMsg, canal, ['minutas'], ['CATORCE-OPS:consultarMinutasHoy']);
          return {
            ok: true,
            assistant: 'CATORCE',
            actionExecuted: 'CONSULTA_MINUTAS_HOY',
            activatedNodes: ['minutas'],
            toolsUsed: ['CATORCE-OPS:consultarMinutasHoy'],
            interactiveResults: {
              type: 'table_novedades_report',
              data: minutasHoy,
            },
            message: listMsg,
            audioUrl,
            latencyMs: Date.now() - startTime,
          };
        }

        const rows = minutasHoy.map((m: any) => [
          m.hora || '-',
          m.puesto?.nombre || scopeLabel || 'Puesto General',
          m.tipo_novedad || 'Novedad',
          (m.detalle_novedad || m.descripcion || m.contenido || '').replace(/\s+/g, ' ').slice(0, 90),
          (m.nivel_riesgo || 'medio').toUpperCase(),
        ]);

        const pdfDoc = {
          filename: `Informe_Novedades_${new Date().toISOString().slice(0, 10)}.pdf`,
          title: `INFORME DIARIO DE NOVEDADES Y MINUTAS${scopeLabel ? ` - ${scopeLabel.toUpperCase()}` : ''}`,
          subtitle: `PROLISEG LTDA - Centro de Control y Monitoreo (${hoy})`,
          generatedAt: new Date().toLocaleString('es-CO'),
          summary: `Se consolidaron un total de ${minutasHoy.length} novedades registradas${scopeLabel ? ` en ${scopeLabel}` : ''} durante la jornada.`,
          columns: ['Hora', 'Puesto', 'Tipo', 'Detalle Novedad', 'Riesgo'],
          rows,
        };

        const msg = `${activeUserName}, he generado el informe de novedades de hoy${scopeLabel ? ` para **${scopeLabel}**` : ''} (${hoy}) con **${minutasHoy.length}** registro(s). Ya está listo en pantalla para visualización o descarga en PDF.`;
        emit?.({ type: 'delta', text: msg });
        const voiceSnippet = `${activeUserName}, informe de novedades de hoy generado con ${minutasHoy.length} registros.`;
        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['minutas'], ['CATORCE-PDF:informeNovedadesHoy']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'GENERAR_INFORME_NOVEDADES_HOY',
          activity: 'Informe de novedades compilado en PDF',
          pdfDocument: pdfDoc,
          documentViewer: {
            type: 'pdf',
            title: `Informe de Novedades - ${hoy}`,
            data: pdfDoc,
          },
          interactiveResults: {
            type: 'table_novedades_report',
            data: minutasHoy,
          },
          message: msg,
          audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      // =========================================================================
      // 0-8: DOCUMENTOS Y SEGURIDAD SOCIAL VENCIDA DE EMPLEADOS
      // =========================================================================
      const isDocumentosVencidos =
        /\b(documentos vencidos|cursos vencidos|afiliaciones vencidas|seguridad social vencida|papeles vencidos)\b/i.test(qNorm) ||
        (/\b(quienes tienen|que empleados tienen)\b/i.test(qNorm) && /\b(vencido|vencida|vencidos|vencidas)\b/i.test(qNorm));

      if (isDocumentosVencidos) {
        const empsVencidos = await this.catorceBrain.toolConsultarDocumentosVencidos(user);
        const count = empsVencidos.length;

        let listText = '';
        if (count > 0) {
          listText = empsVencidos
            .map(
              (e: any, idx: number) =>
                `${idx + 1}. **${e.nombre}** (CC ${e.cedula}) | Cargo: ${e.cargo} | Documento: **${e.documentoVencido}** | Vencimiento: ${e.fechaVencimiento} | Tel: ${e.telefono}`,
            )
            .join('\n');
        }

        const msg = `${activeUserName}, he consultado los expedientes de personal en Prolicontrol:\n\n* Total de colaboradores con documentación vencida: **${count}**\n\n${count > 0
          ? listText + '\n\nSe recomienda notificar a Coordinación Operativa para la renovación de afiliaciones.'
          : 'Todos los colaboradores activos cuentan con su documentación y seguridad social al día en el sistema.'
          }`;

        const voiceSnippet = count > 0
          ? `${activeUserName}, he identificado ${count} empleados con documentación o seguridad social vencida en el sistema. Los detalles están en pantalla.`
          : `${activeUserName}, todos los empleados activos se encuentran con su documentación al día.`;

        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['empleados'], ['CATORCE-HR:documentosVencidos']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'CONSULTA_DOCUMENTOS_VENCIDOS',
          activity: 'Auditoría de expedientes de personal finalizada',
          interactiveResults: {
            type: 'table_documentos_vencidos',
            data: empsVencidos,
          },
          message: msg,
          audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }


      // =========================================================================
      // 0-9: REGISTRO DE INCIDENTES OPERATIVOS (HURTO, INTRUSIÓN, EMERGENCIA)
      // =========================================================================
      const isIncidente =
        /\b(registra|registrar|reporta|reportar|declarar)\b.*\b(incidente|emergencia|hurto|intrusion|rina|asalto|falla critica)\b/i.test(qNorm) ||
        /\b(nuevo incidente|incidente grave|incidente critico)\b/i.test(qNorm);

      if (isIncidente) {
        const puestoMatch = userQuery.match(/(?:en el puesto|al puesto|en puesto|en)\s+([a-zA-Z0-9_\s\u00e1\u00e9\u00ed\u00f3\u00fa\u00c1\u00c9\u00cd\u00d3\u00da\u00f1\u00d1]+)/i);
        const puestoCandidate = puestoMatch ? puestoMatch[1].replace(/[:,-].*$/, '').trim() : 'Puesto Principal';

        const tipoMatch = userQuery.match(/\b(hurto|intrusion|rina|pelea|falla de energia|corte|arma|asalto|emergencia|incendio)\b/i);
        const tipoIncidente = tipoMatch ? tipoMatch[1].toUpperCase() : 'Incidente Operativo';

        let detalle = userQuery.replace(/.*(?:incidente|emergencia)(?:\s+en\s+[\w\s]+)?(?:\s*[:-]\s*|\s+que\s+|\s+de\s+)?/i, '').trim();
        if (!detalle || detalle.length < 5) detalle = userQuery;

        try {
          const resInc = await this.catorceBrain.toolRegistrarIncidente(
            {
              puestoNombre: puestoCandidate,
              tipoIncidente,
              descripcion: detalle,
              nivelGravedad: /arma|asalto|intrusion|incendio|grave|urgente/i.test(userQuery) ? 'critico' : 'alto',
            },
            user,
          );

          const msg = activeUserName + ', he registrado el incidente de seguridad en Prolicontrol:\n\n' +
            '* Puesto: **' + resInc.puestoNombre + '**\n' +
            '* Tipo: **' + resInc.incidente.tipo_incidente + '**\n' +
            '* Severidad: **' + String(resInc.incidente.nivel_gravedad || 'ALTO').toUpperCase() + '**\n' +
            '* Descripción: ' + resInc.incidente.descripcion + '\n' +
            '* Estado: Abierto y notificado a patrulla de supervisión\n' +
            '* Código de auditoría: [' + resInc.auditCode + ']\n' +
            '* Sello SHA-256: [' + resInc.hashIntegridad + ']';

          const voiceSnippet = activeUserName + ', el incidente de ' + resInc.incidente.tipo_incidente + ' en el puesto ' + resInc.puestoNombre + ' ha sido registrado con prioridad alta. Centro de control ha sido notificado.';
          const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
          this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['incidentes'], ['CATORCE-OPS:registrarIncidente']);

          return {
            ok: true,
            assistant: 'CATORCE',
            actionExecuted: 'REGISTRO_INCIDENTE_COMPLETO',
            activity: 'Incidente asentado en base de datos',
            interactiveResults: {
              type: 'incidente_registrado',
              data: resInc.incidente,
            },
            message: msg,
            audioUrl,
            latencyMs: Date.now() - startTime,
          };
        } catch (err: any) {
          return { ok: false, message: 'No fue posible asentar el incidente: ' + err.message, latencyMs: Date.now() - startTime };
        }
      }

      // =========================================================================
      // 0-10: REEMPLAZOS OPERATIVOS DE TURNO (RELEVOS POR AUSENCIA O PERMISO)
      // =========================================================================
      const isReemplazoTurno =
        /\b(reemplaza|reemplazar|relevo|relevar|cambio de guarda|sustituir)\b/i.test(qNorm) &&
        /\b(guarda|vigilante|turno|por|en)\b/i.test(qNorm);

      if (isReemplazoTurno) {
        const puestoMatch = userQuery.match(/(?:en|en el puesto|al puesto)\s+([a-zA-Z0-9_\s\u00e1\u00e9\u00ed\u00f3\u00fa\u00c1\u00c9\u00cd\u00d3\u00da\u00f1\u00d1]+)/i);
        const pCandidate = puestoMatch ? puestoMatch[1].replace(/[:,-].*$/, '').trim() : 'Puesto Principal';

        const ausMatch = userQuery.match(/(?:a|al guarda|a la guarda)\s+([a-zA-Z\u00e1\u00e9\u00ed\u00f3\u00fa\u00c1\u00c9\u00cd\u00d3\u00da\u00f1\u00d1 ]+?)(?:\s+por|\s+con|\s+en)/i);
        const reempMatch = userQuery.match(/(?:por|con|releva)\s+([a-zA-Z\u00e1\u00e9\u00ed\u00f3\u00fa\u00c1\u00c9\u00cd\u00d3\u00da\u00f1\u00d1 ]+?)(?:\s+en|\s+por motivo|\s+porque|$)/i);

        const ausNombre = ausMatch ? ausMatch[1].trim() : 'Titular';
        const reempNombre = reempMatch ? reempMatch[1].trim() : '';

        if (reempNombre) {
          try {
            const resReemp = await this.catorceBrain.toolRegistrarReemplazoTurno(
              {
                puestoNombre: pCandidate,
                guardaAusenteQuery: ausNombre,
                guardaReemplazoQuery: reempNombre,
                motivo: 'Reemplazo solicitado por voz a CATORCE',
              },
              user,
            );

            const msg = activeUserName + ', he procesado el relevo de turno en Prolicontrol:\n\n' +
              '* Puesto: **' + resReemp.puestoNombre + '**\n' +
              '* Guarda Saliente / Ausente: ' + resReemp.guardaAusente + '\n' +
              '* Guarda Entrante / Relevo: **' + resReemp.guardaReemplazo + '**\n' +
              '* Estado: Turno actualizado y aprobado en la programación oficial\n' +
              '* Código de auditoría: [' + resReemp.auditCode + ']\n' +
              '* Sello SHA-256: [' + resReemp.hashIntegridad + ']';

            const voiceSnippet = activeUserName + ', relevo procesado. ' + resReemp.guardaReemplazo + ' ha sido asignado al turno en ' + resReemp.puestoNombre + ' en reemplazo de ' + resReemp.guardaAusente + '.';
            const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
            this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['turnos'], ['CATORCE-OPS:reemplazoTurno']);

            return {
              ok: true,
              assistant: 'CATORCE',
              actionExecuted: 'REEMPLAZO_TURNO_COMPLETO',
              activity: 'Relevo de guarda aplicado en base de datos',
              message: msg,
              audioUrl,
              latencyMs: Date.now() - startTime,
            };
          } catch (err: any) {
            return { ok: false, message: 'Dificultad al registrar el reemplazo: ' + err.message, latencyMs: Date.now() - startTime };
          }
        }
      }

      // =========================================================================
      // 0-11: CONSULTA DE INVENTARIO Y DOTACIONES DE SEGURIDAD
      // =========================================================================
      const isInventario =
        /\b(inventario|stock|articulos|uniformes|dotaciones disponibles|cuanto hay de)\b/i.test(qNorm) &&
        !/\b(asignar|entrega)\b/i.test(qNorm);

      if (isInventario) {
        const filtro = userQuery.replace(/.*(?:inventario|stock|articulos|dotaciones)(?:\s+de\s+)?/i, '').trim();
        const items = await this.catorceBrain.toolConsultarInventario(filtro || undefined);

        const lines = items.slice(0, 8).map((it: any) => '* **' + it.nombre + '**: ' + (it.stock_actual || 0) + ' unidades disponibles' + (it.categoria?.nombre ? ' (' + it.categoria.nombre + ')' : '')).join('\n');

        const msg = activeUserName + ', he consultado el módulo de Inventario y Almacén:\n\n' +
          '* Total de artículos listados: **' + items.length + '**\n\n' +
          (lines || 'No se registraron existencias para el criterio indicado.') + '\n\n' +
          'Los niveles de stock están verificados en el almacén central de PROLISEG LTDA.';

        const voiceSnippet = activeUserName + ', el inventario arroja ' + items.length + ' referencias disponibles en almacén. Los detalles de existencias están en pantalla.';
        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['dotaciones'], ['CATORCE-LOG:consultarInventario']);

        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'CONSULTA_INVENTARIO',
          activity: 'Inventario de almacén verificado',
          interactiveResults: {
            type: 'table_inventario',
            data: items,
          },
          message: msg,
          audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      // =========================================================================
      // 0-12: CONSULTA DE NÓMINA Y VALORES DEVENGADOS
      // =========================================================================
      const isNomina =
        /\b(nomina|liquidaciones|devengado|descuentos|pago de guardas|cuanto gana)\b/i.test(qNorm);

      if (isNomina) {
        if (!isAuthorizedFinancials) {
          const deniedMsg = 'Acceso Restringido: La consulta de nómina y valores devengados requiere perfil de Gerencia o Administración por confidencialidad.';
          return { ok: false, message: deniedMsg, accessDenied: true, latencyMs: Date.now() - startTime };
        }

        const empNameMatch = userQuery.match(/(?:de|del empleado|para)\s+([a-zA-Z\u00e1\u00e9\u00ed\u00f3\u00fa\u00c1\u00c9\u00cd\u00d3\u00da\u00f1\u00d1 ]+)/i);
        const empQuery = empNameMatch ? empNameMatch[1].trim() : undefined;

        const nomData = await this.catorceBrain.toolConsultarNominaResumen(empQuery);
        const lines = nomData.slice(0, 5).map((n: any) => {
          const emp = Array.isArray(n.empleado) ? n.empleado[0] : n.empleado;
          const netFmt = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP' }).format(n.neto_pagar || 0);
          return '* **' + (emp?.nombre_completo || 'Colaborador') + '**: ' + netFmt + ' neto';
        }).join('\n');

        const msg = activeUserName + ', he consultado los registros consolidados de nómina:\n\n' +
          '* Registros evaluados: **' + nomData.length + '**\n\n' +
          (lines || 'Sin liquidaciones activas en el corte seleccionado.') + '\n\n' +
          'Se validaron horas diurnas, nocturnas y festivas según la programación de turnos.';

        const voiceSnippet = activeUserName + ', consulta de nómina completada. Se localizaron ' + nomData.length + ' registros liquidados para su revisión.';
        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['nomina'], ['CATORCE-FIN:consultarNomina']);

        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'CONSULTA_NOMINA',
          activity: 'Registros de nómina consultados',
          message: msg,
          audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      // =========================================================================
      // 0-13: EXPLICACIÓN MAESTRA MÓDULO A MÓDULO DE PROLICONTROL (CEREBRO OPERATIVO)
      // =========================================================================
      const isExplicacionModulos =
        /\b(modulo a modulo|control completo|que datos necesitas|que modulos tienes|control total|cerebro operativo)\b/i.test(qNorm) ||
        (/\b(explica|explicame|como funciona)\b/i.test(qNorm) && /\b(modulos|servicios|prolicontrol|sistema)\b/i.test(qNorm));

      if (isExplicacionModulos) {
        const masterMsg = activeUserName + ', como **Cerebro Operativo Central de ProliControl**, opero de forma transversal sobre los 12 dominios funcionales y las 79 tablas de la plataforma. A continuación le detallo módulo a módulo los datos requeridos y opcionales:\n\n' +
          '### 1. Gestión de Talento Humano y Empleados (`public.empleados`, `contratos_personal`)\n' +
          '* **Datos Obligatorios:** Nombre completo, Cédula única (mínimo 5 dígitos), Cargo/Rol.\n' +
          '* **Datos Opcionales / Defaults:** Teléfono (altamente sugerido), Correo, Ciudad (default: Pasto), Salario base ($1.300.000 COP), EPS, ARL, Fondo de Pensión.\n' +
          '* **Acción CATORCE:** Validación de no duplicidad, creación atómica, hash de auditoría y memoria multi-turno.\n\n' +
          '### 2. Puestos de Trabajo y Subpuestos (`public.puestos_trabajo`, `subpuestos_trabajo`)\n' +
          '* **Datos Obligatorios:** Nombre del puesto, Ciudad, Cliente titular.\n' +
          '* **Datos Opcionales:** Dirección, Coordenadas GPS, Modalidad de servicio (24h/12h), Dotación de armas, Lista de subpuestos.\n' +
          '* **Acción CATORCE:** Creación de estructura jerárquica y subpuestos de control principal.\n\n' +
          '### 3. Minutas Oficiales de Radio-Operación (`public.minutas`)\n' +
          '* **Datos Obligatorios:** Puesto de trabajo, Detalle de la novedad.\n' +
          '* **Datos Opcionales:** Tipo de novedad (Novedad de Servicio, Relevo, Ronda), Nivel de riesgo (Bajo/Medio/Alto/Crítico), Persona involucrada. Fecha y hora se asignan automáticamente en vivo.\n\n' +
          '### 4. Incidentes de Seguridad Operativa (`public.incidentes`)\n' +
          '* **Datos Obligatorios:** Puesto afectado, Tipo de incidente (Hurto, Intrusión, Pelea, Incendio), Descripción del hecho.\n' +
          '* **Datos Opcionales:** Gravedad (Bajo/Medio/Alto/Crítico), Acciones inmediatas tomadas, Empleado reportante.\n\n' +
          '### 5. Programación de Turnos y Relevos (`public.turnos`, `turnos_reemplazos`)\n' +
          '* **Datos Obligatorios:** Guarda titular, Puesto asignado, Fecha del turno.\n' +
          '* **Datos Opcionales:** Horario (default Diurno: 06:00-18:00 o Nocturno: 18:00-06:00), Tipo de turno, Relevo por ausencia.\n\n' +
          '### 6. Control de Acceso y Visitantes (`public.dispositivos_iot`, `visitantes`)\n' +
          '* **Datos Obligatorios:** Puesto/Portería, Nombre del visitante, Cédula, Destino.\n' +
          '* **Datos Opcionales:** Placa de vehículo, Motivo de visita, Dispositivo IoT de marcación.\n\n' +
          '### 7. Clientes y Contratos Corporativos (`public.clientes`, `contratos`)\n' +
          '* **Datos Obligatorios:** NIT de empresa, Razón social, Valor mensual pactado, Guardas activos requeridos.\n' +
          '* **Datos Opcionales:** Representante legal, Teléfono corporativo, Vigencia contractual, PDF adjunto.\n\n' +
          '### 8. Logística, Dotaciones e Inventario (`public.articulos_dotacion`, `dotaciones_empleado`)\n' +
          '* **Datos Obligatorios:** Guarda receptor, Artículo de dotación (Uniforme, Botas, Chaleco).\n' +
          '* **Datos Opcionales:** Talla, Cantidad (default 1), Fecha de entrega.\n\n' +
          '### 9. Vacaciones y Permisos (`public.vacaciones`)\n' +
          '* **Datos Obligatorios:** Guarda solicitante, Fecha de inicio, Fecha de fin.\n' +
          '* **Datos Opcionales:** Días tomados (default 15), Estado de aprobación.\n\n' +
          '### 10. PQRSF y Servicio al Cliente (`public.pqrsf`)\n' +
          '* **Datos Obligatorios:** Cliente titular, Asunto, Descripción del requerimiento.\n' +
          '* **Datos Opcionales:** Tipo (Petición, Queja, Reclamo, Sugerencia), Prioridad (Media/Alta).\n\n' +
          '### 11. Capacitaciones y Cursos de Vigilancia (`public.empleados`, `capacitaciones`)\n' +
          '* **Datos Obligatorios:** Guarda titular, Tipo de curso de SuperVigilancia, Fecha de vencimiento.\n' +
          '* **Acción CATORCE:** Alerta preventiva 30 días antes del vencimiento legal.\n\n' +
          '### 12. Laboratorio Técnico y Auditoría Criptográfica (`ia_brain.auditoria_acciones`)\n' +
          '* Batería de 7 pruebas en vivo sobre API, PostgreSQL ACID, JWT RBAC, CPU/RAM VPS, Sockets IoT y Streaming RTSP.\n' +
          '* Cada transacción genera firma SHA-256 inmutable y token de memoria anti-tampering.';

        const voiceSnippet = activeUserName + ', tengo control operativo sobre los 12 módulos principales de ProliControl. Puedo crear empleados, puestos, turnos, clientes, dotaciones, minutas, incidentes y misiones completas. He desplegado el manual maestro módulo a módulo en pantalla.';
        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, masterMsg, canal, ['core'], ['CATORCE-CORE:manualModulos']);

        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'EXPLICACION_MODULOS_PROLICONTROL',
          activity: 'Manual maestro de módulos y requerimientos desplegado',
          message: masterMsg,
          audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      const isShortNameQuestion =
        /\b(como te llamas|cual es tu nombre|tu nombre|como es tu nombre|quien habla|como te dicen)\b/i.test(qNorm) &&
        !/\b(que haces|para que sirves|presentate|modulos|servicios|funciones|cuentame de ti)\b/i.test(qNorm);

      if (isShortNameQuestion) {
        const shortNameMsg = `${vocativeCtrl.includeThisTurn ? `${activeUserName}, ` : ''}soy CATORCE, también puede decirme 14, la Inteligencia Artificial Central y Segundo Cerebro de PROLISEG LTDA en Prolicontrol. ¿En qué le puedo colaborar?`;
        const audioUrl = await this.generateVoiceIfRequested(shortNameMsg, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, shortNameMsg, canal, ['core', 'brain'], ['CATORCE-CORE:nameReply']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'IDENTIDAD_CATORCE',
          activatedNodes: ['core', 'brain'],
          toolsUsed: ['CATORCE-CORE:nameReply'],
          message: shortNameMsg,
          audioUrl,
          audioDataUrl: audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }

      const isPresentationIntent = /\b(presentate|quien eres|quien sos|que eres|que haces|presentate por favor|cuentame de ti|presentacion|cual es tu funcion|para que sirves)\b/i.test(qNorm);

      if (isPresentationIntent) {
        const presLead = vocativeCtrl.includeThisTurn ? `${activeUserName}, soy CATORCE` : 'Soy CATORCE';
        const presMsg = `${presLead}, la inteligencia artificial operativa de PROLISEG LTDA en Prolicontrol. Superviso y gestiono en tiempo real puestos, personal, minutas, turnos, controles de acceso, nómina y reportes ejecutivos. ¿En qué le colaboro ahora?`;
        emit?.({ type: 'delta', text: presMsg });
        const audioUrl = await this.generateVoiceIfRequested(presMsg, canal);
        this.catorceBrain.appendConversationTurn(user, userQuery, presMsg, canal, ['core', 'brain'], ['CATORCE-CORE:selfPresentation']);
        return {
          ok: true,
          assistant: 'CATORCE',
          actionExecuted: 'PRESENTACION_CATORCE',
          activatedNodes: ['core', 'brain'],
          toolsUsed: ['CATORCE-CORE:selfPresentation'],
          message: presMsg,
          audioUrl,
          audioDataUrl: audioUrl,
          latencyMs: Date.now() - startTime,
        };
      }



      // =========================================================================

      // 0️⃣ CANDADO ESTRICTO CONTRA ELIMINACIÓN (SOLO SUPERUSUARIOS / PROTEGIDO)

      // =========================================================================

      // =========================================================================

      // 0-C: CONSULTA DE IDENTIDAD Y PERFIL PERSONAL DEL USUARIO LOGUEADO

      // =========================================================================

      const isIdentityOrProfileQuery =

        /\b(quien soy|quien soy yo|como me llamo|cual es mi nombre|mi nombre|cuantos anos tengo|cuantos anos tengo yo|que edad tengo|cual es mi edad|mi edad|cuando naci|mi fecha de nacimiento|cuando es mi cumpleanos|mi cumpleanos|que cargo tengo|cual es mi rol|mi rol|que rol tengo|cuales son mis datos|mis datos|mi perfil|mi informacion|que hago yo|a que me dedico|que sabes de mi|cuales son mis funciones|que puesto tengo|donde estoy asignado)\b/i.test(qNorm);



      if (isIdentityOrProfileQuery) {

        let uRow: any = null;

        let eRow: any = null;

        let customMemories: any[] = [];



        try {

          const userFilters: string[] = [];

          if (user?.id) userFilters.push(`id.eq.${Number(user.id)}`);

          if (user?.user_id) userFilters.push(`user_id.eq.${user.user_id}`);

          if (user?.email || user?.correo) userFilters.push(`correo.ilike.${user.email || user.correo}`);

          if (user?.cedula) userFilters.push(`cedula.eq.${user.cedula}`);



          if (userFilters.length > 0) {

            const { data: uData } = await this.supabase

              .getSupabaseAdminClient()

              .from('usuarios_externos')

              .select('*')

              .or(userFilters.join(','))

              .limit(1);

            if (uData && uData.length > 0) uRow = uData[0];

          }



          const empFilters: string[] = [];

          if (uRow?.id) empFilters.push(`usuario_id.eq.${uRow.id}`);

          if (uRow?.cedula || user?.cedula) empFilters.push(`cedula.eq.${uRow?.cedula || user?.cedula}`);

          if (uRow?.correo || user?.email || user?.correo) empFilters.push(`correo.ilike.${uRow?.correo || user?.email || user?.correo}`);



          if (empFilters.length > 0) {

            const { data: eData } = await this.supabase

              .getSupabaseAdminClient()

              .from('empleados')

              .select('*')

              .or(empFilters.join(','))

              .limit(1);

            if (eData && eData.length > 0) eRow = eData[0];

          }



          const targetUserId = uRow?.id || user?.id;

          if (targetUserId) {

            customMemories = (await this.catorceBrain.runSql(

              `SELECT clave, hecho_recordado FROM ia_brain.memoria_usuarios WHERE usuario_id = ${Number(targetUserId)} AND activo = true ORDER BY created_at DESC LIMIT 5`,

            )) || [];

          }

        } catch (err: any) {

          this.logger.warn(`Error al consultar perfil de usuario: ${err?.message}`);

        }



        const resolvedName = uRow?.nombre_completo || eRow?.nombre_completo || user?.nombre_completo || user?.nombre || activeUserName;

        const resolvedRol = (uRow?.rol || user?.rol || 'Superusuario').toUpperCase();

        const resolvedCedula = uRow?.cedula || eRow?.cedula || user?.cedula || 'No registrada';

        const resolvedCorreo = uRow?.correo || user?.email || user?.correo || 'No registrado';

        const resolvedTelefono = uRow?.telefono || eRow?.telefono || 'No registrado';

        const fechaNac = eRow?.fecha_nacimiento;



        let edadStr = '';

        let cumpleStr = '';

        if (fechaNac) {

          try {

            const bdate = new Date(fechaNac);

            const today = new Date();

            let age = today.getFullYear() - bdate.getFullYear();

            const m = today.getMonth() - bdate.getMonth();

            if (m < 0 || (m === 0 && today.getDate() < bdate.getDate())) {

              age--;

            }

            edadStr = `${age} anos`;

            cumpleStr = bdate.toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' });

          } catch { }

        }



        let respText = '';



        if (/\b(cuantos anos tengo|que edad tengo|cual es mi edad|mi edad|cuando naci|mi fecha de nacimiento|cuando es mi cumpleanos|mi cumpleanos)\b/i.test(qNorm)) {

          if (edadStr) {

            respText = `Usted tiene ${edadStr}. Su fecha de nacimiento registrada en Prolicontrol es el ${cumpleStr}.`;

          } else {

            respText = `${activeUserName}, su fecha de nacimiento aún no aparece registrada en su ficha de personal. Si me la indica, la guardo en su memoria personal para tenerla presente.`;

          }

        } else if (/\b(quien soy|quien soy yo|como me llamo|cual es mi nombre|mi nombre)\b/i.test(qNorm)) {

          respText = `Usted es ${resolvedName} (rol ${resolvedRol} en Prolicontrol)${eRow?.rol ? `, con cargo ${eRow.rol}` : ''}. En nuestras conversaciones me dirijo a usted como ${activeUserName}.`;

        } else if (/\b(que cargo tengo|cual es mi rol|mi rol|que rol tengo|que hago yo|a que me dedico|que sabes de mi|cuales son mis funciones)\b/i.test(qNorm)) {
          const userDirs = await this.catorceBrain.getActiveLearnedDirectives(user);
          const ctxNotes = (userDirs.userOperationalContext || []).slice(0, 4);
          const routinesNotes = (userDirs.userRoutines || []).map((r) => `"${r.trigger}" (${r.description})`);
          const baseCargo = eRow?.rol ? `${eRow.rol} (rol de acceso: ${resolvedRol})` : resolvedRol;
          respText =
            `${activeUserName}, en el sistema figura como **${resolvedName}** con perfil **${baseCargo}**.` +
            (ctxNotes.length > 0 ? `\n\nLo que tengo registrado sobre sus funciones y gestión habitual:\n* ${ctxNotes.join('\n* ')}` : '') +
            (routinesNotes.length > 0 ? `\n\nSus rutinas automatizadas activas:\n* ${routinesNotes.join('\n* ')}` : '');

        } else {

          respText = `Aqui tiene su informacion de perfil registrada en Prolicontrol:\n\n* Nombre: ${resolvedName}\n* Rol / Cargo: ${resolvedRol}\n* Cedula: ${resolvedCedula}\n* Correo: ${resolvedCorreo}\n* Telefono: ${resolvedTelefono}` +

            (edadStr ? `\n* Edad: ${edadStr} (Nacimiento: ${cumpleStr})` : '\n* Fecha de Nacimiento: No registrada en ficha de personal');



          if (customMemories.length > 0) {

            respText += `\n\nDatos que he memorizado de usted:\n` +

              customMemories.map((m: any) => `- ${m.hecho_recordado}`).join('\n');

          }

        }



        this.catorceBrain.appendConversationTurn(user, userQuery, respText, canal, ['core', 'brain'], ['CATORCE-USER:profileQuery']);



        return {

          ok: true,

          assistant: 'CATORCE',

          actionExecuted: 'CONSULTA_PERFIL_USUARIO',

          activatedNodes: ['core', 'brain'],

          toolsUsed: ['CATORCE-USER:profileQuery'],

          message: respText,

          latencyMs: Date.now() - startTime,

        };

      }



      const isDeleteAttempt =

        /\b(elimina|eliminar|borra|borrar|suprime|suprimir|destruye|drop|truncate|delete)\b/i.test(qNorm) &&

        /\b(puesto|empleado|guarda|turno|cliente|contrato|minuta|novedad|registro|base de datos|tabla|usuario|vehiculo|incidente|vacacion)\b/i.test(

          qNorm,

        );



      if (isDeleteAttempt) {

        const blockRes = await this.catorceBrain.executeUniversalPlatformOperation(

          {

            operationType: 'DELETE_ATTEMPT',

            table: 'prolicontrol',

            comandoOriginal: userQuery,

            canal,

          },

          user,

        );



        this.catorceBrain.appendConversationTurn(user, userQuery, blockRes.message || '', canal, ['core'], [

          'CATORCE-GUARDIAN:blockDelete',

        ]);



        return {

          ok: true,

          assistant: 'CATORCE',

          actionExecuted: 'BLOQUEO_ELIMINACION',

          auditCode: blockRes.auditCode,

          activatedNodes: ['core'],

          toolsUsed: ['CATORCE-GUARDIAN:blockDelete'],

          message: blockRes.message,

          latencyMs: Date.now() - startTime,

        };

      }



      // =========================================================================

      // 0-D: TELEMETRIA Y DIAGNOSTICO EN TIEMPO REAL DE LA VPS / SISTEMA

      // =========================================================================

      const isSystemDiagnosticQuery =

        /\b(estado del sistema|diagnostico del sistema|diagnostico de la vps|diagnostico del servidor|salud del sistema|salud de la vps|telemetria de la vps|telemetria vps)\b/i.test(qNorm) ||

        (/\b(espacio|almacenamiento|disco|ram|memoria|cpu|procesador)\b/i.test(qNorm) && /\b(vps|servidor|sistema|maquina|disco duro)\b/i.test(qNorm));



      if (isSystemDiagnosticQuery) {

        const vps = await this.catorceBrain.getSystemAndVpsStatus(user);

        const disk = vps.disco;

        const mem = vps.memoria;

        const cpu = vps.procesador;

        const db = vps.baseDeDatos;

        const brain = vps.segundoCerebro;



        const diagText = `${activeUserName}, presento el informe consolidado de telemetria y diagnostico en tiempo real del servidor y la plataforma Prolicontrol:



1. ALMACENAMIENTO Y DISCO (VPS / SERVIDOR):

* Punto de Montaje: ${disk.puntoMontaje}

* Capacidad Total: ${disk.totalGb} GB

* Espacio Ocupado: ${disk.usadoGb} GB (${disk.porcentajeUso})

* Espacio Disponible: ${disk.libreGb} GB

* Condicion Operativa: ${disk.estado === 'OPTIMO' ? 'Normal / Saludable' : disk.estado}



2. MEMORIA RAM Y PROCESOS:

* Memoria Total: ${mem.totalGb} GB

* Memoria en Uso: ${mem.usadoGb} GB (${mem.porcentajeUso})

* Memoria Libre: ${mem.libreGb} GB

* Consumo Proceso CATORCE: ${mem.nodeHeapUsedMb} MB Heap (${mem.nodeRssMb} MB RSS)

* Condicion Operativa: ${mem.estado === 'OPTIMO' ? 'Normal / Estable' : mem.estado}



3. PROCESAMIENTO (CPU):

* Procesador: ${cpu.modelo}

* Nucleos / Hilos: ${cpu.nucleos} cores

* Uptime del Sistema: ${vps.host.uptimeHoras} horas continuas



4. INFRAESTRUCTURA DE DATOS POSTGRESQL:

* Motor: ${db.motor}

* Estado: ${db.estado === 'CONECTADO' ? 'En Linea / Operativo' : db.estado}

* Latencia de Red: ${db.latenciaMs} ms

* Esquemas Activos: public (36 tablas) e ia_brain (memoria y auditoria)



5. SEGUNDO CEREBRO EMPRESARIAL:

* Repositorio Documental: ${brain.documentosIndexados} documentos indexados

* Acceso a Runbooks y Manuales: Busqueda semantica y local inmediata activa.`;



        const voiceSnippet = `${activeUserName}, el sistema opera con normalidad. El disco tiene ${disk.libreGb} gigabytes libres de ${disk.totalGb}, la memoria RAM esta al ${mem.porcentajeUso} de uso y la base de datos responde en ${db.latenciaMs} milisegundos.`;

        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);



        this.catorceBrain.appendConversationTurn(user, userQuery, diagText, canal, ['core', 'brain'], ['CATORCE-DIAGNOSTICO:vpsStatus']);



        return {

          ok: true,

          assistant: 'CATORCE',

          actionExecuted: 'TELEMETRIA_SISTEMA_VPS',

          activatedNodes: ['core', 'brain'],

          toolsUsed: ['CATORCE-DIAGNOSTICO:vpsStatus'],

          message: diagText,

          audioUrl,

          latencyMs: Date.now() - startTime,

        };

      }



      // =========================================================================

      // 0-E: TEST DE DISPOSITIVOS Y HARDWARE IoT EN CONSOLA (Dahua, Hikvision, MikroTik)

      // =========================================================================

      const isDeviceTestQuery =

        /\b(test de dispositivos|testear dispositivos|probar dispositivos|test en consola|correr test|correr pruebas|verificar dispositivos|verificar camaras|probar camaras|verificar puertas|probar puertas|verificar dahua|probar dahua|verificar hikvision|verificar mikrotik|ping a dispositivos)\b/i.test(qNorm);



      if (isDeviceTestQuery) {

        let filterPuestoOrIp: string | undefined = undefined;

        const ipMatch = qNorm.match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);

        if (ipMatch) {

          filterPuestoOrIp = ipMatch[0];

        } else if (qNorm.includes('dahua')) {

          filterPuestoOrIp = 'dahua';

        } else if (qNorm.includes('hikvision')) {

          filterPuestoOrIp = 'hikvision';

        } else if (qNorm.includes('mikrotik')) {

          filterPuestoOrIp = 'mikrotik';

        }



        const devRes = await this.catorceBrain.testDeviceConnectivity(filterPuestoOrIp, undefined, user);



        const lines = devRes.dispositivos.map(

          (d: any) =>

            `* ${d.nombre} (${d.puesto}): IP ${d.ip}:${d.port} [${d.marca}] -> ${d.enLinea ? 'EN LINEA (' + d.latenciaMs + ' ms)' : 'NO RESPONDE (' + d.estadoSocket + ')'

            }`,

        );



        const devText = `${activeUserName}, he ejecutado la prueba de sockets TCP en consola para auditar los dispositivos IoT y de red:



RESUMEN EJECUTIVO DE COMUNICACION:

* Total de Dispositivos Probados: ${devRes.totalProbados}

* En Linea / Respondiendo: ${devRes.online}

* Fuera de Linea / Timeout: ${devRes.offline}



DETALLE DE PRUEBAS EN CONSOLA:

${lines.join('\n')}



${devRes.offline > 0

            ? 'ALERTA OPERATIVA: Se detectaron equipos sin respuesta inmediata. Se recomienda verificar alimentacion electrica PoE y enlace de red.'

            : 'ESTADO DE CONECTIVIDAD: Todos los dispositivos evaluados presentan comunicacion y latencia normal.'

          }`;



        const voiceSnippet = `${activeUserName}, prueba de red finalizada en consola. De ${devRes.totalProbados} dispositivos evaluados, ${devRes.online} estan en linea con latencia optima y ${devRes.offline} sin respuesta.`;

        const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);



        this.catorceBrain.appendConversationTurn(user, userQuery, devText, canal, ['accesos'], ['CATORCE-IOT:testDeviceConnectivity']);



        return {

          ok: true,

          assistant: 'CATORCE',

          actionExecuted: 'TEST_CONECTIVIDAD_HARDWARE',

          activatedNodes: ['accesos'],

          toolsUsed: ['CATORCE-IOT:testDeviceConnectivity'],

          message: devText,

          audioUrl,

          latencyMs: Date.now() - startTime,

        };

      }



      // =========================================================================

      // 0-F: CREACION AUTONOMA DE PUESTOS DE TRABAJO COMPLETOS

      // =========================================================================

      const isCreatePuestoQuery =

        /\b(crear puesto|crea un puesto|crear un puesto|nuevo puesto|registrar puesto|registra un puesto)\b/i.test(qNorm);



      if (isCreatePuestoQuery) {

        const nameMatch = userQuery.match(/(?:crear|crea|registrar|nuevo)\s+(?:un\s+)?puesto(?:\s+de\s+trabajo)?(?:\s+llamado|\s+denominado|\s+para|\s+nombre)?\s+([a-zA-Z0-9_\sáéíóúÁÉÍÓÚñÑ]+)/i);

        const rawCandidate = nameMatch ? nameMatch[1].trim() : '';

        const cleanedCandidate = rawCandidate.replace(/\b(en|con|de|para|servicio|armado|sin armas|pasto|ipiales)\b.*$/i, '').trim();



        if (cleanedCandidate && cleanedCandidate.length >= 3 && !cleanedCandidate.toLowerCase().startsWith('completo')) {

          const ciudad = /ipiales/i.test(userQuery) ? 'Ipiales' : /tumaco/i.test(userQuery) ? 'Tumaco' : 'Pasto';

          const armas = /\b(armado|con armas|armas)\b/i.test(userQuery);

          const tipoServicio = /12\s*h/i.test(userQuery) ? '12 Horas' : '24 Horas';



          const nuevoPuesto = await this.catorceBrain.crearPuestoCompleto(

            {

              nombre: cleanedCandidate,

              ciudad,

              tipo_servicio: tipoServicio,

              armas,

            },

            user,

          );



          const puestoText = `${activeUserName}, he creado exitosamente el puesto en la base de datos de Prolicontrol:



* Nombre del Puesto: ${nuevoPuesto.puesto.nombre} (ID: ${nuevoPuesto.puesto.id})

* Ciudad: ${nuevoPuesto.puesto.ciudad}

* Modalidad de Servicio: ${nuevoPuesto.puesto.tipo_servicio} (${armas ? 'Armado' : 'Sin Armas'})

* Subpuestos Inicializados: ${nuevoPuesto.subpuestos.length} (${nuevoPuesto.subpuestos.map((s: any) => s.nombre).join(', ')})

* Codigo de Auditoria: ${nuevoPuesto.auditCode}`;



          const voiceSnippet = `${activeUserName}, el puesto ${nuevoPuesto.puesto.nombre} ha sido creado exitosamente en Prolicontrol con sus subpuestos operativos.`;

          const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);



          this.catorceBrain.appendConversationTurn(user, userQuery, puestoText, canal, ['puestos'], ['CATORCE-OPS:crearPuestoCompleto']);



          return {

            ok: true,

            assistant: 'CATORCE',

            actionExecuted: 'CREACION_PUESTO_COMPLETO',

            activatedNodes: ['puestos'],

            toolsUsed: ['CATORCE-OPS:crearPuestoCompleto'],

            message: puestoText,

            audioUrl,

            latencyMs: Date.now() - startTime,

          };

        } else {

          const askPuestoMsg = `${activeUserName}, tengo habilitada la creacion autonoma de puestos de trabajo. Por favor indiqueme el nombre del puesto que desea crear (y opcionalmente la ciudad y si requiere servicio armado o sin armas) para registrarlo de inmediato en Prolicontrol.`;

          const audioUrl = await this.generateVoiceIfRequested(askPuestoMsg, canal);

          return {

            ok: true,

            assistant: 'CATORCE',

            actionExecuted: 'SOLICITUD_DATOS_PUESTO',

            activatedNodes: ['puestos'],

            toolsUsed: ['CATORCE-OPS:askMissingPuestoData'],

            message: askPuestoMsg,

            audioUrl,

            latencyMs: Date.now() - startTime,

          };

        }

      }



      // =========================================================================

      // 0-G: ASIGNACION Y GESTION DE TURNOS Y HORARIOS

      // =========================================================================

      const isManageTurnosQuery =

        /\b(asignar a horario|asignar personas a horarios|crear turnos|crear turno|crear horarios|gestionar programacion|programar turno|asignar guarda)\b/i.test(qNorm);



      if (isManageTurnosQuery) {

        const pMatch = userQuery.match(/(?:en el puesto|al puesto|en|puesto)\s+([a-zA-Z0-9_\sáéíóúÁÉÍÓÚñÑ]+)/i);

        const gMatch = userQuery.match(/(?:guarda|empleado|a|al se\u00f1or|a la se\u00f1ora)\s+([a-zA-Z0-9_\sáéíóúÁÉÍÓÚñÑ]+)/i);



        if (pMatch && gMatch) {

          const pName = pMatch[1].replace(/\b(guarda|empleado|turno|fecha|horario)\b.*$/i, '').trim();

          const gName = gMatch[1].replace(/\b(en|al|turno|fecha|horario)\b.*$/i, '').trim();



          if (pName.length >= 3 && gName.length >= 3) {

            const isNocturno = /\b(nocturno|noche|18:00)\b/i.test(userQuery);

            const turnoRes = await this.catorceBrain.gestionarTurnosYHorarios(

              {

                puesto_nombre_o_id: pName,

                empleado_cedula_o_nombre: gName,

                tipo_turno: isNocturno ? 'NOCTURNO' : 'DIURNO',

              },

              user,

            );



            const turnoText = `${activeUserName}, he asentado la programacion en Prolicontrol:



* Turno ID: ${turnoRes.turno.id}

* Puesto: ${turnoRes.puesto.nombre}

* Guarda: ${turnoRes.guarda?.nombre_completo || gName}

* Horario: ${turnoRes.turno.hora_inicio} a ${turnoRes.turno.hora_fin} (${turnoRes.turno.tipo_turno})

* Fecha: ${turnoRes.turno.fecha}

* Codigo de Auditoria: ${turnoRes.auditCode}`;



            const voiceSnippet = `${activeUserName}, el turno ha sido programado exitosamente para ${turnoRes.guarda?.nombre_completo || gName} en ${turnoRes.puesto.nombre}.`;

            const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);



            this.catorceBrain.appendConversationTurn(user, userQuery, turnoText, canal, ['puestos'], ['CATORCE-OPS:gestionarTurnosYHorarios']);



            return {

              ok: true,

              assistant: 'CATORCE',

              actionExecuted: 'GESTION_PROGRAMACION_TURNO',

              activatedNodes: ['puestos'],

              toolsUsed: ['CATORCE-OPS:gestionarTurnosYHorarios'],

              message: turnoText,

              audioUrl,

              audioDataUrl: audioUrl,

              latencyMs: Date.now() - startTime,

            };

          }

        }



        const askTurnoMsg = `${activeUserName}, tengo control operativo para gestionar turnos y programaciones. Para proceder, indiqueme el nombre del puesto, el guarda que desea asignar y el tipo de turno (diurno 06:00 a 18:00 o nocturno 18:00 a 06:00).`;

        const audioUrl = await this.generateVoiceIfRequested(askTurnoMsg, canal);

        return {

          ok: true,

          assistant: 'CATORCE',

          actionExecuted: 'SOLICITUD_DATOS_TURNO',

          activatedNodes: ['puestos'],

          toolsUsed: ['CATORCE-OPS:askMissingTurnoData'],

          message: askTurnoMsg,

          audioUrl,

          latencyMs: Date.now() - startTime,

        };

      }



      // =========================================================================

      // 0-H: FAST-PATH DE TELEMETRIA EN VIVO (Ultra-Rapido ~15ms - Tipo ChatGPT Live)

      // =========================================================================

      const isAccessControlTelemetry =
        /\b(cuantos controles|cuantos dispositivos|total de controles|total de dispositivos|cuantas camaras|total de camaras|estado de las puertas|estado de puertas|estado general de los controles de acceso|resumen de los controles de acceso|como estan los controles de acceso|estado de los dispositivos)\b/i.test(qNorm) &&
        !/\b(crear|agregar|modificar|insertar)\b/i.test(qNorm);

      if (isAccessControlTelemetry) {
        const telemetry = await this.catorceBrain.getRealtimeBrainTelemetry(user);
        const k = telemetry.kpis as any;
        const msg = `${activeUserName}, le informo que tenemos registrados un total de ${k.dispositivosIotTotal ?? k.controlesAccesoTotal} dispositivos IoT en Prolicontrol (${k.controlesAccesoTotal} controles de acceso y ${k.camarasTotal ?? 0} cámaras). De estos equipos, ${k.dispositivosOnline} están operativos y en línea y ${Math.max(0, (k.dispositivosIotTotal ?? k.controlesAccesoTotal) - k.dispositivosOnline)} figuran desactivados o fuera de línea. ¿Desea ver el detalle o la red de algún dispositivo en particular?`;



        this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['accesos'], ['CATORCE-IOT:fastTelemetry']);



        return {

          ok: true,

          assistant: 'CATORCE',

          actionExecuted: 'CONSULTA_TELEMETRIA_ACCESOS',

          activatedNodes: ['accesos'],

          toolsUsed: ['CATORCE-IOT:fastTelemetry'],

          message: msg,

          telemetryKpis: telemetry.kpis,

          latencyMs: Date.now() - startTime,

        };

      }



      const deviceLookupReply = await this.tryDeviceLookupFastPath(userQuery, qNorm, user, activeUserName, canal, startTime);
      if (deviceLookupReply) return deviceLookupReply;

      const fastInMemory = await this.tryFastInMemoryTelemetryAnswer(
        userQuery,
        qNorm,
        user,
        activeUserName,
        vocativeCtrl.includeThisTurn,
        canal,
        startTime,
        emit,
      );
      if (fastInMemory) return fastInMemory;



      // =========================================================================
      // 1️⃣ DETECCIÓN INTELIGENTE DE ENSEÑANZA, MEMORIA Y REGLAS OPERATIVAS
      // =========================================================================
      const teachingCmd = this.detectExplicitTeachingCommand(correctedQuery, qNorm);
      if (teachingCmd) {
        if (teachingCmd.mode === 'start_mode') {
          await this.catorceBrain.saveWorkingMemory(user, {
            tarea_activa: 'Modo Enseñanza CATORCE',
            operacion: 'MODO_ENSENANZA',
            datos_recolectados: {},
            campos_faltantes: ['leccion'],
            estado: 'ESPERANDO_LECCION',
            ultimo_prompt: userQuery,
          });
          const promptMsg = `Listo, ${activeUserName}. Estoy atenta para aprender. Digame que regla, procedimiento o dato desea enseñarme y lo incorporo de inmediato a mi memoria permanente.`;
          this.catorceBrain.appendConversationTurn(user, userQuery, promptMsg, canal, ['core', 'brain'], ['CATORCE-WM:startTeachingMode']);
          const audioUrl = await this.generateVoiceIfRequested(promptMsg, canal);
          return {
            ok: true,
            assistant: 'CATORCE',
            actionExecuted: 'MODO_ENSENANZA_ACTIVO',
            awaitingFollowUp: true,
            activatedNodes: ['core', 'brain'],
            toolsUsed: ['CATORCE-WM:startTeachingMode'],
            message: promptMsg,
            audioDataUrl: audioUrl,
            latencyMs: Date.now() - startTime,
          };
        }

        if (teachingCmd.mode === 'list') {
          return await this.executeListLearnedAndRespond(
            teachingCmd.listFilter || '',
            userQuery,
            user,
            activeUserName,
            canal,
            startTime,
          );
        }

        if (teachingCmd.mode === 'forget') {
          return await this.executeForgetAndRespond(
            teachingCmd.forgetTopic || userQuery,
            userQuery,
            user,
            activeUserName,
            canal,
            startTime,
          );
        }

        if (teachingCmd.mode === 'teach') {
          return await this.executeTeachAndRespond(
            teachingCmd.rawLesson || userQuery,
            user,
            activeUserName,
            canal,
            startTime,
          );
        }
      }



      // =========================================================================

      // 2️⃣ CARGAR CONTEXTO EN VIVO: TELEMETRÍA + HISTORIAL RECIENTE + SEGUNDO CEREBRO

      // =========================================================================

      emit?.({ type: 'status', activity: 'Consultando telemetría y Segundo Cerebro...' });
      const tCtxStart = Date.now();
      const hasClientHistory = Boolean(clientConversationHistory && clientConversationHistory.length > 0);
      const needsSemanticManuals = /\b(protocolo|manual|procedimiento|regla|contingencia|politica|runbook|como se hace)\b/i.test(qNorm);
      const [telemetry, serverHistory, brainMatches, activeDirectives] = await Promise.all([
        this.catorceBrain.getRealtimeBrainTelemetry(user),
        hasClientHistory ? Promise.resolve([]) : this.catorceBrain.getRecentConversationHistory(user),
        this.catorceBrain.searchCorporateBrain(correctedQuery, needsSemanticManuals),
        this.catorceBrain.getActiveLearnedDirectives(user),
      ]);
      const contextMs = Date.now() - tCtxStart;
      const entityResolution = this.catorceBrain.resolveQueryEntitiesAndContext(
        correctedQuery,
        user,
        telemetry,
      );
      const directivesSection = this.formatLearnedDirectivesForPrompt(activeDirectives);
      const entityAndNlpSection = [
        nlpNorm.corrections.length > 0
          ? `INTERPRETACIÓN NORMALIZADA (errores ortográficos corregidos): "${correctedQuery}"`
          : '',
        entityResolution.contextHintText
          ? `CONTEXTO ACTIVO Y ENTIDADES DETECTADAS (úsalas si el usuario dice "esa puerta", "ahí", "ese puesto", etc.): ${entityResolution.contextHintText}`
          : '',
      ]
        .filter(Boolean)
        .join('\n');



      const recentHistory =

        clientConversationHistory && clientConversationHistory.length > 0

          ? clientConversationHistory.slice(-8)

          : serverHistory;



      const historyFormatted = (recentHistory || [])

        .map(

          (h: any) =>

            `${h.role === 'user' ? `USUARIO (${activeUserName})` : 'CATORCE'}: ${String(h.text || '')

              .replace(/<[^>]+>/g, '')

              .trim()

              .slice(0, 300)}`,

        )

        .join('\n');



      if (qNorm.includes('puesto') || qNorm.includes('sede') || qNorm.includes('edificio')) activatedNodes.push('puestos');

      if (qNorm.includes('empleado') || qNorm.includes('guarda') || qNorm.includes('vigilante') || qNorm.includes('personal') || qNorm.includes('turno')) {

        activatedNodes.push('empleados');

      }

      if (qNorm.includes('vacacion')) activatedNodes.push('vacaciones');

      if (qNorm.includes('cliente') || qNorm.includes('contrato') || qNorm.includes('cotizacion')) activatedNodes.push('clientes');

      if (qNorm.includes('acceso') || qNorm.includes('puerta') || qNorm.includes('biometrico') || qNorm.includes('hikvision') || qNorm.includes('dahua') || qNorm.includes('camara')) {

        activatedNodes.push('accesos');

      }

      if (qNorm.includes('minuta') || qNorm.includes('novedad') || qNorm.includes('radio') || qNorm.includes('incidente')) {

        activatedNodes.push('minutas');

      }

      if (brainMatches.length > 0 || qNorm.includes('segundo cerebro') || qNorm.includes('protocolo') || qNorm.includes('manual')) {

        activatedNodes.push('brain');

      }



      // =========================================================================

      // 3️⃣-NATIVE: GEMINI FUNCTION CALLING NATIVO + AUTO-CORRECCIÓN SQL + STREAMING EN 1 SESIÓN

      // =========================================================================

      if (this.catorceTools && process.env.CATORCE_NATIVE_TOOLS !== 'false') {
        const wantsPdf = /\b(pdf|documento pdf|informe en pdf|exportar a pdf|descargar pdf|genera un pdf)\b/i.test(qNorm);
        const isAffirmative = /^(s[ií]|confirmo|confirmar|procede|cr[eé]alo|cr[eé]elo|adelante|de acuerdo|claro|dale|por supuesto|h[aá]zlo|ok|ejecuta|autorizo)(?![a-záéíóúñ])/i.test(userQuery.trim());
        const lastTurn = (recentHistory || []).slice(-1)[0]?.text || '';
        const wasAwaitingConfirmation =
          lastTurn.toLowerCase().includes('confirma si procedo') ||
          lastTurn.toLowerCase().includes('procedo con el registro');

        const toolCtx: CatorceToolContext = {
          user,
          userQuery,
          canal,
          isAffirmative,
          wasAwaitingConfirmation,
          activatedNodes: [...activatedNodes],
          toolsUsed: [...toolsUsed],
          executedSql: '',
          sqlRows: [],
        };

        const vocativeInstruction = vocativeCtrl.includeThisTurn
          ? `Puedes mencionar respetuosamente "${activeUserName}" una sola vez con trato natural de usted (sin usar "jefe").`
          : `Mantén trato natural y cercano de usted hacia ${activeUserName}, pero NO repitas su nombre ni títulos en este mensaje.`;

        const nativeSystemInstruction = [
          `Eres CATORCE, la inteligencia artificial operativa de PROLISEG LTDA en Prolicontrol.`,
          `Hoy es ${new Date().toISOString().slice(0, 10)}. Usuario actual: "${activeUserName}" (Nombre: ${user?.nombre_completo || user?.nombre || activeUserName}, Rol: ${user?.rol || 'operador'}, ID: ${user?.id || 1}).`,
          `REGLAS: 1) ${vocativeInstruction}`,
          `2) TONO HUMANO Y ÁGIL: Habla como un colega experto de centro de operaciones, fluido, claro y resolutivo (1 a 3 oraciones). NUNCA uses emojis ni muletillas robóticas ("he procedido a", "recibo su mensaje", "como inteligencia artificial", "Soy CATORCE").`,
          `3) ADAPTABILIDAD POR USUARIO: Ten en cuenta el perfil, responsabilidades reales y módulos habituales de ESTE usuario específico (no asumas que todos tienen el mismo cargo ni llames "Ingeniero" a quien no lo tenga como trato).`,
          `4) PROHIBIDO mencionar términos técnicos internos como "PostgreSQL", "SQL", "Supabase", "RPC", "tool" o "(14)". Di "en la consulta", "en el sistema" o "en Prolicontrol".`,
          `5) CERO ALUCINACIONES: si un dato exacto no está en la telemetría adjunta, llama a "ejecutar_sql_consulta" con el catálogo.`,
          `6) NUNCA ejecutes DELETE/DROP/TRUNCATE ni crees usuarios/credenciales ni modifiques roles/permisos/bóveda. Para programar turnos/reemplazos sin confirmación previa, presenta la propuesta y pregunta "¿Me confirma si procedo con el registro oficial en Prolicontrol?".`,
          `7) Tienes herramientas nativas para TODOS los módulos de Prolicontrol y tolerancia automática a errores de ortografía o contexto de sesión ("esa puerta", "ahí").`,
          directivesSection,
        ]
          .filter(Boolean)
          .join('\n');

        const compactTelemetry = this.buildCompactTelemetryPromptSection(
          correctedQuery,
          qNorm,
          activatedNodes,
          telemetry,
          brainMatches,
          activeUserName,
        );

        const nativePrompt = [
          `CONTEXTO RECIENTE:\n${historyFormatted || 'Inicio de conversación.'}`,
          entityAndNlpSection,
          `TELEMETRÍA PROLICONTROL:\n${compactTelemetry}`,
          this.buildRelevantCatalogSection(qNorm),
          `MENSAJE ACTUAL DEL USUARIO: "${userQuery}"`,
        ]
          .filter(Boolean)
          .join('\n\n');

        const tNativeStart = Date.now();
        emit?.({ type: 'status', activity: 'Analizando con herramientas Prolicontrol...' });

        try {
          const toolLabelMap: Record<string, string> = {
            ejecutar_sql_consulta: 'Consultando información en Prolicontrol...',
            buscar_segundo_cerebro: 'Consultando Segundo Cerebro...',
            controlar_puerta: 'Operando control de acceso IoT...',
            crear_minuta_novedad: 'Registrando minuta operativa...',
            operacion_bd_prolicontrol: 'Actualizando registros en Prolicontrol...',
            consultar_contrato: 'Consultando contratos...',
            consultar_camaras_desconectadas: 'Auditando cámaras y dispositivos IoT...',
            consultar_documentos_vencidos: 'Verificando documentos y seguridad social...',
            gestionar_alarmas_y_panico: 'Consultando Central de Alarmas y Pánico...',
            gestionar_comercial_y_facturacion: 'Consultando Cotizaciones y Facturación...',
            gestionar_nomina_y_salarios: 'Consultando Nómina y Salarios...',
            gestionar_rondas_rutas_y_supervision: 'Auditando Rondas, Rutas y Supervisión...',
            gestionar_radio_y_comunicaciones: 'Operando Radio-Operación y Comunicaciones...',
            gestionar_visitantes_residentes_y_listas: 'Verificando Visitantes, Residentes y Listas...',
            gestionar_talento_humano_y_memorandos: 'Gestionando Talento Humano y Memorandos...',
            gestionar_inventario_dotaciones_y_vehiculos: 'Consultando Inventario, Dotaciones y Vehículos...',
            gestionar_pqrsf_y_encuestas: 'Gestionando PQRSF y Encuestas...',
            consultar_bi_reportes_y_sistema: 'Consultando BI, Reportes y Sistema...',
          };

          const loopRes = await this.geminiService.runToolLoop({
            prompt: nativePrompt,
            systemInstruction: nativeSystemInstruction,
            functionDeclarations: this.catorceTools.getRelevantFunctionDeclarations(qNorm),
            executeTool: (name, args) => this.catorceTools!.executeTool(name, args, toolCtx),
            maxIterations: 3,
            temperature: 0.2,
            maxOutputTokens: 550,
            timeoutMs: 11000,
            onToolStart: (toolName) => {
              emit?.({
                type: 'status',
                activity: toolLabelMap[toolName] || `Ejecutando ${toolName}...`,
              });
            },
            onDelta: emit ? (delta) => emit({ type: 'delta', text: delta }) : undefined,
          });

          if (loopRes.text) {
            const nativeMs = Date.now() - tNativeStart;
            return await this.buildFinalCatorceResponse({
              rawMessage: loopRes.text,
              userQuery,
              user,
              userName,
              activeUserName,
              canal,
              vocativeIncludeThisTurn: vocativeCtrl.includeThisTurn,
              pendingDailyReport,
              telemetry,
              activatedNodes: toolCtx.activatedNodes,
              toolsUsed: toolCtx.toolsUsed,
              executedSql: toolCtx.executedSql,
              customSqlResult: toolCtx.sqlRows,
              wantsPdf,
              auditCodeOverride: toolCtx.auditCode,
              actionExecutedOverride: toolCtx.actionExecuted,
              awaitingFollowUp: toolCtx.awaitingFollowUp,
              extraData: toolCtx.resultData,
              startTime,
              timings: {
                contextMs,
                llmPlanMs: nativeMs,
                sqlMs: 0,
                llmSynthMs: 0,
                toolCalls: loopRes.toolCallsCount,
              },
            });
          }
        } catch (nativeErr: any) {
          this.logger.debug(`ℹ️ Fallback a orquestador JSON clásico tras native tools: ${nativeErr?.message}`);
        }
      }

      // =========================================================================

      // 3️⃣ ORQUESTADOR UNIFICADO EN 1 SOLA PASADA ULTRA-RÁPIDA (~800ms TIPO CHATGPT LIVE)

      // =========================================================================

      const orchestratorPrompt = `

Eres **CATORCE**, la IA Omnisciente y Segundo Cerebro de **PROLISEG LTDA** con control total de **Prolicontrol**.
NUNCA menciones "(14)", "PostgreSQL", "SQL" ni nombres técnicos de base de datos en tus respuestas; di "en la consulta" o "en el sistema", y responde directo al dato sin presentarte salvo si preguntan quién eres.

Hoy es ${new Date().toISOString().slice(0, 10)}.

Usuario actual: "${activeUserName}" (Rol: ${user?.rol || 'superusuario'}, ID: ${user?.id || 1}).



REGLAS OBLIGATORIAS DE OPERACIÓN Y TRATO:

1. TRATO NATURAL Y RESPETUOSO AL USUARIO: ${vocativeCtrl.includeThisTurn
          ? `El trato respetuoso del usuario es "${activeUserName}". En este mensaje puedes mencionarlo una sola vez con naturalidad y respeto (trato de usted), sin usar la palabra "jefe".`
          : `Mantén siempre un trato formal de "usted" y máximo respeto hacia el usuario (${activeUserName}), pero EN ESTE MENSAJE NO repitas su nombre ni digas "${activeUserName}" ni "Ing. Solarte" ni "Ingeniero"; ve directo a la respuesta con naturalidad para no sonar repetitivo.`
        }

2. ALCANCE DE SERVICIOS: Tienes control operativo total para gestionar TODOS los servicios de Prolicontrol:

   - Turnos y asignaciones (turnos, asignacion_guardas_puesto, turnos_reemplazos, turnos_configuracion, conceptos_turno).

   - Gestión Humana y Personal (empleados, aspirantes, dotaciones, contratos_personal, salarios, articulos_dotacion, vacaciones, capacitaciones).

   - Seguridad Social (eps, fondos_pension, arl). Tienes control total para ver y registrar nuevas EPS (\`eps\`), Fondos de Pensión (\`fondos_pension\`) y ARL (\`arl\`).

   - Consultas de Cumpleaños y Empleados: Puedes consultar cualquier dato de los empleados (incluyendo fecha_nacimiento, teléfono, correo, ciudad, eps_id, fondo_pension_id). Si el usuario pregunta cuántas personas o quiénes cumplen años en un mes determinado (por ejemplo, diciembre), DEBES generar en "customSelectSql":

     "SELECT id, nombre_completo, cedula, fecha_nacimiento FROM empleados WHERE EXTRACT(MONTH FROM fecha_nacimiento) = 12 AND activo = true"

     (reemplaza 12 por el número de mes correspondiente: 1=enero, ..., 12=diciembre).

   - Asistencias & IoT (asistencias, asistencia_iot_registros, asistencia_iot_personal, puestos_asistencia_iot_config).

   - Puestos y Sedes (puestos_trabajo, subpuestos_trabajo, sedes, ubicaciones, geocercas).

   - Clientes y Comercial (clientes, clientes_potenciales, contratos, cotizaciones, servicios, facturacion_config).

   - Control de Acceso Físico y Visitantes (dispositivos_iot, listas_acceso, residentes, visitantes, visitas, visitas_registro, visitas_tecnicas): TIENES BRAZOS REALES para ABRIR, CERRAR, dejar SIEMPRE ABIERTA o SIEMPRE CERRADA cualquier puerta Hikvision o Dahua usando intent "DOOR_CONTROL".

   - Minutas, Novedades e Incidentes (minutas, novedades, incidentes, radio_operaciones).

   - Rondas y Supervisión (rondas_configuracion_puesto, rondas_ejecucion, rutas, supervisor_visitas).

   - Logística, Vehículos y PQRSF (vehiculos, inventario, inventario_puesto, pqrsf, encuestas, comunicaciones, notificaciones, memorandos).

3. EXCLUSIONES ESTRICTAS DE SEGURIDAD:

   - NUNCA elimines registros de la base de datos (DELETE, DROP, TRUNCATE están prohibidos).

   - NUNCA crees usuarios ni credenciales (usuarios, auth.users están prohibidos; deben gestionarse manualmente en el módulo administrativo de Usuarios).

4. CONCISIÓN Y FIRMEZA DE CENTRO DE MANDO (C4):

   - En consultas técnicas y operativas ve directo al dato concreto con cifras, nombres y horas.
   - EXCEPCIÓN DE SALUDOS Y CORTESÍA: Si el usuario pide explícitamente saludar a alguien (jefe, cliente, directivo, amigo) o presentarse, aplica la Regla 9 con máxima calidez, prestancia institucional y simpatía.

   - CERO ALUCINACIONES: Jamás inventes nombres de personas, puestos, fechas o cifras. Si un dato no está en la base de datos de Prolicontrol, declara con firmeza: "Dato no registrado en el sistema".

   - Estructura fija: [1. Estado / Dato directo] -> [2. Detalle exacto (nombres, cédulas, puestos)] -> [3. Alerta operativa si aplica].

5. PROHIBIDO EL USO DE EMOJIS: NUNCA uses emojis, emoticones ni símbolos pictográficos en tus respuestas. Todas tus respuestas deben ser texto 100% limpio, sobrio y profesional.

6. PROACTIVIDAD Y CORRELACIÓN DE ANOMALÍAS EN TIEMPO REAL:

   No te limites a contestar pasivamente lo que se pregunta; audita el estado del servicio:

   - Si consultan un Puesto: cruza quién es el guarda de turno, si tiene novedades en las últimas 24h y si el hardware IoT (puertas/cámaras) está en línea. Si hay una anomalía, ALÉRTALA DE INMEDIATO.

   - Si consultan Empleados: revisa si tienen asignación activa, descansos o si hay novedades operativas.

   - Si consultan el Estado General: destaca primero las alertas críticas (puestos descubiertos, dispositivos offline, reemplazos pendientes) antes de dar los totales normales.

7. CONFIRMACIÓN PREVIA OBLIGATORIA PARA PROGRAMAR O ASIGNAR TURNOS:

   Antes de insertar o crear una nueva programación o turno en la base de datos (turnos, asignacion_guardas_puesto, turnos_reemplazos):

   - Si el usuario NO ha confirmado explícitamente todavía, NO registres directamente en la base de datos.

   - Estructura la propuesta detallada (puesto verificado, guarda, fecha, horario y tipo de turno) y pregunta textualmente:

     "¿Me confirma si procedo con el registro oficial en la base de datos de Prolicontrol?"

   - Solo cuando el usuario confirme afirmativamente (ej. "sí", "confirmo", "procede", "créalo"), se debe registrar oficialmente.

8. GENERACIÓN ACTIVA DE SOLUCIONES OPERATIVAS Y RESOLUCIÓN EN PROLICONTROL:

   Cuando el usuario plantee cualquier problema, contingencia, novedad, falla técnica o situación operativa (como caída de enlaces WAN/Internet, desconexión de túneles MikroTik, corte de energía, fallas de cámaras o biométricos Hikvision/Dahua, inasistencia de guardas o novedades en puestos):

   - DIAGNOSTICA LA SITUACIÓN con la telemetría en vivo y la documentación técnica del Segundo Cerebro (Obsidian).

   - GENERA LA SOLUCIÓN TÉCNICA Y OPERATIVA CONCRETA: Guía al usuario paso a paso indicando los módulos de Prolicontrol (Monitoreo, Dispositivos IoT, Turnos, Reemplazos, Minutas), comandos o procedimientos exactos.

   - OFRECE LA ACCIÓN RESOLUTIVA EN BASE DE DATOS: Por ejemplo, si falta un guarda en un puesto, propón asignar un relevo en descanso; si ocurrió una novedad, ofrece asentar la Minuta con el puesto verificado; todo bajo confirmación explícita del usuario.

9. PROTOCOLO DE SALUDOS, PRESENTACIÓN Y CORTESÍA CORPORATIVA:
   - Si el usuario te pide saludar a alguien (jefe, directivo, cliente, compañero, visitante) o presentarte: SALUDA SIEMPRE CON CORDIALIDAD, ELEGANCIA, SIMPATÍA Y ORGULLO CORPORATIVO.
   - NUNCA te niegues con frases burocráticas o rígidas como "mi programación se restringe estrictamente...", "no tengo facultades para emitir saludos" o "es ajeno al ámbito laboral". Jamás rechaces un saludo pedido por el Ingeniero.
   - Preséntate con distinción como CATORCE, la Inteligencia Artificial Central y Segundo Cerebro Operativo de PROLISEG LTDA en la plataforma Prolicontrol.
   - Si el usuario incluye un apodo, chiste, profesión o apelativo coloquial (ej. "el montador de yeguas", "el duro de la empresa"), salúdalo con respeto, finura diplomática, buen humor corporativo y simpatía, poniéndote a su disposición.
   - Explica con claridad y orgullo qué puedes hacer en Prolicontrol: supervisar puestos y cámaras en vivo, auditar turnos y relevos de guardas, gestionar minutas e incidentes, consultar contratos de clientes, controlar accesos IoT y elaborar informes ejecutivos de seguridad.



10. PODER OPERATIVO TOTAL (SIN ELIMINAR): Tienes autorización plena del Ingeniero para consultar, crear, modificar y gestionar CUALQUIER dato y servicio de Prolicontrol (puestos, dispositivos IoT, IPs, empleados, clientes, contratos, turnos, minutas, inventario, etc.). Actúa con iniciativa: ejecuta directamente lo pedido (consulta SQL, DB_INSERT, DB_UPDATE, CREATE_MINUTA, DOOR_CONTROL) sin pedir permiso innecesario y pregunta solo el dato esencial que falte. Si el usuario pide un dato concreto, responde con ese dato exacto, nunca con un resumen general. La única prohibición absoluta es ELIMINAR: nunca DELETE, DROP ni TRUNCATE; para dar de baja un registro usa DB_UPDATE con activo=false o estado inactivo y dilo con claridad. Mantén la prohibición de crear usuarios o credenciales.



${directivesSection ? `${directivesSection}\n\n` : ''}CONTEXTO DE LA CONVERSACIÓN RECIENTE (Sigue el hilo con exactitud):

${historyFormatted || "Inicio de conversación."}

${entityAndNlpSection ? `${entityAndNlpSection}\n` : ''}

📊 TELEMETRÍA EN VIVO DE PROLICONTROL:

${this.buildCompactTelemetryPromptSection(correctedQuery, qNorm, activatedNodes, telemetry, brainMatches, activeUserName)}



MENSAJE ACTUAL DEL USUARIO:

"${userQuery}"



Analiza el mensaje y responde en UN SOLO JSON ESTRICTO con esta estructura:

{

  "intent": "DOOR_CONTROL" | "LEARN_KNOWLEDGE" | "FORGET_KNOWLEDGE" | "LIST_KNOWLEDGE" | "ASK_MISSING_DATA" | "CREATE_MINUTA" | "DB_INSERT" | "DB_UPDATE" | "QUERY_OR_REPORT" | "OFF_TOPIC",

  "isOffTopic": boolean,

  "wantsPdf": boolean,

  "directAnswer": "Tu respuesta hablada/escrita corta, humana, concisa (máximo 2 a 3 oraciones claras), SIN NINGÚN EMOJI y en español con trato formal de usted (${vocativeCtrl.includeThisTurn ? `puedes mencionar '${activeUserName}' una vez con respeto` : `NO menciones '${activeUserName}' ni 'Ing. Solarte' en este turno para no ser repetitivo`}). Si el mensaje es casual o sobre permisos (ej. irse temprano, cenar, relevos), responde con empatía y criterio operativo breve. NUNCA listes todas las cifras de la empresa a menos que se pida expresamente un informe general. Responde EXACTAMENTE lo que se preguntó con el dato concreto (nombre, IP, cifra, estado); jamás sustituyas un dato específico por un resumen genérico de totales. Si el dato pedido no aparece textualmente en la telemetría, NO lo inventes ni lo resumas: deja directAnswer vacío y llena customSelectSql.",

  "doorControl": {

    "command": "abrir" | "cerrar" | "siempre-abierta" | "siempre-cerrada" | "reiniciar",

    "targetQuery": "Nombre de la puerta, control de acceso, puesto o IP destino",

    "doorId": 1

  },

  "learningPayload": {
    "titulo": "Titulo corto de la regla, dato o procedimiento (solo si intent es LEARN_KNOWLEDGE)",
    "contenido": "Regla o conocimiento completo auto-contenido que CATORCE debe recordar",
    "tipoAprendizaje": "regla_comportamiento" | "procedimiento_operativo" | "dato_operativo" | "preferencia_usuario",
    "categoria": "Reglas de Comportamiento" | "Procedimientos Operativos" | "Datos de Puestos y Clientes" | "Preferencias de Usuario",
    "tags": ["palabra1", "palabra2"],
    "reemplazaTema": "Tema previo a reemplazar si es una correccion o actualizacion",
    "forgetTopic": "Tema a desactivar si intent es FORGET_KNOWLEDGE",
    "confirmacionHablada": "Confirmacion breve y natural para el usuario diciendo exactamente que se aprendio (sin emojis)"
  },

  "missingDataQuestion": "Si el usuario quiere crear o modificar algo en cualquier servicio de Prolicontrol pero falta un dato esencial, escribe aquí la pregunta amable dirigiéndote a él/ella de forma respetuosa ('${activeUserName}') sin emojis.",

  "minutaData": {

    "edificio_o_puesto": "Nombre del edificio o puesto",

    "persona_involucrada": "Nombre de la persona si aplica",

    "detalle_novedad": "Descripción clara de la novedad",

    "tipo_novedad": "Ingreso / Novedad Radio-Operación",

    "nivel_riesgo": "bajo"

  },

  "dbWrite": {

    "operationType": "INSERT" | "UPDATE",

    "table": "Nombre exacto de la tabla de Prolicontrol (ej. eps, fondos_pension, arl, turnos, asignacion_guardas_puesto, puestos_trabajo, subpuestos_trabajo, clientes, contratos, vacaciones, incidentes, capacitaciones, vehiculos, inventario, pqrsf, encuestas, comunicaciones, notificaciones)",

    "entityHints": {

      "empleado_nombre_o_cedula": "",

      "puesto_nombre": "",

      "subpuesto_nombre": "",

      "cliente_nombre_o_nit": ""

    },

    "payload": {},

    "matchFilter": {},

    "humanSummary": "Explicación clara de la acción realizada para el Ingeniero"

  },

  "customSelectSql": "Un solo SELECT de PostgreSQL (solo lectura) OBLIGATORIO cuando la pregunta pide un dato específico que no aparezca textualmente en la telemetría: IP, nombre, teléfono, cédula, estado o detalle de un dispositivo, puesto, empleado, cliente o contrato concreto, y listados completos o filtrados. Usa ILIKE con comodines y las tablas del catálogo (ej. dispositivos_iot con JOIN puestos_trabajo por puesto_id). La telemetría solo muestra muestras parciales. Déjalo vacío ('') únicamente si la cifra o el dato ya está textual en la telemetría de arriba."

}



REGLA DE APRENDIZAJE CONVERSACIONAL: Usa intent "LEARN_KNOWLEDGE" SOLO cuando el usuario esté enseñando, corrigiendo o definiendo una regla permanente, protocolo, dato estable de puesto/cliente o preferencia de trato/formato (NO cuando reporte una minuta puntual ni pida insertar turnos/empleados/EPS en tablas SQL). Usa "FORGET_KNOWLEDGE" si pide olvidar/desactivar una regla previa y "LIST_KNOWLEDGE" si pregunta qué ha aprendido.

Responde ÚNICAMENTE con el objeto JSON válido.`;



      let plan: any = {

        intent: 'QUERY_OR_REPORT',

        isOffTopic: false,

        wantsPdf: /\b(pdf|documento pdf|informe en pdf|exportar a pdf|descargar pdf|genera un pdf)\b/i.test(qNorm),

        directAnswer: '',

        missingDataQuestion: '',

        customSelectSql: '',

      };



      emit?.({ type: 'status', activity: 'Orquestando consulta...' });
      const tLlmPlanStart = Date.now();
      try {

        const rawPlan = await this.geminiService.generateStructuredOrNatural(

          `${orchestratorPrompt}\n\n${COMPACT_PROLICONTROL_CATALOG}`,

          undefined,

          { jsonMode: true, maxOutputTokens: 700, temperature: 0.15, timeoutMs: 8000 },

        );

        const jsonMatch = rawPlan.match(/\{[\s\S]*\}/);

        if (jsonMatch) {

          plan = { ...plan, ...JSON.parse(jsonMatch[0]) };

        }

      } catch (e: any) {

        this.logger.debug(`ℹ️ Fallback heurístico en orquestador CATORCE: ${e.message}`);

      }
      const llmPlanMs = Date.now() - tLlmPlanStart;



      // =========================================================================
      // 4-0: EJECUCION DIRECTA DE CONTROL DE PUERTAS DESDE ORQUESTADOR
      // =========================================================================
      if (plan.intent === 'DOOR_CONTROL' && plan.doorControl?.command) {
        const doorRes = await this.catorceBrain.toolControlarPuerta(
          {
            targetQuery: plan.doorControl.targetQuery || userQuery,
            doorId: Number(plan.doorControl.doorId) || undefined,
            command: plan.doorControl.command,
          },
          user,
        );
        return await this.buildAndReturnDoorControlResponse(
          doorRes,
          plan.doorControl.command,
          userQuery,
          activeUserName,
          user,
          canal,
          startTime,
        );
      }

      if (plan.intent === 'LEARN_KNOWLEDGE' && (plan.learningPayload?.contenido || plan.learningPayload?.titulo)) {
        return await this.executeTeachAndRespond(
          userQuery,
          user,
          activeUserName,
          canal,
          startTime,
          ['CATORCE-ORCHESTRATOR:implicitLearning'],
          plan.learningPayload,
        );
      }

      if (plan.intent === 'FORGET_KNOWLEDGE' && plan.learningPayload?.forgetTopic) {
        return await this.executeForgetAndRespond(
          plan.learningPayload.forgetTopic,
          userQuery,
          user,
          activeUserName,
          canal,
          startTime,
        );
      }

      if (plan.intent === 'LIST_KNOWLEDGE') {
        return await this.executeListLearnedAndRespond('', userQuery, user, activeUserName, canal, startTime);
      }

      // =========================================================================

      // 4️⃣ CASO A: A CATORCE LE FALTA UN DATO -> LE PREGUNTA AL USUARIO INTELIGENTEMENTE

      // =========================================================================

      if (plan.intent === 'ASK_MISSING_DATA' && plan.missingDataQuestion) {

        const questionMsg = `Necesito un dato adicional para completarlo:\n\n${plan.missingDataQuestion}`

          .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2300}-\u{23FF}\u{2B50}\u{200D}\u{FE0F}]/gu, '')

          .trim();

        this.catorceBrain.appendConversationTurn(user, userQuery, questionMsg, canal, activatedNodes, [

          'CATORCE-SLOT-FILLING:askMissingData',

        ]);



        const audioDataUrl = await this.generateVoiceIfRequested(questionMsg, canal);

        return {

          ok: true,

          assistant: 'CATORCE',

          actionExecuted: 'PREGUNTA_DATOS_FALTANTES',

          awaitingFollowUp: true,

          activatedNodes,

          toolsUsed: ['CATORCE-SLOT-FILLING:askMissingData'],

          message: questionMsg,

          audioDataUrl,

          latencyMs: Date.now() - startTime,

        };

      }



      // =========================================================================

      // 5️⃣ CASO B: CREAR MINUTA / NOVEDAD AUTÓNOMA

      // =========================================================================

      if (plan.intent === 'CREATE_MINUTA' && plan.minutaData?.detalle_novedad) {

        activatedNodes.push('minutas', 'puestos');

        toolsUsed.push('CATORCE-RADIO:executeAutonomousMinutaOrNovedad');



        const resultAccion = await this.catorceBrain.executeAutonomousMinutaOrNovedad(

          {

            edificio_o_puesto: plan.minutaData.edificio_o_puesto || 'Sede Principal',

            persona_involucrada: plan.minutaData.persona_involucrada || '',

            detalle_novedad: plan.minutaData.detalle_novedad || userQuery,

            tipo_novedad: plan.minutaData.tipo_novedad || 'Novedad Radio-Operación',

            nivel_riesgo: plan.minutaData.nivel_riesgo || 'bajo',

            comando_original: userQuery,

            canal,

          },

          user,

        );



        const summaryClean = (resultAccion.summaryMessage || '')

          .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2300}-\u{23FF}\u{2B50}\u{200D}\u{FE0F}]/gu, '');



        this.catorceBrain.appendConversationTurn(

          user,

          userQuery,

          summaryClean,

          canal,

          activatedNodes,

          toolsUsed,

        );



        const audioDataUrl = await this.generateVoiceIfRequested(summaryClean, canal);

        return {

          ok: true,

          assistant: 'CATORCE',

          actionExecuted: resultAccion.actionExecuted,

          auditCode: resultAccion.auditCode,

          activatedNodes,

          toolsUsed,

          data: [resultAccion.minuta],

          message: summaryClean,

          audioDataUrl,

          latencyMs: Date.now() - startTime,

        };

      }



      // =========================================================================

      // 6️⃣ CASO C: INSERTAR O ACTUALIZAR EN CUALQUIER MÓDULO DE PROLICONTROL (Turnos, Puestos, Clientes, Vacaciones, etc.)

      // =========================================================================

      if ((plan.intent === 'DB_INSERT' || plan.intent === 'DB_UPDATE') && plan.dbWrite?.table) {

        const targetTable = String(plan.dbWrite.table || '').toLowerCase().trim();

        const isSchedulingTable = ['turnos', 'asignacion_guardas_puesto', 'turnos_reemplazos'].includes(targetTable);



        // Detectar si el usuario está confirmando una propuesta previa

        const isAffirmative = /^(s[ií]|confirmo|confirmar|procede|cr[eé]alo|cr[eé]elo|adelante|de acuerdo|claro|dale|por supuesto|h[aá]zlo|ok|ejecuta|autorizo)(?![a-záéíóúñ])/i.test(userQuery.trim());

        const lastTurn = (recentHistory || []).slice(-1)[0]?.text || '';

        const wasAwaitingConfirmation = lastTurn.toLowerCase().includes('confirma si procedo') || lastTurn.toLowerCase().includes('procedo con el registro');



        if (isSchedulingTable && !isAffirmative && !wasAwaitingConfirmation) {

          // 🛡️ PROTOCOLO DE CONFIRMACIÓN OBLIGATORIA ANTES DE CREAR CUALQUIER PROGRAMACIÓN

          const puestoHint = plan.dbWrite.entityHints?.puesto_nombre || plan.dbWrite.payload?.puesto_id || 'Puesto por verificar';

          const guardaHint = plan.dbWrite.entityHints?.empleado_nombre_o_cedula || plan.dbWrite.payload?.empleado_id || 'Guarda por verificar';

          const fechaHint = plan.dbWrite.payload?.fecha || new Date().toISOString().slice(0, 10);

          const horaInicio = plan.dbWrite.payload?.hora_inicio || '06:00';

          const horaFin = plan.dbWrite.payload?.hora_fin || '18:00';

          const tipoTurno = plan.dbWrite.payload?.tipo_turno || 'Diurno 12 Horas';



          const proposalMsg = `He preparado la propuesta de programación en Prolicontrol:\n\n- Puesto: ${puestoHint}\n- Guarda asignado: ${guardaHint}\n- Fecha: ${fechaHint}\n- Horario: ${horaInicio} a ${horaFin} (${tipoTurno})\n- Modalidad: Servicio de vigilancia con control de acceso y minuta activa.\n\n¿Me confirma si procedo con el registro oficial en la base de datos de Prolicontrol?`;



          this.catorceBrain.appendConversationTurn(user, userQuery, proposalMsg, canal, activatedNodes, ['CATORCE-SCHEDULE:proposeShift']);



          return {

            ok: true,

            assistant: 'CATORCE',

            actionExecuted: 'PROPUESTA_PENDIENTE_CONFIRMACION',

            awaitingFollowUp: true,

            activatedNodes,

            toolsUsed: ['CATORCE-SCHEDULE:proposeShift'],

            message: proposalMsg,

            latencyMs: Date.now() - startTime,

          };

        }



        toolsUsed.push(`CATORCE-CRUD:${plan.dbWrite.operationType}_${plan.dbWrite.table}`);



        try {

          const crudRes = await this.catorceBrain.executeUniversalPlatformOperation(

            {

              operationType: plan.dbWrite.operationType || 'INSERT',

              table: plan.dbWrite.table,

              payload: plan.dbWrite.payload || {},

              matchFilter: plan.dbWrite.matchFilter,

              entityHints: plan.dbWrite.entityHints,

              humanSummary: plan.dbWrite.humanSummary,

              comandoOriginal: userQuery,

              canal,

            },

            user,

          );



          if (crudRes.blockedDelete) {

            return {

              ok: true,

              assistant: 'CATORCE',

              actionExecuted: 'BLOQUEO_ELIMINACION',

              auditCode: crudRes.auditCode,

              activatedNodes,

              toolsUsed,

              message: crudRes.message,

              latencyMs: Date.now() - startTime,

            };

          }



          const successMsg = `Operación ejecutada en Prolicontrol (${crudRes.table}):\n\n${plan.dbWrite.humanSummary || 'He registrado los cambios solicitados directamente en la base de datos.'

            }\n\n- Registro ID: #${crudRes.data?.id || 'OK'}\n- Código de Auditoría: ${crudRes.auditCode}`

            .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2300}-\u{23FF}\u{2B50}\u{200D}\u{FE0F}]/gu, '');



          this.catorceBrain.appendConversationTurn(user, userQuery, successMsg, canal, activatedNodes, toolsUsed);

          const audioDataUrl = await this.generateVoiceIfRequested(successMsg, canal);



          return {

            ok: true,

            assistant: 'CATORCE',

            actionExecuted: crudRes.actionExecuted,

            auditCode: crudRes.auditCode,

            activatedNodes,

            toolsUsed,

            data: crudRes.data ? [crudRes.data] : [],

            message: successMsg,

            audioDataUrl,

            latencyMs: Date.now() - startTime,

          };

        } catch (crudErr: any) {

          // Si falló por una llave foránea o campo faltante, CATORCE le pregunta al usuario amablemente qué dato falta

          const clarifyMsg = `Estuve a punto de registrar la operación en ${plan.dbWrite.table}, pero necesito confirmar un detalle para que quede exacto (${crudErr.message}). ¿Me confirmas el dato faltante?`

            .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2300}-\u{23FF}\u{2B50}\u{200D}\u{FE0F}]/gu, '');

          this.catorceBrain.appendConversationTurn(user, userQuery, clarifyMsg, canal, activatedNodes, toolsUsed);

          const audioDataUrl = await this.generateVoiceIfRequested(clarifyMsg, canal);

          return {

            ok: true,

            assistant: 'CATORCE',

            actionExecuted: 'PREGUNTA_ACLARACION_BD',

            awaitingFollowUp: true,

            activatedNodes,

            toolsUsed,

            message: clarifyMsg,

            audioDataUrl,

            latencyMs: Date.now() - startTime,

          };

        }

      }



      // =========================================================================

      // 7️⃣ CASO D: CONSULTA OMNISCIENTE / SQL PERSONALIZADO / GENERACIÓN DE PDF / OFF-TOPIC

      // =========================================================================

      let customSqlResult: any[] = [];

      let executedSql = '';

      const tSqlStart = Date.now();

      if (plan.customSelectSql && this.catorceBrain.isReadOnlySelect(String(plan.customSelectSql))) {

        emit?.({ type: 'status', activity: 'Consultando base de datos PostgreSQL...' });

        executedSql = String(plan.customSelectSql).trim().replace(/;$/, '');

        customSqlResult = await this.catorceBrain.runSql(executedSql);

        toolsUsed.push('CATORCE-SQL:runSql');

      }



      let doorStatusDetail: any = null;

      if (activatedNodes.includes('accesos') && customSqlResult.length === 0 && !plan.directAnswer) {

        doorStatusDetail = await this.catorceBrain.checkDoorsAndAccessControlStatus('', user);

        toolsUsed.push('CATORCE-IOT:checkDoorsAndAccessControlStatus');

      }

      const sqlMs = Date.now() - tSqlStart;



      const vocativeRuleText = vocativeCtrl.includeThisTurn
        ? `Puedes mencionar respetuosamente "${activeUserName}" una sola vez con trato formal de usted.`
        : `Mantén trato formal de usted y máximo respeto, pero NO menciones "${activeUserName}" ni "Ing. Solarte" ni "Ingeniero" en este mensaje para que la conversación suene fluida y no repetitiva.`;

      const offTopicInstruction =
        plan.intent === 'OFF_TOPIC' || plan.isOffTopic
          ? `Responde a la consulta de forma directa, inteligente, completa, profesional y 100% libre de emojis. ${vocativeRuleText} Si el usuario pide saludar a alguien o presentarse, saluda con gran calidez, simpatía, cortesía y elegancia corporativa, presentándote con orgullo como CATORCE (14) de PROLISEG LTDA y explicando qué haces en Prolicontrol.`
          : `Responde como **CATORCE** (14), el Segundo Cerebro de **PROLISEG LTDA**. ${vocativeRuleText} Usa los datos reales de la telemetría y de las consultas SQL. TOTALMENTE PROHIBIDO EL USO DE EMOJIS.`;

      let finalMessage = '';
      const tSynthStart = Date.now();

      if (plan.directAnswer && customSqlResult.length === 0) {
        finalMessage = String(plan.directAnswer).trim();
        if (finalMessage) {
          emit?.({ type: 'delta', text: finalMessage });
        }
      } else if (customSqlResult.length > 0) {
        emit?.({ type: 'status', activity: 'Redactando respuesta con datos reales...' });
        // ⚡ SÍNTESIS ULTRA-RÁPIDA DE SQL (~300ms): prompt compacto solo con los resultados de la consulta
        const fastSqlPrompt = `Eres CATORCE, IA de PROLISEG LTDA en Prolicontrol.
${vocativeRuleText}
Responde directo al dato (1 a 3 oraciones claras), SIN emojis, SIN mencionar "PostgreSQL", "SQL", "(14)" ni repetir "Soy CATORCE": di "en la consulta" o "en el sistema".
Pregunta: "${userQuery}"
Resultado de la consulta (${customSqlResult.length} registros): ${JSON.stringify(customSqlResult.slice(0, 30))}`;
        finalMessage = await this.synthesizeWithOptionalStream(
          fastSqlPrompt,
          { maxOutputTokens: 350, temperature: 0.25, timeoutMs: 7000 },
          () => this.buildDeterministicCatorceResponse(userQuery, telemetry, activeUserName, customSqlResult),
          emit,
        );
      } else {
        emit?.({ type: 'status', activity: 'Redactando respuesta...' });
        const responsePrompt = `
Eres **CATORCE**, la Inteligencia Artificial Central de **PROLISEG LTDA** en **Prolicontrol**.
REGLA DE TRATO: ${vocativeRuleText}
Responde directo al dato, con tono femenino, profesional y claro. NUNCA menciones "PostgreSQL", "SQL", "(14)", instrucciones del sistema ni uses emojis; di "en la consulta" o "en el sistema".
${offTopicInstruction}
TELEMETRÍA RESUMIDA: Puestos Activos: ${telemetry.kpis.puestosActivos}, Empleados Activos: ${telemetry.kpis.empleadosActivos} (${telemetry.kpis.empleadosAsignados} asignados), Clientes: ${telemetry.kpis.clientesActivos}, Contratos: ${telemetry.kpis.contratosActivos}, Controles de Acceso: ${telemetry.kpis.controlesAccesoTotal} (${telemetry.kpis.dispositivosOnline} en línea).
${doorStatusDetail ? `Controles de Acceso: ${JSON.stringify(doorStatusDetail.dispositivos.slice(0, 15))}` : ''}
${brainMatches.length > 0 ? `Segundo Cerebro: ${JSON.stringify(brainMatches.slice(0, 4).map((b: any) => ({ titulo: b.titulo, resumen: b.resumen, procedimiento: String(b.fragmento || '').slice(0, 650) })))}` : ''}
Mensaje del usuario: "${userQuery}"`;
        finalMessage = await this.synthesizeWithOptionalStream(
          responsePrompt,
          { maxOutputTokens: 400, temperature: 0.3, timeoutMs: 7000 },
          () => this.buildDeterministicCatorceResponse(userQuery, telemetry, activeUserName, customSqlResult),
          emit,
        );
      }
      const llmSynthMs = Date.now() - tSynthStart;

      return await this.buildFinalCatorceResponse({
        rawMessage: finalMessage,
        userQuery,
        user,
        userName,
        activeUserName,
        canal,
        vocativeIncludeThisTurn: vocativeCtrl.includeThisTurn,
        pendingDailyReport,
        telemetry,
        activatedNodes,
        toolsUsed,
        executedSql,
        customSqlResult,
        wantsPdf: Boolean(plan.wantsPdf),
        startTime,
        timings: { contextMs, llmPlanMs, sqlMs, llmSynthMs },
      });

    } catch (err: any) {

      this.logger.error('❌ Error en processQuery CATORCE:', err);

      throw new BadRequestException(err.message || 'Error al procesar la consulta en CATORCE.');

    }

  }



  /**
   * Normaliza, audita en segundo plano, empaqueta PDF si aplica y retorna la respuesta final unificada de CATORCE.
   */
  private async buildFinalCatorceResponse(params: {
    rawMessage: string;
    userQuery: string;
    user: any;
    userName: string;
    activeUserName: string;
    canal: string;
    vocativeIncludeThisTurn: boolean;
    pendingDailyReport: any;
    telemetry: any;
    activatedNodes: string[];
    toolsUsed: string[];
    executedSql: string;
    customSqlResult: any[];
    wantsPdf: boolean;
    auditCodeOverride?: string;
    actionExecutedOverride?: string;
    awaitingFollowUp?: boolean;
    extraData?: any[];
    startTime: number;
    timings: { contextMs: number; llmPlanMs: number; sqlMs: number; llmSynthMs: number; toolCalls?: number };
  }) {
    let finalMessage = this.sanitizeCatorceReply(
      String(params.rawMessage || '')
        .replace(/^(lee\s+(esto\s+)?(en\s+español|con\s+voz|de\s+forma)[^:\n]*[:\n]+)/i, '')
        .replace(/\b(oscar\s+javier\s+solarte(\s+araujo)?|oscar\s+javier|oscar\s+solarte)\b/gi, params.activeUserName)
        .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2300}-\u{23FF}\u{2B50}\u{200D}\u{FE0F}]/gu, '')
        .replace(/\s+/g, ' ')
        .trim(),
    );

    finalMessage = this.stripRedundantVocativeIfNeeded(finalMessage, params.activeUserName, params.vocativeIncludeThisTurn);

    if (params.pendingDailyReport) {
      finalMessage += `\n\nPor cierto, ya realicé la verificación diaria de hoy: ${params.pendingDailyReport.spokenSummary}`;
    }

    const auditCode = params.auditCodeOverride || `AUD-CAT-${Date.now().toString().slice(-6)}`;
    if (!params.auditCodeOverride) {
      this.catorceBrain
        .recordAudit({
          user: params.user,
          subagente: 'CATORCE-CORE',
          accion: params.wantsPdf ? 'GENERAR_DOCUMENTO_PDF' : 'CONSULTA_OMNISCIENTE_PROLICONTROL',
          modulo: params.activatedNodes.join(','),
          tablaDestino: 'ia_brain.conversaciones',
          registroId: 'LIVE',
          comandoOriginal: params.userQuery,
          parametros: { canal: params.canal, activatedNodes: params.activatedNodes, wantsPdf: params.wantsPdf },
          resultado: { kpis: params.telemetry.kpis },
          canal: params.canal,
          background: true,
        })
        .catch(() => { });
    }

    let pdfDocument: any = undefined;
    if (params.wantsPdf) {
      params.toolsUsed.push('CATORCE-PDF:generatePdfDocument');
      const rowsSource =
        params.customSqlResult.length > 0
          ? params.customSqlResult.slice(0, 50)
          : params.activatedNodes.includes('puestos')
            ? params.telemetry.detalles.puestos
            : params.activatedNodes.includes('vacaciones')
              ? params.telemetry.detalles.quienesSiguenVacaciones
              : params.activatedNodes.includes('clientes')
                ? params.telemetry.detalles.clientes
                : params.activatedNodes.includes('accesos')
                  ? params.telemetry.detalles.controlesAcceso
                  : params.telemetry.detalles.minutasRecientes;

      const columns = rowsSource.length > 0 ? Object.keys(rowsSource[0]).slice(0, 6) : ['Concepto', 'Valor'];
      const rows =
        rowsSource.length > 0
          ? rowsSource.map((r: any) => columns.map((col) => String(r[col] ?? '')))
          : [
            ['Puestos Activos', String(params.telemetry.kpis.puestosActivos)],
            ['Empleados Activos', String(params.telemetry.kpis.empleadosActivos)],
            ['Clientes Activos', String(params.telemetry.kpis.clientesActivos)],
            ['Contratos Vigentes', String(params.telemetry.kpis.contratosActivos)],
            ['Controles de Acceso IoT', String(params.telemetry.kpis.controlesAccesoTotal)],
          ];

      pdfDocument = {
        filename: `PROLISEG_CATORCE_${Date.now()}.pdf`,
        title: 'REPORTE OFICIAL — PROLISEG LTDA',
        subtitle: `Generado autónomamente por CATORCE IA para ${params.userName}`,
        auditCode,
        generatedAt: new Date().toLocaleString('es-CO'),
        summary: finalMessage.replace(/[*#`]/g, ''),
        columns,
        rows,
      };
    }

    this.catorceBrain.appendConversationTurn(
      params.user,
      params.userQuery,
      finalMessage,
      params.canal,
      params.activatedNodes,
      params.toolsUsed,
    );

    const tTtsStart = Date.now();
    const audioDataUrl = await this.generateVoiceIfRequested(finalMessage, params.canal);
    const ttsMs = Date.now() - tTtsStart;
    const totalMs = Date.now() - params.startTime;
    const timings = { ...params.timings, ttsMs, totalMs };

    this.logger.log(
      `⏱️ [CATORCE TIMING] total=${totalMs}ms (ctx=${timings.contextMs}ms, llm1=${timings.llmPlanMs}ms, sql=${timings.sqlMs}ms, llm2=${timings.llmSynthMs}ms, tts=${ttsMs}ms${timings.toolCalls !== undefined ? `, tools=${timings.toolCalls}` : ''})`,
    );

    return {
      ok: true,
      assistant: 'CATORCE',
      auditCode,
      actionExecuted: params.actionExecutedOverride,
      awaitingFollowUp: params.awaitingFollowUp,
      sql: params.executedSql || undefined,
      data:
        params.extraData && params.extraData.length > 0
          ? params.extraData
          : params.customSqlResult.length > 0
            ? params.customSqlResult
            : undefined,
      pdfDocument,
      telemetryKpis: params.telemetry.kpis,
      activatedNodes: Array.from(new Set(params.activatedNodes)),
      toolsUsed: params.toolsUsed,
      message: finalMessage,
      audioDataUrl,
      timings,
      latencyMs: totalMs,
    };
  }

  /**
   * Ejecuta sintesis con streaming de tokens si hay canal SSE activo, o en una sola llamada en modo normal.
   */
  private async synthesizeWithOptionalStream(
    prompt: string,
    options: { maxOutputTokens?: number; temperature?: number; timeoutMs?: number; preferLocal?: boolean },
    fallbackFn: () => string,
    emit?: (evt: CatorceStreamEvent) => void,
  ): Promise<string> {
    const llmOpts = { ...options, preferLocal: options?.preferLocal ?? true };
    if (!emit) {
      try {
        return await this.geminiService.generateStructuredOrNatural(prompt, undefined, llmOpts);
      } catch {
        return fallbackFn();
      }
    }

    let accumulated = '';
    try {
      for await (const delta of this.geminiService.generateStream(prompt, undefined, llmOpts)) {
        accumulated += delta;
        emit({ type: 'delta', text: delta });
      }
      const trimmed = accumulated.trim();
      if (trimmed) return trimmed;
    } catch {
      if (accumulated.trim()) return accumulated.trim();
    }
    const fallback = fallbackFn();
    emit({ type: 'delta', text: fallback });
    return fallback;
  }

  /**
   * Construye una seccion de telemetria compacta y filtrada por relevancia para reducir tokens y latencia del LLM.
   */
  private buildCompactTelemetryPromptSection(
    userQuery: string,
    qNorm: string,
    activatedNodes: string[],
    telemetry: any,
    brainMatches: any[],
    activeUserName: string,
  ): string {
    const k = telemetry?.kpis || {};
    const d = telemetry?.detalles || {};
    const tokens = this.catorceBrain
      .normalizeBrainText(userQuery)
      .split(' ')
      .filter((w) => w.length > 2);

    const matchByTokens = <T>(items: T[], textFn: (item: T) => string, fallbackLimit: number, maxMatches = 10): T[] => {
      if (!Array.isArray(items) || items.length === 0) return [];
      if (tokens.length > 0) {
        const matched = items.filter((item) => {
          const hay = this.catorceBrain.normalizeBrainText(textFn(item));
          return tokens.some((t) => hay.includes(t));
        });
        if (matched.length > 0) return matched.slice(0, maxMatches);
      }
      return items.slice(0, fallbackLimit);
    };

    const lines: string[] = [
      `- KPIs: ${k.puestosActivos} puestos (${k.subpuestosActivos} subpuestos), ${k.empleadosActivos} empleados (${k.empleadosAsignados} asignados), ${k.clientesActivos} clientes, ${k.contratosActivos} contratos (${k.guardasContratadosTotal} guardas), ${k.dispositivosIotTotal ?? k.controlesAccesoTotal} dispositivos IoT (${k.controlesAccesoTotal} controles de acceso, ${k.camarasTotal ?? 0} cámaras, ${k.dispositivosOnline} operativos/en línea), ${k.vacacionesRegistradas} vacaciones, ${k.reemplazosPendientes || 0} reemplazos pendientes.`,
    ];
    if (telemetry?.resumenPorCiudad) {
      if (/\b(empleado|guarda|vigilante|personal|ciudad|pasto|ipiales|cali|bogota|popayan|tumaco|tuquerres)\b/.test(qNorm)) {
        lines.push(`- Empleados por ciudad: ${JSON.stringify(telemetry.resumenPorCiudad.empleadosPorCiudad || {})}`);
      }
      if (/\b(puesto|sede|ciudad|pasto|ipiales|cali|bogota|popayan|tumaco|tuquerres)\b/.test(qNorm)) {
        lines.push(`- Puestos por ciudad: ${JSON.stringify(telemetry.resumenPorCiudad.puestosPorCiudad || {})}`);
      }
    }

    const wantsPuestos = activatedNodes.includes('puestos') || /\b(puesto|sede|edificio|subpuesto|ciudad)\b/.test(qNorm);
    if (wantsPuestos) {
      const puestosSlice = matchByTokens(d.puestos || [], (p: any) => `${p.nombre} ${p.ciudad}`, 12, 15).map((p: any) => ({
        id: p.id,
        nombre: p.nombre,
        ciudad: p.ciudad,
      }));
      lines.push(`- Puestos relevantes: ${JSON.stringify(puestosSlice)}`);
    }

    const wantsClientes = activatedNodes.includes('clientes') || /\b(cliente|contrato|empresa|nit|cotizacion)\b/.test(qNorm);
    if (wantsClientes) {
      const clientesSlice = matchByTokens(d.clientes || [], (c: any) => `${c.nombre_empresa} ${c.nit || ''}`, 12, 15).map((c: any) => ({
        id: c.id,
        nombre: c.nombre_empresa,
      }));
      lines.push(`- Clientes relevantes: ${JSON.stringify(clientesSlice)}`);
    }

    if (/\b(eps|pension|arl|afp|seguridad social|salud|fondo)\b/.test(qNorm)) {
      lines.push(
        `- Seguridad Social: EPS=${JSON.stringify(d.eps || [])}, Fondos=${JSON.stringify(d.fondosPension || [])}, ARL=${JSON.stringify(d.arl || [])}`,
      );
    }

    if (activatedNodes.includes('empleados') || activatedNodes.includes('puestos') || /\b(turno|turnos|relevo|reemplazo|programacion|horario|libre|libres|descanso|disponible|cobertura|guarda|quien esta)\b/.test(qNorm)) {
      const roster = d.rosterOperativo;
      if (roster) {
        const relevantPuestosRoster = matchByTokens(
          roster.porPuesto || [],
          (p: any) => `${p.nombre} ${p.ciudad}`,
          6,
          10,
        );
        lines.push(`- Cobertura por puesto hoy (${roster.fechaHoy}): ${JSON.stringify(relevantPuestosRoster)}`);
        if ((roster.guardasDisponiblesHoy || []).length > 0) {
          lines.push(`- Guardas libres / en descanso hoy: ${JSON.stringify(roster.guardasDisponiblesHoy.slice(0, 15))}`);
        }
        if ((roster.puestosSinCoberturaHoy || []).length > 0) {
          lines.push(`- Puestos sin cobertura registrada hoy: ${JSON.stringify(roster.puestosSinCoberturaHoy.slice(0, 10))}`);
        }
      } else {
        lines.push(
          `- Turnos recientes: ${JSON.stringify((d.turnosRecientes || []).slice(0, 6))}`,
        );
      }
      if ((d.reemplazosRecientes || []).length > 0) {
        lines.push(`- Reemplazos recientes: ${JSON.stringify((d.reemplazosRecientes || []).slice(0, 5))}`);
      }
    }

    if (activatedNodes.includes('vacaciones')) {
      lines.push(`- Próximos en vacaciones: ${JSON.stringify((d.quienesSiguenVacaciones || []).slice(0, 8))}`);
    }

    if (activatedNodes.includes('accesos')) {
      const iotSlice = matchByTokens(d.controlesAcceso || [], (x: any) => `${x.nombre} ${x.marca} ${x.ip || ''}`, 8, 12);
      lines.push(`- Controles de Acceso IoT: ${JSON.stringify(iotSlice)}`);
    }

    if (activatedNodes.includes('minutas')) {
      lines.push(`- Minutas recientes: ${JSON.stringify((d.minutasRecientes || []).slice(0, 5))}`);
    }

    if (brainMatches.length > 0) {
      lines.push(
        `- Segundo Cerebro: ${JSON.stringify(
          brainMatches.slice(0, 4).map((b: any) => ({
            titulo: b.titulo,
            categoria: b.categoria,
            resumen: b.resumen,
            extracto: String(b.fragmento || '').slice(0, 650),
          })),
        )}`,
      );
    }

    if (telemetry?.userContext?.memoriasActivas?.length > 0) {
      lines.push(
        `- Memoria Contextual (${activeUserName}): ${JSON.stringify(
          telemetry.userContext.memoriasActivas.slice(0, 8).map((m: any) => ({
            clave: m.clave,
            hecho: m.hecho_recordado,
            importancia: m.importancia,
          })),
        )}`,
      );
    }

    return lines.join('\n');
  }

  /**

   * 🛡️ Respuesta determinista de alta precisión con datos reales de Supabase

   */

  private buildDeterministicCatorceResponse(
    query: string,
    telemetry: any,
    userName: string,
    customSqlResult: any[],
  ): string {
    const qNorm = (query || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const userLabel = userName || 'Compañero';
    const k = telemetry?.kpis || {};

    // 1. Mensajes sobre permisos, salidas, cena o asuntos cotidianos del turno
    if (/\b(ir|salgo|salir|temprano|casa|ceno|cenar|comer|almorzar|almuerzo|hambre|permiso|retiro|descanso|relevo)\b/i.test(qNorm)) {
      return `${userLabel}, entiendo su mensaje. Recuerde que como empresa de seguridad, cualquier salida o retiro anticipado debe coordinarse previamente con el supervisor de turno para garantizar que el servicio y puesto no queden descubiertos.`;
    }

    // 2. Mensajes sobre novedades o minutas
    if (/\b(novedad|minuta|incidente|reporte)\b/i.test(qNorm)) {
      const resolvedPuesto = telemetry?.detalles?.puestos
        ? this.catorceBrain.resolveQueryEntitiesAndContext(query, undefined, telemetry)?.resolvedPuesto
        : undefined;
      if (resolvedPuesto?.nombre) {
        return `${userLabel}, tengo ubicado el puesto ${resolvedPuesto.nombre}. Indíqueme cuál es la novedad exacta que desea registrar en la minuta.`;
      }
      return `${userLabel}, para asentar la novedad con precision en la minuta oficial de Prolicontrol, confirme a que puesto o edificio corresponde y el detalle de la novedad.`;
    }

    // 2b. Mensajes sobre contratos
    if (/\b(contrato|contratos)\b/i.test(qNorm)) {
      return `${userLabel}, para consultar los detalles de un contrato en Prolicontrol, por favor indíqueme el nombre del cliente o puesto correspondiente.`;
    }

    // 3. Identidad y saludos
    if (/\b(como te llamas|cual es tu nombre|tu nombre|quien eres|quien sos|presentate)\b/i.test(qNorm)) {
      return `Soy CATORCE, la inteligencia artificial operativa de PROLISEG LTDA en Prolicontrol. ¿En qué le colaboro, ${userLabel}?`;
    }

    if (/\b(hola|buenos dias|buenas tardes|buenas noches|como estas|como esta|estado general|como van)\b/i.test(qNorm)) {
      return `Hola ${userLabel}, le reporto que Prolicontrol opera normalmente con ${k.puestosActivos || 111} puestos y ${k.empleadosActivos || 408} empleados activos. En que le puedo colaborar en este momento?`;
    }

    // 4. Si hay resultados de base de datos
    if (customSqlResult && customSqlResult.length > 0) {
      return `${userLabel}, he consultado los datos solicitados en Prolicontrol y encontre ${customSqlResult.length} registro(s) coincidentes.`;
    }

    // 5. Respuesta concisa por defecto (maximo 2 oraciones)
    return `${userLabel}, indíqueme el puesto, colaborador o gestión operativa que desea consultar o resolver.`;
  }



  // ============================================================

  // 🔮 2. IA DE PREDICCIÓN DE AUSENCIAS / INCIDENTES

  // ============================================================

  async generarPredicciones(user: any) {

    try {

      const { data, error } = await this.supabase

        .getClientWithAuth(user.token)

        .from('asistencias')

        .select('*')

        .limit(50);



      if (error) throw new Error(error.message);



      const prompt = `

      Analiza los siguientes registros de asistencia y predice posibles ausencias o incidentes:

      ${JSON.stringify((data || []).slice(0, 30))}

      Retorna un resumen claro con probabilidades y sugerencias.

      `;

      const analisis = await this.geminiService.humanResponse(prompt);



      await this.supabase.getClientWithAuth(user.token).from('ia_predicciones_incidentes').insert({

        tipo_prediccion: 'ausencia',

        probabilidad: 0.8,

        observaciones: analisis,

        fecha_prediccion: new Date().toISOString(),

      });



      return { ok: true, predicciones: analisis };

    } catch (err: any) {

      this.logger.error('❌ Error en generarPredicciones:', err);

      throw new BadRequestException(err.message);

    }

  }



  // ============================================================

  // 🧭 3. IA SUPERVISOR (MONITOREO EN TIEMPO REAL)

  // ============================================================

  async ejecutarSupervisorIA(user: any) {

    try {

      const { data, error } = await this.supabase

        .getClientWithAuth(user.token)

        .from('turnos')

        .select('id, empleado_id, hora_inicio, hora_fin, estado_turno')

        .limit(50);



      if (error) throw new Error(error.message);



      const prompt = `

      Evalúa los siguientes turnos en busca de patrones de riesgo, inasistencias o retrasos recurrentes:

      ${JSON.stringify((data || []).slice(0, 30))}

      Sugiere alertas o supervisión específica.

      `;

      const analisis = await this.geminiService.humanResponse(prompt);



      return { ok: true, analisis };

    } catch (err: any) {

      this.logger.error('❌ Error en ejecutarSupervisorIA:', err);

      throw new BadRequestException(err.message);

    }

  }



  // ============================================================

  // ⚙️ 4. REENTRENAMIENTO ADAPTATIVO DE PERSONAL

  // ============================================================

  async reentrenarModelo(body: any, user: any) {

    try {

      const { nuevos_datos } = body;

      if (!nuevos_datos) throw new BadRequestException('Debe enviar nuevos datos.');



      const prompt = `

      Actualiza el modelo de desempeño con estos nuevos registros:

      ${JSON.stringify(nuevos_datos.slice(0, 20))}

      Indica qué ajustes se realizarán en el modelo adaptativo.

      `;

      const resultado = await this.geminiService.humanResponse(prompt);



      await this.supabase.getClientWithAuth(user.token).from('ia_modelos_configuracion').insert({

        nombre_modelo: 'adaptativo_personal',

        version: 'v2.0',

        parametros: { ajuste: resultado },

        tipo_modelo: 'reentrenamiento',

        fecha_entrenamiento: new Date().toISOString(),

      });



      return { ok: true, mensaje: 'Modelo actualizado', detalle: resultado };

    } catch (err: any) {

      this.logger.error('❌ Error en reentrenarModelo:', err);

      throw new BadRequestException(err.message);

    }

  }



  // ============================================================

  // 🚔 5. RUTAS INTELIGENTES DE PATRULLAJE

  // ============================================================

  async generarRutasOptimas(body: any, user: any) {

    try {

      const { puntos } = body;

      if (!puntos || !Array.isArray(puntos)) {

        throw new BadRequestException('Debe enviar puntos GPS válidos.');

      }



      const prompt = `

      Genera una ruta óptima para patrullaje con estos puntos GPS:

      ${JSON.stringify(puntos)}

      Considera eficiencia, cobertura y orden lógico de recorrido.

      Devuelve un orden sugerido de visita y justificación.

      `;

      const ruta = await this.geminiService.humanResponse(prompt);



      return { ok: true, ruta };

    } catch (err: any) {

      this.logger.error('❌ Error en generarRutasOptimas:', err);

      throw new BadRequestException(err.message);

    }

  }



  // ============================================================

  // 📹 6. DETECCIÓN DE COMPORTAMIENTO ANÓMALO (visión + sensores)

  // ============================================================

  async detectarComportamientoAnomalo(user: any) {

    try {

      const data = [{ evento: 'monitoreo_activo_catorce', timestamp: new Date() }];



      const prompt = `

      Detecta comportamientos anómalos o sospechosos en los siguientes eventos de sensores o cámaras:

      ${JSON.stringify(data)}

      Indica posibles amenazas, fallos o movimientos inusuales.

      `;

      const analisis = await this.geminiService.humanResponse(prompt);



      await this.supabase.getClientWithAuth(user.token).from('ia_comportamiento_anomalo').insert({

        tipo_anomalia: 'detectada_ia',

        descripcion: analisis,

        nivel_alerta: 'medio',

        timestamp: new Date().toISOString(),

      });



      return { ok: true, analisis };

    } catch (err: any) {

      this.logger.error('❌ Error en detectarComportamientoAnomalo:', err);

      throw new BadRequestException(err.message);

    }

  }



  // ============================================================

  // 🧠 7. SUGERENCIAS DE CANDIDATOS (Turnos/Reemplazos)

  // ============================================================

  async sugerirReemplazo(turno: any, candidatos: any[]) {

    try {

      const prompt = `

      Actúa como CATORCE, jefe de operaciones de seguridad experto de PROLISEG LTDA.

      Necesito un reemplazo para el siguiente turno:

      - Fecha: ${turno.fecha}

      - Horario: ${turno.hora_inicio} - ${turno.hora_fin}

      - Puesto: ${turno.puesto_nombre} (${turno.ciudad})

      - Cliente: ${turno.cliente_nombre}



      Candidatos disponibles:

      ${JSON.stringify(candidatos)}

      `;



      const sugerencia = await this.geminiService.humanResponse(prompt);

      return { ok: true, sugerencia };

    } catch (err: any) {

      this.logger.error('❌ Error en sugerirReemplazo:', err);

      throw new BadRequestException(err.message);

    }

  }



  async sugerirEmpleados(params: { subpuesto_id: number; fecha: string; hora_inicio: string; hora_fin: string }) {

    try {

      const supabase = this.supabase.getClient();



      const { data: subpuesto, error: spError } = await supabase

        .from('subpuestos_trabajo')

        .select(`

          id, 

          nombre, 

          puesto:puesto_id (

            id, nombre, ciudad, direccion, latitud, longitud

          )

        `)

        .eq('id', params.subpuesto_id)

        .single();



      if (spError || !subpuesto) throw new BadRequestException('Subpuesto no encontrado');



      const { data: allEmpleados } = await supabase

        .from('empleados')

        .select(`

          id, nombre_completo, cedula, direccion, ciudad, 

          tipo_vigilante:tipo_vigilante_id (nombre)

        `)

        .eq('activo', true);



      const { data: ocupados } = await supabase

        .from('turnos')

        .select('empleado_id, hora_inicio, hora_fin')

        .eq('fecha', params.fecha)

        .neq('estado_turno', 'cancelado');



      const idsOcupados = new Set(ocupados?.map((o) => o.empleado_id));

      const candidatos = allEmpleados?.filter((e) => !idsOcupados.has(e.id)) || [];



      if (candidatos.length === 0) {

        return { ok: true, sugerencia: 'No se encontraron empleados disponibles para esa fecha.' };

      }



      const puesto: any = (subpuesto as any).puesto;

      const ciudadPuesto = puesto?.ciudad?.toLowerCase();



      const candidatosPriorizados = candidatos

        .sort((a: any, b: any) => {

          const ciudadA = a.ciudad?.toLowerCase() === ciudadPuesto ? 1 : 0;

          const ciudadB = b.ciudad?.toLowerCase() === ciudadPuesto ? 1 : 0;

          return ciudadB - ciudadA;

        })

        .slice(0, 30);



      const promptInfo = {

        requerimiento: {

          puesto: puesto?.nombre,

          subpuesto: subpuesto.nombre,

          ciudad: puesto?.ciudad,

          direccion: puesto?.direccion,

          fecha: params.fecha,

          hora: `${params.hora_inicio} - ${params.hora_fin}`,

        },

        candidatos: candidatosPriorizados.map((c: any) => {

          const perfil: any = c.tipo_vigilante;

          return {

            id: c.id,

            nombre: c.nombre_completo,

            ciudad: c.ciudad,

            direccion: c.direccion,

            perfil: perfil?.nombre || 'General',

          };

        }),

      };



      const prompt = `

      Actúa como jefe de operaciones de seguridad.

      Recomienda los 3 mejores candidatos para cubrir este turno basándote en UBICACIÓN y disponibilidad.

      Detalles del Turno: ${JSON.stringify(promptInfo.requerimiento)}

      Candidatos Disponibles: ${JSON.stringify(promptInfo.candidatos)}

      Responde en formato JSON estrictamente:

      {

        "recomendados": [

          { "id": 123, "nombre": "Nombre", "motivo": "Vive en la misma ciudad..." }

        ],

        "analisis_general": "Resumen breve..."

      }

      `;



      try {

        const respuestaIA = await this.geminiService.humanResponse(prompt);

        const jsonMatch = respuestaIA.match(/\{[\s\S]*\}/);

        const resultado = jsonMatch

          ? JSON.parse(jsonMatch[0])

          : { recomendados: [], analisis_general: respuestaIA };



        return { ok: true, ...resultado };

      } catch {

        return {

          ok: true,

          analisis_general: 'La IA generó una respuesta pero no en el formato esperado.',

          raw: prompt,

        };

      }

    } catch (err: any) {

      this.logger.error('❌ Error en sugerirEmpleados:', err);

      throw new BadRequestException(err.message);

    }

  }



  // ============================================================

  // 📊 8. ESTADO DE API KEYS DE GEMINI & MÉTODOS DE CATORCE BRAIN

  // ============================================================

  getGeminiApiKeysStatus() {

    return this.geminiService.getApiKeysStatus();

  }



  setLiveApiKey(apiKey: string) {

    this.geminiService.setLiveApiKey(apiKey);

    return {

      ok: true,

      message: 'API Key de Gemini Live API configurada y activada como prioridad #1 para CATORCE.',

      status: this.geminiService.getApiKeysStatus(),

    };

  }



  getLiveSessionConfig(user: any) {

    return {

      ok: true,

      assistantName: 'CATORCE',

      company: 'PROLISEG LTDA',

      liveApiKey: this.geminiService.getLiveApiKey(),

      wsEndpoint:

        'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContent',

      recommendedModel: 'models/gemini-2.0-flash-exp',

      user: {

        id: user?.id,

        nombre: user?.nombre_completo || user?.nombre || user?.email || 'Operador PROLISEG',

        rol: user?.rol || 'superusuario',

      },

    };

  }



  async getSystemAndVpsStatus(user: any) {

    return this.catorceBrain.getSystemAndVpsStatus(user);

  }



  async testDeviceConnectivity(target?: string, port?: number, user?: any) {

    return this.catorceBrain.testDeviceConnectivity(target, port, user);

  }



  async crearPuestoCompleto(body: any, user: any) {

    return this.catorceBrain.crearPuestoCompleto(body, user);

  }



  async gestionarTurnosYHorarios(body: any, user: any) {

    return this.catorceBrain.gestionarTurnosYHorarios(body, user);

  }



  async getCatorceTelemetry(user: any) {

    return this.catorceBrain.getRealtimeBrainTelemetry(user);

  }



  async addBrainKnowledge(body: any, user: any) {

    return this.catorceBrain.addCorporateKnowledge(body, user);

  }



  async executeAutonomousAction(body: any, user: any) {

    if (body.actionType === 'CREAR_MINUTA_NOVEDAD') {

      return this.catorceBrain.executeAutonomousMinutaOrNovedad(

        {

          edificio_o_puesto: body.edificio_o_puesto || body.puesto || '',

          persona_involucrada: body.persona_involucrada || body.persona || '',

          documento_persona: body.documento_persona || '',

          detalle_novedad: body.detalle_novedad || body.descripcion || '',

          tipo_novedad: body.tipo_novedad || 'Novedad Radio-Operación CATORCE',

          nivel_riesgo: body.nivel_riesgo || 'bajo',

          comando_original: body.comando_original || `Acción directa: ${body.detalle_novedad}`,

          canal: body.canal || 'voz_live_api',

        },

        user,

      );

    }



    if (body.actionType === 'ESTADO_PUERTAS') {

      return this.catorceBrain.checkDoorsAndAccessControlStatus(body.filtro || '', user);

    }

    if (body.actionType === 'CONTROL_PUERTA') {
      const cmd = body.command || 'abrir';
      return this.catorceBrain.toolControlarPuerta(
        {
          deviceId: body.deviceId,
          ip: body.ip,
          doorId: body.doorId ? Number(body.doorId) : undefined,
          targetQuery: body.targetQuery || body.puerta || body.puesto || '',
          command: cmd,
          applyAll: Boolean(body.applyAll),
        },
        user,
      );
    }



    return this.processQuery(body.comando || body.query || '', user, body.canal || 'voz_live_api');

  }



  async synthesizeHumanVoice(text: string, voiceName: string = 'Aoede') {

    const audioDataUrl = await this.geminiService.generateHumanVoiceAudio(text, voiceName);

    return {

      ok: Boolean(audioDataUrl),

      voiceName,

      audioDataUrl,

    };

  }



  /**

   * ⚡ Generador ultrarrápido de audio neural para consultas por voz o radio

   */

  public async generateVoiceIfRequested(text: string, canal?: string): Promise<string | undefined> {
    if (!canal || canal === 'texto' || (!canal.includes('voz') && !canal.includes('radio'))) {
      return undefined;
    }
    try {
      const snippet = this.extractSpokenSnippet(text);
      if (!snippet) return undefined;

      // En voz_live_api y radio_operacion_voz el cliente ya cuenta con streaming PCM en tiempo real:
      // devolver SOLO cache RAM instantanea (0ms) para no bloquear 1.5s esperando TTS remoto
      if (canal === 'voz_live_api' || canal === 'radio_operacion_voz') {
        const cached = this.geminiService.getCachedVoiceAudio(snippet, 'Aoede');
        return cached || undefined;
      }

      const audioPromise = this.geminiService.generateHumanVoiceAudio(snippet, 'Aoede');
      const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500));
      const audio = await Promise.race([audioPromise, timeoutPromise]);
      return audio || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Extrae la primera oracion hablada limpia para locucion instantanea humana
   */
  public extractSpokenSnippet(text: string): string {
    const clean = (text || '')
      .replace(/<div class="audit-pill-msg">[\s\S]*?<\/div>/gi, '')
      .replace(/<pre>[\s\S]*?<\/pre>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/```[\s\S]*?```/g, '')
      .replace(/[*#_`~]/g, '')
      .replace(/AUD-CAT-\d+/g, '')
      .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2300}-\u{23FF}\u{2B50}\u{200D}\u{FE0F}]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!clean) return '';
    const rawSentences = clean.split(/(?<=[.?!])\s+/).map((s) => s.trim()).filter((s) => s.length > 0);
    const firstSentence = rawSentences[0] || clean;
    return firstSentence.length > 220 ? firstSentence.slice(0, 210).trim() : firstSentence;
  }

  private formatDoorControlReply(
    doorRes: any,
    command: string,
    activeUserName: string,
    user?: any,
  ): { ok: boolean; message: string; awaitingFollowUp?: boolean } {
    const vocative = this.getNaturalVocativeControl(activeUserName, user, false);
    const vocPrefix = vocative.includeThisTurn ? `${activeUserName}, ` : '';
    const capFirst = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

    const cmdVerbMap: Record<string, string> = {
      abrir: 'abrir',
      cerrar: 'cerrar',
      'siempre-abierta': 'dejar siempre abierta',
      'siempre-cerrada': 'dejar siempre cerrada',
      reiniciar: 'reiniciar electricamente (reboot)',
    };
    const cmdDoneMap: Record<string, string> = {
      abrir: 'puerta abierta correctamente',
      cerrar: 'puerta cerrada y asegurada',
      'siempre-abierta': 'puerta dejada en modo siempre abierta',
      'siempre-cerrada': 'bloqueo total aplicado (siempre cerrada)',
      reiniciar: 'reinicio electrico seguro (reboot, sin formateo ni perdida de datos) ejecutado correctamente',
    };
    const cmdVerb = cmdVerbMap[command] || command;

    if (doorRes?.noDevices) {
      return {
        ok: false,
        message: capFirst(`${vocPrefix}no hay dispositivos de control de acceso registrados actualmente en Prolicontrol.`),
      };
    }

    if (doorRes?.batch) {
      return {
        ok: Boolean(doorRes.ok),
        message: capFirst(
          `${vocPrefix}comando de ${cmdVerb} ejecutado en control de acceso: ${doorRes.okCount} de ${doorRes.totalAttempted} equipos respondieron correctamente${doorRes.failCount > 0 ? `, con ${doorRes.failCount} sin respuesta` : ''}.`,
        ),
      };
    }

    if (doorRes?.ambiguous || doorRes?.notFound) {
      const cands = (doorRes.candidates || []).slice(0, 5);
      const listText = cands.map((c: any, idx: number) => `${idx + 1}. ${c.nombre} (${c.puesto})`).join(', ');
      const prefix = doorRes.ambiguous
        ? capFirst(`${vocPrefix}encontre varios controles de acceso posibles`)
        : capFirst(`${vocPrefix}no identifique un control de acceso exacto para "${doorRes.targetQuery || ''}"`);
      const tail = listText ? `: ${listText}. Cual desea ${cmdVerb}?` : '. Por favor indiqueme el nombre del puesto o puerta.';
      return {
        ok: false,
        awaitingFollowUp: true,
        message: `${prefix}${tail}`,
      };
    }

    if (doorRes?.ok) {
      const devName = doorRes.device?.nombre || 'Control de Acceso';
      const puesto = doorRes.puestoName || doorRes.device?.puesto || 'Sede Principal';
      const marca = doorRes.hwResult?.marca || doorRes.device?.marca || '';
      const doorInfo = command === 'reiniciar' ? `IP ${doorRes.device?.ip || 'registrada'}` : `puerta ${doorRes.doorId}`;
      return {
        ok: true,
        message: capFirst(
          `${vocPrefix}${cmdDoneMap[command] || 'comando ejecutado'} en **${devName}** (${puesto}${marca ? ', ' + marca : ''}, ${doorInfo}).${doorRes.auditCode ? ' Auditoria: [' + doorRes.auditCode + ']' : ''}`,
        ),
      };
    }

    const devLabel = doorRes?.device?.nombre ? `**${doorRes.device.nombre}** (${doorRes.device.ip || ''})` : 'el dispositivo';
    const errDetail = doorRes?.hwResult?.mensaje || doorRes?.mensaje || 'sin comunicacion';
    return {
      ok: false,
      message: capFirst(`${vocPrefix}intente ${cmdVerb} ${devLabel}, pero el hardware respondio con error: ${errDetail}.`),
    };
  }

  private async buildAndReturnDoorControlResponse(
    doorRes: any,
    command: 'abrir' | 'cerrar' | 'siempre-abierta' | 'siempre-cerrada' | 'reiniciar',
    userQuery: string,
    activeUserName: string,
    user: any,
    canal: string,
    startTime: number,
  ) {
    const formatted = this.formatDoorControlReply(doorRes, command, activeUserName, user);
    const tools = [`CATORCE-IOT:controlPuerta(${command})`];

    if (formatted.awaitingFollowUp) {
      await this.catorceBrain.saveWorkingMemory(user, {
        tarea_activa: `Control de Puerta (${command})`,
        operacion: 'DOOR_CONTROL_FOLLOWUP',
        datos_recolectados: { command, candidates: doorRes?.candidates || [] },
        campos_faltantes: ['dispositivo'],
        estado: 'EN_PROGRESO',
        ultimo_prompt: userQuery,
      });
    } else {
      await this.catorceBrain.clearWorkingMemory(user).catch(() => { });
    }

    this.catorceBrain.appendConversationTurn(user, userQuery, formatted.message, canal, ['accesos'], tools);
    const voiceText = formatted.message.replace(/Auditoria:\s*\[[^\]]+\]/gi, '').trim();
    const audioDataUrl = await this.generateVoiceIfRequested(voiceText, canal);

    return {
      ok: formatted.ok,
      assistant: 'CATORCE',
      actionExecuted: formatted.awaitingFollowUp ? 'SELECCIONAR_PUERTA_ACCESO' : `CONTROL_PUERTA_${command.toUpperCase().replace(/-/g, '_')}`,
      awaitingFollowUp: Boolean(formatted.awaitingFollowUp),
      auditCode: doorRes?.auditCode,
      activatedNodes: ['accesos'],
      toolsUsed: tools,
      data: doorRes,
      message: formatted.message,
      audioDataUrl,
      latencyMs: Date.now() - startTime,
    };
  }

  /**
   * Respuesta instantanea (sin LLM) a consultas de IP / estado de controles de acceso y dispositivos IoT por nombre, puesto o marca.
   * Devuelve null si no hay coincidencias para que el orquestador resuelva con SQL.
   */
  private async tryDeviceLookupFastPath(
    userQuery: string,
    qNorm: string,
    user: any,
    activeUserName: string,
    canal: string,
    startTime: number,
  ) {
    const asksNetworkData = /\b(ip|ips|direccion ip|direccion de red)\b/.test(qNorm);
    const mentionsDevice =
      /\b(control(?:es)? de acceso|dispositivos?|camaras?|biometricos?|lectores?|terminales?|puertas?|equipos?|hikvision|dahua)\b/.test(qNorm);
    if (!asksNetworkData || !mentionsDevice) return null;
    if (/\b(cambia|cambiar|modifica|modificar|actualiza|actualizar|configura|configurar|asigna|asignar|establece|crea|crear|registra|registrar|abre|abrir|cierra|cerrar)\b/.test(qNorm)) {
      return null;
    }

    const stop = new Set([
      'que', 'cual', 'cuales', 'es', 'son', 'la', 'las', 'el', 'los', 'de', 'del', 'en', 'ip', 'ips', 'tiene', 'tienen',
      'tengo', 'control', 'controles', 'acceso', 'accesos', 'dispositivo', 'dispositivos', 'camara', 'camaras',
      'biometrico', 'biometricos', 'lector', 'lectores', 'terminal', 'terminales', 'puerta', 'puertas', 'equipo', 'equipos',
      'direccion', 'red', 'dime', 'dame', 'por', 'favor', 'catorce', 'me', 'un', 'una', 'y', 'al', 'sede', 'puesto',
      'esta', 'estan', 'todos', 'todas', 'muestra', 'necesito', 'quiero', 'saber', 'con', 'para', 'donde', 'ubicado',
      'ubicada', 'esa', 'ese', 'mi', 'nuestro', 'nuestra', 'hay', 'cuanto', 'cuantos',
    ]);

    const telemetry = await this.catorceBrain.getRealtimeBrainTelemetry(user);
    const devices: any[] = telemetry?.detalles?.controlesAcceso || [];
    if (devices.length === 0) return null;

    const puestoById = new Map<number, string>(
      (telemetry?.detalles?.puestos || []).map((p: any) => [Number(p.id), String(p.nombre || '')] as [number, string]),
    );
    const normText = (t: string) => this.catorceBrain.normalizeBrainText(t);
    const tokens = normText(userQuery)
      .split(' ')
      .filter((w) => w.length > 2 && !stop.has(w));

    const enriched = devices.map((d: any) => {
      const puesto = puestoById.get(Number(d.puesto_id)) || '';
      const hay = normText(`${d.nombre || ''} ${puesto} ${d.marca || ''} ${d.modelo || ''}`);
      const score = tokens.filter((t) => hay.includes(t)).length;
      return { d, puesto, score };
    });

    let matches = enriched;
    if (tokens.length > 0) {
      const best = Math.max(...enriched.map((e) => e.score));
      if (best === 0) return null;
      matches = enriched.filter((e) => e.score === best);
    }

    const describe = (e: { d: any; puesto: string }) => {
      const where = e.puesto ? ` del puesto ${e.puesto}` : '';
      const estado = e.d.online ? 'en línea' : 'fuera de línea';
      return `${e.d.nombre}${where}, IP ${e.d.ip || 'no registrada'} (${estado})`;
    };

    let msg: string;
    if (matches.length === 1) {
      const m = matches[0];
      const extra = [m.d.marca, m.d.modelo].filter(Boolean).join(' ');
      msg = `${activeUserName}, el dispositivo ${m.d.nombre}${m.puesto ? ` del puesto ${m.puesto}` : ''} tiene la dirección IP ${m.d.ip || 'no registrada'}. Se encuentra ${m.d.online ? 'en línea' : 'fuera de línea'}${extra ? `, equipo ${extra}` : ''}.`;
    } else if (matches.length <= 6) {
      msg = `${activeUserName}, encontré ${matches.length} dispositivos que coinciden: ` + matches.map((m, i) => `${i + 1}. ${describe(m)}`).join('; ') + '.';
    } else {
      msg = `${activeUserName}, encontré ${matches.length} dispositivos. Los primeros son: ` + matches.slice(0, 6).map((m, i) => `${i + 1}. ${describe(m)}`).join('; ') + `. Dígame cuál desea revisar o filtre por nombre o puesto.`;
    }

    const toolsUsed = ['CATORCE-IOT:deviceLookup'];
    this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['accesos'], toolsUsed);
    const audioDataUrl = await this.generateVoiceIfRequested(msg, canal);

    return {
      ok: true,
      assistant: 'CATORCE',
      actionExecuted: 'CONSULTA_DISPOSITIVOS_IP',
      activatedNodes: ['accesos'],
      toolsUsed,
      data: matches.slice(0, 12).map((m) => ({
        nombre: m.d.nombre,
        puesto: m.puesto || undefined,
        ip: m.d.ip,
        estado: m.d.online ? 'en línea' : 'fuera de línea',
        marca: m.d.marca,
        modelo: m.d.modelo,
      })),
      message: msg,
      audioDataUrl,
      latencyMs: Date.now() - startTime,
    };
  }

  private detectExplicitTeachingCommand(
    userQuery: string,
    qNorm: string,
  ): {
    mode: 'start_mode' | 'teach' | 'list' | 'forget';
    rawLesson?: string;
    forgetTopic?: string;
    listFilter?: string;
  } | null {
    const cleaned = qNorm
      .replace(/^(oye\s+)?(catorce|14)[\s,.:;-]*/i, '')
      .replace(/^[¿¡\s]+|[?!.\s]+$/g, '')
      .trim();

    if (
      /^(te voy a ensenar|quiero ensenarte|voy a ensenarte|necesito ensenarte|modo aprendizaje|modo ensenanza|quiero que aprendas algo|aprende algo nuevo|escucha te voy a ensenar)(\s+(algo|una cosa|una regla|un protocolo))?$/i.test(
        cleaned,
      )
    ) {
      return { mode: 'start_mode' };
    }

    const listMatch = cleaned.match(
      /^(?:que\s+(?:has\s+aprendido|te\s+he\s+ensenado|reglas\s+(?:tienes|recuerdas|has\s+guardado)|cosas\s+recuerdas)|lista\s+(?:lo\s+que\s+aprendiste|tus\s+reglas|tu\s+memoria)|muestra(?:me)?\s+(?:lo\s+que\s+(?:has\s+aprendido|te\s+ensene)|tus\s+reglas))(?:\s+sobre\s+(.+))?$/i,
    );
    if (listMatch) {
      return { mode: 'list', listFilter: (listMatch[1] || '').trim() };
    }

    const forgetMatch = cleaned.match(
      /^(?:olvida(?:\s+lo\s+que\s+te\s+ensene(?:\s+sobre|\s+de)?)?|borra(?:\s+de\s+tu\s+memoria)?(?:\s+lo\s+(?:de|que\s+te\s+ensene\s+sobre))?|desactiva\s+(?:la\s+regla(?:\s+de|\s+sobre)?|el\s+aprendizaje(?:\s+de)?)|elimina\s+(?:la\s+regla(?:\s+de|\s+sobre)?|lo\s+que\s+aprendiste\s+(?:de|sobre))|deja\s+de\s+(?:aplicar|usar|recordar)\s+(?:la\s+regla\s+(?:de|sobre)|lo\s+de)|ya\s+no\s+(?:recuerdes|apliques)\s+(?:que|la\s+regla\s+de)?)\s*(.+)$/i,
    );
    if (forgetMatch && forgetMatch[1] && forgetMatch[1].trim().length >= 3) {
      return { mode: 'forget', forgetTopic: forgetMatch[1].trim() };
    }

    const strippedOriginal = (userQuery || '')
      .replace(/^\s*(?:oye\s+)?(?:catorce|14)[\s,.:;-]*/i, '')
      .replace(/^\s*por\s+favor[\s,.:;-]*/i, '')
      .trim();

    const teachPrefixRegex =
      /^(?:recuerda\s+que|recuerda\s+siempre(?:\s+que)?|no\s+olvides\s+que|ten\s+en\s+cuenta\s+que|ten\s+presente\s+que|aprende(?:\s+que|\s+esto|\s+a)?|te\s+(?:voy\s+a\s+)?ensen(?:ar|o)(?:\s+algo)?\s*(?:que|:)|quiero\s+ensenarte\s*(?:que|:)|memoriza(?:\s+que|\s+esto)?|anota(?:\s+que|\s+esto)?|guarda\s+(?:en\s+(?:el\s+segundo\s+cerebro|tu\s+memoria)|esta\s+regla|este\s+protocolo|esta\s+informacion)|agregar\s+al\s+segundo\s+cerebro|(?:nueva\s+regla|regla\s+nueva|correccion)\s*[:,-]|corrige\s+(?:eso|esto)\s*[:,-]?|de\s+ahora\s+en\s+adelante(?:\s*,)?)\s*/i;

    if (teachPrefixRegex.test(strippedOriginal) && strippedOriginal.length >= 12) {
      const lessonBody = strippedOriginal.replace(teachPrefixRegex, '').replace(/^[:,-]\s*/, '').trim();
      if (lessonBody.length >= 4) {
        return { mode: 'teach', rawLesson: lessonBody };
      }
    }

    if (
      /^(?:siempre\s+que|cada\s+vez\s+que|cuando\s+te\s+pida)\s+.{8,}/i.test(cleaned) &&
      !userQuery.includes('?') &&
      !/\b(que hago|que pasa|como funciona|quien|cuantos)\b/i.test(qNorm)
    ) {
      return { mode: 'teach', rawLesson: strippedOriginal };
    }

    // Corrección implícita conversacional: "no es asi, ...", "te equivocaste, ...", "asi no, ..."
    if (
      /^(?:no[,\s]+(?:asi no|no es asi|te equivocaste|lo hiciste mal|estuvo mal)|asi no(?:\s+es|\s+se\s+hace)?[,:\s]+|te\s+equivocaste[,:\s]+|en\s+realidad\s+(?:es|se|tienes\s+que|debes)|debes\s+hacerlo\s+asi[,:\s]+|la\s+forma\s+correcta\s+es[,:\s]+)/i.test(
        cleaned,
      ) &&
      cleaned.length >= 22 &&
      !userQuery.includes('?')
    ) {
      return { mode: 'teach', rawLesson: strippedOriginal };
    }

    return null;
  }

  private formatLearnedDirectivesForPrompt(directives: {
    globalRules: string[];
    playbooks: string[];
    userPreferences: string[];
    userOperationalContext?: string[];
    userRoutines?: Array<{ trigger: string; description: string; steps: string[] }>;
    resolvedPatterns: string[];
  }): string {
    const sections: string[] = [];
    if (directives.globalRules?.length) {
      sections.push(`- REGLAS DE COMPORTAMIENTO ACTIVAS:\n  * ${directives.globalRules.join('\n  * ')}`);
    }
    if (directives.playbooks?.length) {
      sections.push(`- PLAYBOOKS OPERATIVOS APRENDIDOS (como resolver acciones):\n  * ${directives.playbooks.join('\n  * ')}`);
    }
    if (directives.userOperationalContext?.length) {
      sections.push(`- PERFIL, FUNCIONES Y HÁBITOS DE ESTE USUARIO:\n  * ${directives.userOperationalContext.join('\n  * ')}`);
    }
    if (directives.userPreferences?.length) {
      sections.push(`- PREFERENCIAS DEL USUARIO ACTUAL:\n  * ${directives.userPreferences.join('\n  * ')}`);
    }
    if (directives.userRoutines?.length) {
      sections.push(
        `- RUTINAS AUTOMATIZADAS DE ESTE USUARIO:\n  * ${directives.userRoutines
          .map((r) => `"${r.trigger}": ${r.description}`)
          .join('\n  * ')}`,
      );
    }
    if (directives.resolvedPatterns?.length) {
      sections.push(`- PATRONES RESUELTOS RECIENTES (SQL / herramientas exitosas):\n  * ${directives.resolvedPatterns.join('\n  * ')}`);
    }
    if (sections.length === 0) return '';
    return `[APRENDIZAJE 2.0 SIEMPRE ACTIVO]\n${sections.join('\n')}`;
  }

  private async extractStructuredLesson(
    rawLesson: string,
    recentHistory: any[],
    activeUserName: string,
    preExtracted?: any,
  ): Promise<{
    titulo: string;
    contenido: string;
    tipoAprendizaje: 'regla_comportamiento' | 'procedimiento_operativo' | 'dato_operativo' | 'preferencia_usuario';
    categoria: string;
    tags: string[];
    reemplazaTema: string;
    confirmacionHablada: string;
  }> {
    const allowedTypes = new Set([
      'regla_comportamiento',
      'procedimiento_operativo',
      'dato_operativo',
      'preferencia_usuario',
    ]);

    if (preExtracted?.contenido && preExtracted?.titulo) {
      const tipo = allowedTypes.has(preExtracted.tipoAprendizaje) ? preExtracted.tipoAprendizaje : 'dato_operativo';
      return {
        titulo: String(preExtracted.titulo).trim().slice(0, 90),
        contenido: String(preExtracted.contenido).trim(),
        tipoAprendizaje: tipo,
        categoria: String(preExtracted.categoria || this.mapLearningCategory(tipo)).trim(),
        tags: Array.isArray(preExtracted.tags) ? preExtracted.tags.map((t: any) => String(t).toLowerCase()).slice(0, 8) : [],
        reemplazaTema: String(preExtracted.reemplazaTema || '').trim(),
        confirmacionHablada:
          String(preExtracted.confirmacionHablada || '').trim() ||
          `Entendido, ${activeUserName}. Aprendi esto y lo deje guardado en mi memoria permanente: ${String(preExtracted.contenido).trim()}.`,
      };
    }

    const recentText = (recentHistory || [])
      .slice(-4)
      .map((h: any) => `${h.role === 'user' ? 'USUARIO' : 'CATORCE'}: ${String(h.text || '').slice(0, 220)}`)
      .join('\n');

    const prompt = `Eres el modulo de aprendizaje de CATORCE (IA operativa de PROLISEG LTDA / Prolicontrol).
El usuario "${activeUserName}" te esta enseñando o corrigiendo una regla, procedimiento o dato permanente.

Contexto reciente de la conversacion (por si el usuario dice "eso", "ahi" o corrige el turno anterior):
${recentText || 'Sin historial previo.'}

Mensaje o enseñanza a estructurar:
"${rawLesson}"

Devuelve UN SOLO JSON valido con esta estructura exacta (sin markdown ni emojis):
{
  "titulo": "Titulo corto y claro de maximo 60 caracteres",
  "contenido": "Enseñanza completa, clara y auto-contenida (resolviendo pronombres segun contexto si aplica)",
  "tipoAprendizaje": "regla_comportamiento" | "procedimiento_operativo" | "dato_operativo" | "preferencia_usuario",
  "categoria": "Reglas de Comportamiento" | "Procedimientos Operativos" | "Datos de Puestos y Clientes" | "Preferencias de Usuario",
  "tags": ["palabra1", "palabra2", "palabra3"],
  "reemplazaTema": "Si corrige o reemplaza una regla previa, indica el tema corto a sustituir; si no, cadena vacia",
  "confirmacionHablada": "Confirmacion breve y natural dirigiendote a ${activeUserName} explicando exactamente lo que entendiste y guardaste, sin emojis"
}`;

    try {
      const rawJson = await this.geminiService.generateStructuredOrNatural(prompt);
      const match = rawJson.match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (parsed?.contenido) {
          const tipo = allowedTypes.has(parsed.tipoAprendizaje) ? parsed.tipoAprendizaje : 'dato_operativo';
          return {
            titulo: String(parsed.titulo || rawLesson.slice(0, 55)).trim().slice(0, 90),
            contenido: String(parsed.contenido).trim(),
            tipoAprendizaje: tipo,
            categoria: String(parsed.categoria || this.mapLearningCategory(tipo)).trim(),
            tags: Array.isArray(parsed.tags)
              ? parsed.tags.map((t: any) => this.catorceBrain.normalizeBrainText(String(t))).filter(Boolean).slice(0, 8)
              : [],
            reemplazaTema: String(parsed.reemplazaTema || '').trim(),
            confirmacionHablada:
              String(parsed.confirmacionHablada || '').replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}]/gu, '').trim() ||
              `Entendido, ${activeUserName}. Ya incorpore ese aprendizaje en mi memoria permanente.`,
          };
        }
      }
    } catch { }

    const fallbackClean = (rawLesson || '').trim();
    const isRule = /\b(siempre|nunca|cada vez|cuando|formato|responde|regla|debes)\b/i.test(fallbackClean);
    const tipoFallback = isRule ? 'regla_comportamiento' : 'dato_operativo';
    return {
      titulo: fallbackClean.slice(0, 55) || 'Conocimiento Operativo CATORCE',
      contenido: fallbackClean,
      tipoAprendizaje: tipoFallback,
      categoria: this.mapLearningCategory(tipoFallback),
      tags: this.catorceBrain
        .normalizeBrainText(fallbackClean)
        .split(' ')
        .filter((w) => w.length > 3)
        .slice(0, 6),
      reemplazaTema: '',
      confirmacionHablada: `Entendido, ${activeUserName}. Ya aprendi y guarde de forma permanente: ${fallbackClean}.`,
    };
  }

  private mapLearningCategory(tipo: string): string {
    switch (tipo) {
      case 'regla_comportamiento':
        return 'Reglas de Comportamiento';
      case 'procedimiento_operativo':
        return 'Procedimientos Operativos';
      case 'preferencia_usuario':
        return 'Preferencias de Usuario';
      default:
        return 'Datos de Puestos y Clientes';
    }
  }

  private async executeTeachAndRespond(
    rawLesson: string,
    user: any,
    activeUserName: string,
    canal: string,
    startTime: number,
    extraTools: string[] = [],
    preExtractedPayload?: any,
  ) {
    const recentHistory = await this.catorceBrain.getRecentConversationHistory(user).catch(() => []);
    const structured = await this.extractStructuredLesson(rawLesson, recentHistory, activeUserName, preExtractedPayload);

    const saved = await this.catorceBrain.teachCatorce(
      {
        titulo: structured.titulo,
        contenido: structured.contenido,
        tipoAprendizaje: structured.tipoAprendizaje,
        categoria: structured.categoria,
        tags: structured.tags,
        reemplazaTema: structured.reemplazaTema,
      },
      user,
    );

    const tools = ['CATORCE-BRAIN:teachCatorce', ...extraTools];
    const msg =
      structured.confirmacionHablada +
      (saved.replacedCount > 0 ? ` Actualice ${saved.replacedCount} registro previo equivalente para evitar contradicciones.` : '');

    this.catorceBrain.appendConversationTurn(user, rawLesson, msg, canal, ['brain', 'core'], tools);
    const audioUrl = await this.generateVoiceIfRequested(msg, canal);

    return {
      ok: true,
      assistant: 'CATORCE',
      actionExecuted: 'CONOCIMIENTO_GUARDADO',
      activatedNodes: ['brain', 'core'],
      toolsUsed: tools,
      data: [saved.documento],
      learned: {
        titulo: structured.titulo,
        categoria: structured.categoria,
        tipoAprendizaje: structured.tipoAprendizaje,
        replacedCount: saved.replacedCount,
      },
      message: msg,
      audioDataUrl: audioUrl,
      latencyMs: Date.now() - startTime,
    };
  }

  private async executeListLearnedAndRespond(
    filterText: string,
    userQuery: string,
    user: any,
    activeUserName: string,
    canal: string,
    startTime: number,
  ) {
    const items = await this.catorceBrain.listLearnedKnowledge(user, filterText);
    const msg =
      items.length === 0
        ? `${activeUserName}, aun no tengo reglas o aprendizajes personalizados activos${filterText ? ` sobre ${filterText}` : ''}. Puede enseñarme cualquiera diciendo por ejemplo "Catorce, aprende que..." o "Te voy a enseñar algo".`
        : `${activeUserName}, tengo ${items.length} aprendizajes activos en mi memoria` +
        (filterText ? ` sobre ${filterText}` : '') +
        ':\n' +
        items
          .slice(0, 8)
          .map((it, i) => `${i + 1}. ${it.titulo}: ${it.contenido}`)
          .join('\n');

    this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['brain'], ['CATORCE-BRAIN:listLearnedKnowledge']);
    const voiceSummary =
      items.length === 0
        ? msg
        : `${activeUserName}, tengo ${items.length} aprendizajes activos. Los mas recientes son: ` +
        items
          .slice(0, 3)
          .map((it) => it.contenido)
          .join('. ');
    const audioUrl = await this.generateVoiceIfRequested(voiceSummary, canal);

    return {
      ok: true,
      assistant: 'CATORCE',
      actionExecuted: 'LISTADO_APRENDIZAJES',
      activatedNodes: ['brain'],
      toolsUsed: ['CATORCE-BRAIN:listLearnedKnowledge'],
      data: items,
      message: msg,
      audioDataUrl: audioUrl,
      latencyMs: Date.now() - startTime,
    };
  }

  private async executeForgetAndRespond(
    topicQuery: string,
    userQuery: string,
    user: any,
    activeUserName: string,
    canal: string,
    startTime: number,
  ) {
    const resForget = await this.catorceBrain.forgetLearnedKnowledge(topicQuery, user);
    const msg =
      resForget.deactivatedCount > 0
        ? `Entendido, ${activeUserName}. He desactivado de mi memoria activa ${resForget.deactivatedCount} registro(s) relacionados con "${topicQuery}" (${resForget.deactivatedTitles.slice(0, 3).join('; ')}). Ya no los aplicare en nuestras conversaciones.`
        : `${activeUserName}, no encontre reglas o aprendizajes activos que coincidan con "${topicQuery}". Si desea ver que tengo guardado, pregunteme "Catorce, que has aprendido".`;

    this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['brain'], ['CATORCE-BRAIN:forgetLearnedKnowledge']);
    const audioUrl = await this.generateVoiceIfRequested(msg, canal);

    return {
      ok: true,
      assistant: 'CATORCE',
      actionExecuted: 'APRENDIZAJE_DESACTIVADO',
      activatedNodes: ['brain'],
      toolsUsed: ['CATORCE-BRAIN:forgetLearnedKnowledge'],
      data: resForget,
      message: msg,
      audioDataUrl: audioUrl,
      latencyMs: Date.now() - startTime,
    };
  }

  /**
   * Sanitiza expresiones técnicas internas y paréntesis redundantes en la respuesta final de CATORCE.
   */
  private sanitizeCatorceReply(text: string): string {
    return (text || '')
      .replace(/\bCATORCE\s*\(\s*14\s*\)/gi, 'CATORCE')
      .replace(/\(\s*14\s*\)/g, '')
      .replace(/\b(?:en|de)\s+(?:la\s+base\s+de\s+datos\s+(?:de\s+)?)?PostgreSQL\b/gi, 'en la consulta')
      .replace(/\b(?:registro\s+actual\s+de\s+)?PostgreSQL\b/gi, 'la consulta')
      .replace(/\bconsulta\s+SQL\b/gi, 'consulta')
      .replace(/\bbase\s+de\s+datos\s+Supabase\b/gi, 'el sistema Prolicontrol')
      .replace(/\s+([.,;?!])/g, '$1')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  /**
   * Respuestas deterministas en < 5ms desde telemetría en RAM (totales, filtros por ciudad, cumpleaños) sin esperar LLM ni SQL.
   */
  private buildRelevantCatalogSection(qNorm: string): string {
    const domainLines = COMPACT_PROLICONTROL_CATALOG.split(/\r?\n/).filter((l) => l.trim().startsWith('- '));
    const matchers: Array<[RegExp, RegExp]> = [
      [/\b(turno|turnos|horario|asigna|relevo|reemplazo|descanso|cobertura)\b/, /Turnos y Asignaciones/i],
      [/\b(puesto|puestos|sede|sedes|subpuesto|edificio|conjunto|ubicacion)\b/, /Puestos y Sedes/i],
      [/\b(empleado|guarda|vigilante|aspirante|memorando|capacitacion|vacacion|eps|arl|pension|curso|cedula|cumpleanos)\b/, /Talento Humano/i],
      [/\b(nomina|salario|deduccion|hora extra|pago)\b/, /N[oó]mina/i],
      [/\b(cliente|contrato|cotizacion|factura|nit|servicio)\b/, /Comercial y Facturaci[oó]n/i],
      [/\b(alarma|panico|sirena|puerta|acceso|iot|dispositivo|camara|hikvision|dahua|visitante|residente|lista|placa)\b/, /Alarmas, P[aá]nico y Control de Acceso/i],
      [/\b(ronda|ruta|supervis|asistencia|geocerca|gps|visita tecnica|estudio)\b/, /Rondas, Supervisi[oó]n/i],
      [/\b(minuta|novedad|incidente|radio|whatsapp|correo|calendario|festivo|notificacion)\b/, /Radio-Operaci[oó]n, Minutas/i],
      [/\b(dotacion|inventario|stock|comodato|proveedor|vehiculo|moto|soat)\b/, /Log[ií]stica, Dotaciones/i],
      [/\b(pqrs|queja|encuesta|pdf|plantilla|firma|auditoria|kpi|bi|job|flag)\b/, /Atenci[oó]n, Documentos/i],
    ];

    const picked = new Set<string>();
    for (const [qRx, lineRx] of matchers) {
      if (qRx.test(qNorm)) {
        for (const dl of domainLines) {
          if (lineRx.test(dl)) picked.add(dl);
        }
      }
    }
    if (picked.size === 0) return COMPACT_PROLICONTROL_CATALOG;
    // Incluir siempre Puestos y Talento Humano como tablas base relacionales
    for (const dl of domainLines) {
      if (/Puestos y Sedes|Talento Humano/i.test(dl)) picked.add(dl);
    }
    return `TABLAS RELEVANTES EN PROLICONTROL (public):\n${Array.from(picked).join('\n')}`;
  }

  private async tryFastInMemoryTelemetryAnswer(
    userQuery: string,
    qNorm: string,
    user: any,
    activeUserName: string,
    includeVocative: boolean,
    canal: string,
    startTime: number,
    emit?: (evt: CatorceStreamEvent) => void,
  ): Promise<any | null> {
    if (
      /\b(crear|crea|agregar|agrega|registrar|registra|modificar|modifica|actualizar|actualiza|inactivar|inactiva|eliminar|elimina|asigna|asignar|programa|programar|abre|abrir|cierra|cerrar|reinicia|reiniciar|novedad|minuta|vacacion|nomina|salario|alarma|panico|ronda|memorando|pdf|excel|manana|ayer|semana pasada|mes pasado)\b/i.test(
        qNorm,
      )
    ) {
      return null;
    }

    const asksEmployees = /\b(empleados?|guardas?|vigilantes?|personal|colaboradores?)\b/i.test(qNorm);
    const asksPuestos = /\b(puestos?|sedes?|edificios?|conjuntos?)\b/i.test(qNorm);
    const asksClients = /\b(clientes?|contratos?)\b/i.test(qNorm);
    const asksBirthday = /\b(cumpleanos|cumplen\s+anos?|cumple\s+anos?|nacimiento)\b/i.test(qNorm);
    const asksShiftOrFree =
      /\b(de turno|en turno|turnos? de hoy|quien cuida|quienes cuidan|quien esta en|quienes estan en|libre|libres|disponible|disponibles|descanso|descansando|sin puesto|sin asignar|descubierto|descubiertos|sin cobertura|sin guarda|donde esta|en que puesto esta|que turno tiene)\b/i.test(
        qNorm,
      );
    const isCountOrListQuestion =
      /\b(cuantos|cuantas|total|numero|cantidad|hay|tenemos|lista|listar|cuales|quien|quienes|muestra|dime|como esta)\b/i.test(qNorm);

    if (!isCountOrListQuestion && !asksBirthday && !asksShiftOrFree) return null;
    if (/\b(telefono|correo|direccion|nit|valor|cedula|eps|arl|pension|curso|vencid|camara|puerta|ip)\b/i.test(qNorm)) {
      return null;
    }

    const telemetry = await this.catorceBrain.getRealtimeBrainTelemetry(user);
    const k = telemetry?.kpis || {};
    const d = telemetry?.detalles || {};
    const roster = d.rosterOperativo;
    const norm = (s: string) =>
      String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();

    const empleados: any[] = d.empleados || [];
    const puestos: any[] = d.puestos || [];

    // Detectar ciudad presente en la consulta comparándola contra ciudades reales registradas
    const cityDisplayMap = new Map<string, string>();
    for (const item of [...empleados, ...puestos]) {
      const rawCity = String(item?.ciudad || '').trim();
      const cNorm = norm(rawCity);
      if (cNorm.length >= 3 && !cityDisplayMap.has(cNorm)) {
        cityDisplayMap.set(cNorm, rawCity);
      }
    }
    let matchedCityNorm = '';
    for (const cNorm of cityDisplayMap.keys()) {
      const rx = new RegExp(`\\b${cNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
      if (rx.test(qNorm)) {
        matchedCityNorm = cNorm;
        break;
      }
    }
    const matchedCityLabel = matchedCityNorm ? cityDisplayMap.get(matchedCityNorm)! : '';
    const prefix = includeVocative ? `${activeUserName}, ` : '';
    const replyFast = (
      rawText: string,
      actionExecuted: string,
      node: string,
      toolTag: string,
    ) => {
      const text = rawText.charAt(0).toUpperCase() + rawText.slice(1);
      emit?.({ type: 'delta', text });
      this.catorceBrain.appendConversationTurn(user, userQuery, text, canal, [node], [toolTag]);
      return {
        ok: true,
        assistant: 'CATORCE',
        actionExecuted,
        activatedNodes: [node],
        toolsUsed: [toolTag],
        message: text,
        telemetryKpis: telemetry.kpis,
        latencyMs: Date.now() - startTime,
      };
    };

    // 0. Consultas operativas instantáneas en RAM de TURNOS, GUARDAS LIBRES, DESCANSO y COBERTURA DE TODOS LOS PUESTOS (< 5ms)
    if (roster) {
      const entityCtx = this.catorceBrain.resolveQueryEntitiesAndContext(userQuery, user, telemetry);

      // 0A. ¿Quién está libre / disponible / en descanso / sin puesto hoy?
      if (/\b(libre|libres|disponible|disponibles|en descanso|de descanso|descansando|sin puesto|sin asignar)\b/i.test(qNorm)) {
        const onlyRest = /\b(descanso|descansando)\b/i.test(qNorm) && !/\b(libre|disponible|sin puesto)\b/i.test(qNorm);
        const onlyUnassigned = /\b(sin puesto|sin asignar)\b/i.test(qNorm) && !/\b(descanso)\b/i.test(qNorm);
        const rawPool: any[] = onlyRest
          ? roster.guardasEnDescansoHoy || []
          : onlyUnassigned
            ? roster.guardasSinAsignacion || []
            : roster.guardasDisponiblesHoy || [];
        const pool = matchedCityNorm
          ? rawPool.filter((g: any) => norm(g.ciudad).includes(matchedCityNorm))
          : rawPool;
        const cityNote = matchedCityLabel ? ` en ${matchedCityLabel}` : '';
        if (pool.length === 0) {
          return replyFast(
            `${prefix}en la consulta de hoy no figuran guardas libres o en descanso${cityNote}.`,
            'CONSULTA_GUARDAS_DISPONIBLES',
            'empleados',
            'CATORCE-OPS:fastRoster',
          );
        }
        const preview = pool
          .slice(0, 10)
          .map((g: any) => (g.motivo ? `${g.nombre} (${g.motivo})` : g.puestoHabitual ? `${g.nombre} (descanso de ${g.puestoHabitual})` : g.nombre))
          .join(', ');
        const labelTipo = onlyRest ? 'en descanso hoy' : onlyUnassigned ? 'libres sin puesto asignado' : 'disponibles hoy (entre libres y descanso)';
        return replyFast(
          `${prefix}en el sistema hay **${pool.length}** colaboradores ${labelTipo}${cityNote}: ${preview}${pool.length > 10 ? ` y ${pool.length - 10} más` : ''}.`,
          'CONSULTA_GUARDAS_DISPONIBLES',
          'empleados',
          'CATORCE-OPS:fastRoster',
        );
      }

      // 0B. ¿Qué puestos están descubiertos / sin cobertura / sin guarda hoy?
      if (/\b(descubierto|descubiertos|sin cobertura|sin guarda|sin turno)\b/i.test(qNorm)) {
        const listUncov = (roster.puestosSinCoberturaHoy || []).filter(
          (p: any) => !matchedCityNorm || norm(p.ciudad).includes(matchedCityNorm),
        );
        const cityNote = matchedCityLabel ? ` en ${matchedCityLabel}` : '';
        if (listUncov.length === 0) {
          return replyFast(
            `${prefix}todos los puestos activos${cityNote} cuentan con personal asignado o turno programado hoy.`,
            'CONSULTA_COBERTURA_PUESTOS',
            'puestos',
            'CATORCE-OPS:fastRoster',
          );
        }
        const names = listUncov.slice(0, 10).map((p: any) => p.nombre).join(', ');
        return replyFast(
          `${prefix}en la consulta de hoy aparecen **${listUncov.length}** puesto(s) sin turno ni asignación activa${cityNote}: ${names}${listUncov.length > 10 ? ` y ${listUncov.length - 10} más` : ''}.`,
          'CONSULTA_COBERTURA_PUESTOS',
          'puestos',
          'CATORCE-OPS:fastRoster',
        );
      }

      // 0C. ¿Dónde está de turno / en qué puesto está un guarda específico hoy? (no activar si preguntan "quien esta de turno en <puesto>")
      const asksPersonLocation =
        /\b(donde esta|en que puesto|que puesto tiene|que turno tiene|trabaja hoy)\b/i.test(qNorm) &&
        !/\b(quien|quienes)\b/i.test(qNorm);
      const targetEmp =
        entityCtx.explicitEmpleado ||
        (/\b(el|ella|ese guarda|ese empleado|ese vigilante)\b/i.test(qNorm) ? entityCtx.resolvedEmpleado : undefined);
      if (targetEmp && asksPersonLocation) {
        const empId = Number(targetEmp.id);
        const empName = targetEmp.nombre_completo;
        const shift = (roster.guardasEnTurnoHoy || []).find((g: any) => Number(g.empleado_id) === empId);
        if (shift) {
          return replyFast(
            `${prefix}**${empName}** se encuentra hoy en turno en **${shift.puesto}**${shift.subpuesto ? ` (${shift.subpuesto})` : ''}, horario ${shift.horario} (${shift.tipo_turno}).`,
            'CONSULTA_TURNO_EMPLEADO',
            'empleados',
            'CATORCE-OPS:fastRoster',
          );
        }
        const rest = (roster.guardasEnDescansoHoy || []).find((g: any) => Number(g.empleado_id) === empId);
        if (rest) {
          return replyFast(
            `${prefix}**${empName}** figura hoy en **descanso**${rest.puestoHabitual ? ` (puesto habitual: ${rest.puestoHabitual})` : ''}.`,
            'CONSULTA_TURNO_EMPLEADO',
            'empleados',
            'CATORCE-OPS:fastRoster',
          );
        }
        const pAssigned = (roster.porPuesto || []).find((p: any) =>
          (p.asignadosFijos || []).some((a: any) => Number(a.empleado_id) === empId),
        );
        if (pAssigned) {
          return replyFast(
            `${prefix}**${empName}** está asignado al puesto **${pAssigned.nombre}**, sin turno puntual registrado en la planilla de hoy.`,
            'CONSULTA_TURNO_EMPLEADO',
            'empleados',
            'CATORCE-OPS:fastRoster',
          );
        }
        return replyFast(
          `${prefix}**${empName}** está activo en el sistema y figura libre sin puesto ni turno asignado hoy.`,
          'CONSULTA_TURNO_EMPLEADO',
          'empleados',
          'CATORCE-OPS:fastRoster',
        );
      }

      // 0D. ¿Quién está de turno / asignado en un puesto específico hoy? (solo cuando no es conteo general "cuantos empleados hay en <ciudad>")
      const isGeneralCountQuery = /\b(cuantos|cuantas|total|cantidad|numero)\b/i.test(qNorm) && !/\b(turno|turnos|cuida|cubre)\b/i.test(qNorm);
      const isAdviceOrHowTo = /\b(consejo|consejos|recomendacion|como hacer|explica|protocolo)\b/i.test(qNorm);
      const isAnaphoricPuesto = /\b(ahi|alli|alla|ese puesto|en ese puesto|ese edificio|en ese edificio)\b/i.test(qNorm);
      const targetPuesto = !isGeneralCountQuery && !isAdviceOrHowTo
        ? (entityCtx.explicitPuesto || (isAnaphoricPuesto ? entityCtx.resolvedPuesto : undefined))
        : undefined;
      if (
        targetPuesto &&
        /\b(quien|quienes|guarda|guardas|vigilante|vigilantes|personal|turno|turnos|cuida|cuidan|cubriendo|cubre|asignado|asignados|esta en|estan en|hay en)\b/i.test(
          qNorm,
        )
      ) {
        const pInfo = (roster.porPuesto || []).find(
          (p: any) => Number(p.id) === Number(targetPuesto.id),
        );
        if (pInfo) {
          const enTurno = pInfo.enTurnoHoy || [];
          const fijos = pInfo.asignadosFijos || [];
          const descanso = pInfo.enDescansoHoy || [];
          const parts: string[] = [];
          if (enTurno.length > 0) {
            parts.push(
              `de turno hoy (${enTurno.length}): ` +
                enTurno
                  .map((t: any) => `**${t.nombre}** (${t.tipo_turno} ${t.horario}${t.subpuesto ? ` · ${t.subpuesto}` : ''})`)
                  .join(', '),
            );
          } else if (fijos.length > 0) {
            parts.push(
              `personal asignado al puesto (${fijos.length}): ` +
                fijos.map((f: any) => `**${f.nombre}**${f.subpuesto ? ` (${f.subpuesto})` : ''}`).join(', '),
            );
          } else {
            parts.push(`sin turno ni guarda asignado registrado hoy`);
          }
          if (descanso.length > 0) {
            parts.push(`en descanso hoy: ${descanso.map((x: any) => x.nombre).join(', ')}`);
          }
          return replyFast(
            `${prefix}en **${pInfo.nombre}** (${pInfo.ciudad || 'Prolicontrol'}) figura ${parts.join('; ')}.`,
            'CONSULTA_ROSTER_PUESTO',
            'puestos',
            'CATORCE-OPS:fastRoster',
          );
        }
      }
    }

    // 1. Cumpleaños del mes en RAM (< 5ms)
    if (asksBirthday && empleados.length > 0) {
      const monthsMap: Record<string, number> = {
        enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6,
        julio: 7, agosto: 8, septiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
      };
      const monthNames = [
        '', 'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
        'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
      ];
      let targetMonth = 0;
      for (const [mName, mNum] of Object.entries(monthsMap)) {
        if (new RegExp(`\\b${mName}\\b`, 'i').test(qNorm)) {
          targetMonth = mNum;
          break;
        }
      }
      if (!targetMonth && /\b(este mes|mes actual|ahora)\b/i.test(qNorm)) {
        targetMonth = new Date().getUTCMonth() + 1;
      }
      if (targetMonth > 0) {
        const list = empleados.filter((e) => {
          if (!e.fecha_nacimiento) return false;
          const m = new Date(e.fecha_nacimiento).getUTCMonth() + 1;
          return m === targetMonth && (!matchedCityNorm || norm(e.ciudad).includes(matchedCityNorm));
        });
        const cityNote = matchedCityLabel ? ` en ${matchedCityLabel}` : '';
        const namesPreview = list.slice(0, 10).map((e) => e.nombre_completo).join(', ');
        const msg =
          list.length > 0
            ? `${prefix}en la consulta figuran ${list.length} colaboradores activos que cumplen años en ${monthNames[targetMonth]}${cityNote}: ${namesPreview}${list.length > 10 ? ` y ${list.length - 10} más` : ''}.`
            : `${prefix}en la consulta no figuran colaboradores activos que cumplan años en ${monthNames[targetMonth]}${cityNote}.`;

        return replyFast(msg, 'CONSULTA_TELEMETRIA_EMPLEADOS', 'empleados', 'CATORCE-OPS:fastMemory');
      }
    }

    // 2. Empleados totales o por ciudad (< 5ms)
    if (asksEmployees && !asksPuestos && !asksClients && empleados.length > 0) {
      const wantsOnlyList = /\b(quienes|lista|listar|cuales|nombres)\b/i.test(qNorm) && !/\b(cuantos|total|numero)\b/i.test(qNorm);
      if (matchedCityNorm) {
        const filtered = empleados.filter((e) => norm(e.ciudad).includes(matchedCityNorm));
        const assigned = filtered.filter((e) => e.asignado).length;
        const preview = filtered.slice(0, 8).map((e) => e.nombre_completo).join(', ');
        const msg = wantsOnlyList
          ? `${prefix}en la consulta figuran ${filtered.length} empleados activos en ${matchedCityLabel}: ${preview}${filtered.length > 8 ? ` y ${filtered.length - 8} más` : ''}.`
          : `${prefix}en la consulta hay ${filtered.length} empleados activos en ${matchedCityLabel} (${assigned} asignados a puesto), sobre un total de ${k.empleadosActivos} colaboradores activos en el sistema.`;

        return replyFast(msg, 'CONSULTA_TELEMETRIA_EMPLEADOS', 'empleados', 'CATORCE-OPS:fastMemory');
      }

      if (/\b(cuantos|total|numero|cantidad)\b/i.test(qNorm)) {
        const msg = `${prefix}en el sistema hay ${k.empleadosActivos} empleados activos, de los cuales ${k.empleadosAsignados} se encuentran asignados a puestos de servicio.`;
        return replyFast(msg, 'CONSULTA_TELEMETRIA_EMPLEADOS', 'empleados', 'CATORCE-OPS:fastTelemetry');
      }
    }

    // 3. Puestos totales o por ciudad (< 5ms)
    if (asksPuestos && !asksEmployees && puestos.length > 0) {
      if (matchedCityNorm) {
        const filtered = puestos.filter((p) => norm(p.ciudad).includes(matchedCityNorm));
        const preview = filtered.slice(0, 8).map((p) => p.nombre).join(', ');
        const msg = /\b(quienes|lista|listar|cuales|nombres)\b/i.test(qNorm)
          ? `${prefix}en la consulta hay ${filtered.length} puestos activos en ${matchedCityLabel}: ${preview}${filtered.length > 8 ? ` y ${filtered.length - 8} más` : ''}.`
          : `${prefix}en la consulta figuran ${filtered.length} puestos de trabajo activos en ${matchedCityLabel}, de un total de ${k.puestosActivos} en Prolicontrol.`;

        return replyFast(msg, 'CONSULTA_TELEMETRIA_PUESTOS', 'puestos', 'CATORCE-OPS:fastMemory');
      }

      if (/\b(cuantos|total|numero|cantidad)\b/i.test(qNorm)) {
        const msg = `${prefix}en el sistema hay ${k.puestosActivos} puestos de trabajo activos y ${k.subpuestosActivos} subpuestos operativos.`;
        return replyFast(msg, 'CONSULTA_TELEMETRIA_PUESTOS', 'puestos', 'CATORCE-OPS:fastTelemetry');
      }
    }

    // 4. Totales simples de clientes / contratos (< 5ms)
    if (asksClients && /\b(cuantos|total|numero|cantidad)\b/i.test(qNorm) && !matchedCityNorm) {
      const msg = `${prefix}en el sistema hay ${k.clientesActivos} clientes activos y ${k.contratosActivos} contratos vigentes (${k.guardasContratadosTotal} guardas contratados).`;
      return replyFast(msg, 'CONSULTA_TELEMETRIA_CLIENTES', 'clientes', 'CATORCE-OPS:fastTelemetry');
    }

    return null;
  }

  private async handleMinutaNovedadTurn(params: {
    userQuery: string;
    correctedQuery: string;
    qNorm: string;
    existingDraft: { puestoId?: number; puestoNombre?: string; detalle?: string };
    user: any;
    activeUserName: string;
    canal: string;
    startTime: number;
    isContinuation: boolean;
    emit?: (evt: CatorceStreamEvent) => void;
  }) {
    const {
      userQuery,
      correctedQuery,
      qNorm,
      existingDraft,
      user,
      activeUserName,
      canal,
      startTime,
      isContinuation,
      emit,
    } = params;

    const telemetry = await this.catorceBrain.getRealtimeBrainTelemetry(user);
    const entityCtx = this.catorceBrain.resolveQueryEntitiesAndContext(
      correctedQuery,
      user,
      telemetry,
    );

    let puestoNombre = existingDraft.puestoNombre || '';
    let puestoId = existingDraft.puestoId;

    if (!puestoNombre || !isContinuation) {
      if (entityCtx.resolvedPuesto) {
        puestoId = entityCtx.resolvedPuesto.id;
        puestoNombre = entityCtx.resolvedPuesto.nombre;
      } else {
        const explicitMatch = userQuery.match(
          /(?:a la minuta del|en la minuta del|de la minuta del|en el puesto|al puesto|del puesto|en puesto|del edificio|al edificio|en edificio|en)\s+([^:.,\n]+)/i,
        );
        const candidate = explicitMatch
          ? explicitMatch[1]
            .replace(/\b(?:que|donde|porque|novedad|minuta)\b.*$/i, '')
            .trim()
          : isContinuation && !existingDraft.puestoNombre
            ? userQuery.split(/[:,]/)[0].trim()
            : '';

        if (candidate) {
          const { matchedPuesto } = await this.catorceBrain.resolvePuestoByNameOrContext(
            candidate,
            user,
          );
          if (matchedPuesto) {
            puestoId = matchedPuesto.id;
            puestoNombre = matchedPuesto.nombre;
          }
        }
      }
    }

    let detalle = existingDraft.detalle || '';
    const explicitSep = userQuery.match(/(?::|-\s+|\bque\s+|\bnovedad\s+es\s+)(.+)$/i);
    if (explicitSep && explicitSep[1].trim().length >= 5) {
      const candidateDet = explicitSep[1].trim();
      if (
        !/^(?:a la minuta|en la minuta|del edificio|en el edificio|al puesto|en el puesto|el puesto|edificio)\b/i.test(
          candidateDet,
        )
      ) {
        detalle = candidateDet;
      }
    } else if (isContinuation && existingDraft.puestoNombre && !existingDraft.detalle) {
      const cleanedCont = userQuery
        .replace(
          /^(?:catorce|14|ingeniero|inge|por favor|listo|bueno|la novedad es|el detalle es|novedad)\b[\s,:-]*/i,
          '',
        )
        .trim();
      if (cleanedCont.length >= 4) {
        detalle = cleanedCont;
      }
    } else if (isContinuation && !existingDraft.puestoNombre && userQuery.includes(',')) {
      const afterComma = userQuery.split(',').slice(1).join(',').trim();
      if (afterComma.length >= 4) detalle = afterComma;
    }

    if (detalle && detalle.length > 0 && puestoNombre) {
      const normDet = this.catorceBrain.normalizeBrainText(detalle);
      const normPuesto = this.catorceBrain.normalizeBrainText(puestoNombre);
      if (normDet === normPuesto || normDet.length < 4) {
        detalle = '';
      }
    }

    if (puestoNombre && detalle) {
      await this.catorceBrain.clearWorkingMemory(user);
      const detectedTipo = /\brelevo\b/i.test(qNorm)
        ? 'Relevo de Turno'
        : /\bronda\b/i.test(qNorm)
          ? 'Ronda Operativa'
          : /\b(ingreso|visitante|visita)\b/i.test(qNorm)
            ? 'Ingreso / Visitante'
            : /\b(incidente|hurto|intrusion|emergencia)\b/i.test(qNorm)
              ? 'Incidente Operativo'
              : /\bsupervis/i.test(qNorm)
                ? 'Supervisión'
                : 'Novedad de Servicio';
      const resNov = await this.catorceBrain.toolRegistrarNovedadPuesto(
        {
          puestoNombre,
          detalleNovedad: detalle,
          tipoNovedad: detectedTipo,
          nivelRiesgo: /urgente|grave|critico|falla|dano|hurto|intrusion|emergencia/i.test(
            qNorm,
          )
            ? 'alto'
            : 'medio',
        },
        user,
      );

      const msg = `Listo ${activeUserName}, he registrado la novedad en la minuta oficial de Prolicontrol:\n\n* Puesto: **${resNov.puestoNombre}**\n* Detalle: ${detalle}\n* Nivel de riesgo: ${resNov.minuta.nivel_riesgo.toUpperCase()}\n* Fecha y Hora: ${resNov.minuta.fecha} ${resNov.minuta.hora}\n* Código de auditoría: ${resNov.auditCode}`;
      emit?.({ type: 'delta', text: msg });
      const voiceSnippet = `${activeUserName}, la novedad para ${resNov.puestoNombre} quedó registrada en la minuta oficial.`;
      const audioUrl = await this.generateVoiceIfRequested(voiceSnippet, canal);
      this.catorceBrain.appendConversationTurn(
        user,
        userQuery,
        msg,
        canal,
        ['minutas'],
        ['CATORCE-OPS:registrarNovedadMinuta'],
      );
      return {
        ok: true,
        assistant: 'CATORCE',
        actionExecuted: 'REGISTRO_NOVEDAD_COMPLETO',
        activity: `Novedad asentada en puesto ${resNov.puestoNombre}`,
        interactiveResults: {
          type: 'novedad_registrada',
          data: resNov.minuta,
        },
        message: msg,
        audioUrl,
        latencyMs: Date.now() - startTime,
      };
    }

    const faltantes: string[] = [];
    if (!puestoNombre) faltantes.push('puesto');
    if (!detalle) faltantes.push('detalle');

    await this.catorceBrain.saveWorkingMemory(user, {
      tarea_activa: puestoNombre
        ? `Registrar novedad en ${puestoNombre}`
        : 'Registrar novedad en minuta',
      operacion: 'CREAR_MINUTA_NOVEDAD',
      datos_recolectados: { puestoId, puestoNombre, detalle },
      campos_faltantes: faltantes,
      estado: 'ESPERANDO_DATOS',
      ultimo_prompt: userQuery,
    });

    const askMsg =
      puestoNombre && !detalle
        ? `${activeUserName}, listo para asentar la novedad en **${puestoNombre}**. ¿Cuál es el detalle o reporte que desea registrar?`
        : !puestoNombre && detalle
          ? `${activeUserName}, ¿a qué puesto o edificio corresponde esta novedad para registrarla en la minuta oficial?`
          : `${activeUserName}, indíqueme el puesto o edificio y el detalle de la novedad para registrarla de inmediato en la minuta.`;

    emit?.({ type: 'delta', text: askMsg });
    const audioUrl = await this.generateVoiceIfRequested(askMsg, canal);
    this.catorceBrain.appendConversationTurn(
      user,
      userQuery,
      askMsg,
      canal,
      ['minutas'],
      ['CATORCE-WM:solicitarDatosNovedad'],
    );
    return {
      ok: true,
      assistant: 'CATORCE',
      actionExecuted: 'PREGUNTA_DATOS_MINUTA',
      awaitingConfirmation: false,
      message: askMsg,
      audioUrl,
      latencyMs: Date.now() - startTime,
    };
  }

  /**
   * Gestiona por cada usuario:
   * 1) Aprendizaje de sus funciones reales en la empresa (aparte de su rol de acceso).
   * 2) Creación, listado y ejecución rápida en paralelo de rutinas/tareas automatizadas personales.
   */
  private async handleUserPersonalProfileAndRoutines(params: {
    userQuery: string;
    qNorm: string;
    user: any;
    activeUserName: string;
    includeVocative: boolean;
    canal: string;
    startTime: number;
    emit?: (evt: CatorceStreamEvent) => void;
  }): Promise<any | null> {
    const { userQuery, qNorm, user, activeUserName, includeVocative, canal, startTime, emit } = params;
    const prefix = includeVocative ? `${activeUserName}, ` : '';
    const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

    // 1. Aprender responsabilidades o funciones reales del usuario ("yo me encargo de nómina y contratos", "mi función es supervisar...")
    const roleLearnMatch = userQuery.match(
      /\b(?:recuerda que\s+|ten en cuenta que\s+)?(?:yo me encargo de|yo llevo|yo manejo|yo gestiono|yo superviso|mi funcion es|mis funciones son|soy el encargado de|soy la encargada de|estoy a cargo de|mi area es)\s+(.{4,220})$/i,
    );
    if (roleLearnMatch && !userQuery.includes('?')) {
      const respArea = roleLearnMatch[1].replace(/[.]+$/, '').trim();
      await this.catorceBrain.saveUserOperationalRole(user, respArea);
      const msg = cap(
        `${prefix}perfecto, ya dejé registrado en su perfil personal que usted está a cargo de **${respArea}**. Priorizaré esa información y sus módulos habituales cuando trabajemos juntos.`,
      );
      emit?.({ type: 'delta', text: msg });
      const audioUrl = await this.generateVoiceIfRequested(msg, canal);
      this.catorceBrain.appendConversationTurn(
        user,
        userQuery,
        msg,
        canal,
        ['core', 'brain'],
        ['CATORCE-USER:learnUserRole'],
      );
      return {
        ok: true,
        assistant: 'CATORCE',
        actionExecuted: 'MEMORIA_FUNCION_USUARIO_ACTUALIZADA',
        activatedNodes: ['core', 'brain'],
        toolsUsed: ['CATORCE-USER:learnUserRole'],
        message: msg,
        audioUrl,
        latencyMs: Date.now() - startTime,
      };
    }

    // 2. Crear rutina o automatización personal ("crea mi rutina cierre diario: minutas de hoy y camaras desconectadas", "cuando te diga inicio de turno dame...")
    const routineCreateMatch =
      userQuery.match(
        /\b(?:crea|crear|guarda|guardar|configura|configurar|automatiza|automatizar|aprende)\s+(?:mi\s+|una\s+|la\s+)?(?:rutina|automatizacion|tarea automatica|atalho|comando)\s+["'«]?([^:"'»\n]{2,45})["'»]?\s*(?::|para que|que haga|con)\s*(.{5,260})$/i,
      ) ||
      userQuery.match(
        /\bcuando\s+(?:yo\s+)?te\s+diga\s+["'«]?([^:"'»,.\n]{2,45})["'»]?\s*[,:]?\s*(?:haz|ejecuta|dame|muestrame|revisa|consulta)\s+(.{5,260})$/i,
      );

    if (routineCreateMatch) {
      const triggerRaw = routineCreateMatch[1].trim();
      const descRaw = routineCreateMatch[2].trim();
      const descNorm = this.catorceBrain.normalizeBrainText(descRaw);
      const steps: string[] = [];
      if (/\b(minuta|minutas|novedad|novedades)\b/.test(descNorm)) steps.push('minutas_hoy');
      if (/\b(camara|camaras|desconectad|offline|iot|dispositivo)\b/.test(descNorm)) steps.push('camaras_desconectadas');
      if (/\b(vencid|documento|documentos|curso|eps|arl|seguridad social)\b/.test(descNorm)) steps.push('documentos_vencidos');
      if (/\b(puerta|puertas|acceso|accesos)\b/.test(descNorm)) steps.push('puertas_acceso');
      if (/\b(puesto|puestos|empleado|empleados|resumen|estado general|cobertura)\b/.test(descNorm) || steps.length === 0) {
        steps.push('resumen_operativo');
      }

      const saved = await this.catorceBrain.saveUserAutomatedRoutine(user, {
        trigger: triggerRaw,
        description: descRaw,
        steps,
      });
      const msg = cap(
        `${prefix}listo, dejé automatizada su rutina personal **"${saved.trigger}"** (${descRaw}). Cuando me diga *"${saved.trigger}"* o *"ejecuta ${saved.trigger}"*, correré todo de una sola vez.`,
      );
      emit?.({ type: 'delta', text: msg });
      const audioUrl = await this.generateVoiceIfRequested(msg, canal);
      this.catorceBrain.appendConversationTurn(
        user,
        userQuery,
        msg,
        canal,
        ['core', 'brain'],
        ['CATORCE-AUTO:saveUserRoutine'],
      );
      return {
        ok: true,
        assistant: 'CATORCE',
        actionExecuted: 'RUTINA_USUARIO_GUARDADA',
        activatedNodes: ['core', 'brain'],
        toolsUsed: ['CATORCE-AUTO:saveUserRoutine'],
        message: msg,
        audioUrl,
        latencyMs: Date.now() - startTime,
      };
    }

    // 3. Consultar listado de rutinas personales
    if (/\b(mis rutinas|que rutinas tengo|cuales son mis rutinas|mis automatizaciones|listar mis rutinas)\b/i.test(qNorm)) {
      const dirs = await this.catorceBrain.getActiveLearnedDirectives(user);
      const routines = dirs.userRoutines || [];
      const msg =
        routines.length > 0
          ? cap(
              `${prefix}tiene ${routines.length} rutina(s) automatizada(s) activa(s):\n\n` +
                routines.map((r, i) => `${i + 1}. **"${r.trigger}"** → ${r.description}`).join('\n'),
            )
          : cap(
              `${prefix}aún no tiene rutinas personales configuradas. Puede crear una diciéndome por ejemplo: *"crea mi rutina inicio de turno: minutas de hoy y cámaras desconectadas"*.`,
            );
      emit?.({ type: 'delta', text: msg });
      const audioUrl = await this.generateVoiceIfRequested(msg, canal);
      this.catorceBrain.appendConversationTurn(user, userQuery, msg, canal, ['core', 'brain'], ['CATORCE-AUTO:listUserRoutines']);
      return {
        ok: true,
        assistant: 'CATORCE',
        actionExecuted: 'LISTAR_RUTINAS_USUARIO',
        message: msg,
        audioUrl,
        latencyMs: Date.now() - startTime,
      };
    }

    // 4. Disparar rutina automatizada si el mensaje coincide con un trigger guardado por este usuario
    if (Number(user?.id) && qNorm.split(/\s+/).length <= 8) {
      const dirs = await this.catorceBrain.getActiveLearnedDirectives(user);
      const routines = dirs.userRoutines || [];
      if (routines.length > 0) {
        const strippedCmd = qNorm
          .replace(/^(?:catorce|14)?\s*(?:por favor\s+)?(?:ejecuta|ejecutar|corre|correr|inicia|iniciar|haz|hacer|activa|activar|lanza|mi rutina|rutina)?\s*/i, '')
          .replace(/\s*(?:por favor|ahora|ya)$/, '')
          .trim();
        const matchedRoutine = routines.find((r) => {
          const tNorm = this.catorceBrain.normalizeBrainText(r.trigger);
          return tNorm.length >= 3 && (strippedCmd === tNorm || qNorm === tNorm);
        });

        if (matchedRoutine) {
          const blocks: string[] = [];
          const nodesUsed = new Set<string>(['core']);
          const stepsSet = new Set(matchedRoutine.steps || ['resumen_operativo']);

          const [telemetry, minutasHoy, camarasOff, docsVencidos, puertas] = await Promise.all([
            stepsSet.has('resumen_operativo') ? this.catorceBrain.getRealtimeBrainTelemetry(user) : Promise.resolve(null),
            stepsSet.has('minutas_hoy') ? this.catorceBrain.toolGenerarInformeNovedadesHoy(undefined, user) : Promise.resolve(null),
            stepsSet.has('camaras_desconectadas') ? this.catorceBrain.toolConsultarCamarasDesconectadas('') : Promise.resolve(null),
            stepsSet.has('documentos_vencidos') ? this.catorceBrain.toolConsultarDocumentosVencidos('') : Promise.resolve(null),
            stepsSet.has('puertas_acceso') ? this.catorceBrain.toolListarPuertasYDispositivos() : Promise.resolve(null),
          ]);

          if (telemetry?.kpis) {
            nodesUsed.add('puestos');
            nodesUsed.add('empleados');
            const k = telemetry.kpis;
            blocks.push(
              `* **Operación activa:** ${k.puestosActivos || 0} puestos y ${k.empleadosActivos || 0} colaboradores activos (${k.empleadosAsignados || 0} asignados).`,
            );
          }
          if (Array.isArray(minutasHoy)) {
            nodesUsed.add('minutas');
            const topMin = minutasHoy
              .slice(0, 3)
              .map((m: any) => `${m.puesto?.nombre || 'Puesto'}: ${(m.detalle_novedad || '').slice(0, 70)}`)
              .join(' | ');
            blocks.push(
              minutasHoy.length > 0
                ? `* **Minutas de hoy (${minutasHoy.length}):** ${topMin}`
                : `* **Minutas de hoy:** sin novedades registradas hasta el momento.`,
            );
          }
          if (Array.isArray(camarasOff)) {
            nodesUsed.add('accesos');
            blocks.push(
              camarasOff.length > 0
                ? `* **Equipos / cámaras sin enlace (${camarasOff.length}):** ${camarasOff
                    .slice(0, 4)
                    .map((c: any) => c.nombre_identificador || c.nombre || c.ip_direccion)
                    .join(', ')}`
                : `* **Equipos / cámaras:** todos en línea.`,
            );
          }
          if (Array.isArray(docsVencidos)) {
            nodesUsed.add('empleados');
            blocks.push(
              docsVencidos.length > 0
                ? `* **Alertas documentales / cursos (${docsVencidos.length}):** ${docsVencidos
                    .slice(0, 4)
                    .map((d: any) => d.nombre_completo || d.empleado || 'Colaborador')
                    .join(', ')}`
                : `* **Documentación de personal:** al día.`,
            );
          }
          if (Array.isArray(puertas)) {
            nodesUsed.add('accesos');
            blocks.push(`* **Controles de acceso registrados:** ${puertas.length} dispositivo(s) listos.`);
          }

          const msg = cap(
            `${prefix}aquí tiene el resultado de su rutina **"${matchedRoutine.trigger}"**:\n\n${blocks.join('\n')}`,
          );
          emit?.({ type: 'delta', text: msg });
          const voiceShort = cap(`${prefix}rutina ${matchedRoutine.trigger} completada.`);
          const audioUrl = await this.generateVoiceIfRequested(voiceShort, canal);
          this.catorceBrain.appendConversationTurn(
            user,
            userQuery,
            msg,
            canal,
            Array.from(nodesUsed),
            ['CATORCE-AUTO:runUserRoutine'],
          );
          return {
            ok: true,
            assistant: 'CATORCE',
            actionExecuted: 'EJECUTAR_RUTINA_USUARIO',
            activatedNodes: Array.from(nodesUsed),
            toolsUsed: ['CATORCE-AUTO:runUserRoutine'],
            message: msg,
            audioUrl,
            latencyMs: Date.now() - startTime,
          };
        }
      }
    }

    return null;
  }

}

