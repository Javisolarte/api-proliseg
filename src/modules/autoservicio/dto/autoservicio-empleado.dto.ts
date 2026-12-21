import { IsNumber, IsOptional, IsString, IsNotEmpty } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class ActivarMiPanicoDto {
    @ApiProperty({ example: 4.7110, description: 'Latitud actual del dispositivo' })
    @IsNumber()
    @IsNotEmpty()
    latitud: number;

    @ApiProperty({ example: -74.0721, description: 'Longitud actual del dispositivo' })
    @IsNumber()
    @IsNotEmpty()
    longitud: number;

    @ApiProperty({ example: 3, description: 'ID del puesto donde se encuentra (opcional)', required: false })
    @IsOptional()
    @IsNumber()
    puesto_id?: number;

    @ApiProperty({ example: 8, description: 'ID del turno activo (opcional)', required: false })
    @IsOptional()
    @IsNumber()
    turno_id?: number;

    @ApiProperty({ example: 10, description: 'Precisión del GPS en metros (opcional)', required: false })
    @IsOptional()
    @IsNumber()
    precision_metros?: number;

    @ApiProperty({ example: 'android', description: 'Sistema operativo del dispositivo', required: false })
    @IsOptional()
    @IsString()
    dispositivo?: string;

    @ApiProperty({ example: '1.3.0', description: 'Versión de la aplicación móvil', required: false })
    @IsOptional()
    @IsString()
    version_app?: string;
}

export class RegistrarMiAsistenciaEntradaDto {
    @ApiProperty({ example: 10, description: 'ID del turno asignado (opcional para técnicos con horario flexible)', required: false })
    @IsOptional()
    @IsNumber()
    turno_id?: number;

    @ApiProperty({ example: '3.4516', description: 'Latitud GPS actual' })
    @IsString()
    @IsNotEmpty()
    latitud: string;

    @ApiProperty({ example: '-76.5320', description: 'Longitud GPS actual' })
    @IsString()
    @IsNotEmpty()
    longitud: string;

    @ApiProperty({ example: 'Inicio jornada mañana', description: 'Observaciones opcionales', required: false })
    @IsOptional()
    @IsString()
    observaciones?: string;

    @ApiProperty({ example: 'Inicio jornada mañana', description: 'Alias de observaciones enviado por app móvil', required: false })
    @IsOptional()
    @IsString()
    observacion?: string;

    @ApiProperty({ example: 'https://...', description: 'URL de la foto de evidencia', required: false })
    @IsOptional()
    @IsString()
    foto_url?: string;

    @ApiProperty({ example: 'data:image/jpeg;base64,...', description: 'Foto en base64 enviada por la app', required: false })
    @IsOptional()
    @IsString()
    foto?: string;
}

export class RegistrarMiAsistenciaSalidaDto {
    @ApiProperty({ example: 10, description: 'ID del turno (opcional para técnicos con horario flexible)', required: false })
    @IsOptional()
    @IsNumber()
    turno_id?: number;

    @ApiProperty({ example: 125, description: 'ID del registro de asistencia (entrada) previo', required: false })
    @IsOptional()
    @IsNumber()
    asistencia_id?: number;

    @ApiProperty({ example: 125, description: 'Alias para asistencia_id', required: false })
    @IsOptional()
    @IsNumber()
    id?: number;

    @ApiProperty({ example: '3.4516', description: 'Latitud GPS actual' })
    @IsString()
    @IsNotEmpty()
    latitud: string;

    @ApiProperty({ example: '-76.5320', description: 'Longitud GPS actual' })
    @IsString()
    @IsNotEmpty()
    longitud: string;

    @ApiProperty({ example: 'Salida mediodía / almuerzo', description: 'Observaciones opcionales', required: false })
    @IsOptional()
    @IsString()
    observaciones?: string;

    @ApiProperty({ example: 'Salida mediodía / almuerzo', description: 'Alias de observaciones enviado por app móvil', required: false })
    @IsOptional()
    @IsString()
    observacion?: string;

    @ApiProperty({ example: 'https://...', description: 'URL de la foto de evidencia', required: false })
    @IsOptional()
    @IsString()
    foto_url?: string;

    @ApiProperty({ example: 'data:image/jpeg;base64,...', description: 'Foto en base64 enviada por la app', required: false })
    @IsOptional()
    @IsString()
    foto?: string;
}

export class RegistrarMiUbicacionDto {
    @ApiProperty({ example: 4.7109123, description: 'Latitud actual' })
    @IsNumber()
    @IsNotEmpty()
    latitud: number;

    @ApiProperty({ example: -74.0721123, description: 'Longitud actual' })
    @IsNumber()
    @IsNotEmpty()
    longitud: number;

    @ApiProperty({ example: 85, description: 'Nivel de batería del dispositivo (0-100)', required: false })
    @IsOptional()
    @IsNumber()
    bateria?: number;

    @ApiProperty({ example: 1.2, description: 'Velocidad de desplazamiento en m/s', required: false })
    @IsOptional()
    @IsNumber()
    velocidad?: number;

    @ApiProperty({ example: 10, description: 'Precisión del GPS en metros', required: false })
    @IsOptional()
    @IsNumber()
    precision_metros?: number;

    @ApiProperty({ example: 'tracking', description: 'Tipo de punto GPS', required: false })
    @IsOptional()
    @IsString()
    evento?: string;
}
