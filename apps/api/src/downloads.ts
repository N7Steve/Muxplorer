import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type {
  Download,
  DownloadAction,
  DownloadCaptcha,
  DownloadMove,
  DownloadPriority,
  DownloadBulkResult,
  DownloadCounts,
  DownloadCrawlResult,
  DownloadEngine,
  DownloadGroup,
  DownloadPackage,
  DownloadsPage,
  DownloadStatus,
  Location,
} from '@muxplorer/shared';
import { config } from './config';
import { diagnostic } from './diagnostics';
import {
  defaultDownloadDestination,
  DownloadPublication,
  PublicationError,
  type Publication,
} from './download-publication';
import {
  type CrawlRequest,
  DOWNLOAD_PROVIDER,
  HostDownloadError,
  ProviderError,
  type DownloadProvider,
  type EngineTask,
} from './download-provider';
import { childLocation, safeName } from './paths';
import { Store } from './store';
import { downloadPart, nameFromLink } from './download-parts';

interface RecordData {
  id: string;
  createdAt: string;
  digest: string;
  engineId?: string;
  phase: 'creating' | 'active' | 'cancelled' | 'completed' | 'rejected' | 'manual';
  intent?: 'cancel' | 'remove';
  cleaned?: boolean;
  publication?: Publication;
  publicationError?: string;
  name?: string;
  total?: number;
  destination?: Location;
  downloadError?: string;
  expectedParts?: number;
  /** Package shared by links added together (not a multipart archive). */
  pkg?: DownloadPackage;
  /** Queue position (lower first) and priority, applied by the Muxplorer scheduler. */
  order?: number;
  priority?: DownloadPriority;
  /** Paused by the user; applied again if the engine forgets it. */
  paused?: boolean;
  /** Paused by the scheduler (not by the user) while waiting for a free slot. */
  held?: boolean;
  /** Encrypted link, kept only until the download ends, to add it again if it gets lost. */
  link?: string;
  restores?: number;
  /** Host link of a download that versions before 0.9 left waiting for the browser. */
  source?: string;
}

const creationGrace = 30_000;
const maxRestores = 5;
const rank: Record<DownloadPriority, number> = { high: 0, normal: 1, low: 2 };
const queueStates: DownloadStatus[] = ['pending', 'running', 'paused', 'manual', 'publishing'];
export const defaultMaxActive = 3;
export const maxActiveLimit = 20;

/** Rows that the list and the queue keep together: multipart archives, then added packages. */
function groupKey(view: Download) {
  const destination = view.destination ?? defaultDownloadDestination;
  if (view.multipart) return JSON.stringify([destination, view.multipart.key]);
  if (view.package) return JSON.stringify([destination, 'package', view.package.id]);
  return view.id;
}
const digest = (url: string) => createHash('sha256').update(url).digest('hex');
const sameLocation = (a: Location, b: Location) => a.root === b.root && a.path === b.path;
const activeStates: DownloadStatus[] = ['pending', 'running', 'publishing'];
const issueStates: DownloadStatus[] = ['failed', 'missing', 'publication-failed'];
export type DownloadFilter =
  'all' | 'active' | 'paused' | 'issues' | 'manual' | 'completed' | 'cancelled';

function resolvedName(task?: EngineTask) {
  const resource = task?.resource;
  const candidate = task?.outputName || resource?.name || resource?.files[0]?.name;
  try {
    if (candidate) return safeName(candidate);
  } catch {
    // The raw URL and malformed names stay outside the public metadata.
  }
  return undefined;
}

@Injectable()
export class Downloads implements OnModuleInit, OnModuleDestroy {
  private readonly records = new Map<string, RecordData>();
  private tasks = new Map<string, EngineTask>();
  private readonly publicationRetry = new Map<string, number>();
  private engine: DownloadEngine;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private queue: Promise<unknown> = Promise.resolve();
  private publication?: Promise<void>;
  private publishingId?: string;
  private captchasSnapshot: DownloadCaptcha[] = [];

  constructor(
    private readonly store: Store,
    private readonly files: DownloadPublication,
    @Inject(DOWNLOAD_PROVIDER) private readonly provider: DownloadProvider,
    @Optional() private readonly engineUrl = config.GOPEED_URL,
    @Optional() private readonly token = config.GOPEED_API_TOKEN,
  ) {
    let order = 0;
    for (const { data } of store.db.prepare('SELECT data FROM downloads ORDER BY rowid').all()) {
      const record = JSON.parse(String(data)) as RecordData;
      // Records from earlier versions keep their arrival order.
      order = Math.max(order + 1, record.order ?? 0);
      this.records.set(record.id, { ...record, order: record.order ?? order });
    }
    this.engine = engineUrl
      ? { status: 'connecting' }
      : {
          status: 'disabled',
          message: 'Configura GOPEED_URL en el servidor para activar el motor de descargas.',
        };
  }

