import {
    WebSocketGateway,
    WebSocketServer,
    SubscribeMessage,
    OnGatewayConnection,
    OnGatewayDisconnect,
    MessageBody,
    ConnectedSocket,
} from '@nestjs/websockets';
import { Server, Socket, Namespace } from 'socket.io';
import { Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { AuthService } from '../auth/auth.service';
import { UbicacionesService } from './ubicaciones.service';
import { RegistrarUbicacionDto } from './dto/ubicaciones.dto';

// 🟢 Estados explícitos del tracking
export enum TrackingState {
    ACTIVE = 'ACTIVE',
    PAUSED = 'PAUSED',
    STOPPED = 'STOPPED'
}

interface TrackingSession {
    socket_id: string;
    empleado_id: number;
    state: TrackingState;

    // Estado para validación y throttling
    last_update_ts: number;   // Timestamp del último mensaje recibido (server time)
    last_client_ts: number;   // Timestamp del último punto (client time)

    // Estado para persistencia
    last_saved_at: number;    // Server time del último guardado DB
    last_saved_lat: number;
    last_saved_lng: number;

    // Configuración activa (podría venir de DB)
    config: {
        min_distance: number;
        min_interval: number;
        accuracy_threshold: number;
    };
}

@WebSocketGateway({
    cors: { origin: '*' },
    namespace: 'ubicaciones',
})
export class UbicacionesGateway implements OnGatewayConnection, OnGatewayDisconnect {
    @WebSocketServer() server: Namespace;
    private logger: Logger = new Logger('UbicacionesGateway');

    // Almacenamiento en memoria volátil (Map<EmpleadoID, Session>)
    // Usamos EmpleadoID como clave para manejar reconexiones (socket cambia, empleado no)
    private activeSessions: Map<number, TrackingSession> = new Map();
    // Mapa auxiliar SocketID -> EmpleadoID
    private socketToEmpleado: Map<string, number> = new Map();

    // Constantes de seguridad
    private readonly SPEED_LIMIT_KMH = 250; // Descartar lecturas GPS imposibles
    private readonly ALERT_SPEED_KMH = Number(process.env.SUPERVISION_VELOCIDAD_MAX_KMH || 80);
    private readonly MAX_Time_DRIFT_MS = 10 * 60 * 1000; // Tolerar +/- 10 min de reloj móvil
    private lastSpeedAlertAt: Map<number, number> = new Map();

    constructor(
        private readonly authService: AuthService,
        private readonly ubicacionesService: UbicacionesService
    ) { }

    async handleConnection(client: Socket) {
        try {
            const token = client.handshake.auth?.token || client.handshake.query?.token;
            if (!token) {
                client.disconnect();
                return;
            }

            const user = await this.authService.validateToken(token as string);
            if (!user || !user.valid) {
                client.disconnect();
                return;
            }

            // Resolver empleado_id y usuario_id reales desde BD
            const resolved = await this.ubicacionesService.resolverEmpleadoPorAuthUserId(user.user_id);
            const empleado_id = resolved.empleado_id || 0;

            client.data.user = {
                ...user,
                empleado_id,
                usuario_id: resolved.usuario_id,
                rol: resolved.rol,
            };

            if (empleado_id > 0) {
                this.socketToEmpleado.set(client.id, empleado_id);
                const existing = this.activeSessions.get(empleado_id);
                if (existing) {
                    existing.socket_id = client.id;
                }
            }

            this.logger.log(`📍 Cliente conectado: ${user.email} (emp: ${empleado_id})`);
        } catch (error) {
            client.disconnect();
        }
    }

    handleDisconnect(client: Socket) {
        const empleadoId = this.socketToEmpleado.get(client.id);
        if (empleadoId) {
            this.socketToEmpleado.delete(client.id);
            const session = this.activeSessions.get(empleadoId);
            if (session && session.socket_id === client.id) {
                this.server.to('tracking_dashboard').emit('supervisor_offline', {
                    empleado_id: empleadoId,
                    ts: Date.now()
                });
            }
        }
        this.logger.log(`📍 Cliente desconectado: ${client.id}`);
    }

    /**
     * ▶️ START TRACKING: Inicia sesión explícita
     */
    @SubscribeMessage('start_tracking')
    handleStartTracking(@ConnectedSocket() client: Socket, @MessageBody() data: { empleado_id?: number }) {
        const empleadoId = data?.empleado_id || client.data?.user?.empleado_id || 0;
        if (!empleadoId) return { success: false, error: 'Missing empleado_id' };

        const existing = this.activeSessions.get(empleadoId);

        const config = {
            min_distance: 25,      // 25 metros
            min_interval: 15000,   // 15 segundos
            accuracy_threshold: 120 // 120 metros de tolerancia en campo
        };

        const session: TrackingSession = existing || {
            socket_id: client.id,
            empleado_id: empleadoId,
            state: TrackingState.ACTIVE,
            last_update_ts: Date.now(),
            last_client_ts: 0,
            last_saved_at: 0,
            last_saved_lat: 0,
            last_saved_lng: 0,
            config
        };

        session.socket_id = client.id;
        session.state = TrackingState.ACTIVE;

        this.activeSessions.set(empleadoId, session);
        this.socketToEmpleado.set(client.id, empleadoId);

        client.join(`tracking_employee_${empleadoId}`);

        this.logger.log(`▶️ Tracking iniciado para empleado ${empleadoId}`);
        this.server.to('tracking_dashboard').emit('supervisor_online', {
            empleado_id: empleadoId,
            ts: Date.now()
        });

        return { success: true, state: 'ACTIVE', config };
    }

    /**
     * ⏹️ STOP TRACKING
     */
    @SubscribeMessage('stop_tracking')
    handleStopTracking(@ConnectedSocket() client: Socket) {
        const empleadoId = this.socketToEmpleado.get(client.id);
        if (empleadoId) {
            const session = this.activeSessions.get(empleadoId);
            if (session) {
                session.state = TrackingState.STOPPED;
                this.activeSessions.delete(empleadoId); // Limpieza completa
            }
        }
        return { success: true, state: 'STOPPED' };
    }

    /**
     * 🛰️ UPDATE LOCATION: Loop principal
     */
    @SubscribeMessage('update_location')
    async handleUpdateLocation(
        @MessageBody() data: RegistrarUbicacionDto,
        @ConnectedSocket() client: Socket
    ) {
        const now = Date.now();
        const empleadoId = data.empleado_id || client.data?.user?.empleado_id || this.socketToEmpleado.get(client.id) || 0;
        if (!empleadoId) return { success: false, error: 'Missing empleado_id' };

        // Enriquecer con IDs resueltos
        const payloadToSave: RegistrarUbicacionDto = {
            ...data,
            empleado_id: empleadoId,
            usuario_id: data.usuario_id || client.data?.user?.usuario_id || undefined,
            timestamp: data.timestamp || now,
            evento: data.evento || 'tracking',
        };

        // 1. Recuperar sesión
        let session = this.activeSessions.get(empleadoId);

        if (!session) {
            session = {
                socket_id: client.id,
                empleado_id: empleadoId,
                state: TrackingState.ACTIVE,
                last_update_ts: now,
                last_client_ts: 0,
                last_saved_at: 0,
                last_saved_lat: 0,
                last_saved_lng: 0,
                config: { min_distance: 25, min_interval: 15000, accuracy_threshold: 120 }
            };
            this.activeSessions.set(empleadoId, session);
            this.socketToEmpleado.set(client.id, empleadoId);
        }

        // 2. 🛡️ VALIDACIONES
        if (session.state !== TrackingState.ACTIVE) {
            return { success: false, error: 'Tracking not active' };
        }

        if (!payloadToSave.latitud || !payloadToSave.longitud || (payloadToSave.latitud === 0 && payloadToSave.longitud === 0)) {
            return { success: false, error: 'Invalid zero coords' };
        }

        if (payloadToSave.timestamp <= session.last_client_ts) {
            return { success: true, info: 'Duplicate ignored' };
        }

        const acc = payloadToSave.precision_metros || 50;
        if (acc > session.config.accuracy_threshold) {
            return { success: false, error: 'Low accuracy' };
        }

        // Calcular velocidad en km/h (si viene en m/s en `velocidad`, convertir a km/h)
        const speedKmh = payloadToSave.velocidad_kmh != null
            ? Number(payloadToSave.velocidad_kmh)
            : (payloadToSave.velocidad != null ? Math.round(Number(payloadToSave.velocidad) * 3.6 * 10) / 10 : 0);

        if (speedKmh > this.SPEED_LIMIT_KMH) {
            return { success: false, error: 'Impossible speed' };
        }

        // --- PUNTO VÁLIDO ---
        session.last_client_ts = payloadToSave.timestamp;
        session.last_update_ts = now;

        const estadoMovimiento = speedKmh >= 5 ? 'en_movimiento' : 'detenido';

        const payloadVisual = {
            empleado_id: empleadoId,
            supervisor_id: empleadoId,
            ejecucion_id: payloadToSave.ejecucion_id ?? null,
            lat: payloadToSave.latitud,
            lng: payloadToSave.longitud,
            ts: payloadToSave.timestamp,
            speed: payloadToSave.velocidad ?? (speedKmh / 3.6),
            velocidad_kmh: speedKmh,
            heading: payloadToSave.heading ?? null,
            batt: payloadToSave.bateria ?? null,
            acc: payloadToSave.precision_metros ?? null,
            en_movimiento: payloadToSave.en_movimiento ?? (speedKmh >= 5),
            estado_movimiento: estadoMovimiento,
            red: payloadToSave.red ?? null,
            type: 'visual'
        };

        // 3. 📡 BROADCAST VISUAL EN TIEMPO REAL
        this.server.to('tracking_dashboard').emit('location_visual', payloadVisual);
        this.server.to(`tracking_employee_${empleadoId}`).emit('location_visual', payloadVisual);

        // Alerta de exceso de velocidad (throttle cada 60s por supervisor)
        if (speedKmh > this.ALERT_SPEED_KMH) {
            const lastAlert = this.lastSpeedAlertAt.get(empleadoId) || 0;
            if (now - lastAlert > 60000) {
                this.lastSpeedAlertAt.set(empleadoId, now);
                this.server.to('tracking_dashboard').emit('supervision_alerta', {
                    tipo: 'exceso_velocidad',
                    supervisor_id: empleadoId,
                    ejecucion_id: payloadToSave.ejecucion_id ?? null,
                    velocidad_kmh: speedKmh,
                    limite: this.ALERT_SPEED_KMH,
                    lat: payloadToSave.latitud,
                    lng: payloadToSave.longitud,
                    ts: now,
                });
            }
        }

        // 4. 💾 PERSISTENCIA (Throttled / Adaptativa)
        const dist = this.calculateDistance(session.last_saved_lat, session.last_saved_lng, payloadToSave.latitud, payloadToSave.longitud);
        const timeDiff = now - session.last_saved_at;
        const shouldSave = (dist > session.config.min_distance) || (timeDiff > session.config.min_interval);

        if (shouldSave) {
            session.last_saved_at = now;
            session.last_saved_lat = payloadToSave.latitud;
            session.last_saved_lng = payloadToSave.longitud;

            this.server.to(`tracking_employee_${empleadoId}`).emit('location_persisted', {
                ...payloadVisual,
                type: 'persisted'
            });

            this.ubicacionesService.registrar(payloadToSave).catch(err =>
                this.logger.error(`Error DB Save: ${err.message}`)
            );
        }

        return { success: true, velocidad_kmh: speedKmh };
    }

    // --- EVENTOS DE SUPERVISIÓN EN TIEMPO REAL HACIA EL DASHBOARD ---
    @OnEvent('supervision.ruta_estado')
    onRutaEstado(payload: any) {
        this.server?.to('tracking_dashboard').emit('supervision_ruta_estado', payload);
    }

    @OnEvent('supervision.visita_iniciada')
    onVisitaIniciada(payload: any) {
        this.server?.to('tracking_dashboard').emit('supervision_visita_iniciada', payload);
    }

    @OnEvent('supervision.revista_completada')
    onRevistaCompletada(payload: any) {
        this.server?.to('tracking_dashboard').emit('supervision_revista_completada', payload);
    }

    @OnEvent('supervision.exceso_velocidad')
    onExcesoVelocidad(payload: any) {
        this.server?.to('tracking_dashboard').emit('supervision_alerta', { tipo: 'exceso_velocidad', ...payload });
    }

    @OnEvent('supervision.novedad')
    onNovedad(payload: any) {
        this.server?.to('tracking_dashboard').emit('supervision_alerta', { tipo: payload.panico ? 'panico' : 'novedad', ...payload });
    }

    @OnEvent('supervision.novedad_resuelta')
    onNovedadResuelta(payload: any) {
        this.server?.to('tracking_dashboard').emit('supervision_novedad_resuelta', payload);
    }

    /**
     * 🖥️ DASHBOARD: Join Rooms
     */
    @SubscribeMessage('join_tracking')
    handleJoinTracking(@ConnectedSocket() client: Socket) {
        client.join('tracking_dashboard');
        return { success: true };
    }

    @SubscribeMessage('track_employee')
    handleTrackEmployee(@MessageBody() body: { empleado_id: number }, @ConnectedSocket() client: Socket) {
        client.join(`tracking_employee_${body.empleado_id}`);
        return { success: true };
    }

    /**
     * 👮 KILL SWITCH (Backend -> App)
     */
    @SubscribeMessage('force_stop_tracking')
    handleForceStop(@MessageBody() body: { empleado_id: number, reason: string }, @ConnectedSocket() client: Socket) {
        // Enviar orden de detención a la sala personal del empleado
        const session = this.activeSessions.get(body.empleado_id);
        if (session) {
            session.state = TrackingState.STOPPED;
            // Emitir evento al socket específico de la app
            this.server.to(session.socket_id).emit('stop_tracking_command', {
                reason: body.reason || 'Admin Command'
            });
        }
        return { success: true };
    }

    // --- UTILS ---
    private calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
        if (!lat1 || !lon1 || !lat2 || !lon2) return 99999; // Si no hay previo, forzar guardado

        const R = 6371e3;
        const φ1 = lat1 * Math.PI / 180;
        const φ2 = lat2 * Math.PI / 180;
        const Δφ = (lat2 - lat1) * Math.PI / 180;
        const Δλ = (lon2 - lon1) * Math.PI / 180;

        const a = Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
            Math.cos(φ1) * Math.cos(φ2) *
            Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

        return R * c;
    }
}
