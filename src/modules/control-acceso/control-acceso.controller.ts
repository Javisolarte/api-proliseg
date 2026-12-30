import { Controller, Post, Put, Get, Param, Res, Logger, Req, Body, Query, BadRequestException, Delete } from '@nestjs/common';
import { ControlAccesoService } from './control-acceso.service';
import { DevicePollerService } from './device-poller.service';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CreateDispositivoDto, CreatePersonaAccesoDto } from './dto/control-acceso.dto';
import axios from 'axios';

@ApiTags('Control de Acceso')
@Controller('control-acceso')
export class ControlAccesoController {
  private readonly logger = new Logger(ControlAccesoController.name);

  constructor(
    private readonly controlAccesoService: ControlAccesoService,
    private readonly devicePoller: DevicePollerService,
  ) { }

  @Post('comando')
  @ApiOperation({ summary: 'Envía un comando de puerta (abrir, cerrar, siempre-abierta, siempre-cerrada). Compatible con Hikvision y Dahua.' })
  async enviarComando(
    @Body() body: {
      ip: string;
      doorId?: number;
      command: 'abrir' | 'cerrar' | 'siempre-abierta' | 'siempre-cerrada';
      deviceId?: string;   // Si se provee, el backend carga usuario/pass/marca automáticamente
      user?: string;
      pass?: string;
      port?: number;
      marca?: string;      // 'hikvision' | 'dahua' | '' (auto-detect)
    },
    @CurrentUser() operator?: any
  ) {
    this.logger.log(`🚪 [COMANDO] Enviando "${body.command}" a la IP ${body.ip} | Puerta ${body.doorId || 1}`);
    const result = await this.controlAccesoService.controlPuerta(
      body.ip,
      body.doorId || 1,
      body.command,
      {
        deviceId: body.deviceId,
        user: body.user,
        pass: body.pass,
        port: body.port,
        marca: body.marca,
        operator: operator,
      }
    );

    if (!result.ok) {
      throw new BadRequestException(result);
    }

    return result;
  }

  @Post('dispositivos/:id/colgar')
  @ApiOperation({ summary: 'Cuelga o cancela una llamada de citófono en el dispositivo de hardware' })
  async colgarLlamada(
    @Param('id') id: string,
    @Query('hardware') hardware?: string,
    @CurrentUser() operator?: any
  ) {
    const skipHardware = hardware === 'false' || hardware === '0';
    return this.controlAccesoService.colgarLlamadaDispositivo(id, operator, skipHardware);
  }

  @Post('dispositivos/:id/rechazar')
  @ApiOperation({ summary: 'Rechaza una llamada de citófono entrante en el dispositivo de hardware' })
  async rechazarLlamada(@Param('id') id: string, @CurrentUser() operator?: any) {
    return this.controlAccesoService.rechazarTimbreHardware(id);
  }

  @Post('dispositivos/:id/contestar')
  @ApiOperation({ summary: 'Contesta una llamada de citófono en el dispositivo de hardware y sincroniza todos los clientes' })
  async contestarLlamada(
    @Param('id') id: string,
    @Query('hardware') hardware?: string,
    @CurrentUser() operator?: any
  ) {
    const skipHardware = hardware === 'false' || hardware === '0';
    return this.controlAccesoService.contestarLlamadaDispositivo(id, operator, skipHardware);
  }

  @Put('audio-in')
  @ApiOperation({ summary: 'Recibe audio del micrófono y lo reenvía al dispositivo Hikvision' })
  async audioIn(
    @Req() req: any,
    @CurrentUser() operator?: any
  ) {
    const targetIp = String(req.headers['x-target-ip'] || req.headers['x-target-ip'.toLowerCase()] || '').trim();
    const deviceId = String(req.headers['x-target-device-id'] || '').trim() || undefined;

    if (!targetIp && !deviceId) {
      throw new BadRequestException('Falta X-Target-Ip o X-Target-Device-Id');
    }

    return this.controlAccesoService.relayAudioToDevice(req, targetIp, deviceId, operator);
  }

