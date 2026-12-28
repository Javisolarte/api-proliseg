import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
  InternalServerErrorException,
  Inject,
  forwardRef,
} from "@nestjs/common";
import { Reflector } from '@nestjs/core';
import * as crypto from 'crypto';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { SupabaseService } from "../../supabase/supabase.service";
import { AuthService } from "../../auth/auth.service";

@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly authCache = new Map<string, { userObj: any; expiresAt: number }>();
  private readonly inFlightAuth = new Map<string, Promise<any>>();
  private readonly CACHE_TTL_MS = 300_000; // 5 min en memoria (limitado al exp del JWT)

  constructor(
    private reflector: Reflector,
    private readonly supabaseService: SupabaseService,
    @Inject(forwardRef(() => AuthService))
    private readonly authService: AuthService
  ) { }

  private verifySupabaseJwtLocally(token: string): { id: string; email?: string; expMs?: number } | null {
    const secret = process.env.SUPABASE_JWT_SECRET;
    if (!secret) return null;

    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [headerB64, payloadB64, signatureB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', secret)
      .update(`${headerB64}.${payloadB64}`)
      .digest();
    const actualSig = Buffer.from(signatureB64, 'base64url');

    if (
      expectedSig.length !== actualSig.length ||
      !crypto.timingSafeEqual(expectedSig, actualSig)
    ) {
      throw new UnauthorizedException("Token inválido o firma incorrecta.");
    }

    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (payload.exp && payload.exp * 1000 <= Date.now()) {
      throw new UnauthorizedException("Token expirado.");
    }
    if (!payload.sub) return null;

    return {
      id: payload.sub,
      email: payload.email,
      expMs: payload.exp ? payload.exp * 1000 : undefined,
    };
  }

  private getJwtExpiryMs(token: string): number {
    try {
      const parts = token.split('.');
      if (parts.length !== 3) return Date.now() + this.CACHE_TTL_MS;
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (payload?.exp) return payload.exp * 1000;
    } catch {}
    return Date.now() + this.CACHE_TTL_MS;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const authHeader = request.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new UnauthorizedException("Token no proporcionado o formato inválido");
    }

    const token = authHeader.replace("Bearer ", "");
    const now = Date.now();

    // ✅ Fast-path: retornar desde caché en memoria si sigue vigente
    const cached = this.authCache.get(token);
    if (cached && cached.expiresAt > now) {
      request.user = cached.userObj;
      return true;
    }

    try {
      let pending = this.inFlightAuth.get(token);
      if (!pending) {
        pending = this.resolveAuthenticatedUser(token).finally(() => {
          this.inFlightAuth.delete(token);
        });
        this.inFlightAuth.set(token, pending);
      }

      const userObj = await pending;
      request.user = userObj;
      return true;
    } catch (error) {
      this.authCache.delete(token);
      console.error("❌ [JwtAuthGuard] Error de autenticación:", error?.message || error);
      throw new UnauthorizedException("Token inválido o expirado.");
    }
  }

  private async resolveAuthenticatedUser(token: string): Promise<any> {
    // ✅ Verificar el token localmente si SUPABASE_JWT_SECRET está configurado; fallback a GoTrue
    const localUser = this.verifySupabaseJwtLocally(token);
    const user = localUser ?? await this.supabaseService.verifyToken(token);

    if (!user?.id) {
      throw new UnauthorizedException("Usuario no encontrado en el token.");
    }

    // ✅ Obtener el perfil completo primero (resuelve usuarios_externos.id entero)
    const supabase = this.supabaseService.getClientWithAuth(token);
    const perfil = await this.authService.getProfile(user.id, token);

    if (!perfil?.user) {
      throw new InternalServerErrorException("No se pudo obtener el perfil completo del usuario.");
    }

    // Resolver empleado usando usuarios_externos.id (entero), con fallback por correo
    let empleadoRow: any = null;
    const { data: empByUser } = await supabase
      .from('empleados')
      .select('id, rol, nombre_completo')
      .eq('usuario_id', perfil.user.id)
      .maybeSingle();

    if (empByUser) {
      empleadoRow = empByUser;
    } else if (perfil.user.correo || user.email) {
      const { data: empByEmail } = await supabase
        .from('empleados')
        .select('id, rol, nombre_completo')
        .eq('correo', perfil.user.correo || user.email)
        .maybeSingle();
      empleadoRow = empByEmail;
    }

    const empleadoId = empleadoRow?.id || perfil.user.empleado_id || null;

    const userObj = {
      ...user,
      ...perfil.user,
      auth_user_id: user.id,
      empleadoId: empleadoId, // 🔥 ID real de tabla empleados para supervisor/vigilante
      empleado_id: empleadoId,
      empleadoRol: empleadoRow?.rol || perfil.user.rol || null,
      permisos: perfil.permisos, // 🔥 clave: el guard los podrá leer
    };

    if (this.authCache.size > 1000) {
      const oldestKey = this.authCache.keys().next().value;
      if (oldestKey) this.authCache.delete(oldestKey);
    }
    const jwtExpMs = this.getJwtExpiryMs(token);
    const expiresAt = Math.min(Date.now() + this.CACHE_TTL_MS, jwtExpMs);
    this.authCache.set(token, {
      userObj,
      expiresAt,
    });

    return userObj;
  }
}