  onModuleInit() {
    if (this.engineUrl) this.schedule(0);
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.queue;
    await this.publication;
  }

  private schedule(delay: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.refresh().finally(() => {
        const active =
          this.engine.status === 'connected' &&
          (this.captchasSnapshot.length > 0 ||
            [...this.tasks.values()].some(
              (task) => ['pending', 'running'].includes(task.status) || Boolean(task.manual),
            ));
        this.schedule(active || this.engine.status === 'connecting' ? 2500 : 6000);
      });
    }, delay);
    this.timer.unref();
  }

  private serial<T>(action: () => Promise<T>) {
    const work = this.queue.then(action);
    this.queue = work.catch(() => undefined);
    return work;
  }

  private save(record: RecordData) {
    this.store.db
      .prepare(
        'INSERT INTO downloads VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
      )
      .run(record.id, JSON.stringify(record));
    this.records.set(record.id, record);
  }

  private canRestore(record: RecordData) {
    return (
      !!record.link &&
      !record.publication &&
      (record.restores ?? 0) < maxRestores &&
      !this.provider.unavailable?.(record.engineId)
    );
  }

  /**
   * Adds again a download that its engine no longer has: engines save their lists with some
   * delay and a sudden death loses the latest changes. Also returns to the queue what
   * versions before 0.9 left waiting for the browser.
   */
  private async restore() {
    const record = [...this.records.values()].find(
      (item) =>
        !item.intent &&
        item.id !== this.publishingId &&
        !this.tasks.has(item.id) &&
        (item.phase === 'manual' ||
          (this.canRestore(item) &&
            (item.phase === 'active' ||
              (item.phase === 'creating' &&
                Date.now() - Date.parse(item.createdAt) >= creationGrace)))),
    );
    if (!record) return;
    const next: RecordData = { ...record, source: undefined };
    try {
      const url = record.source ?? (record.link && this.provider.reveal?.(record.link, record.id));
      if (!url) throw new HostDownloadError('Vuelve a añadir el enlace.');
      diagnostic('downloads.restore', { id: record.id });
      const engineId = await this.provider.add(url, record.id);
      this.save({
        ...next,
        link: this.sealed(url, record.id),
        engineId,
        phase: 'active',
        downloadError: undefined,
        restores: (record.restores ?? 0) + 1,
      });
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      this.save({
        ...next,
        phase: 'rejected',
        downloadError:
          error instanceof HostDownloadError
            ? error.message
            : 'No se pudo recuperar la descarga. Vuelve a añadir el enlace.',
      });
    }
  }

  private sealed(url: string, id: string) {
    try {
      return this.provider.protect?.(url, id);
    } catch {
      return undefined;
    }
  }

  // --- Queue order, priorities and concurrency ---

  private nextOrder() {
    let max = 0;
    for (const record of this.records.values()) max = Math.max(max, record.order ?? 0);
    return max + 1;
  }

  private compare(a: RecordData, b: RecordData) {
    return (
      rank[a.priority ?? 'normal'] - rank[b.priority ?? 'normal'] || (a.order ?? 0) - (b.order ?? 0)
    );
  }

  maxActive() {
    const saved = Number(this.store.get('downloadMaxActive'));
    return Number.isInteger(saved) && saved >= 1 && saved <= maxActiveLimit
      ? saved
      : defaultMaxActive;
  }

  setMaxActive(value: number) {
    this.store.set('downloadMaxActive', String(value));
    if (!this.stopped) void this.refresh();
    return value;
  }

  /** Runs the first downloads by priority and order; the rest wait paused in their engine. */
  private async balance() {
    for (const record of this.records.values()) {
      const task = this.tasks.get(record.id);
      if (!record.paused || record.intent || !task) continue;
      if (!['pending', 'running'].includes(task.status)) continue;
      try {
        await this.provider.pause(task.id);
        task.status = 'paused';
        task.manual = undefined;
      } catch {
        diagnostic('downloads.schedule_retry', { id: record.id });
      }
    }
    const limit = this.maxActive();
    const queue = [...this.records.values()]
      .filter((record) => {
        const task = this.tasks.get(record.id);
        return (
          record.phase === 'active' &&
          !record.intent &&
          !record.paused &&
          !record.publication &&
          record.id !== this.publishingId &&
          !!task &&
          (['pending', 'running'].includes(task.status) ||
            (task.status === 'paused' && !!record.held))
        );
      })
      .sort((a, b) => this.compare(a, b));
    for (const [index, initial] of queue.entries()) {
      const task = this.tasks.get(initial.id)!;
      const record = this.records.get(initial.id)!;
      try {
        if (index < limit) {
          if (!record.held) continue;
          if (task.status === 'paused') await this.provider.resume(task.id);
          task.status = 'pending';
          this.save({ ...record, held: false });
        } else if (task.status !== 'paused') {
          await this.provider.pause(task.id);
          task.status = 'paused';
          if (!record.held) this.save({ ...record, held: true });
        } else if (!record.held) this.save({ ...record, held: true });
      } catch {
        diagnostic('downloads.schedule_retry', { id: record.id });
      }
    }
  }

  /** Pending downloads grouped like the list (multipart packages move together). */
  private queueUnits() {
    const units = new Map<string, RecordData[]>();
    for (const record of this.records.values()) {
      if (record.intent) continue;
      const view = this.view(record);
      if (!queueStates.includes(view.status)) continue;
      const key = groupKey(view);
      units.set(key, [...(units.get(key) ?? []), record]);
    }
    const head = (unit: RecordData[]) => [...unit].sort((a, b) => this.compare(a, b))[0];
    return [...units.values()].sort((a, b) => this.compare(head(a), head(b)));
  }

  /** Moves a download (or its whole package) within its priority band. */
  move(ids: string[], to: DownloadMove) {
    return this.serial(async () => {
      const units = this.queueUnits();
      const index = units.findIndex((unit) => unit.some((record) => ids.includes(record.id)));
      if (index < 0) throw new ConflictException('La descarga ya no está en la cola.');
      const [unit] = units.splice(index, 1);
      const band = (item: RecordData[]) =>
        Math.min(...item.map((record) => rank[record.priority ?? 'normal']));
      const same = units
        .map((item, position) => ({ item, position }))
        .filter(({ item }) => band(item) === band(unit))
        .map(({ position }) => position);
      const before = same.filter((position) => position < index);
      const after = same.filter((position) => position >= index);
      const target =
        to === 'top'
          ? (same[0] ?? index)
          : to === 'bottom'
            ? same.length
              ? same[same.length - 1] + 1
              : index
            : to === 'up'
              ? (before.at(-1) ?? index)
              : after.length
                ? after[0] + 1
                : index;
      units.splice(target, 0, unit);
      let order = 1;
      for (const item of units)
        for (const record of [...item].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)))
          this.save({ ...this.records.get(record.id)!, order: order++ });
      // History keeps its own (higher) numbers; new downloads still go last.
      return { ok: true };
    }).finally(() => {
      if (!this.stopped) void this.refresh();
    });
  }

  prioritize(ids: string[], priority: DownloadPriority) {
    return this.serial(async () => {
      let changed = 0;
      for (const id of new Set(ids)) {
        const record = this.records.get(id);
        if (!record || record.intent === 'remove') continue;
        this.save({ ...record, priority });
        changed++;
      }
      if (!changed) throw new NotFoundException('Descarga no encontrada.');
      return { ok: true };
    }).finally(() => {
      if (!this.stopped) void this.refresh();
    });
  }

  /** Answers the CAPTCHA that a download is waiting for. */
  answer(id: string, captchaId: string, value: string) {
    this.row(id);
    return this.answerGlobal(captchaId, value);
  }

  async answerGlobal(captchaId: string, value: string): Promise<{ ok: boolean }> {
    const solved = await this.provider.answerCaptcha?.(captchaId, value);
    if (!solved)
      throw new ConflictException('Ese CAPTCHA ya no está pendiente. Actualiza la lista.');
    if (!this.stopped) void this.refresh();
    return { ok: true };
  }

  async skipGlobal(captchaId: string): Promise<{ ok: boolean }> {
    await this.provider.skipCaptcha?.(captchaId);
    if (!this.stopped) void this.refresh();
    return { ok: true };
  }

  private forget(id: string) {
    this.store.db.prepare('DELETE FROM downloads WHERE id=?').run(id);
    this.records.delete(id);
    this.tasks.delete(id);
    this.publicationRetry.delete(id);
  }

  private setEngine(engine: DownloadEngine) {
    if (this.engine.status !== engine.status)
      diagnostic('downloads.engine', { status: engine.status });
    this.engine = engine;
  }

  private owns(task: EngineTask, record: RecordData) {
    return task.requestId === record.id && (!record.engineId || task.id === record.engineId);
  }

  async refresh() {
    if (!this.engineUrl || this.stopped) return;
    return this.serial(async () => {
      try {
        const url = URL.parse(this.engineUrl);
        if (
          !url ||
          !['http:', 'https:'].includes(url.protocol) ||
          url.username ||
          url.password ||
          !this.token
        ) {
          this.setEngine({
            status: 'misconfigured',
            message:
              'Configura la URL privada y el token de Gopeed (GOPEED_URL y GOPEED_API_TOKEN).',
          });
          return;
        }
        try {
          await this.files.staging();
        } catch {
          this.setEngine({
            status: 'misconfigured',
            message: 'El volumen privado de descargas no está disponible en Muxplorer.',
          });
          return;
        }
        const info = await this.provider.info();
        const next = new Map<string, EngineTask>();
        const duplicates = new Set<string>();
        const [listed, globalCaptchas] = await Promise.all([
          this.provider.list(),
          this.provider.globalCaptchas ? this.provider.globalCaptchas().catch(() => []) : [],
        ]);
        const strays: EngineTask[] = [];
        for (const task of listed) {
          const id = task.requestId;
          const record = id && this.records.get(id);
          if (id && !record) strays.push(task);
          if (record && this.owns(task, record)) {
            if (next.has(record.id)) duplicates.add(record.id);
            next.set(record.id, task);
          }
        }
        for (const id of duplicates) next.delete(id);
        this.tasks = next;
        this.captchasSnapshot = globalCaptchas;
        this.setEngine({ status: 'connected', version: info.version });

        for (const record of this.records.values()) {
          const task = next.get(record.id);
          if (task && ['creating', 'active'].includes(record.phase)) {
            const name = record.name ?? resolvedName(task);
            if (record.phase === 'creating' || name !== record.name)
              this.save({ ...record, engineId: task.id, phase: 'active', name });
          }
        }

        await this.balance();
        await this.restore();

        // An engine that died suddenly can bring back downloads that were already removed.
        for (const task of strays) {
          try {
            await this.provider.remove(task.id);
            await this.files.cleanStage(task.requestId!);
          } catch {
            diagnostic('downloads.cleanup_retry', { id: task.requestId });
          }
        }

        // Release the engine snapshot before copying potentially large media.
        this.startPublication();
        for (const record of this.records.values()) {
          if (record.id === this.publishingId || duplicates.has(record.id)) continue;
          if (record.cleaned && !next.has(record.id)) continue;
          if (record.intent || ['completed', 'cancelled', 'rejected'].includes(record.phase)) {
            try {
              await this.cleanup(record, next.get(record.id));
            } catch {
              diagnostic('downloads.cleanup_retry', { id: record.id });
            }
          }
        }
      } catch (error) {
        // The last known tasks stay as they are: an engine that restarts loses nothing.
        for (const task of this.tasks.values()) task.speed = 0;
        this.setEngine({
          status:
            error instanceof ProviderError && error.kind === 'starting'
              ? 'connecting'
              : 'unavailable',
          message:
            error instanceof ProviderError
              ? error.message
              : 'No se pudo sincronizar con el motor de descargas.',
        });
        if (!(error instanceof ProviderError))
          diagnostic('downloads.refresh_failed', { error: (error as Error).message });
      }
    });
  }

  private startPublication() {
    if (this.stopped || this.publication || this.engine.status !== 'connected') return;
    const record = [...this.records.values()].find(
      (item) =>
        item.phase === 'active' &&
        !item.intent &&
        !item.publicationError &&
        (this.publicationRetry.get(item.id) ?? 0) <= Date.now() &&
        (item.publication || this.tasks.get(item.id)?.status === 'done'),
    );
    if (!record) return;
    this.publishingId = record.id;
    this.publication = this.publish(record)
      .catch(() => {
        this.publicationRetry.set(record.id, Date.now() + 10_000);
        diagnostic('downloads.publication_retry', { id: record.id });
      })
      .finally(() => {
        this.publishingId = undefined;
        this.publication = undefined;
        this.startPublication();
      });
  }

  private async publish(initial: RecordData) {
    let record = initial;
    try {
      let publication = record.publication;
      if (!publication) {
        const fresh = record.engineId && (await this.provider.get(record.engineId));
        if (!fresh || !this.owns(fresh, record) || fresh.status !== 'done')
          throw new PublicationError('El motor no confirma que la descarga esté completa.');
        publication = await this.files.prepare(record.id, fresh, record.destination);
        record = { ...record, publication, total: fresh.resource?.size ?? 0 };
        this.save(record);
      }
      await this.files.commit(
        record.id,
        publication,
        (next) => {
          record = { ...record, publication: next };
          this.save(record);
        },
        (name) => {
          this.publicationRetry.delete(record.id);
          this.save({
            ...record,
            phase: 'completed',
            publication: { ...publication, target: name },
          });
        },
        record.destination,
      );
    } catch (error) {
      if (
        error instanceof ProviderError &&
        ['connection', 'response', 'auth'].includes(error.kind)
      ) {
        this.publicationRetry.set(record.id, Date.now() + 10_000);
        return;
      }
      const code = (error as NodeJS.ErrnoException).code;
      const message =
        error instanceof PublicationError
          ? error.message
          : error instanceof ProviderError
            ? error.message
            : code === 'ENOSPC'
              ? 'No hay espacio suficiente en la carpeta de destino.'
              : 'No se pudo publicar el contenido. Comprueba que la carpeta de destino sigue disponible.';
      if (!record.publication)
        await this.files.cleanPrepared(record.id, record.destination).catch(() => undefined);
      this.save({ ...record, publicationError: message });
      diagnostic('downloads.publication_failed', { id: record.id });
    }
  }

  private async cleanup(record: RecordData, task?: EngineTask) {
    // An ambiguous POST can still appear in a later snapshot. Leave its UUID
    // reserved while waiting for either the task or an explicit dismissal.
    if (
      record.phase === 'creating' &&
      !task &&
      Date.now() - Date.parse(record.createdAt) < creationGrace
    )
      return;
    if (task) {
      const action = record.intent === 'cancel' ? 'cancel' : 'remove';
      await this.provider[action](task.id);
      this.tasks.delete(record.id);
    }
    await this.files.cleanStage(record.id);
    await this.files.cleanPrepared(record.id, record.destination);
    if (record.intent === 'remove') this.forget(record.id);
    else
      this.save({
        ...record,
        phase: record.intent === 'cancel' ? 'cancelled' : record.phase,
        intent: undefined,
        source: undefined,
        link: undefined,
        cleaned: true,
      });
  }

  status() {
    return this.engine;
  }

  destination(): Location {
    const saved = this.store.get('downloadDestination');
    return saved ? (JSON.parse(saved) as Location) : defaultDownloadDestination;
  }

  async setDestination(destination: Location) {
    await this.checkDestination(destination);
    this.store.set('downloadDestination', JSON.stringify(destination));
    return destination;
  }

  private async checkDestination(destination: Location) {
    try {
      await this.files.checkDestination(destination);
    } catch {
      throw new BadRequestException('Elige una carpeta existente con permisos de escritura.');
    }
  }

  private requireEngine() {
    if (this.engine.status !== 'connected')
      throw new ServiceUnavailableException(
        this.engine.message ?? 'El motor de descargas no está conectado.',
      );
  }

  private row(id: string) {
    const record = this.records.get(id);
    if (!record || record.intent === 'remove')
      throw new NotFoundException('Descarga no encontrada.');
    return record;
  }

  private view(record: RecordData): Download {
    const task = this.tasks.get(record.id);
    const res = task?.resource;
    const result: Download = {
      id: record.id,
      createdAt: record.createdAt,
      name: record.publication?.name ?? resolvedName(task) ?? record.name ?? 'Descarga',
      status: task?.status === 'done' ? 'publishing' : (task?.status ?? 'pending'),
      downloaded: task?.downloaded ?? 0,
      total: res?.size ?? record.total ?? 0,
      speed: task?.status === 'running' && this.engine.status === 'connected' ? task.speed : 0,
      actions: [],
      destination: record.destination,
      priority: record.priority ?? 'normal',
    };
    const part = downloadPart(record.name ?? '') ?? downloadPart(result.name);
    if (part)
      result.multipart = { ...part, expected: Math.max(part.part, record.expectedParts ?? 0) };
    else if (record.pkg) result.package = record.pkg;
    if (
      record.phase === 'active' &&
      !record.intent &&
      !record.publication &&
      record.id !== this.publishingId &&
      task?.manual
    ) {
      result.status = 'manual';
      result.manual = task.manual;
      if (this.engine.status === 'connected') {
        if (task.status !== 'paused') result.actions.push('pause');
        result.actions.push('retry');
      }
      result.actions.push('cancel');
      return result;
    }
    if (record.phase === 'completed' && record.publication) {
      result.status = 'completed';
      result.name = record.publication.target;
      result.downloaded = result.total;
      result.result = childLocation(
        record.destination ?? defaultDownloadDestination,
        record.publication.target,
      );
    } else if (record.phase === 'cancelled' || record.intent === 'cancel') {
      result.status = 'cancelled';
      if (record.intent)
        result.error = 'La cancelación se confirmará cuando el motor esté disponible.';
    } else if (record.publicationError) {
      result.status = 'publication-failed';
      result.error = record.publicationError;
    } else if (record.phase === 'rejected' || task?.status === 'failed') {
      result.status = 'failed';
      result.error =
        record.downloadError ??
        task?.error ??
        (record.phase === 'rejected'
          ? 'El motor rechazó el enlace.'
          : 'El motor informó de un error de descarga. Comprueba el enlace o vuelve a intentarlo.');
    } else if (record.publication || record.id === this.publishingId) {
      result.status = 'publishing';
    } else if (!task && this.engine.status === 'connected') {
      if (record.phase === 'active') {
        const reason = this.provider.unavailable?.(record.engineId);
        result.status = reason || this.canRestore(record) ? 'pending' : 'missing';
        if (reason) result.error = reason;
        else if (result.status === 'missing')
          result.error = 'La tarea ya no existe en el motor de descargas.';
      } else if (Date.now() - Date.parse(record.createdAt) >= creationGrace) {
        result.status = 'failed';
        result.error =
          'El motor no confirmó el alta. Puedes retirar esta entrada y volver a añadir el enlace.';
      }
    }
    const held = !!record.held && task?.status === 'paused' && result.status === 'paused';
    if (held) {
      result.status = 'pending';
      result.queued = true;
    }
    if (record.id !== this.publishingId && result.status !== 'publishing') {
      if (this.engine.status === 'connected' && !record.intent) {
        if (held) result.actions.push('pause');
        if (task && ['running', 'pending'].includes(task.status)) result.actions.push('pause');
        if (task && !held && ['paused', 'failed'].includes(task.status))
          result.actions.push('resume');
        if (record.publicationError) result.actions.push('publish');
      }
      if (
        !record.publication &&
        ['pending', 'running', 'paused'].includes(result.status) &&
        (record.phase !== 'creating' || Date.now() - Date.parse(record.createdAt) >= creationGrace)
      )
        result.actions.push('cancel');
      if (
        ['failed', 'missing', 'cancelled', 'publication-failed', 'completed'].includes(
          result.status,
        )
      )
        result.actions.push('remove');
    }
    return result;
  }

  list(page: number, limit: number, filter: DownloadFilter = 'all', query = ''): DownloadsPage {
    const tasks = [...this.records.values()]
      .filter((record) => record.intent !== 'remove')
      .reverse()
      .map((record) => this.view(record));
    const active = tasks.filter((task) => activeStates.includes(task.status));
    const search = query.toLocaleLowerCase('es');
    const matchesFilter = (task: Download, target: DownloadFilter) =>
      target === 'all' ||
      (target === 'active'
        ? activeStates.includes(task.status)
        : target === 'issues'
          ? issueStates.includes(task.status) || task.status === 'manual'
          : task.status === target);
    const matches = (task: Download) =>
      (task.name.toLocaleLowerCase('es').includes(search) ||
        task.multipart?.name.toLocaleLowerCase('es').includes(search)) &&
      matchesFilter(task, filter);
    const groups = new Map<string, DownloadGroup>();
    for (const task of tasks) {
      const part = task.multipart;
      const id = groupKey(task);
      let group = groups.get(id);
      if (!group) {
        group = { id, name: part?.name ?? task.package?.name ?? task.name, tasks: [] };
        groups.set(id, group);
      }
      group.tasks.push(task);
      if (part) group.expected = Math.max(group.expected ?? 0, part.expected);
    }
    // Pending work first, in queue order; then history, newest first (stable sort).
    const recordOf = (task: Download) => this.records.get(task.id)!;
    const pending = (group: DownloadGroup) =>
      group.tasks.some((task) => queueStates.includes(task.status));
    const head = (group: DownloadGroup) =>
      group.tasks.map(recordOf).sort((a, b) => this.compare(a, b))[0];
    const allGroups = [...groups.values()].sort((a, b) => {
      const left = pending(a);
      const right = pending(b);
      if (left !== right) return left ? -1 : 1;
      return left ? this.compare(head(a), head(b)) : 0;
    });
    let position = 0;
    for (const group of allGroups) if (pending(group)) group.position = ++position;
    const counts: DownloadCounts = {
      all: allGroups.length,
      active: allGroups.filter((group) => group.tasks.some((t) => matchesFilter(t, 'active')))
        .length,
      paused: allGroups.filter((group) => group.tasks.some((t) => matchesFilter(t, 'paused')))
        .length,
      issues: allGroups.filter((group) => group.tasks.some((t) => matchesFilter(t, 'issues')))
        .length,
      completed: allGroups.filter((group) => group.tasks.some((t) => matchesFilter(t, 'completed')))
        .length,
      cancelled: allGroups.filter((group) => group.tasks.some((t) => matchesFilter(t, 'cancelled')))
        .length,
      manual: allGroups.filter((group) => group.tasks.some((t) => matchesFilter(t, 'manual')))
        .length,
      pausable: tasks.filter((task) => task.actions.includes('pause')).length,
      resumable: tasks.filter((task) => task.actions.includes('resume')).length,
      clearable: tasks.filter(
        (task) =>
          (task.status === 'completed' || task.status === 'cancelled') &&
          task.actions.includes('remove'),
      ).length,
    };
    const filtered = allGroups.filter((group) => group.tasks.some(matches));
    const pageGroups = filtered.slice(page * limit, (page + 1) * limit);
    for (const group of pageGroups) {
      if (!group.expected) {
        if (group.tasks.length > 1)
          group.tasks.sort(
            (a, b) => this.compare(recordOf(a), recordOf(b)) || a.name.localeCompare(b.name, 'es'),
          );
        continue;
      }
      group.tasks.sort((a, b) => a.multipart!.part - b.multipart!.part);
      const parts = new Set(
        group.tasks
          .filter(
            (task) =>
              task.status !== 'cancelled' &&
              task.status !== 'manual' &&
              !issueStates.includes(task.status),
          )
          .map((task) => task.multipart!.part),
      );
      group.missing = group.expected - parts.size;
    }
    return {
      engine: this.engine,
      tasks: pageGroups.flatMap((group) => group.tasks),
      groups: pageGroups,
      total: filtered.length,
      active: active.length,
      speed: active.reduce((sum, task) => sum + task.speed, 0),
      counts,
      ...(this.captchasSnapshot.length ? { captchas: this.captchasSnapshot } : {}),
    };
  }

  get(id: string) {
    return this.view(this.row(id));
  }

  async result(id: string) {
    const record = this.row(id);
    const publication = record.publication;
    const location =
      record.phase === 'completed' &&
      publication &&
      (await this.files.result(publication.target, publication.identity, record.destination));
    if (!location) throw new NotFoundException('El resultado ya no está en su ubicación original.');
    return location;
  }

  async crawl(request: CrawlRequest): Promise<DownloadCrawlResult> {
    this.requireEngine();
    if (!this.provider.crawl) throw new ConflictException('El motor no admite la captura.');
    try {
      return await this.provider.crawl(request);
    } catch (error) {
      if (error instanceof ProviderError) throw new ServiceUnavailableException(error.message);
      throw error;
    }
  }

  add(
    links: {
      id: string;
      url: string;
      ref?: string;
      name?: string;
      expectedParts?: number;
      package?: DownloadPackage;
    }[],
    override?: Location,
  ) {
    return this.serial(async () => {
      this.requireEngine();
      const destination = override ?? this.destination();
      for (const { id, url } of links) {
        const direct = this.records.get(id);
        if (
          direct &&
          (direct.digest !== digest(url) ||
            (override && !sameLocation(direct.destination ?? defaultDownloadDestination, override)))
        )
          throw new ConflictException('El identificador ya se usó con otra descarga.');
      }
      if (
        links.some(({ id }) => !this.records.has(id)) &&
        !sameLocation(destination, defaultDownloadDestination)
      )
        await this.checkDestination(destination);
      const ids: string[] = [];
      const canReuse = (record: RecordData) =>
        !record.intent &&
        (record.phase === 'creating' ||
          record.phase === 'manual' ||
          (record.phase === 'active' && !issueStates.includes(this.view(record).status)));
      const candidates = new Map<string, string>();
      for (const record of this.records.values()) {
        if (
          sameLocation(record.destination ?? defaultDownloadDestination, destination) &&
          canReuse(record) &&
          !candidates.has(record.digest)
        )
          candidates.set(record.digest, record.id);
      }
      for (const { id, url, ref, name, expectedParts, package: pkg } of links) {
        const key = digest(url);
        const candidate = this.records.get(candidates.get(key) ?? '');
        const existing =
          this.records.get(id) ?? (candidate && canReuse(candidate) ? candidate : undefined);
        if (existing) {
          ids.push(existing.id);
          if (
            existing.id !== this.publishingId &&
            expectedParts &&
            expectedParts > (existing.expectedParts ?? 0) &&
            name &&
            downloadPart(name)
          )
            this.save({ ...existing, name, expectedParts });
          continue;
        }
        let record: RecordData = {
          id,
          digest: key,
          phase: 'creating',
          createdAt: new Date().toISOString(),
          destination,
          name: name ?? nameFromLink(url),
          expectedParts,
          ...(pkg ? { pkg } : {}),
          order: this.nextOrder(),
          priority: 'normal',
          link: this.sealed(url, id),
        };
        try {
          await this.files.createStage(id);
        } catch {
          throw new ServiceUnavailableException(
            'No se pudo preparar el volumen privado de descargas.',
          );
        }
        this.save(record);
        ids.push(id);
        try {
          const engineId = await this.provider.add(url, id, ref);
          record = { ...record, engineId, phase: 'active' };
          this.save(record);
          candidates.set(key, id);
        } catch (error) {
          if (
            error instanceof HostDownloadError ||
            error instanceof BadRequestException ||
            (error instanceof ProviderError && ['rejected', 'auth'].includes(error.kind))
          )
            this.save({ ...record, phase: 'rejected', downloadError: error.message });
          else candidates.set(key, id);
        }
      }
      return { ids };
    }).finally(() => {
      if (!this.stopped) void this.refresh();
    });
  }

  private async applyCommand(record: RecordData, action: DownloadAction) {
    const id = record.id;
    if (this.publishingId === id) throw new ConflictException('La publicación está en curso.');
    if (action === 'retry') {
      this.requireEngine();
      const task = this.tasks.get(id);
      if (record.phase !== 'active' || record.intent || !task?.manual)
        throw new ConflictException('La descarga no está esperando al proveedor.');
      try {
        await this.provider.resume(task.id);
      } catch (error) {
        throw new ServiceUnavailableException(
          error instanceof ProviderError ? error.message : 'El motor no confirmó la acción.',
        );
      }
    } else if (action === 'publish') {
      this.requireEngine();
      if (!record.publicationError)
        throw new ConflictException('No hay una publicación pendiente de reintento.');
      this.save({ ...record, publicationError: undefined });
      this.startPublication();
    } else if (action === 'cancel' || action === 'remove') {
      if (record.phase === 'manual') {
        this.save({ ...record, intent: action });
        return;
      }
      if (
        action === 'cancel' &&
        (record.phase === 'completed' || this.tasks.get(id)?.status === 'done')
      )
        throw new ConflictException('La descarga ya está completa.');
      if (record.cleaned) {
        if (action === 'remove') this.forget(id);
      } else {
        if (
          record.phase === 'creating' &&
          Date.now() - Date.parse(record.createdAt) < creationGrace
        )
          throw new ConflictException('Espera a que el motor confirme el alta.');
        if (record.publication && record.phase !== 'completed' && !record.publicationError)
          throw new ConflictException('Confirma primero el resultado de la publicación pendiente.');
        this.save({ ...record, intent: action });
      }
    } else {
      this.requireEngine();
      const task = this.tasks.get(id);
      // A queued download is already paused in its engine; it only leaves the queue.
      if (action === 'pause' && record.held && task?.status === 'paused') {
        this.save({ ...record, held: false, paused: true });
        return;
      }
      const allowed = action === 'pause' ? ['running', 'pending'] : ['paused', 'failed'];
      if (!task || !allowed.includes(task.status) || record.intent || record.phase !== 'active')
        throw new ConflictException('La tarea no admite esta acción en su estado actual.');
      // Saved first: a refresh must never undo what the user has just asked for.
      this.save({ ...record, paused: action === 'pause' });
      try {
        await this.provider[action](task.id);
      } catch (error) {
        throw new ServiceUnavailableException(
          error instanceof ProviderError ? error.message : 'El motor no confirmó la acción.',
        );
      }
    }
  }

  command(id: string, action: DownloadAction) {
    return this.serial(async () => {
      await this.applyCommand(this.row(id), action);
      return { ok: true };
    }).finally(() => {
      if (!this.stopped) void this.refresh();
    });
  }

  bulk(
    request:
      | { scope: 'all'; action: 'pause' | 'resume' | 'clear-finished' }
      | { scope: 'ids'; ids: string[]; action: DownloadAction },
  ): Promise<DownloadBulkResult> {
    return this.serial(async () => {
      if (
        (request.scope === 'all' && request.action !== 'clear-finished') ||
        (request.scope === 'ids' &&
          ['pause', 'resume', 'publish', 'retry'].includes(request.action))
      )
        this.requireEngine();

      const action: DownloadAction =
        request.action === 'clear-finished' ? 'remove' : request.action;
      let ok = 0;
      let skipped = 0;
      let failed = 0;

      if (request.scope === 'all') {
        const records = [...this.records.values()].filter((record) => record.intent !== 'remove');
        for (const record of records) {
          const view = this.view(record);
          const eligible =
            request.action === 'clear-finished'
              ? (view.status === 'completed' || view.status === 'cancelled') &&
                view.actions.includes('remove')
              : view.actions.includes(action);
          if (!eligible) continue;
          try {
            await this.applyCommand(record, action);
            ok++;
          } catch {
            failed++;
          }
        }
      } else {
        for (const id of new Set(request.ids)) {
          const record = this.records.get(id);
          if (!record || record.intent === 'remove') {
            skipped++;
            continue;
          }
          if (!this.view(record).actions.includes(action)) {
            skipped++;
            continue;
          }
          try {
            await this.applyCommand(record, action);
            ok++;
          } catch {
            failed++;
          }
        }
      }
      return { ok, skipped, failed };
    }).finally(() => {
      if (!this.stopped) void this.refresh();
    });
  }
}