  @Public()
  @Get('audio-out')
  @ApiOperation({ summary: 'Proxy de audio de salida para escuchar el intercomunicador de la cámara' })
  async audioOut(
    @Query('ip') targetIp: string,
    @Query('deviceId') deviceId: string,
    @Res() res: Response
  ) {
    const ip = String(targetIp || '').trim();
    const devId = String(deviceId || '').trim() || undefined;

    if (!ip && !devId) {
      throw new BadRequestException('Falta ip o deviceId');
    }

    return this.controlAccesoService.relayAudioFromDevice(res, ip, devId);
  }

  @Get('dispositivos')
  @ApiOperation({ summary: 'Obtener lista de dispositivos IoT registrados' })
  async getDispositivos() {
    return this.controlAccesoService.findAllDispositivos();
  }

  @Post('dispositivos')
  @ApiOperation({ summary: 'Registrar un nuevo dispositivo IoT' })
  async createDispositivo(@Body() body: any) {
    return this.controlAccesoService.createDispositivo(body);
  }

  @Post('dispositivos/:id')
  @ApiOperation({ summary: 'Actualizar un dispositivo IoT' })
  async updateDispositivo(@Param('id') id: string, @Body() body: any) {
    return this.controlAccesoService.updateDispositivo(id, body);
  }

  @Post('dispositivos/:id/delete')
  @ApiOperation({ summary: 'Eliminar un dispositivo IoT' })
  async deleteDispositivo(@Param('id') id: string) {
    return this.controlAccesoService.deleteDispositivo(id);
  }

  @Get('personas')
  @ApiOperation({ summary: 'Obtener lista de personas en el sistema' })
  async getPersonas(@Query('dispositivoId') dispositivoId?: string) {
    return this.controlAccesoService.findAllPersonas({ dispositivoId });
  }

  @Post('personas')
  @ApiOperation({ summary: 'Crear o actualizar una persona de control de acceso' })
  async createPersona(@Body() body: CreatePersonaAccesoDto) {
    return this.controlAccesoService.createPersona(body);
  }

  @Post('personas/:id')
  @ApiOperation({ summary: 'Actualizar campos específicos de una persona (ej: activo)' })
  async updatePersona(@Param('id') id: string, @Body() body: any) {
    return this.controlAccesoService.updatePersona(id, body);
  }

  @Post('sync-hardware')
  @ApiOperation({ summary: 'Extrae usuarios y rostros directamente del hardware' })
  async syncHardware(@Body() body: { ip?: string; deviceId?: string; includePhotos?: boolean }) {
    this.logger.log(`[SYNC] Extrayendo datos del hardware ${body.deviceId || body.ip || 'sin destino'}`);
    return this.controlAccesoService.syncUsuariosHardware(body);
  }

  @Post('dispositivos/:id/sincronizar-personas')
  @ApiOperation({ summary: 'Sincroniza personas y rostros de un dispositivo registrado' })
  async syncHardwareDevice(@Param('id') id: string, @Body() body: { includePhotos?: boolean }) {
    this.logger.log(`🔄 [SYNC] Extrayendo personas del dispositivo ${id}`);
    return this.controlAccesoService.syncUsuariosHardware({ deviceId: id, includePhotos: body?.includePhotos });
  }

  @Get('dispositivos/:id/personas-hardware')
  @ApiOperation({ summary: 'Consulta las personas registradas en el hardware sin guardar en BD (preview)' })
  async fetchPersonasHardware(@Param('id') id: string) {
    this.logger.log(`📋 [PULL-PREVIEW] Consultando personas del dispositivo ${id}`);
    return this.controlAccesoService.fetchPersonasFromDevice(id);
  }

