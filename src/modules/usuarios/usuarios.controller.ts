import { Controller, Get, Put, Patch, Delete, Body, Param, ParseIntPipe, UseGuards, Post } from "@nestjs/common"
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from "@nestjs/swagger"
import { UsuariosService } from "./usuarios.service"
import { UpdateUsuarioDto, AsignarModuloDto, ResetUsuarioPasswordDto } from "./dto/usuario.dto"
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard"
import { PermissionsGuard } from "../auth/guards/permissions.guard"
import { RequirePermissions } from "../auth/decorators/permissions.decorator"
import { Roles } from "../auth/decorators/roles.decorator"

@ApiTags("Usuarios")
@Controller("usuarios")
@UseGuards(JwtAuthGuard, PermissionsGuard)
@ApiBearerAuth("JWT-auth")
export class UsuariosController {
  constructor(private readonly usuariosService: UsuariosService) { }

  @Get()
  @RequirePermissions("usuarios.manage")
  @ApiOperation({ summary: "Listar todos los usuarios" })
  @ApiResponse({ status: 200, description: "Lista de usuarios" })
  async findAll() {
    return this.usuariosService.findAll()
  }

  @Get(':id')
  @RequirePermissions('usuarios.manage')
  @ApiOperation({ summary: 'Obtener usuario por ID' })
  @ApiResponse({ status: 200, description: 'Usuario encontrado' })
  async findOne(@Param('id') id: number) {
    return this.usuariosService.findOne(id);
  }

  @Put(":id")
  @RequirePermissions("usuarios.manage")
  @ApiOperation({ summary: "Actualizar usuario" })
  @ApiResponse({ status: 200, description: "Usuario actualizado exitosamente" })
  async update(@Param('id') id: number, @Body() updateUsuarioDto: UpdateUsuarioDto) {
    return this.usuariosService.update(id, updateUsuarioDto)
  }

  @Delete(':id')
  @RequirePermissions('usuarios.manage')
  @Roles('superusuario', 'administrador')
  @ApiOperation({ summary: 'Desactivar usuario' })
  @ApiResponse({ status: 200, description: 'Usuario desactivado exitosamente' })
  async remove(@Param('id') id: number) {
    return this.usuariosService.remove(id);
  }

  @Get(':id/permisos')
  @RequirePermissions('usuarios.manage')
  @ApiOperation({ summary: 'Obtener permisos de un usuario' })
  @ApiResponse({ status: 200, description: 'Permisos del usuario' })
  async getPermisos(@Param('id') id: number) {
    return this.usuariosService.getPermisos(id);
  }

  @Post(":id/modulos")
  @RequirePermissions("usuarios.manage")
  @Roles("superusuario", "administrador")
  @ApiOperation({ summary: "Asignar o revocar módulo a usuario" })
  @ApiResponse({ status: 200, description: "Módulo asignado/revocado exitosamente" })
  async asignarModulo(@Param('id') id: number, @Body() asignarModuloDto: AsignarModuloDto) {
    return this.usuariosService.asignarModulo(id, asignarModuloDto)
  }

  @Patch(":id/reset-password")
  @RequirePermissions("usuarios.manage")
  @ApiOperation({ summary: "Restablecer contraseña directamente desde administración" })
  @ApiResponse({ status: 200, description: "Contraseña restablecida exitosamente" })
  async resetPassword(
    @Param("id", ParseIntPipe) id: number,
    @Body() resetDto: ResetUsuarioPasswordDto,
  ) {
    return this.usuariosService.resetPassword(id, resetDto)
  }
}
