import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import * as dns from 'dns';
import * as net from 'net';

import { LocalStorageClient } from '../common/storage/local-storage-client';

try {
  dns.setDefaultResultOrder?.('ipv4first');
  (net as any).setDefaultAutoSelectFamilyAttemptTimeout?.(400);
} catch {}

@Injectable()
export class SupabaseService implements OnModuleInit {
  private readonly logger = new Logger(SupabaseService.name);
  private supabaseClient: SupabaseClient; // Cliente estándar (anon)
  private supabaseAdmin: SupabaseClient;  // Cliente admin (service role)
  private localStorageClient: LocalStorageClient;

  constructor(private readonly configService: ConfigService) {}

  private getResolvedUrl(): string {
    const rawUrl = this.configService.get<string>('INTERNAL_SUPABASE_URL') || this.configService.get<string>('SUPABASE_URL');
    if (process.env.INTERNAL_SUPABASE_URL) {
      return process.env.INTERNAL_SUPABASE_URL;
    }
    // ⚡ Aceleración de Red Interna: Bypass Cloudflare hacia Kong local en el VPS
    if (process.env.NODE_ENV === 'production' && rawUrl?.includes('supabase.proliseg.com')) {
      return 'http://supabase-kong:8000';
    }
    return rawUrl || '';
  }

  onModuleInit() {
    const supabaseUrl = this.getResolvedUrl();
    const supabaseAnonKey = this.configService.get<string>('SUPABASE_ANON_KEY');
    const supabaseServiceRoleKey = this.configService.get<string>('SUPABASE_SERVICE_ROLE_KEY');

    if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey) {
      throw new Error('❌ Supabase configuration keys are missing (URL, ANON_KEY, SERVICE_ROLE_KEY)');
    }

    this.logger.log(`⚡ Supabase Service conectando a: ${supabaseUrl}`);

    // Cliente normal (RLS activado)
    this.supabaseClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { autoRefreshToken: true, persistSession: false },
    });

    // Cliente admin (bypass RLS)
    this.supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    // Inicializar almacenamiento local SSD
    this.localStorageClient = new LocalStorageClient();
    Object.defineProperty(this.supabaseClient, 'storage', {
      get: () => this.localStorageClient,
      configurable: true,
    });
    Object.defineProperty(this.supabaseAdmin, 'storage', {
      get: () => this.localStorageClient,
      configurable: true,
    });

    this.logger.log('✅ Supabase clients & Local SSD Storage initialized successfully');
  }

  /** Retorna cliente anónimo (RLS activo) */
  getClient(): SupabaseClient {
    if (!this.supabaseClient) throw new Error('Supabase client not initialized');
    return this.supabaseClient;
  }

  /** Retorna cliente admin (bypass RLS) */
  getSupabaseAdminClient(): SupabaseClient {
    if (!this.supabaseAdmin) throw new Error('Supabase admin client not initialized');
    return this.supabaseAdmin;
  }

  /** Crea un cliente con token de usuario autenticado */
  getClientWithAuth(token: string): SupabaseClient {
    const supabaseUrl = this.getResolvedUrl();
    const supabaseAnonKey = this.configService.get<string>('SUPABASE_ANON_KEY');

    if (!supabaseUrl || !supabaseAnonKey) {
      throw new Error('Supabase URL or Anon Key not defined in configuration');
    }

    return createClient(supabaseUrl, supabaseAnonKey, {
      global: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
  }

  /** Verifica token y retorna el usuario */
  async verifyToken(token: string) {
    const { data, error } = await this.supabaseAdmin.auth.getUser(token);
    if (error) throw error;
    return data.user;
  }
}