  @Post('dispositivos/:id/pull-to-recopilacion')
  @ApiOperation({ summary: 'Guarda personas seleccionadas del hardware en una lista de recopilación' })
  async pullToRecopilacion(
    @Param('id') id: string,
    @Body() body: {
      personas: Array<{ userId: string; nombre: string; codigoTarjeta?: string }>;
      lugarId?: number;
      crearLugar?: { nombre_lugar: string; descripcion?: string };
    }
  ) {
    this.logger.log(`💾 [PULL-SAVE] Guardando ${body.personas?.length || 0} personas del dispositivo ${id} en recopilación`);
    if (!body.personas || !Array.isArray(body.personas) || body.personas.length === 0) {
      throw new BadRequestException('Debe enviar al menos una persona');
    }
    if (!body.lugarId && !body.crearLugar?.nombre_lugar) {
      throw new BadRequestException('Debe seleccionar una lista de recopilación o crear una nueva');
    }
    return this.controlAccesoService.pullPersonasToRecopilacion(
      id,
      body.personas,
      body.lugarId,
      body.crearLugar,
    );
  }

  @Post('subir-rostro')
  @ApiOperation({ summary: 'Sincroniza foto de rostro al hardware' })
  async subirRostro(@Body() body: { ip: string, userId: string, faceBase64: string, deviceId?: string }) {
    this.logger.log(`👤 [ROSTRO] Subiendo cara para el usuario ${body.userId} en ${body.ip}`);
    return this.controlAccesoService.uploadRostro(body.ip, body.userId, body.faceBase64, body.deviceId);
  }

  @Post('personas/:personaId/push-to-device/:dispositivoId')
  @ApiOperation({ summary: 'Sincroniza una persona específica a un dispositivo específico' })
  async pushPersonaToDevice(@Param('personaId') personaId: string, @Param('dispositivoId') dispositivoId: string) {
    this.logger.log(`👤 [SYNC-PERSON] Pushing person ${personaId} to device ${dispositivoId}`);
    return this.controlAccesoService.pushPersonaToDevice(personaId, dispositivoId);
  }

  @Get('scan')
  @ApiOperation({ summary: 'Escanea la red en busca de dispositivos Hikvision/VMS' })
  async scanNetwork(
    @Query('range') range: string,
    @Query('mikrotikIp') mikrotikIp?: string,
    @Query('mikrotikUser') mikrotikUser?: string,
    @Query('mikrotikPass') mikrotikPass?: string,
    @Query('mikrotikPort') mikrotikPort?: string
  ) {
    try {
      return await this.controlAccesoService.scanNetwork(range, { mikrotikIp, mikrotikUser, mikrotikPass, mikrotikPort });
    } catch (error) {
      this.logger.error(`❌ [SCAN ERROR CONTROLLER]: ${error.message}`);
      throw new BadRequestException(error.message || 'Error al conectar con la API de MikroTik');
    }
  }

  @Post('validar-credenciales')
  @ApiOperation({ summary: 'Valida usuario y contraseña contra un hardware específico' })
  async validarCredenciales(@Body() body: { ip: string, user: string, pass: string, mikrotikIp?: string }) {
    return this.controlAccesoService.validateCredentials(body.ip, body.user, body.pass, body.mikrotikIp);
  }


  @Public()
  @Get('snapshot')
  @ApiOperation({ summary: 'Obtiene captura en vivo del dispositivo' })
  async getSnapshot(@Query('ip') ip: string, @Query('id') id: string, @Res() res: Response) {
    try {
      const buffer = await this.controlAccesoService.getSnapshot(ip || '192.168.1.117', id || undefined);
      res.set({
        'Content-Type': 'image/jpeg',
        'Content-Length': buffer.length,
        'Cache-Control': 'no-cache',
      });
      res.send(buffer);
    } catch (error) {
      res.status(500).send({ message: 'Error snapshot' });
    }
  }

  @Get('webrtc-stream/:id')
  @ApiOperation({ summary: 'Inicia el streaming WebRTC (MediaMTX) para un dispositivo IoT' })
  async startWebRTCStream(@Param('id') id: string) {
    this.logger.log(`🎥 [WEBRTC] Solicitando stream WebRTC para dispositivo: ${id}`);
    return this.controlAccesoService.startVideoStream(id);
  }

