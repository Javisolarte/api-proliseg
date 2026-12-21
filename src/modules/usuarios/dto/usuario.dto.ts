import { ApiProperty } from "@nestjs/swagger"
import { IsString, IsOptional, IsBoolean, IsInt, MinLength } from "class-validator"

export class UpdateUsuarioDto {
  @ApiProperty({ example: "Juan Pérez García", required: false })
  @IsOptional()
  @IsString()
  nombre_completo?: string

  @ApiProperty({ example: "3001234567", required: false })
  @IsOptional()
  @IsString()
  telefono?: string

  @ApiProperty({ example: "supervisor", required: false })
  @IsOptional()
  @IsString()
  rol?: string

  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  estado?: boolean

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  notif_comunicaciones?: boolean

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  notif_comunicaciones_sonido?: boolean
}

export class AsignarModuloDto {
  @ApiProperty({ example: 1 })
  @IsInt()
  modulo_id: number

  @ApiProperty({ example: true })
  @IsBoolean()
  concedido: boolean
}

export class ResetUsuarioPasswordDto {
  @ApiProperty({ example: "Proliseg2026*", description: "Nueva contraseña (mínimo 6 caracteres)" })
  @IsString({ message: "La contraseña debe ser una cadena de texto" })
  @MinLength(6, { message: "La contraseña debe tener al menos 6 caracteres" })
  password: string
}
