import { Component, computed, inject, signal, viewChild, HostListener } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DatePipe } from '@angular/common';
import { A11yModule } from '@angular/cdk/a11y';
import type {
  ArchiveListing,
  Disc,
  Entry,
  Job,
  Location,
  Media,
  RemuxRequest,
  Track,
  TrackChoice,
} from '@muxplorer/shared';
import { Api, bytes, displayLocation } from './api';
import { Explorer, Action } from './explorer';
import { Icon } from './icon';
import { Tracks, EditableTrack } from './tracks';
import { orderAudio } from './audio-order';
import { sourceColor } from './source-color';
import { MediaInfoState, MediaInfoView } from './mediainfo';
import { DownloadsView, EXTENSION_SOURCE } from './downloads';
type Dialog =
  | 'mkdir'
  | 'rename'
  | 'delete'
  | 'transfer'
  | 'extract'
  | 'archive'
  | 'remux'
  | 'metadata'
  | 'mediainfo'
  | 'disc'
  | 'properties'
  | 'settings'
  | 'review'
  | 'shortcuts'
  | null;
function editable(track: Track, source: number, sourceName: string): EditableTrack {
  return {
    source,
    id: track.id,
    enabled: true,
    name: track.name,
    language: track.language,
    default: track.default,
    forced: track.forced,
    metadata: track,
    sourceName,
  };
}
@Component({
  selector: 'mux-app',
  standalone: true,
  imports: [
    FormsModule,
    DatePipe,
    A11yModule,
    Explorer,
    Icon,
    Tracks,
    MediaInfoView,
    DownloadsView,
  ],
  templateUrl: './app.html',
})
export class AppComponent {
  readonly api = inject(Api);
  readonly mediaInfo = inject(MediaInfoState);
  readonly authenticated = signal(false);
  readonly configured = signal(true);
  readonly starting = signal(true);
  readonly busy = signal(false);
  readonly mediaOpening = signal(false);
  private openingRequest?: AbortController;
  readonly error = signal('');
  password = '';
  username = '';
  readonly adminName = signal('');
  readonly active = signal<'left' | 'right'>('left');
  readonly jobsOpen = signal(false);
  readonly downloadsOpen = signal(false);
  readonly profileOpen = signal(false);
  readonly expandedJobs = signal<Set<string>>(new Set());
  readonly dialog = signal<Dialog>(null);
  readonly context = signal<Action | null>(null);
  readonly currentAction = signal<Action | null>(null);
  readonly destination = signal<Location>({ root: 'plex', path: '' });
  readonly picking = signal<'destination' | 'external' | null>(null);
  readonly left = viewChild<Explorer>('left');
  readonly right = viewChild<Explorer>('right');
  readonly sources = signal<Media[]>([]);
  readonly sourceColor = sourceColor;
  readonly tracks = signal<EditableTrack[]>([]);
  readonly disc = signal<Disc | null>(null);
  readonly discEngine = signal<'makemkv' | 'disc'>('makemkv');
  readonly discPreparationId = signal<string | null>(null);
  readonly preparation = computed(() =>
    this.api.jobs().find((job) => job.id === this.discPreparationId()),
  );
  readonly discContent = computed(() =>
    this.discEngine() === 'disc' && this.discPreparationId()
      ? (this.preparation()?.awaitingDisc ?? null)
      : this.disc(),
  );
  readonly mediaLoading = computed(
    () =>
      this.mediaOpening() ||
      (this.dialog() === 'disc' &&
        this.discEngine() === 'disc' &&
        !!this.discPreparationId() &&
        !this.discContent() &&
        !this.error() &&
        (!this.preparation() || ['pending', 'running'].includes(this.preparation()!.status))),
  );
  readonly mediaLoadFailed = computed(
    () =>
      !this.mediaLoading() &&
      ((['metadata', 'remux'].includes(this.dialog() ?? '') && !this.sources().length) ||
        (this.dialog() === 'disc' && !this.discContent())),
  );
  readonly visibleJobs = computed(() => this.api.jobs().filter((job) => !job.dismissed));
  readonly selectedTitles = signal<Set<number>>(new Set());
  readonly reviewJob = signal<Job | null>(null);
  readonly reviewFiles = signal<
    { index: number; name: string; title: string; tracks: EditableTrack[] }[]
  >([]);
  readonly selectedJob = signal<string | null>(null);
  private clipboard: { entries: Entry[]; kind: 'copy' | 'move' } | null = null;
  name = '';
  title = '';
  archivePassword = '';
  keepBroken = false;
  createSubfolder = true;
  readonly archiveListing = signal<ArchiveListing | null>(null);
  readonly archiveLoading = signal(false);
  readonly archiveFilter = signal('');
  readonly archiveRows = computed(() => {
    const listing = this.archiveListing();
    const query = this.archiveFilter().trim().toLocaleLowerCase('es');
    if (!listing) return [];
    return listing.entries
      .filter((entry) => !query || entry.path.toLocaleLowerCase('es').includes(query))
      .slice(0, 2000)
      .map((entry) => {
        const parts = entry.path.split('/');
        return { ...entry, name: parts.at(-1) ?? entry.path, depth: parts.length - 1 };
      });
  });
  transfer: 'copy' | 'move' = 'copy';
  readonly bytes = bytes;
  readonly display = displayLocation;
  readonly toolKeys = ['sevenZip', 'mkvmerge', 'mkvpropedit', 'makemkv'] as const;
  readonly activeCount = computed(
    () => this.api.jobs().filter((j) => j.status === 'pending' || j.status === 'running').length,
  );
  readonly activeJobs = computed(() =>
    this.api
      .jobs()
      .filter(
        (j) => j.status === 'pending' || j.status === 'running' || j.status === 'interrupted',
      ),
  );
  readonly currentSelection = computed(
    () => (this.active() === 'left' ? this.left() : this.right())?.selection() ?? [],
  );
  readonly jobLabels: Record<string, string> = {
    copy: 'Copia',
    move: 'Movimiento',
    delete: 'Eliminación',
    extract: 'Extracción',
    remux: 'Remux MKV',
    makemkv: 'MakeMKV',
    disc: 'Disco · MKVToolNix',
  };
  readonly statusLabels: Record<string, string> = {
    pending: 'Pendiente',
    running: 'En ejecución',
    completed: 'Completado',
    failed: 'Fallido',
    cancelled: 'Cancelado',
    interrupted: 'Interrumpido',
  };
  /** The browser extension holds links until the downloads view can receive them. */
  private linksWaiting = new URLSearchParams(location.search).has('mx-capture');
  constructor() {
    window.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as { source?: unknown; type?: unknown } | null;
      if (event.source !== window || data?.source !== EXTENSION_SOURCE) return;
      if (data.type !== 'pending') return;
      this.linksWaiting = true;
      this.openWaitingLinks();
    });
    void this.session();
  }
  private openWaitingLinks() {
    if (!this.linksWaiting || !this.authenticated()) return;
    this.linksWaiting = false;
    this.showDownloads(true);
  }
  private async session() {
    try {
      const session = await this.api.request<{
        configured: boolean;
        authenticated: boolean;
        username?: string;
      }>('auth/session');
      this.configured.set(session.configured);
      this.authenticated.set(session.authenticated);
      this.adminName.set(session.username ?? '');
      if (session.authenticated) {
        this.openWaitingLinks();
        await this.api.connect();
      }
    } catch (error) {
      this.error.set(this.message(error));
    } finally {
      this.starting.set(false);
    }
  }
  private message(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
  async login() {
    this.busy.set(true);
    this.error.set('');
    try {
      const session = await this.api.request<{ username: string }>(
        this.configured() ? 'auth/login' : 'auth/setup',
        { username: this.username, password: this.password },
      );
      this.password = '';
      this.adminName.set(session.username);
      this.username = '';
      this.configured.set(true);
      this.authenticated.set(true);
      this.openWaitingLinks();
      await this.api.connect();
    } catch (error) {
      this.error.set(this.message(error));
    } finally {
      this.busy.set(false);
    }
  }
  async logout() {
    await this.api.request('auth/logout', {});
    this.api.disconnect();
    this.mediaInfo.clear();
    this.authenticated.set(false);
    this.profileOpen.set(false);
    this.downloadsOpen.set(false);
  }
  panel() {
    return this.active() === 'left' ? this.left() : this.right();
  }
  otherPanel() {
    return this.active() === 'left' ? this.right() : this.left();
  }
  root(root: 'downloads' | 'plex') {
    this.showDownloads(false);
    this.panel()?.navigate({ root, path: '' });
  }
  showDownloads(open: boolean) {
    this.context.set(null);
    this.jobsOpen.set(false);
    this.downloadsOpen.set(open);
  }
  revealDownload(location: Location) {
    this.showDownloads(false);
    this.active.set('left');
    this.left()?.reveal(location);
  }
  toolbar(action: string) {
    this.onAction({
      action,
      entries: this.currentSelection(),
      location: this.panel()?.location() ?? { root: 'downloads', path: '' },
    });
  }
  isArchive(entry?: Entry) {
    return (
      !!entry &&
      entry.kind === 'file' &&
      /\.(rar|zip|7z|tar|tar\.gz|tgz|tar\.xz|001)$/i.test(entry.name)
    );
  }
  isMedia(entry?: Entry) {
    return (
      !!entry &&
      entry.kind === 'file' &&
      /\.(mkv|mp4|avi|mov|webm|m2ts|ts|flac|ac3|aac|dts|mp3|wav|srt|ass|ssa|sup|m4a)$/i.test(
        entry.name,
      )
    );
  }
  isDisc(entry?: Entry) {
    return (
      !!entry &&
      entry.kind === 'file' &&
      (/\.iso$/i.test(entry.name) || entry.name.toLowerCase() === 'index.bdmv')
    );
  }
  isSummaryMedia(entry?: Entry) {
    return (
      !!entry &&
      entry.kind === 'file' &&
      /\.(mkv|mp4|m4v|avi|mov|webm|m2ts|mts|ts|mpg|mpeg|wmv|flv|vob|hevc|h264|h265|av1|flac|ac3|eac3|aac|dts|dtshd|truehd|thd|mp3|wav|ogg|opus|m4a|mka|aiff|aif|alac|wma)$/i.test(
        entry.name,
      )
    );
  }
  async onAction(action: Action) {
    if (action.action === 'context') {
      this.context.set({
        ...action,
        x: Math.max(8, Math.min(action.x ?? 0, window.innerWidth - 300)),
        y: Math.max(8, Math.min(action.y ?? 0, window.innerHeight - 390)),
      });
      return;
    }
    this.context.set(null);
    if (['mediainfo', 'compare-media'].includes(action.action)) {
      this.dialog.set('mediainfo');
      this.jobsOpen.set(false);
      await this.mediaInfo.inspect(
        action.entries.map((entry) => entry.location),
        action.action === 'compare-media',
      );
      return;
    }
    if (['copy-other', 'move-other'].includes(action.action) && action.entries.length) {
      try {
        await this.api.request('files/operation', {
          kind: action.action === 'copy-other' ? 'copy' : 'move',
          sources: action.entries.map((entry) => entry.location),
          destination: this.otherPanel()!.location(),
        });
        this.api.toast('Transferencia añadida a operaciones');
        await this.api.syncJobs();
      } catch (error) {
        this.api.toast(error);
      }
      return;
    }
    if (action.action.startsWith('clipboard-')) {
      this.clipboard = {
        entries: action.entries,
        kind: action.action === 'clipboard-copy' ? 'copy' : 'move',
      };
      this.api.toast(
        `${action.entries.length} elementos preparados. Ctrl+V para elegir el destino.`,
      );
      return;
    }
    if (action.action === 'paste') {
      if (!this.clipboard?.entries.length) return;
      action = {
        ...action,
        action: this.clipboard.kind,
        entries: this.clipboard.entries,
        destination: action.location,
      };
    }
    this.currentAction.set(action);
    this.error.set('');
    this.name = '';
    this.title = '';
    this.archivePassword = '';
    this.keepBroken = false;
    this.picking.set(null);
    this.destination.set(
      action.destination ?? this.otherPanel()?.location() ?? { root: 'plex', path: '' },
    );
    if (action.action === 'mkdir') this.dialog.set('mkdir');
    else if (action.action === 'rename' && action.entries.length === 1) {
      this.name = action.entries[0].name;
      this.dialog.set('rename');
    } else if (action.action === 'delete' && action.entries.length) this.dialog.set('delete');
    else if (['copy', 'move', 'drop'].includes(action.action) && action.entries.length) {
      this.transfer = action.action === 'move' ? 'move' : 'copy';
      this.dialog.set('transfer');
    } else if (action.action === 'properties' && action.entries.length)
      this.dialog.set('properties');
    else if (action.action === 'archive' && action.entries.length === 1) {
      this.archiveListing.set(null);
      this.archiveFilter.set('');
      this.dialog.set('archive');
      await this.loadArchive();
    } else if (action.action.startsWith('extract') && action.entries.length === 1) {
      this.name = action.entries[0].name.replace(
        /(\.part\d+)?\.(tar\.(gz|xz)|rar|zip|7z|tar|tgz|001)$/i,
        '',
      );
      this.createSubfolder = action.action !== 'extract-here';
      if (action.action === 'extract-here' || action.action === 'extract-new')
        this.destination.set(action.location);
      this.dialog.set('extract');
    } else if (['remux', 'metadata'].includes(action.action) && action.entries.length === 1) {
      this.sources.set([]);
      this.tracks.set([]);
      this.name = action.entries[0].name.replace(/\.[^.]+$/, '') + '.remux';
      this.dialog.set(action.action === 'metadata' ? 'metadata' : 'remux');
      await this.addSource(action.entries[0].location);
    } else if (action.action === 'disc' && action.entries.length === 1) {
      this.discEngine.set('makemkv');
      this.disc.set(null);
      this.selectedTitles.set(new Set());
      const parts = action.entries[0].location.path.split('/');
      if (/^index\.bdmv$/i.test(parts.at(-1) ?? '')) {
        parts.pop();
        if (parts.at(-1)?.toLowerCase() === 'bdmv') parts.pop();
        this.name = parts.at(-1) || 'pelicula';
      } else this.name = action.entries[0].name.replace(/\.[^.]+$/, '') || 'pelicula';
      this.title = this.name;
      this.dialog.set('disc');
      this.discPreparationId.set(null);
      this.mediaOpening.set(true);
      this.busy.set(true);
      const opening = new AbortController();
      this.openingRequest = opening;
      try {
        this.disc.set(
          await this.api.request<Disc>(
            `${this.discEngine()}/inspect`,
            action.entries[0].location,
            AbortSignal.any([opening.signal, AbortSignal.timeout(610_000)]),
          ),
        );
      } catch (error) {
        if (!opening.signal.aborted) this.error.set(this.message(error));
      } finally {
        if (this.openingRequest === opening) {
          this.openingRequest = undefined;
          this.busy.set(false);
          this.mediaOpening.set(false);
        }
      }
    }
  }
  contextAction(action: string) {
    const current = this.context();
    if (current) void this.onAction({ ...current, action });
  }
  async addSource(location: Location) {
    if (this.busy()) return;
    if (
      this.sources().some(
        (s) => s.location.root === location.root && s.location.path === location.path,
      )
    ) {
      this.error.set('Este archivo ya está añadido.');
      return;
    }
    this.busy.set(true);
    this.error.set('');
    const initial = !this.sources().length;
    const opening = initial ? new AbortController() : undefined;
    if (opening) {
      this.openingRequest = opening;
      this.mediaOpening.set(true);
    }
    try {
      const media = await this.api.request<Media>(
        'media/inspect',
        location,
        opening ? AbortSignal.any([opening.signal, AbortSignal.timeout(130_000)]) : undefined,
      );
      opening?.signal.throwIfAborted();
      const index = this.sources().length;
      this.sources.update((s) => [...s, media]);
      this.tracks.update((t) => {
        const combined = [
          ...t,
          ...media.tracks.map((track) => ({
            ...editable(track, index, location.path.split('/').at(-1) ?? 'Origen'),
            enabled: index === 0 || track.type !== 'video',
          })),
        ];
        return this.dialog() === 'metadata' ? combined : orderAudio(combined);
      });
      if (index === 0) this.title = media.title;
      this.picking.set(null);
    } catch (error) {
      if (!opening?.signal.aborted) this.error.set(this.message(error));
    } finally {
      if (!opening || this.openingRequest === opening) {
        this.busy.set(false);
        if (opening) {
          this.openingRequest = undefined;
          this.mediaOpening.set(false);
        }
      }
    }
  }
  choose(action: Action) {
    if (this.picking() === 'external' && action.action === 'choose' && action.entries[0])
      void this.addSource(action.entries[0].location);
  }
  removeSource(index: number) {
    if (this.busy() || index === 0) return;
    this.sources.update((sources) => sources.filter((_, position) => position !== index));
    this.tracks.update((tracks) =>
      tracks
        .filter((track) => track.source !== index)
        .map((track) => ({
          ...track,
          source: track.source > index ? track.source - 1 : track.source,
        })),
    );
  }
  /** Lists the archive of the current action (asks again with the typed password). */
  async loadArchive() {
    const entry = this.currentAction()?.entries[0];
    if (!entry || this.archiveLoading()) return;
    this.archiveLoading.set(true);
    this.error.set('');
    try {
      this.archiveListing.set(
        await this.api.request<ArchiveListing>('archives/list', {
          source: entry.location,
          ...(this.archivePassword ? { password: this.archivePassword } : {}),
        }),
      );
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'No se pudo leer el archivo.');
    } finally {
      this.archiveLoading.set(false);
    }
  }
  /** From the archive viewer to the extract dialog, keeping the typed password. */
  extractFromViewer() {
    const action = this.currentAction();
    if (!action) return;
    const password = this.archivePassword;
    void this.onAction({ ...action, action: 'extract' }).then(() => {
      this.archivePassword = password;
    });
  }
  close() {
    if (this.busy() && !this.mediaOpening()) return;
    this.openingRequest?.abort();
    this.openingRequest = undefined;
    this.mediaOpening.set(false);
    this.busy.set(false);
    this.dialog.set(null);
    this.picking.set(null);
    this.error.set('');
    this.archivePassword = '';
  }
  backdrop(event: MouseEvent) {
    if (event.target === event.currentTarget) this.close();
  }
  private choices(tracks: EditableTrack[]): TrackChoice[] {
    return tracks.map((track) => ({
      source: track.source,
      id: track.id,
      enabled: track.enabled,
      name: track.name,
      language: track.language,
      default: track.default,
      forced: track.forced,
    }));
  }
  async submit() {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    const action = this.currentAction();
    try {
      const sources = action?.entries.map((e) => e.location) ?? [];
      let message = 'Operación añadida';
      switch (this.dialog()) {
        case 'metadata': {
          const source = this.sources()[0];
          const result = await this.api.request<{ warning?: string }>('media/metadata', {
            source: source.location,
            revision: source.revision,
            title: this.title,
            tracks: this.tracks().map((t) => ({
              id: t.id,
              name: t.name,
              language: t.language,
              default: t.default,
              forced: t.forced,
            })),
          });
          this.api.revision.update((r) => r + 1);
          message = result.warning
            ? `Metadatos guardados con advertencias: ${result.warning}`
            : 'Metadatos guardados sin remuxear';
          break;
        }
        case 'mkdir':
          await this.api.request('files/mkdir', { parent: action!.location, name: this.name });
          this.api.revision.update((r) => r + 1);
          message = 'Carpeta creada';
          break;
        case 'rename':
          await this.api.request('files/rename', { source: sources[0], name: this.name });
          this.api.revision.update((r) => r + 1);
          message = 'Nombre actualizado';
          break;
        case 'delete':
          await this.api.request('files/operation', { kind: 'delete', sources, confirmed: true });
          message = 'Eliminación iniciada';
          break;
        case 'transfer':
          await this.api.request('files/operation', {
            kind: this.transfer,
            sources,
            destination: this.destination(),
          });
          message = 'Transferencia añadida a operaciones';
          break;
        case 'extract':
          await this.api.request('archives/extract', {
            source: sources[0],
            destination: this.destination(),
            ...(this.createSubfolder ? { folder: this.name } : {}),
            ...(this.archivePassword ? { password: this.archivePassword } : {}),
            ...(this.keepBroken ? { keepBroken: true } : {}),
          });
          message = 'Extracción añadida a operaciones';
          break;
        case 'remux': {
          const request: RemuxRequest = {
            sources: this.sources().map((s) => s.location),
            tracks: this.choices(this.tracks()),
            title: this.title,
            name: mkvName(this.name),
            destination: this.destination(),
          };
          await this.api.request('media/remux', request);
          message = 'Remux añadido a operaciones';
          break;
        }
        case 'disc':
          if (this.discEngine() === 'disc' && this.discPreparationId()) {
            await this.api.request(`jobs/${this.discPreparationId()}/disc-selection`, {
              destination: this.destination(),
              titles: [...this.selectedTitles()],
              name: this.name,
              title: this.title,
            });
          } else
            await this.api.request(`${this.discEngine()}/convert`, {
              source: sources[0],
              destination: this.destination(),
              titles: [...this.selectedTitles()],
              name: this.name,
              title: this.title,
            });
          message = 'Disco añadido. Podrás revisar las pistas tras la extracción.';
          break;
        case 'review':
          await this.api.request(`jobs/${this.reviewJob()!.id}/review`, {
            files: this.reviewFiles().map((f) => ({
              index: f.index,
              name: mkvName(f.name),
              title: f.title,
              tracks: this.choices(f.tracks),
            })),
          });
          message = 'Selección confirmada. Preparando los MKV finales.';
          break;
        default:
          return;
      }
      this.dialog.set(null);
      this.archivePassword = '';
      this.api.toast(message);
      await this.api.syncJobs();
    } catch (error) {
      this.error.set(this.message(error));
    } finally {
      this.busy.set(false);
    }
  }
  toggleTitle(id: number) {
    this.selectedTitles.update((ids) => {
      const next = new Set(ids);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  review(job: Job) {
    this.jobsOpen.set(false);
    this.reviewJob.set(job);
    this.reviewFiles.set(
      (job.awaitingReview ?? []).map((f) => ({
        ...f,
        name: f.name.replace(/\.mkv$/i, ''),
        title: f.title ?? f.name.replace(/\.mkv$/i, ''),
        tracks: orderAudio(f.tracks.map((t) => editable(t, 0, f.name))),
      })),
    );
    this.error.set('');
    this.dialog.set('review');
  }
  clearTrackNames() {
    const tracks =
      this.dialog() === 'review'
        ? this.reviewFiles().flatMap((file) => file.tracks)
        : this.tracks();
    for (const track of tracks) track.name = '';
  }
  toggleJob(job: Job) {
    this.expandedJobs.update((ids) => {
      const next = new Set(ids);
      if (next.has(job.id)) next.delete(job.id);
      else next.add(job.id);
      return next;
    });
  }
  openDisc(job: Job) {
    this.jobsOpen.set(false);
    this.discEngine.set('disc');
    this.discPreparationId.set(job.id);
    this.disc.set(null);
    this.currentAction.set({ action: 'disc-mkvtoolnix', entries: [], location: job.sources[0] });
    this.selectedTitles.set(new Set());
    this.name = job.sources[0].path
      .split('/')
      .pop()!
      .replace(/\.[^.]+$/, '');
    this.destination.set(this.otherPanel()?.location() ?? { root: 'plex', path: '' });
    this.error.set('');
    this.dialog.set('disc');
  }
  async start(job: Job) {
    try {
      await this.api.request(`jobs/${job.id}/start`, {});
      await this.api.syncJobs();
    } catch (error) {
      this.api.toast(error);
    }
  }
  async dismiss(job: Job) {
    try {
      await this.api.request(`jobs/${job.id}/dismiss`, {});
      await this.api.syncJobs();
    } catch (error) {
      this.api.toast(error);
    }
  }
  async cancelPreparation() {
    const job = this.preparation();
    if (job && ['pending', 'running', 'interrupted'].includes(job.status)) await this.cancel(job);
    this.close();
  }
  async cancel(job: Job) {
    try {
      await this.api.request(`jobs/${job.id}/cancel`, {});
      await this.api.syncJobs();
    } catch (error) {
      this.api.toast(error);
    }
  }
  async cleanup(job: Job) {
    try {
      await this.api.request(`jobs/${job.id}/cleanup`, {});
      await this.api.syncJobs();
      this.api.toast('Temporales del trabajo eliminados.');
    } catch (error) {
      this.api.toast(error);
    }
  }
  openResult(job: Job) {
    const result = job.destination;
    if (result) {
      this.showDownloads(false);
      this.panel()?.navigate(result);
    }
  }
  @HostListener('document:keydown', ['$event']) keyboard(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      this.context.set(null);
      this.profileOpen.set(false);
      if (this.picking()) this.picking.set(null);
      else if (this.dialog()) this.close();
      else this.jobsOpen.set(false);
    }
  }
}

function mkvName(name: string): string {
  const trimmed = name.trim();
  return trimmed && !/\.mkv$/i.test(trimmed) ? trimmed + '.mkv' : trimmed;
}