  @Public()
  @Get('webrtc-health')
  @ApiOperation({ summary: 'Verifica y purga automáticamente la salud de MediaMTX WebRTC' })
  async checkWebRtcHealth() {
    await this.controlAccesoService.cleanWebrtcIceServers();
    return { ok: true, message: 'MediaMTX verificado y purgado correctamente' };
  }

  @Public()
  @Get('event-system-status')
  @ApiOperation({ summary: 'Consulta el estado de solo lectura de los streams y polling de eventos/llamadas' })
  getEventSystemStatus() {
    return this.devicePoller.getEventSystemStatus();
  }

  @Public()
  @Post('simular-llamada')
  @ApiOperation({ summary: 'Simula un evento de llamada de citófono para probar la interfaz' })
  async simularLlamada(@Body() body: { deviceId?: string }) {
    const devId = body?.deviceId || 'b1de3230-aa82-4217-a0a3-f09074b1e42f';
    let devName = 'Dispositivo';
    try {
      const dev = await this.devicePoller.getDeviceById(devId);
      if (dev?.nombre_identificador) devName = dev.nombre_identificador;
    } catch {}
    const evento: any = {
      dispositivo_id: devId,
      nombre_dispositivo: devName,
      tipo_evento: 'llamada',
      timestamp: new Date().toISOString(),
      detalles_raw: { simulated: true }
    };
    this.devicePoller.saveAndEmit(evento);
    return { ok: true, mensaje: 'Llamada simulada emitida', evento };
  }

  @Public()
  @Post('dispositivos/sincronizar-intercomunicadores')
  @ApiOperation({ summary: 'Auto-configura de forma masiva e inteligente todos los citófonos Hikvision hacia su respectivo túnel VPS' })
  async sincronizarIntercomunicadores() {
    this.logger.log(`📞 [SYNC-INTERCOM] Iniciando sincronización masiva de citófonos Hikvision...`);
    return this.devicePoller.autoConfigurarTodosLosIntercomunicadoresHikvision();
  }

  @Public()
  @Post('dispositivos/:id/sincronizar-intercomunicador')
  @ApiOperation({ summary: 'Auto-configura un citófono Hikvision individual (IP Central según túnel y botón físico)' })
  async sincronizarIntercomunicadorIndividual(@Param('id') id: string) {
    this.logger.log(`📞 [SYNC-INTERCOM] Sincronizando citófono Hikvision individual: ${id}`);
    const dev = await this.devicePoller.getDeviceById(id);
    if (!dev) return { ok: false, mensaje: 'Dispositivo no encontrado' };

    const ip = dev.ip_direccion;
    const port = dev.configuracion_tecnica?.puertos_mapeados?.mapped_http || dev.configuracion_tecnica?.puerto || 80;
    const user = dev.credencial_usuario || 'admin';
    const pass = dev.credencial_password || '';

    await this.devicePoller.configureHikvisionIntercom(dev, ip, port, user, pass);
    return { ok: true, mensaje: `Citófono ${dev.nombre_identificador} sincronizado correctamente` };
  }

  @Public()
  @Post('dispositivos/:id/sincronizar-nat')
  @ApiOperation({ summary: 'Sincroniza y crea/actualiza automáticamente las reglas NAT en MikroTik según la marca (Dahua/Hikvision)' })
  async sincronizarNat(@Param('id') id: string) {
    this.logger.log(`🔧 [SYNC-NAT] Solicitando sincronización de reglas NAT MikroTik para dispositivo: ${id}`);
    return this.controlAccesoService.sincronizarNatMikrotikDispositivo(id);
  }

  @Public()
  @Get('dahua-audio-setup/:id')
  @ApiOperation({ summary: 'Diagnostica y activa el audio G.711A en dispositivos Dahua (DHI-ASI3203E-W)' })
  async dahuaAudioSetup(@Param('id') id: string) {
    this.logger.log(`🎙️ [DAHUA AUDIO SETUP] Solicitando activación de audio para dispositivo: ${id}`);
    return this.controlAccesoService.diagnosticarYActivarAudioDahua(id);
  }

