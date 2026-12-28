import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';

import { LocalStorageClient } from '../../common/storage/local-storage-client';
import { resolveInternalSupabaseUrl } from '../../common/utils/supabase-url.util';

@Injectable()
export class SupabaseService implements OnModuleInit {
  private readonly logger = new Logger(SupabaseService.name);
  private supabaseClient: SupabaseClient; // Cliente estándar (anon)
  private supabaseAdmin: SupabaseClient;  // Cliente admin (service role)
  private localStorageClient: LocalStorageClient;

  constructor(private readonly configService: ConfigService) { }

  private getResolvedUrl(): string {
    return resolveInternalSupabaseUrl(
      this.configService.get<string>('SUPABASE_URL'),
      this.configService.get<string>('INTERNAL_SUPABASE_URL'),
    );
  }

  private attachLocalStorage(client: SupabaseClient): SupabaseClient {
    if (this.localStorageClient) {
      Object.defineProperty(client, 'storage', {
        get: () => this.localStorageClient,
        configurable: true,
      });
    }
    return client;
  }

  onModuleInit() {
    const supabaseUrl = this.getResolvedUrl();
    const supabaseAnonKey = this.configService.get<string>('SUPABASE_ANON_KEY');
    const supabaseServiceRoleKey = this.configService.get<string>('SUPABASE_SERVICE_ROLE_KEY');

    if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey) {
      throw new Error('❌ Supabase configuration keys are missing (URL, ANON_KEY, SERVICE_ROLE_KEY)');
    }

    this.logger.log(`⚡ Supabase Service conectando a: ${supabaseUrl}`);

    // Cliente normal (RLS activado, sin estado mutable de sesión entre peticiones)
    this.supabaseClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    // Cliente admin (bypass RLS)
    this.supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    // Inicializar almacenamiento local SSD
    this.localStorageClient = new LocalStorageClient();
    this.attachLocalStorage(this.supabaseClient);
    this.attachLocalStorage(this.supabaseAdmin);

    this.logger.log('✅ Supabase clients & Local SSD Storage initialized successfully');
  }

  /** Crea un cliente anónimo aislado (sin mutar sesión del singleton) */
  createAnonClient(): SupabaseClient {
    const supabaseUrl = this.getResolvedUrl();
    const supabaseAnonKey = this.configService.get<string>('SUPABASE_ANON_KEY');

    if (!supabaseUrl || !supabaseAnonKey) {
      throw new Error('Supabase URL or Anon Key not defined in configuration');
    }

    return this.attachLocalStorage(
      createClient(supabaseUrl, supabaseAnonKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      }),
    );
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

    return this.attachLocalStorage(
      createClient(supabaseUrl, supabaseAnonKey, {
        global: {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      }),
    );
  }

  /** Verifica token y retorna el usuario */
  async verifyToken(token: string) {
    const { data, error } = await this.supabaseAdmin.auth.getUser(token);
    if (error) throw error;
    return data.user;
  }
  /** Sube un archivo a Supabase Storage */
  async uploadFile(bucket: string, path: string, file: Buffer, mimeType: string): Promise<string> {
    const { data, error } = await this.supabaseAdmin.storage
      .from(bucket)
      .upload(path, file, {
        contentType: mimeType,
        upsert: true,
      });

    if (error) {
      this.logger.error(`Error uploading file to ${bucket}/${path}: ${error.message}`);
      throw error;
    }

    return data.path;
  }

  /** Obtiene una URL firmada para descarga temporal */
  async getSignedUrl(bucket: string, path: string, expiresIn: number = 3600): Promise<string> {
    const { data, error } = await this.supabaseAdmin.storage
      .from(bucket)
      .createSignedUrl(path, expiresIn);

    if (error) {
      this.logger.error(`Error getting signed URL for ${bucket}/${path}: ${error.message}`);
      throw error;
    }

    return data.signedUrl;
  }

  /** Elimina un archivo de Supabase Storage */
  async deleteFile(bucket: string, path: string): Promise<void> {
    const { error } = await this.supabaseAdmin.storage
      .from(bucket)
      .remove([path]);

    if (error) {
      this.logger.error(`Error deleting file from ${bucket}/${path}: ${error.message}`);
      throw error;
    }
  }
}
