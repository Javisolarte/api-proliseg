import { CacheInterceptor } from '@nestjs/cache-manager';
import { CallHandler, ExecutionContext, Injectable } from '@nestjs/common';
import { Observable, tap } from 'rxjs';

@Injectable()
export class HttpCacheInterceptor extends CacheInterceptor {
  private readonly keysByPrefix = new Map<string, Set<string>>();

  private getResourcePrefix(url: string): string {
    const clean = (url || '').split('?')[0];
    const parts = clean.split('/').filter(Boolean);
    // e.g. /api/empleados/123 -> /api/empleados
    if (parts.length >= 2 && parts[0] === 'api') {
      return `/${parts[0]}/${parts[1]}`;
    }
    return parts.length ? `/${parts[0]}` : '/';
  }

  private async invalidatePrefix(prefix: string): Promise<void> {
    const keys = this.keysByPrefix.get(prefix);
    if (!keys || keys.size === 0) return;

    this.keysByPrefix.delete(prefix);
    await Promise.all(
      Array.from(keys).map((key) =>
        Promise.resolve(this.cacheManager?.del?.(key)).catch(() => undefined),
      ),
    );
  }

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<any>> {
    const request = context.switchToHttp().getRequest();
    const method = request?.method;
    const url = request?.originalUrl || request?.url || '';

    if (method && method !== 'GET') {
      const prefix = this.getResourcePrefix(url);
      return next.handle().pipe(
        tap(() => {
          this.invalidatePrefix(prefix).catch(() => undefined);
        }),
      );
    }

    return super.intercept(context, next);
  }

  trackBy(context: ExecutionContext): string | undefined {
    const request = context.switchToHttp().getRequest();
    const { method, headers } = request;
    const url = request?.originalUrl || request?.url || '';

    if (method !== 'GET') {
      return undefined;
    }

    // Bypass cache for auth, health check, metrics, and real-time endpoints
    if (
      url.includes('/auth') ||
      url.includes('/metrics') ||
      url.includes('/health') ||
      url.includes('/boton-panico') ||
      url.includes('/ubicaciones') ||
      url.includes('/supervisor') ||
      url.includes('/rutas') ||
      url.includes('/visitas') ||
      url.includes('/minutas') ||
      url.includes('/eventos') ||
      url.includes('/webhooks') ||
      url.includes('/snapshot') ||
      url.includes('/control-acceso') ||
      url.includes('/alarmas') ||
      url.includes('/radio-operacion') ||
      url.includes('/comunicaciones') ||
      url.includes('/notificaciones')
    ) {
      return undefined;
    }

    let key: string;
    const user = request.user;
    if (user && user.id) {
      key = `${url}:user:${user.id}`;
    } else if (headers?.authorization) {
      const shortToken = headers.authorization.replace('Bearer ', '').slice(-20);
      key = `${url}:token:${shortToken}`;
    } else {
      key = url;
    }

    const prefix = this.getResourcePrefix(url);
    let bucket = this.keysByPrefix.get(prefix);
    if (!bucket) {
      bucket = new Set<string>();
      this.keysByPrefix.set(prefix, bucket);
    }
    if (bucket.size > 200) {
      const oldest = bucket.values().next().value;
      if (oldest) bucket.delete(oldest);
    }
    bucket.add(key);

    return key;
  }
}