  @Public()
  @Get('dahua-reboot/:id')
  @ApiOperation({ summary: 'Configura audio/altavoz y reinicia un dispositivo Dahua vía CGI' })
  async dahuaReboot(@Param('id') id: string) {
    this.logger.log(`🔄 [DAHUA REBOOT] Solicitando reinicio para dispositivo: ${id}`);
    return this.controlAccesoService.rebootDahuaDispositivo(id);
  }

  @Public()
  @Get('dahua-reboot-all')
  @ApiOperation({ summary: 'Configura audio/altavoz y reinicia todos los Dahua en Edificio Vado' })
  async dahuaRebootAll() {
    this.logger.log(`🔄 [DAHUA REBOOT ALL] Solicitando reinicio masivo de todos los Dahua Vado`);
    return this.controlAccesoService.rebootAllDahuaVado();
  }

  @Public()
  @Get('dahua-test-full/:id')
  @ApiOperation({ summary: 'Diagnostico profundo de audio bidireccional y llamadas Dahua' })
  async dahuaTestFull(@Param('id') id: string) {
    this.logger.log(`🔍 [DAHUA TEST FULL] Ejecutando diagnostico profundo para: ${id}`);
    return this.controlAccesoService.testDahuaFull(id);
  }

  @Public()
  @Get('dahua-test-door/:id')
  @ApiOperation({ summary: 'Prueba todas las variantes de apertura de puerta en Dahua' })
  async dahuaTestDoor(@Param('id') id: string) {
    this.logger.log(`🚪 [DAHUA TEST DOOR] Probando variantes de apertura para: ${id}`);
    return this.controlAccesoService.testDahuaDoorVariants(id);
  }

  @Public()
  @Get('debug-intercom/:id')
  @ApiOperation({ summary: 'Queries intercom configuration and status' })
  async debugIntercom(@Param('id') id: string) {
    this.logger.log(`🔍 [DEBUG-INTERCOM] Querying call config for device: ${id}`);
    return this.controlAccesoService.debugIntercomDevice(id);
  }

  @Public()
  @Post('dahua-voice/:id')
  @ApiOperation({ summary: 'Configura la voz de confirmación en el parlante físico del terminal Dahua' })
  async setDahuaVoice(
    @Param('id') id: string,
    @Body() body?: { voiceId?: number }
  ) {
    const voiceId = body?.voiceId !== undefined ? Number(body.voiceId) : 3;
    this.logger.log(`🔊 [DAHUA VOICE] Configurando VoiceID=${voiceId} en terminal: ${id}`);
    return this.controlAccesoService.setDahuaVoice(id, voiceId);
  }

  @Public()
  @Get('dahua-voice/:id')
  @ApiOperation({ summary: 'Activa por defecto VoiceID=3 (Attendance checked / Asistencia) en el terminal Dahua' })
  async setDahuaVoiceGet(
    @Param('id') id: string,
    @Query('voiceId') voiceIdQuery?: string
  ) {
    const voiceId = voiceIdQuery !== undefined ? Number(voiceIdQuery) : 3;
    this.logger.log(`🔊 [DAHUA VOICE] Configurando VoiceID=${voiceId} en terminal: ${id}`);
    return this.controlAccesoService.setDahuaVoice(id, voiceId);
  }

  @Public()
  @Get('test-dahua-sip/:id')
  @ApiOperation({ summary: 'Diagnostico de conectividad SIP / RTP hacia terminal Dahua' })
  async testDahuaSip(@Param('id') id: string) {
    this.logger.log(`📞 [TEST-DAHUA-SIP] Probando conexión SIP con dispositivo: ${id}`);
    return this.controlAccesoService.testDahuaSip(id);
  }


