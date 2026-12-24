import type {
  DownloadCaptcha,
  DownloadCrawlResult,
  DownloadLinkStatus,
  DownloadManual,
} from '@muxplorer/shared';
import type { CnlPayload } from './jdownloader';

export interface DownloadResource {
  name: string;
  size: number;
  files: { name: string; path: string; size: number }[];
}

export interface EngineTask {
  id: string;
  // Set by the adapter after verifying the task's ownership and staging path.
  requestId?: string;
  status: 'pending' | 'running' | 'paused' | 'failed' | 'done';
  outputName?: string;
  selectedFiles?: number[];
  resource?: DownloadResource;
  downloaded: number;
  speed: number;
  error?: string;
  manual?: DownloadManual;
}

export interface CrawlRequest {
  urls?: string[];
  password?: string;
  container?: { name: string; dataBase64: string };
  cnl?: CnlPayload;
}

export interface DownloadProvider {
  info(): Promise<{ version: string }>;
  list(): Promise<EngineTask[]>;
  get(id: string): Promise<EngineTask | null>;
  /** `ref` identifies the exact link of a previous capture. */
  add(url: string, id: string, ref?: string): Promise<string>;
  crawl?(request: CrawlRequest): Promise<DownloadCrawlResult>;
  /** Encrypts and recovers the link kept to restore a download that the engine loses. */
  protect?(url: string, id: string): string;
  reveal?(value: string, id: string): string;
  /** Why the engine that owns a task cannot confirm now whether it exists. */
  unavailable?(id?: string): string | undefined;
  globalCaptchas?(): Promise<DownloadCaptcha[]>;
  answerCaptcha?(captchaId: string, answer: string): Promise<boolean>;
  skipCaptcha?(captchaId: string): Promise<boolean>;
  pause(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  cancel(id: string): Promise<void>;
  remove(id: string): Promise<void>;
}
export const DOWNLOAD_PROVIDER = Symbol('DownloadProvider');

export class HostDownloadError extends Error {
  constructor(
    message: string,
    readonly status: Exclude<DownloadLinkStatus, 'online' | 'warning'> = 'unknown',
  ) {
    super(message);
  }
}

export class ProviderError extends Error {
  constructor(
    readonly kind:
      'auth' | 'connection' | 'response' | 'rejected' | 'missing' | 'starting' | 'missing-engine',
  ) {
    super(
      {
        auth: 'El motor rechazó la autenticación. Revisa el token del servicio.',
        connection: 'No se pudo conectar con el motor de descargas.',
        response: 'El motor devolvió una respuesta inesperada.',
        rejected: 'El motor no pudo realizar la operación solicitada.',
        missing: 'La tarea ya no existe en el motor de descargas.',
        starting: 'JDownloader se está iniciando o actualizando.',
        'missing-engine': 'La imagen instalada no incluye JDownloader.',
      }[kind],
    );
  }
}