  @Get('recopilacion/lugares')
  @ApiOperation({ summary: 'Lista lugares de recopilacion de datos' })
  async getLugaresRecopilacion() {
    return this.controlAccesoService.getLugaresRecopilacion();
  }

  @Post('recopilacion/lugares')
  @ApiOperation({ summary: 'Crea lugar y link de recopilacion de datos' })
  async createLugarRecopilacion(
    @Body() body: {
      nombre_lugar: string;
      descripcion?: string;
      requiere_torre?: boolean;
      tipo_recopilacion?: string;
      codigo_seguridad?: string;
      creado_por?: number;
      fecha_vigencia?: string;
    }
  ) {
    return this.controlAccesoService.createLugarRecopilacion(body);
  }

  @Put('recopilacion/lugares/:id')
  @ApiOperation({ summary: 'Actualiza lugar y link de recopilacion de datos' })
  async updateLugarRecopilacion(
    @Param('id') id: string,
    @Body() body: {
      nombre_lugar: string;
      descripcion?: string;
      requiere_torre?: boolean;
      tipo_recopilacion?: string;
      codigo_seguridad?: string;
      fecha_vigencia?: string;
    }
  ) {
    return this.controlAccesoService.updateLugarRecopilacion(Number(id), body);
  }

  @Delete('recopilacion/lugares/:id')
  @ApiOperation({ summary: 'Elimina un lugar y su link de recopilacion' })
  async deleteLugarRecopilacion(@Param('id') id: string) {
    return this.controlAccesoService.deleteLugarRecopilacion(Number(id));
  }

  @Get('recopilacion/lugares/:lugarId/registros')
  @ApiOperation({ summary: 'Lista registros de recopilacion por lugar' })
  async getRegistrosRecopilacion(@Param('lugarId') lugarId: string) {
    return this.controlAccesoService.getRegistrosRecopilacion(Number(lugarId));
  }

  @Put('recopilacion/registros/:id')
  @ApiOperation({ summary: 'Actualiza los datos personales y de vehículo de un registro recopilado' })
  async updateRegistroRecopilacion(@Param('id') id: string, @Body() body: any) {
    return this.controlAccesoService.updateRegistroRecopilacion(Number(id), body);
  }

  @Put('recopilacion/registros/:id/toggle-tag')
  @ApiOperation({ summary: 'Habilita o inhabilita el tag RFID de un registro de recopilacion' })
  async toggleTagRecopilacion(@Param('id') id: string, @Body('activo') activo: boolean) {
    return this.controlAccesoService.toggleEstadoTagRecopilacion(Number(id), activo);
  }

  @Delete('recopilacion/registros/:id')
  @ApiOperation({ summary: 'Elimina un registro de recopilación' })
  async deleteRegistroRecopilacion(@Param('id') id: string) {
    return this.controlAccesoService.deleteRegistroRecopilacion(Number(id));
  }

  @Public()
  @Get('recopilacion/public/:token')
  @ApiOperation({ summary: 'Obtiene metadata publica del formulario por token' })
  async getPublicForm(@Param('token') token: string) {
    return this.controlAccesoService.getPublicForm(token);
  }

  @Public()
  @Post('recopilacion/public/:token/validar-codigo')
  @ApiOperation({ summary: 'Valida codigo de seguridad del formulario publico' })
  async validarCodigo(@Param('token') token: string, @Body() body: { codigo_seguridad: string }) {
    return this.controlAccesoService.validarCodigo(token, body?.codigo_seguridad || '');
  }

  @Public()
  @Post('recopilacion/public/:token/registrar')
  @ApiOperation({ summary: 'Registra datos del formulario publico con consentimiento' })
  async registrarPublico(
    @Param('token') token: string,
    @Body() body: any,
    @Req() req: any
  ) {
    return this.controlAccesoService.registrarPublico(token, body, req);
  }

  // --- ENDPOINTS DE CONFIGURACIÓN (SERVIDORES MIKROTIK & MODELOS DISPOSITIVOS) ---

  @Get('config/servidores')
  @ApiOperation({ summary: 'Obtiene lista de servidores MikroTik registrados' })
  async getServidoresMikrotik() {
    return this.controlAccesoService.findServidoresMikrotik();
  }

  @Post('config/servidores')
  @ApiOperation({ summary: 'Crea/registra un servidor MikroTik' })
  async createServidorMikrotik(@Body() body: any) {
    return this.controlAccesoService.createServidorMikrotik(body);
  }

  @Post('config/servidores/:id/delete')
  @ApiOperation({ summary: 'Elimina un servidor MikroTik' })
  async deleteServidorMikrotik(@Param('id') id: string) {
    return this.controlAccesoService.deleteServidorMikrotik(Number(id));
  }

  @Get('config/modelos')
  @ApiOperation({ summary: 'Obtiene lista de modelos de dispositivos' })
  async getModelosDispositivos() {
    return this.controlAccesoService.findModelosDispositivos();
  }

  @Post('config/modelos')
  @ApiOperation({ summary: 'Crea/registra un modelo de dispositivo' })
  async createModeloDispositivo(@Body() body: any) {
    return this.controlAccesoService.createModeloDispositivo(body);
  }

  @Post('config/modelos/:id/delete')
  @ApiOperation({ summary: 'Elimina un modelo de dispositivo' })
  async deleteModeloDispositivo(@Param('id') id: string) {
    return this.controlAccesoService.deleteModeloDispositivo(Number(id));
  }

  // ─── WEBHOOKS — Las cámaras mandan aquí sus eventos automáticamente ───────

  /**
   * Hikvision manda un POST aquí cada vez que alguien pasa su tarjeta/cara.
   * La cámara ya fue configurada para apuntar a esta URL al arrancar el backend.
   */
  @Public()
  @Post('webhook/evento/hik/:dispositivoId')
  @ApiOperation({ summary: '[WEBHOOK] Receptor de eventos push de cámaras Hikvision' })
  async webhookHikvision(@Param('dispositivoId') dispositivoId: string, @Body() body: any) {
    this.logger.log(`📥 [Webhook HIK] Evento recibido de dispositivo ${dispositivoId}`);
    return this.devicePoller.procesarWebhookHikvision(body, dispositivoId);
  }

  /**
   * Dahua manda un POST aquí cada vez que hay un evento de acceso.
   */
  @Public()
  @Post('webhook/evento/dahua/:dispositivoId')
  @ApiOperation({ summary: '[WEBHOOK] Receptor de eventos push de cámaras Dahua' })
  async webhookDahua(@Param('dispositivoId') dispositivoId: string, @Body() body: any) {
    this.logger.log(`📥 [Webhook DH] Evento recibido de dispositivo ${dispositivoId}`);
    return this.devicePoller.procesarWebhookDahua(body, dispositivoId);
  }

  // ─── HISTORIAL DE EVENTOS ─────────────────────────────────────────────────

  @Get('eventos/historial')
  @ApiOperation({ summary: 'Obtiene el historial de eventos de acceso con filtros opcionales' })
  async getEventosHistorial(
    @Query('dispositivoId') dispositivoId?: string,
    @Query('limit') limit?: string,
    @Query('desde') desde?: string,
  ) {
    return this.controlAccesoService.getEventosHistorial({
      dispositivoId,
      limit: limit ? Number(limit) : 50,
      desde,
    });
  }

  @Get('logs')
  @ApiOperation({ summary: 'Alias del historial de eventos VMS' })
  async getLogs(
    @Query('dispositivoId') dispositivoId?: string,
    @Query('limit') limit?: string,
    @Query('desde') desde?: string,
  ) {
    return this.controlAccesoService.getEventosHistorial({
      dispositivoId,
      limit: limit ? Number(limit) : 50,
      desde,
    });
  }

  @Post('recopilacion/sync-registro')
  @ApiOperation({ summary: 'Sincronizar registro recopilado y crear cuenta de residente' })
  async syncRecopilacion(
    @Body() body: { registroId: number; dispositivoIds: string[] }
  ) {
    if (!body.registroId) {
      throw new BadRequestException('registroId es obligatorio');
    }
    return this.controlAccesoService.syncRecopilacionRegistro(
      body.registroId,
      body.dispositivoIds || []
    );
  }

  @Post('recopilacion/sync-registros')
  @ApiOperation({ summary: 'Sincronizar múltiples registros recopilados y crear cuentas de residente' })
  async syncRecopilaciones(
    @Body() body: { registroIds: number[]; dispositivoIds: string[] }
  ) {
    if (!body.registroIds || !Array.isArray(body.registroIds) || body.registroIds.length === 0) {
      throw new BadRequestException('registroIds es obligatorio y debe ser un arreglo');
    }
    return this.controlAccesoService.syncRecopilacionRegistros(
      body.registroIds,
      body.dispositivoIds || []
    );
  }

  @Delete('personas/:id')
  @ApiOperation({ summary: 'Eliminar una persona de la base de datos y de los dispositivos vinculados' })
  async deletePersona(@Param('id') id: string) {
    return this.controlAccesoService.deletePersona(id);
  }

  @Delete('dispositivos/:dispositivoId/personas/:personaId')
  @ApiOperation({ summary: 'Eliminar una persona de un dispositivo específico sin borrarla globalmente' })
  async deletePersonaDeDispositivo(
    @Param('dispositivoId') dispositivoId: string,
    @Param('personaId') personaId: string
  ) {
    return this.controlAccesoService.eliminarPersonaDeDispositivo(dispositivoId, personaId);
  }

  @Delete('personas/:personaId/dispositivos/:dispositivoId')
  @ApiOperation({ summary: 'Alias para eliminar una persona de un dispositivo específico' })
  async deletePersonaDeDispositivoAlias(
    @Param('personaId') personaId: string,
    @Param('dispositivoId') dispositivoId: string
  ) {
    return this.controlAccesoService.eliminarPersonaDeDispositivo(dispositivoId, personaId);
  }

  // ─────────────────────────────────────────────────────────────────
  // VISITAS
  // ─────────────────────────────────────────────────────────────────

  @Get('visitas')
  @ApiOperation({ summary: 'Listar visitas programadas' })
  async getVisitas(@Query('estado') estado?: string, @Query('dispositivo_id') dispositivo_id?: string, @Query('limit') limit?: string) {
    return this.controlAccesoService.getVisitas({ estado, dispositivo_id, limit: limit ? parseInt(limit) : undefined });
  }

  @Post('visitas')
  @ApiOperation({ summary: 'Crear nueva visita y generar QR' })
  async createVisita(@Body() body: any, @CurrentUser() user?: any) {
    const operador = user || {};
    body.operador_nombre = body.operador_nombre || operador.nombre_completo || 'Operador';
    body.operador_id = body.operador_id || String(operador.id || '');
    return this.controlAccesoService.createVisita(body);
  }

  @Put('visitas/:id')
  @ApiOperation({ summary: 'Editar o reprogramar una visita' })
  async updateVisita(@Param('id') id: string, @Body() body: any) {
    return this.controlAccesoService.updateVisita(id, body);
  }

  @Delete('visitas/:id')
  @ApiOperation({ summary: 'Cancelar una visita' })
  async cancelarVisita(@Param('id') id: string) {
    return this.controlAccesoService.cancelarVisita(id);
  }

  @Get('visitas/validar-qr/:token')
  @Public()
  @ApiOperation({ summary: 'Validar token QR de visita y registrar ingreso' })
  async validarQrVisita(@Param('token') token: string) {
    return this.controlAccesoService.validarQrVisita(token);
  }

  @Post('visitas/:id/registrar-egreso')
  @ApiOperation({ summary: 'Registrar egreso del visitante' })
  async registrarEgresoVisita(@Param('id') id: string) {
    return this.controlAccesoService.registrarEgresoVisita(id);
  }
}
