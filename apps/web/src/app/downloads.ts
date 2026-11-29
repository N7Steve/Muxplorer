import { A11yModule } from '@angular/cdk/a11y';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  HostListener,
  OnDestroy,
  OnInit,
  computed,
  inject,
  output,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, type SafeResourceUrl } from '@angular/platform-browser';
import type {
  BuiltinDownloadAccountProvider,
  Download,
  DownloadAccount,
  DownloadAccountProvider,
  DownloadAccountStatus,
  DownloadAction,
  DownloadBulkResult,
  DownloadCaptcha,
  DownloadCrawlResult,
  DownloadGroup,
  DownloadHandoffResult,
  DownloadLinkCheck,
  DownloadLinkStatus,
  DownloadMove,
  DownloadPriority,
  DownloadSettings,
  DownloadStatus,
  DownloadsPage,
  Location,
} from '@muxplorer/shared';
import { Api, bytes, displayLocation } from './api';
import { Explorer } from './explorer';
import { Icon, type IconName } from './icon';

interface Submission {
  links: {
    id: string;
    url: string;
    name?: string;
    expectedParts?: number;
    package?: { id: string; name: string };
  }[];
  destination?: Location;
  accountId?: string;
}

interface CapturedLink {
  id: string;
  url: string;
  host: string;
  check?: DownloadLinkCheck;
  selected: boolean;
}

interface CaptureGroup {
  id: string;
  name?: string;
  host: string;
  links: CapturedLink[];
  expected: number;
  missing: number;
  online: number;
  warnings: number;
  selectable: number;
  selected: number;
  total: number;
}

type DownloadsTab = 'queue' | 'capture' | 'settings';
type QueueFilter = 'all' | 'active' | 'paused' | 'issues' | 'manual' | 'completed' | 'cancelled';
type CaptureFilter = 'all' | 'online' | 'warning' | 'issues';

interface ConfirmState {
  title: string;
  eyebrow: string;
  message: string;
  detail?: string;
  confirmLabel: string;
  danger: boolean;
  onConfirm: () => Promise<void> | void;
}

const PROVIDER_META: Record<
  BuiltinDownloadAccountProvider,
  { name: string; short: string; usesEmail: boolean; secretLabel: string; hint: string }
> = {
  '1fichier': {
    name: '1fichier · Clave API',
    short: '1F',
    usesEmail: false,
    secretLabel: 'Clave API',
    hint: 'Recomendado para cuentas prémium de 1fichier. Genera la clave API en tu panel de 1fichier; puedes usar el correo como nombre para identificarla.',
  },
  '1fichier-web': {
    name: '1fichier · Inicio de sesión web',
    short: '1F',
    usesEmail: true,
    secretLabel: 'Contraseña',
    hint: 'Inicia sesión mediante la web de 1fichier usando correo y contraseña. Útil si tu cuenta no tiene acceso a la clave API (no compatible con 2FA).',
  },
  mega: {
    name: 'MEGA',
    short: 'MG',
    usesEmail: true,
    secretLabel: 'Contraseña',
    hint: 'Cuenta de MEGA para mejorar cuota y estabilidad al descargar enlaces públicos con clave de descifrado.',
  },
  'real-debrid': {
    name: 'Real-Debrid',
    short: 'RD',
    usesEmail: false,
    secretLabel: 'Clave API',
    hint: 'Desbloquea automáticamente enlaces de decenas de alojamientos compatibles usando tu token privado de Real-Debrid.',
  },
  terabox: {
    name: 'TeraBox',
    short: 'TB',
    usesEmail: false,
    secretLabel: 'Token de acceso de Open Platform',
    hint: 'Introduce el token de acceso de TeraBox Open Platform para resolver enlaces compartidos de archivo único.',
  },
  nitroflare: {
    name: 'Nitroflare',
    short: 'NF',
    usesEmail: true,
    secretLabel: 'Clave prémium',
    hint: 'Usa el correo de tu cuenta de Nitroflare junto con tu clave prémium.',
  },
  rapidgator: {
    name: 'Rapidgator',
    short: 'RG',
    usesEmail: true,
    secretLabel: 'Contraseña',
    hint: 'Usa el correo y la contraseña de tu cuenta prémium de Rapidgator.',
  },
  katfile: {
    name: 'KatFile',
    short: 'KF',
    usesEmail: false,
    secretLabel: 'Clave API',
    hint: 'Introduce tu clave API de KatFile para generar enlaces directos.',
  },
};

const QUEUE_FILTERS: { id: QueueFilter; label: string }[] = [
  { id: 'all', label: 'Todas' },
  { id: 'active', label: 'En curso' },
  { id: 'paused', label: 'En pausa' },
  { id: 'manual', label: 'Gratuitas' },
  { id: 'issues', label: 'Con errores' },
  { id: 'completed', label: 'Completadas' },
  { id: 'cancelled', label: 'Canceladas' },
];

type ExtensionState = 'missing' | 'unauthorized' | 'ready';
const APP_SOURCE = 'muxplorer-app';
const EXTENSION_SOURCE = 'muxplorer-extension';
const CUSTOM_PROVIDER_VALUE = '__custom__';

export interface ClickPoint {
  x: number;
  y: number;
  pctX: number;
  pctY: number;
}

export interface CaptchaTarget {
  ownerId: string;
  isGlobal: boolean;
  title: string;
  host: string;
  fallbackUrl?: string;
  captcha: DownloadCaptcha;
}

interface CaptchaModal {
  target: CaptchaTarget;
  src: SafeResourceUrl;
  url: string;
}

function isBuiltinProvider(
  provider: DownloadAccountProvider,
): provider is BuiltinDownloadAccountProvider {
  return Object.prototype.hasOwnProperty.call(PROVIDER_META, provider);
}

/** Query parameter that the bookmarklet uses to hand final links over to Muxplorer. */
export const HANDOFF_PARAM = 'mx-handoff';

export function takeHandoff(): { page?: string; links: string[] } | null {
  const url = new URL(location.href);
  const raw = url.searchParams.get(HANDOFF_PARAM);
  if (raw === null) return null;
  url.searchParams.delete(HANDOFF_PARAM);
  history.replaceState(history.state, '', url.pathname + url.search + url.hash);
  try {
    const value = JSON.parse(raw) as { page?: unknown; links?: unknown };
    const web = (item: unknown): item is string =>
      typeof item === 'string' && /^https?:\/\//i.test(item) && item.length <= 4096;
    const links = Array.isArray(value.links) ? [...new Set(value.links.filter(web))] : [];
    return { page: web(value.page) ? value.page : undefined, links: links.slice(0, 50) };
  } catch {
    return { links: [] };
  }
}

// Runs on the host page: collects candidate final links (files, or host download
// subdomains such as s12.katfile.com) and opens Muxplorer with them.
function bookmarklet(origin: string) {
  const script = `(()=>{const t=${JSON.stringify(origin)},e=/\\.(?:rar|zip|7z|r\\d\\d|\\d{3}|mkv|mp4|m4v|avi|mov|webm|m2ts|ts|iso|img|bin|tar|gz|xz|exe|pdf|epub|flac|mp3|srt)$/i,h=location.hostname.replace(/^www\\./,""),s=new Set;for(const a of document.querySelectorAll("a[href]"))try{const u=new URL(a.href,location.href);if(!/^https?:$/.test(u.protocol))continue;const n=decodeURIComponent(u.pathname.split("/").pop()||"");(e.test(n)&&!/\\.html?$/i.test(n)||u.hostname!==location.hostname&&u.hostname.endsWith("."+h)&&u.pathname.length>8)&&s.add(u.href)}catch(_){}if(!s.size){alert("Muxplorer: todavía no hay un enlace final en esta página. Resuelve el CAPTCHA, espera la cuenta atrás y vuelve a pulsar el marcador.");return}window.open(t+"?${HANDOFF_PARAM}="+encodeURIComponent(JSON.stringify({page:location.href,links:[...s].slice(0,50)})),"muxplorer")})()`;
  return 'javascript:' + encodeURIComponent(script);
}

function requestId() {
  // The NAS also supports plain HTTP, where crypto.randomUUID is unavailable.
  const value = crypto.getRandomValues(new Uint8Array(16));
  value[6] = (value[6] & 15) | 64;
  value[8] = (value[8] & 63) | 128;
  const hex = Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function cleanTrailingPunctuation(raw: string): string {
  let result = raw.trim();
  while (result.length) {
    const last = result.at(-1)!;
    if (/[.,;'"<>]/.test(last)) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === ')' && (result.match(/\(/g)?.length ?? 0) < (result.match(/\)/g)?.length ?? 0)) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === ']' && (result.match(/\[/g)?.length ?? 0) < (result.match(/\]/g)?.length ?? 0)) {
      result = result.slice(0, -1);
      continue;
    }
    break;
  }
  return result;
}

function extractUrls(text: string): string[] {
  const matches = text.match(/(?:https?:\/\/[^\s<>"'`]+|magnet:\?[^\s<>"'`]+)/gi) ?? [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const raw of matches) {
    const cleaned = cleanTrailingPunctuation(raw);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    urls.push(cleaned);
  }
  return urls;
}

function detectHost(url: string): string {
  if (/^magnet:\?/i.test(url)) return 'Magnet';
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    if (host === '1fichier.com' || host.endsWith('.1fichier.com')) return '1fichier';
    if (host === 'mega.nz' || host === 'mega.co.nz') return 'MEGA';
    if (host === 'rapidgator.net' || host === 'rapidgator.asia' || host === 'rg.to')
      return 'Rapidgator';
    if (host === 'nitroflare.com' || host === 'nitroflare.net' || host === 'nitro.download')
      return 'Nitroflare';
    if (host === 'katfile.com') return 'KatFile';
    if (
      host === 'terabox.com' ||
      host === 'terabox.app' ||
      host === 'teraboxlink.com' ||
      host === '1024terabox.com' ||
      host === '1024tera.com'
    )
      return 'TeraBox';
    return host;
  } catch {
    return 'Enlace';
  }
}

/** Readable name for links added together: common file prefix, else the shared host. */
function packageName(links: { url: string; name?: string }[], captured: CapturedLink[]) {
  const names = links.map((link) => (link.name ?? '').replace(/\.[a-z0-9]{1,5}$/i, ''));
  let prefix = names[0] ?? '';
  for (const name of names) while (prefix && !name.startsWith(prefix)) prefix = prefix.slice(0, -1);
  prefix = prefix.replace(/[\s._\-–—([{]+$/u, '').trim();
  if (prefix.length >= 4) return prefix.slice(0, 240);
  const hosts = new Set(
    links.map(
      (link) => captured.find((item) => item.url === link.url)?.host || detectHost(link.url),
    ),
  );
  const count = `${links.length} enlaces`;
  return hosts.size === 1 ? `${[...hosts][0]} · ${count}` : `Lote de ${count}`;
}

@Component({
  selector: 'mx-downloads',
  imports: [A11yModule, DatePipe, Explorer, FormsModule, Icon, NgTemplateOutlet],
  templateUrl: './downloads.html',
  styleUrl: './downloads.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DownloadsView implements OnInit, OnDestroy {
  readonly api = inject(Api);
  readonly reveal = output<Location>();

  // Navigation & View State
  readonly tab = signal<DownloadsTab>('queue');
  readonly snapshot = signal<DownloadsPage | null>(null);
  readonly page = signal(0);
  readonly filter = signal<QueueFilter>('all');
  readonly query = signal('');
  readonly captureFilter = signal<CaptureFilter>('all');
  readonly expandedPackages = signal<ReadonlySet<string>>(new Set());

  // Feedback & Errors
  readonly error = signal('');
  readonly loadingError = signal('');
  readonly captureNotice = signal('');
  readonly settingsError = signal('');
  readonly settingsMessage = signal('');

  // Settings & Accounts
  readonly settings = signal<DownloadSettings | null>(null);
  readonly saving = signal(false);
  readonly checkingAccounts = signal<ReadonlySet<string>>(new Set());
  readonly picker = signal<'default' | 'batch' | null>(null);
  readonly override = signal<Location | undefined>(undefined);
  readonly batchAccountId = signal<string>('');
  readonly accountDraft = signal<DownloadAccount | null>(null);
  readonly accountSelectValue = signal<string>('1fichier');
  readonly customProviderDomain = signal<string>('');
  readonly accountOriginalEmail = signal<string | undefined>(undefined);
  readonly showSecret = signal(false);

  // Confirm Dialog
  readonly confirmDialog = signal<ConfirmState | null>(null);
  readonly confirmBusy = signal(false);

  // Link Capture & Input
  readonly inputText = signal('');
  readonly capturePassword = signal('');
  readonly dragActive = signal(false);
  readonly adding = signal(false);
  readonly checking = signal(false);
  readonly captured = signal<CapturedLink[]>([]);

  // Busy Flags
  readonly busy = signal<ReadonlySet<string>>(new Set());
  readonly finalLinks = signal<Readonly<Partial<Record<string, string>>>>({});
  readonly captchaAnswers = signal<Readonly<Partial<Record<string, string>>>>({});
  readonly clickPoints = signal<Readonly<Partial<Record<string, ClickPoint[]>>>>({});
  private readonly sanitizer = inject(DomSanitizer);
  readonly bookmarklet = this.sanitizer.bypassSecurityTrustUrl(
    bookmarklet(new URL(document.baseURI).href),
  );
  readonly extension = signal<ExtensionState>(
    (document.documentElement.dataset['muxplorerExtension'] as ExtensionState) || 'missing',
  );
  readonly captchaModal = signal<CaptchaModal | null>(null);
  readonly captchaMounted = signal(false);
  private captchaFallbackTimer?: ReturnType<typeof setTimeout>;
  readonly now = signal(Date.now());
  private clock?: ReturnType<typeof setInterval>;
  private readonly onExtensionMessage = (event: MessageEvent) => this.extensionMessage(event);
  readonly bulkBusy = signal(false);

  readonly customProviderSentinel = CUSTOM_PROVIDER_VALUE;
  readonly providerMeta = PROVIDER_META;
  readonly providerOptions = (Object.keys(PROVIDER_META) as BuiltinDownloadAccountProvider[]).map(
    (key) => [key, PROVIDER_META[key].name] as const,
  );
  readonly queueFilters = QUEUE_FILTERS;

  readonly accountStates: Record<DownloadAccountStatus, string> = {
    unchecked: 'Sin comprobar',
    connected: 'Conectada',
    invalid: 'Credenciales rechazadas',
    unavailable: 'Proveedor sin confirmar',
    captcha: 'CAPTCHA requerido',
    'two-factor': 'Requiere verificación en dos pasos',
    restricted: 'El proveedor denegó el acceso a la API',
    'rate-limited': 'Límite de comprobaciones alcanzado',
  };

  readonly linkStates: Record<DownloadLinkStatus, string> = {
    online: 'En línea',
    warning: 'Dudoso',
    offline: 'Fuera de línea',
    captcha: 'CAPTCHA requerido',
    'account-required': 'Requiere cuenta',
    unknown: 'Sin confirmar',
  };

  readonly states: Record<DownloadStatus, string> = {
    pending: 'Pendiente',
    running: 'Descargando',
    paused: 'En pausa',
    failed: 'Fallida',
    publishing: 'Publicando',
    'publication-failed': 'Publicación bloqueada',
    completed: 'Completada',
    cancelled: 'Cancelada',
    missing: 'Retirada de Gopeed',
    manual: 'Descarga gratuita',
  };

  readonly labels: Record<DownloadAction, string> = {
    pause: 'Pausar',
    resume: 'Reanudar',
    cancel: 'Cancelar',
    remove: 'Eliminar',
    publish: 'Reintentar publicación',
    retry: 'Reintentar',
  };

  readonly display = displayLocation;
  readonly bytes = bytes;
  readonly pageSize = 30;
  secret = '';

  // Derived Signals
  readonly destination = computed(() => this.override() ?? this.settings()?.destination);

  readonly defaultRootFree = computed(() => {
    const dest = this.settings()?.destination;
    if (!dest) return null;
    const root = this.api.roots().find((item) => item.id === dest.root);
    return root?.available ? (root.free ?? null) : null;
  });

  readonly statusMessage = computed(() => this.loadingError() || this.snapshot()?.engine.message);

  readonly available = computed(
    () => this.snapshot()?.engine.status === 'connected' && !this.loadingError(),
  );

  readonly hasAccountIssues = computed(() =>
    (this.settings()?.accounts ?? []).some(
      (account) =>
        account.status &&
        ['invalid', 'captcha', 'restricted', 'two-factor', 'rate-limited'].includes(account.status),
    ),
  );

  readonly detectedInputCount = computed(() => extractUrls(this.inputText()).length);

  readonly selectionCount = computed(() => this.captured().filter((item) => item.selected).length);

  readonly selectedBytes = computed(() =>
    this.captured().reduce(
      (sum, item) => sum + (item.selected && item.check?.total ? item.check.total : 0),
      0,
    ),
  );

  readonly onlineCount = computed(
    () => this.captured().filter((item) => item.check?.status === 'online').length,
  );

  readonly selectedOnlineCount = computed(
    () => this.captured().filter((item) => item.selected && item.check?.status === 'online').length,
  );

  readonly warningCount = computed(
    () => this.captured().filter((item) => item.check?.status === 'warning').length,
  );

  readonly offlineCount = computed(
    () => this.captured().filter((item) => item.check?.status === 'offline').length,
  );

  readonly checkedCount = computed(() => this.captured().filter((item) => item.check).length);

  readonly captureFilters = computed(
    () =>
      [
        { id: 'all', label: 'Todos', count: this.captured().length },
        { id: 'online', label: 'En línea', count: this.onlineCount() },
        { id: 'warning', label: 'Dudosos', count: this.warningCount() },
        {
          id: 'issues',
          label: 'Con problemas',
          count: this.checkedCount() - this.onlineCount() - this.warningCount(),
        },
      ] as const,
  );

  readonly captureProgress = computed(() => {
    const total = this.captured().length;
    return total ? Math.round((this.checkedCount() * 100) / total) : 0;
  });

  readonly captureGroups = computed<CaptureGroup[]>(() => {
    const groups = new Map<string, CaptureGroup>();
    for (const link of this.captured()) {
      const part = link.check?.multipart;
      const id = part?.key ?? link.id;
      let group = groups.get(id);
      if (!group) {
        group = {
          id,
          name: part?.name,
          host: link.host,
          links: [],
          expected: 0,
          missing: 0,
          online: 0,
          warnings: 0,
          selectable: 0,
          selected: 0,
          total: 0,
        };
        groups.set(id, group);
      }
      group.links.push(link);
      if (part) group.expected = Math.max(group.expected, part.part);
      if (this.canSelectLink(link.check?.status)) group.selectable++;
      if (link.selected) group.selected++;
      if (link.check?.total) group.total += link.check.total;
    }
    for (const group of groups.values()) {
      if (!group.expected) continue;
      group.links.sort((a, b) => a.check!.multipart!.part - b.check!.multipart!.part);
      const onlineParts = new Set<number>();
      const warningParts = new Set<number>();
      for (const { check } of group.links) {
        const part = check!.multipart!.part;
        if (check!.status === 'online') onlineParts.add(part);
        if (check!.status === 'warning') warningParts.add(part);
      }
      group.online = onlineParts.size;
      group.warnings = warningParts.size;
      group.missing = group.expected - new Set([...onlineParts, ...warningParts]).size;
    }
    return [...groups.values()];
  });

  readonly filteredCaptureGroups = computed(() => {
    const activeFilter = this.captureFilter();
    if (activeFilter === 'all') return this.captureGroups();
    return this.captureGroups()
      .map((group) => {
        const links = group.links.filter(({ check }) => {
          if (!check) return false;
          return activeFilter === 'issues'
            ? !this.canSelectLink(check.status)
            : check.status === activeFilter;
        });
        return {
          ...group,
          links,
          selected: links.filter((item) => item.selected).length,
          selectable: links.filter((item) => this.canSelectLink(item.check?.status)).length,
        };
      })
      .filter((group) => group.links.length);
  });

  readonly downloadGroups = computed(() => this.snapshot()?.groups ?? []);
  readonly globalCaptchas = computed(() => this.snapshot()?.captchas ?? []);
  readonly supportedHosts = computed(() => this.settings()?.supportedHosts ?? []);

  readonly counts = computed(() => {
    const c = this.snapshot()?.counts;
    if (c) return c;
    const total = this.snapshot()?.total ?? 0;
    return {
      all: total,
      active: this.snapshot()?.active ?? 0,
      paused: 0,
      issues: 0,
      completed: 0,
      cancelled: 0,
      manual: 0,
      pausable: 0,
      resumable: 0,
      clearable: 0,
    };
  });

  readonly pages = computed(() =>
    Math.max(1, Math.ceil((this.snapshot()?.total ?? 0) / this.pageSize)),
  );

  readonly accountSecretRequired = computed(() => {
    const draft = this.accountDraft();
    if (!draft) return false;
    if (!draft.id) return true;
    const provider = this.resolvedDraftProvider();
    return (
      (this.usesEmail(provider) || this.isCustomProviderSelected()) &&
      (draft.email?.trim() ?? '') !== (this.accountOriginalEmail() ?? '')
    );
  });

  readonly isCustomProviderSelected = computed(
    () => this.accountSelectValue() === CUSTOM_PROVIDER_VALUE,
  );

  resolvedDraftProvider(): DownloadAccountProvider {
    if (this.accountSelectValue() === CUSTOM_PROVIDER_VALUE) {
      return this.customProviderDomain()
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/^www\./, '')
        .replace(/\/.*$/, '');
    }
    return this.accountSelectValue();
  }

  private captureRequest?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private searchTimer?: ReturnType<typeof setTimeout>;
  private request?: AbortController;
  private destroyed = false;

  ngOnInit() {
    void this.refresh();
    void this.loadSettings();
    const handoff = takeHandoff();
    if (handoff) this.receiveHandoff(handoff);
    window.addEventListener('message', this.onExtensionMessage);
    this.postToExtension({ type: 'hello' });
    this.clock = setInterval(() => this.now.set(Date.now()), 1000);
  }

  // --- Queue order and priorities ---

  readonly priorities: { id: DownloadPriority; label: string }[] = [
    { id: 'high', label: 'Alta' },
    { id: 'normal', label: 'Normal' },
    { id: 'low', label: 'Baja' },
  ];
  readonly simultaneous = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20];

  readonly lastPosition = computed(() =>
    Math.max(0, ...this.downloadGroups().map((group) => group.position ?? 0)),
  );

  groupPriority(group: DownloadGroup): DownloadPriority {
    const ranks: DownloadPriority[] = ['high', 'normal', 'low'];
    return ranks.find((rank) => group.tasks.some((task) => task.priority === rank)) ?? 'normal';
  }

  moveGroup(group: DownloadGroup, move: DownloadMove) {
    return this.run(group.id, async () => {
      await this.api.request('downloads/order', {
        ids: group.tasks.map((task) => task.id),
        move,
      });
      await this.refresh();
    });
  }

  setPriority(group: DownloadGroup, priority: DownloadPriority) {
    return this.run(group.id, async () => {
      await this.api.request('downloads/priority', {
        ids: group.tasks.map((task) => task.id),
        priority,
      });
      await this.refresh();
    });
  }

  async saveMaxActive(value: number) {
    try {
      const next = await this.api.request<DownloadSettings>('downloads/settings', {
        maxActive: Number(value),
      });
      this.settings.set(next);
      this.api.toast(`Hasta ${next.maxActive} descargas a la vez.`);
      await this.refresh();
    } catch (error) {
      this.settingsError.set(
        error instanceof Error ? error.message : 'No se pudo guardar el límite de descargas.',
      );
    }
  }

  taskState(task: Download) {
    return task.queued ? 'En cola' : this.downloadState(task.status);
  }

  groupState(group: DownloadGroup, status: DownloadStatus) {
    const queued =
      status === 'pending' &&
      group.tasks.some((task) => task.queued) &&
      !group.tasks.some((task) => task.status === 'running');
    return queued ? 'En cola' : this.downloadState(status);
  }

  // --- Browser extension (JDownloader-style CAPTCHA solving, CNL & link capture) ---

  private postToExtension(message: Record<string, unknown>) {
    window.postMessage({ source: APP_SOURCE, ...message }, location.origin);
  }

  private extensionMessage(event: MessageEvent) {
    const data = event.data as Record<string, unknown> | null;
    if (event.source !== window || event.origin !== location.origin) return;
    if (!data || data['source'] !== EXTENSION_SOURCE) return;
    if (data['type'] === 'state')
      this.extension.set(data['state'] === 'ready' ? 'ready' : 'unauthorized');
    if (data['type'] === 'captcha-mounted' && typeof data['captchaId'] === 'string') {
      const current = this.captchaModal();
      if (current && current.target.captcha.id === data['captchaId']) {
        this.captchaMounted.set(true);
        clearTimeout(this.captchaFallbackTimer);
      }
    }
    if (data['type'] === 'captcha-error' && typeof data['captchaId'] === 'string') {
      const current = this.captchaModal();
      if (current && current.target.captcha.id === data['captchaId']) {
        clearTimeout(this.captchaFallbackTimer);
        this.api.toast(
          'El proveedor impide incrustar el CAPTCHA; abriéndolo automáticamente en una pestaña…',
        );
        this.openCaptchaTargetInTab(current.target);
      }
    }
    if (
      data['type'] === 'captcha-token' &&
      typeof data['id'] === 'string' &&
      typeof data['captchaId'] === 'string' &&
      typeof data['token'] === 'string'
    )
      void this.sendCaptcha(data['id'], data['captchaId'], data['token']);
    if (data['type'] === 'final-links' && typeof data['id'] === 'string')
      void this.browserLinks(
        data['id'],
        typeof data['page'] === 'string' ? data['page'] : undefined,
        Array.isArray(data['links'])
          ? data['links'].filter((link): link is string => typeof link === 'string')
          : [],
        data['clicked'] === true,
      );
    if (data['type'] === 'cnl' && data['payload'] && typeof data['payload'] === 'object') {
      void this.importCnl(data['payload'] as Record<string, unknown>);
    }
    if (data['type'] === 'capture-links' && Array.isArray(data['links'])) {
      const incoming = data['links'].filter((item): item is string => typeof item === 'string');
      if (incoming.length) {
        this.openTab('capture');
        const current = this.inputText().trim();
        this.inputText.set(current ? `${current}\n${incoming.join('\n')}` : incoming.join('\n'));
        void this.capture();
      }
    }
  }

  authorizeExtension() {
    this.postToExtension({ type: 'authorize' });
  }

  taskCaptchaTarget(task: Download): CaptchaTarget | null {
    const captcha = task.manual?.captcha;
    if (!captcha) return null;
    return {
      ownerId: task.id,
      isGlobal: false,
      title: task.name,
      host: task.manual?.host || captcha.host || 'proveedor',
      fallbackUrl: task.manual?.url,
      captcha,
    };
  }

  globalCaptchaTarget(captcha: DownloadCaptcha): CaptchaTarget {
    let host = captcha.host ?? '';
    if (!host) {
      try {
        host = new URL(captcha.origin).hostname.replace(/^www\./, '');
      } catch {
        host = 'proveedor';
      }
    }
    return {
      ownerId: 'global:' + captcha.id,
      isGlobal: true,
      title: captcha.explain || `Verificación en ${host}`,
      host,
      fallbackUrl: captcha.pageUrl || captcha.origin,
      captcha,
    };
  }

  private captchaUrl(ownerId: string, captcha: DownloadCaptcha) {
    let pagePath = '/';
    if (captcha.pageUrl) {
      try {
        const parsed = new URL(captcha.pageUrl);
        if (parsed.origin === captcha.origin) {
          pagePath = (parsed.pathname || '/') + parsed.search;
        }
      } catch {
        // Fallback to root path.
      }
    }
    const request = {
      id: ownerId,
      captchaId: captcha.id,
      type: captcha.type,
      sitekey: captcha.sitekey,
      apiKey: captcha.apiKey,
      enterprise: captcha.enterprise,
      invisible: captcha.invisible,
      v3: captcha.v3,
      stoken: captcha.stoken,
      action: captcha.action,
      cdata: captcha.cdata,
      explain: captcha.explain,
      pagePath,
    };
    return captcha.origin + pagePath + '#mx-captcha=' + encodeURIComponent(JSON.stringify(request));
  }

  closeCaptchaModal() {
    clearTimeout(this.captchaFallbackTimer);
    this.captchaModal.set(null);
    this.captchaMounted.set(false);
  }

  /** Shows the host's CAPTCHA inside Muxplorer, with automatic tab fallback if blocked. */
  openCaptcha(task: Download) {
    const target = this.taskCaptchaTarget(task);
    if (target) this.openCaptchaTarget(target);
  }

  openGlobalCaptcha(captcha: DownloadCaptcha) {
    this.openCaptchaTarget(this.globalCaptchaTarget(captcha));
  }

  openCaptchaTarget(target: CaptchaTarget) {
    const { captcha } = target;
    if (captcha.type === 'image' || captcha.type === 'click') return;
    if (this.extension() === 'unauthorized') {
      this.authorizeExtension();
      this.api.toast('Autoriza este Muxplorer en la extensión para mostrar el CAPTCHA.');
      return;
    }
    if (this.extension() !== 'ready') {
      this.openTab('settings');
      this.api.toast(
        'Instala y autoriza la extensión de Muxplorer (Firefox o Chrome) para resolver este CAPTCHA.',
      );
      return;
    }
    const url = this.captchaUrl(target.ownerId, captcha);
    if (!/^https?:\/\//i.test(url)) return;
    clearTimeout(this.captchaFallbackTimer);
    this.captchaMounted.set(false);
    this.captchaModal.set({
      target,
      url,
      src: this.sanitizer.bypassSecurityTrustResourceUrl(url),
    });
    // Automatic fallback: if the browser or provider blocks framing, open in a clean tab.
    this.captchaFallbackTimer = setTimeout(() => {
      const active = this.captchaModal();
      if (active && active.target.captcha.id === captcha.id && !this.captchaMounted()) {
        this.api.toast(
          'El navegador bloqueó el recuadro incrustado; abriendo el CAPTCHA en una pestaña…',
        );
        this.openCaptchaTargetInTab(target);
      }
    }, 5500);
  }

  captchaInTab(task: Download) {
    const target = this.taskCaptchaTarget(task);
    if (target) this.openCaptchaTargetInTab(target);
  }

  openCaptchaTargetInTab(target: CaptchaTarget) {
    if (this.extension() !== 'ready') {
      if (target.fallbackUrl) window.open(target.fallbackUrl, '_blank', 'noopener');
      return;
    }
    this.closeCaptchaModal();
    this.postToExtension({
      type: 'open-captcha',
      id: target.ownerId,
      url: this.captchaUrl(target.ownerId, target.captcha),
    });
  }

  private async sendCaptcha(ownerId: string, captchaId: string, answer: string) {
    await this.run(ownerId, async () => {
      if (ownerId.startsWith('global:')) {
        await this.api.request('downloads/captchas/' + encodeURIComponent(captchaId), { answer });
      } else {
        await this.api.request('downloads/' + ownerId + '/captcha', { captchaId, answer });
      }
      if (this.captchaModal()?.target.ownerId === ownerId) this.closeCaptchaModal();
      this.postToExtension({ type: 'solved', id: ownerId });
      this.api.toast('CAPTCHA resuelto. El servidor continúa automáticamente.');
      await this.refresh();
    });
  }

  skipGlobalCaptcha(captcha: DownloadCaptcha) {
    const ownerId = 'global:' + captcha.id;
    return this.run(ownerId, async () => {
      await this.api.request('downloads/captchas/' + encodeURIComponent(captcha.id), {
        skip: true,
      });
      if (this.captchaModal()?.target.captcha.id === captcha.id) this.closeCaptchaModal();
      await this.refresh();
    });
  }

  setCaptchaAnswer(id: string, value: string) {
    this.captchaAnswers.update((answers) => ({ ...answers, [id]: value }));
  }

  submitImageCaptcha(task: Download) {
    const captcha = task.manual?.captcha;
    if (captcha) this.submitImageCaptchaTarget(task.id, captcha);
  }

  submitImageCaptchaTarget(ownerId: string, captcha: DownloadCaptcha) {
    const answer = (this.captchaAnswers()[ownerId] ?? '').trim();
    if (!answer) return;
    this.captchaAnswers.update((answers) => {
      const next = { ...answers };
      delete next[ownerId];
      return next;
    });
    void this.sendCaptcha(ownerId, captcha.id, answer);
  }

  onCaptchaImageClick(event: MouseEvent, ownerId: string, captcha: DownloadCaptcha) {
    const img = event.currentTarget as HTMLImageElement | null;
    if (!img || !img.clientWidth || !img.clientHeight) return;
    const rect = img.getBoundingClientRect();
    const relX = Math.max(0, Math.min(img.clientWidth, event.clientX - rect.left));
    const relY = Math.max(0, Math.min(img.clientHeight, event.clientY - rect.top));
    const scaleX = (img.naturalWidth || img.clientWidth) / img.clientWidth;
    const scaleY = (img.naturalHeight || img.clientHeight) / img.clientHeight;
    const point: ClickPoint = {
      x: Math.round(relX * scaleX),
      y: Math.round(relY * scaleY),
      pctX: Math.round((relX / img.clientWidth) * 1000) / 10,
      pctY: Math.round((relY / img.clientHeight) * 1000) / 10,
    };
    if (captcha.singleClick) {
      void this.sendCaptcha(ownerId, captcha.id, JSON.stringify({ x: point.x, y: point.y }));
      return;
    }
    this.clickPoints.update((all) => ({
      ...all,
      [ownerId]: [...(all[ownerId] ?? []), point],
    }));
  }

  undoClickPoint(ownerId: string) {
    this.clickPoints.update((all) => {
      const list = all[ownerId] ?? [];
      return { ...all, [ownerId]: list.slice(0, -1) };
    });
  }

  submitClickCaptcha(ownerId: string, captcha: DownloadCaptcha) {
    const pts = this.clickPoints()[ownerId] ?? [];
    if (!pts.length) return;
    this.clickPoints.update((all) => {
      const next = { ...all };
      delete next[ownerId];
      return next;
    });
    const payload =
      pts.length === 1 && captcha.singleClick
        ? JSON.stringify({ x: pts[0].x, y: pts[0].y })
        : JSON.stringify({ x: pts.map((p) => p.x), y: pts.map((p) => p.y) });
    void this.sendCaptcha(ownerId, captcha.id, payload);
  }

  remaining(until?: string) {
    if (!until) return '';
    const seconds = Math.max(0, Math.ceil((Date.parse(until) - this.now()) / 1000));
    return seconds ? this.formatDuration(seconds) : '';
  }

  private async browserLinks(
    id: string,
    page: string | undefined,
    links: string[],
    clicked: boolean,
  ) {
    if (!links.length) return;
    if (clicked) {
      await this.run(id, async () => {
        await this.api.request('downloads/' + id + '/complete', { url: links[0] });
        this.postToExtension({ type: 'solved', id });
        this.api.toast('Enlace final recibido. La descarga continúa en Gopeed.');
        await this.refresh();
      });
      return;
    }
    const result = await this.api
      .request<DownloadHandoffResult>('downloads/handoff', { page, links })
      .catch(() => null);
    if (result?.completed) {
      this.postToExtension({ type: 'solved', id });
      this.api.toast('Enlace final recibido. La descarga continúa en Gopeed.');
      await this.refresh();
    }
  }

  // --- Manual CAPTCHA resolution ---

  /** Fallback: completes the download in the browser and hands the final link back. */
  solve(task: Download) {
    if (!task.manual) return;
    if (this.extension() === 'ready')
      this.postToExtension({ type: 'open-browser', id: task.id, url: task.manual.url });
    else window.open(task.manual.url, '_blank', 'noopener');
  }

  setFinalLink(id: string, value: string) {
    this.finalLinks.update((links) => ({ ...links, [id]: value }));
  }

  async pasteFinalLink(task: Download) {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) this.setFinalLink(task.id, text);
    } catch {
      this.api.toast('El navegador no permite leer el portapapeles. Pega el enlace a mano.');
    }
  }

  completeManual(task: Download) {
    const url = (this.finalLinks()[task.id] ?? '').trim();
    if (!url) return;
    return this.run(task.id, async () => {
      await this.api.request('downloads/' + task.id + '/complete', { url });
      this.finalLinks.update((links) => {
        const next = { ...links };
        delete next[task.id];
        return next;
      });
      this.api.toast('Enlace final recibido. La descarga continúa en Gopeed.');
      await this.refresh();
    });
  }

  private receiveHandoff(handoff: { page?: string; links: string[] }) {
    this.tab.set('queue');
    if (!handoff.links.length) {
      this.error.set('El marcador no envió ningún enlace final válido.');
      return;
    }
    let host = '';
    try {
      host = new URL(handoff.page ?? handoff.links[0]).hostname;
    } catch {
      // The detail line is optional.
    }
    this.confirmDialog.set({
      eyebrow: 'ENLACES DESDE EL NAVEGADOR',
      title: '¿Continuar las descargas pendientes?',
      message:
        handoff.links.length === 1
          ? 'Muxplorer recibió un enlace final. Se asignará a la descarga que espera el CAPTCHA de esa página.'
          : `Muxplorer recibió ${handoff.links.length} enlaces. Se asignarán por nombre de archivo a las descargas que esperan un CAPTCHA.`,
      detail: host,
      confirmLabel: 'Continuar descargas',
      danger: false,
      onConfirm: async () => {
        const result = await this.api
          .request<DownloadHandoffResult>('downloads/handoff', handoff)
          .catch((error: unknown) => {
            this.error.set(
              error instanceof Error ? error.message : 'No se pudieron enviar los enlaces.',
            );
            return null;
          });
        if (!result) return;
        this.api.toast(
          result.completed
            ? result.completed === 1
              ? 'Una descarga continúa con el enlace recibido.'
              : `${result.completed} descargas continúan con los enlaces recibidos.`
            : 'Ninguna descarga pendiente coincide con esos enlaces. Pégalo a mano en la descarga.',
        );
        await this.refresh();
      },
    });
  }

  ngOnDestroy() {
    this.destroyed = true;
    clearTimeout(this.timer);
    clearTimeout(this.searchTimer);
    clearTimeout(this.captchaFallbackTimer);
    clearInterval(this.clock);
    window.removeEventListener('message', this.onExtensionMessage);
    this.request?.abort();
    this.captureRequest?.abort();
  }

  @HostListener('document:keydown.escape', ['$event'])
  onEscape(event: Event) {
    if (this.confirmDialog()) {
      if (!this.confirmBusy()) this.confirmDialog.set(null);
      event.stopPropagation();
      return;
    }
    if (this.captchaModal()) {
      this.closeCaptchaModal();
      event.stopPropagation();
      return;
    }
    if (this.picker()) {
      if (!this.saving()) this.picker.set(null);
      event.stopPropagation();
      return;
    }
    if (this.accountDraft()) {
      if (!this.saving()) this.editAccount(null);
      event.stopPropagation();
    }
  }

  openTab(next: DownloadsTab) {
    this.tab.set(next);
    if (next === 'settings' && !this.settings()) void this.loadSettings();
    if (next === 'queue') void this.refresh();
  }

  async refresh() {
    if (this.destroyed) return;
    clearTimeout(this.timer);
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    try {
      const query = new URLSearchParams({
        page: String(this.page()),
        limit: String(this.pageSize),
        query: this.query().trim(),
        filter: this.filter(),
      });
      const next = await this.api.request<DownloadsPage>(
        'downloads?' + query,
        undefined,
        request.signal,
      );
      if (request.signal.aborted) return;
      this.loadingError.set('');
      this.snapshot.set(next);
      if (this.page() >= this.pages()) this.showPage(this.pages() - 1);
    } catch {
      if (!request.signal.aborted)
        this.loadingError.set('No se pudo actualizar la lista de descargas.');
    } finally {
      if (!request.signal.aborted)
        this.timer = setTimeout(() => void this.refresh(), this.available() ? 3000 : 6500);
    }
  }

  showPage(page: number) {
    this.page.set(page);
    void this.refresh();
  }

  setFilter(next: QueueFilter) {
    this.filter.set(next);
    this.showPage(0);
  }

  onSearchInput(value: string) {
    this.query.set(value);
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => {
      if (!this.destroyed) this.showPage(0);
    }, 200);
  }

  clearSearch() {
    clearTimeout(this.searchTimer);
    this.query.set('');
    this.showPage(0);
  }

  resetQueueFilters() {
    clearTimeout(this.searchTimer);
    this.query.set('');
    this.filter.set('all');
    this.showPage(0);
  }

  // --- Link Capture ---

  async pasteClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        this.captureNotice.set('El portapapeles está vacío.');
        return;
      }
      const current = this.inputText().trim();
      this.inputText.set(current ? `${current}\n${text}` : text);
      this.captureNotice.set('');
    } catch {
      this.captureNotice.set('Usa Ctrl+V para pegar directamente en el cuadro de enlaces.');
    }
  }

  onImportFile(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file) void this.readTextFile(file);
  }

  onDragOver(event: DragEvent) {
    event.preventDefault();
    this.dragActive.set(true);
  }

  onDragLeave() {
    this.dragActive.set(false);
  }

  onDropFile(event: DragEvent) {
    event.preventDefault();
    this.dragActive.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      void this.readTextFile(file);
      return;
    }
    const text = event.dataTransfer?.getData('text/plain');
    if (text?.trim()) {
      const current = this.inputText().trim();
      this.inputText.set(current ? `${current}\n${text}` : text);
    }
  }

  private async readTextFile(file: File) {
    if (file.size > 1_500_000) {
      this.captureNotice.set('El archivo supera el límite de 1,5 MB.');
      return;
    }
    if (/\.(?:dlc|rsdf|ccf)$/i.test(file.name)) {
      await this.readContainerFile(file);
      return;
    }
    const text = await file.text();
    const extracted = extractUrls(text);
    if (!extracted.length) {
      this.captureNotice.set(`No se encontraron enlaces válidos en «${file.name}».`);
      return;
    }
    const current = this.inputText().trim();
    this.inputText.set(current ? `${current}\n${extracted.join('\n')}` : extracted.join('\n'));
    this.captureNotice.set(`Importados ${extracted.length} enlaces desde «${file.name}».`);
  }

  private async readContainerFile(file: File) {
    if (file.size > 350_000) {
      this.captureNotice.set('El contenedor supera el límite permitido.');
      return;
    }
    const bytesBuf = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytesBuf.length; i++) binary += String.fromCharCode(bytesBuf[i]);
    const dataBase64 = btoa(binary);
    this.checking.set(true);
    this.error.set('');
    try {
      const result = await this.api.request<DownloadCrawlResult>('downloads/crawl', {
        container: { name: file.name, dataBase64 },
        accountId: this.batchAccountId() || undefined,
      });
      this.mergeCrawledItems(result.items, `Contenedor «${file.name}» descifrado`);
    } catch (error) {
      this.error.set(
        error instanceof Error ? error.message : 'No se pudo descifrar el contenedor.',
      );
    } finally {
      this.checking.set(false);
    }
  }

  private async importCnl(payload: Record<string, unknown>) {
    this.openTab('capture');
    this.checking.set(true);
    this.error.set('');
    try {
      const result = await this.api.request<DownloadCrawlResult>('downloads/crawl', {
        cnl: {
          crypted: typeof payload['crypted'] === 'string' ? payload['crypted'] : undefined,
          jk: typeof payload['jk'] === 'string' ? payload['jk'] : undefined,
          k: typeof payload['k'] === 'string' ? payload['k'] : undefined,
          urls: typeof payload['urls'] === 'string' ? payload['urls'] : undefined,
          source: typeof payload['source'] === 'string' ? payload['source'] : undefined,
        },
        accountId: this.batchAccountId() || undefined,
      });
      this.mergeCrawledItems(result.items, 'Click’n’Load recibido desde el navegador');
      this.api.toast(`Click’n’Load: ${result.items.length} enlaces recibidos.`);
    } catch (error) {
      this.error.set(
        error instanceof Error ? error.message : 'No se pudo procesar el paquete Click’n’Load.',
      );
    } finally {
      this.checking.set(false);
    }
  }

  private mergeCrawledItems(items: DownloadCrawlResult['items'], sourceLabel: string) {
    if (!items.length) {
      this.captureNotice.set(`${sourceLabel}: no se obtuvieron enlaces.`);
      return;
    }
    const existing = new Set(this.captured().map((item) => item.url));
    const added: CapturedLink[] = [];
    for (const item of items) {
      if (existing.has(item.url)) continue;
      existing.add(item.url);
      added.push({
        id: requestId(),
        url: item.url,
        host: item.host || detectHost(item.url),
        check: item.check,
        selected: item.check.status === 'online',
      });
    }
    this.captured.update((current) => [...current, ...added]);
    this.captureNotice.set(`${sourceLabel}: ${added.length} enlaces añadidos.`);
  }

  capture() {
    const raw = this.inputText().trim();
    if (!raw) return;
    const extracted = extractUrls(raw);
    const candidates = extracted.length ? extracted : raw.split(/\s+/).filter(Boolean);
    const existing = new Set(this.captured().map((item) => item.url));
    const unique: string[] = [];
    let skippedDuplicates = 0;
    for (const url of new Set(candidates)) {
      if (existing.has(url)) skippedDuplicates++;
      else unique.push(url);
    }
    if (!unique.length) {
      this.captureNotice.set(
        skippedDuplicates
          ? 'Todos esos enlaces ya estaban en la lista de captura.'
          : 'No se detectó ningún enlace válido.',
      );
      return;
    }
    const links: CapturedLink[] = unique.map((url) => ({
      id: requestId(),
      url,
      host: detectHost(url),
      selected: false,
    }));
    this.inputText.set('');
    this.captureFilter.set('all');
    this.captureNotice.set(
      skippedDuplicates
        ? `${links.length} enlaces añadidos (${skippedDuplicates} duplicados omitidos).`
        : '',
    );
    this.captured.update((current) => [...current, ...links]);
    return this.checkLinks(links);
  }

  cancelCheck() {
    this.captureRequest?.abort();
  }

  recheck() {
    return this.checkLinks(this.captured().filter((item) => item.check?.status !== 'online'));
  }

  private async checkLinks(items: CapturedLink[]) {
    if (this.checking() || !items.length) return;
    const request = new AbortController();
    this.captureRequest = request;
    this.checking.set(true);
    this.error.set('');
    const accountId = this.batchAccountId() || undefined;
    const password = this.capturePassword().trim() || undefined;
    try {
      for (let offset = 0; offset < items.length && !request.signal.aborted; offset += 6) {
        const slice = items.slice(offset, offset + 6);
        const crawled = await this.api
          .request<DownloadCrawlResult>(
            'downloads/crawl',
            {
              urls: slice.map((item) => item.url),
              ...(password ? { password } : {}),
              ...(accountId ? { accountId } : {}),
            },
            request.signal,
          )
          .catch(() => null);

        if (request.signal.aborted) break;

        if (crawled) {
          const byUrl = new Map<string, DownloadCrawlResult['items'][number]>();
          const extraItems: DownloadCrawlResult['items'] = [];
          const sliceUrls = new Set(slice.map((s) => s.url));
          for (const entry of crawled.items) {
            if (sliceUrls.has(entry.url) && !byUrl.has(entry.url)) byUrl.set(entry.url, entry);
            else extraItems.push(entry);
          }
          this.captured.update((current) => {
            const existingUrls = new Set(current.map((c) => c.url));
            const next: CapturedLink[] = [];
            for (const item of current) {
              if (!slice.some((s) => s.id === item.id)) {
                next.push(item);
                continue;
              }
              const direct = byUrl.get(item.url);
              if (direct) {
                const check = direct.check;
                const selected = item.check
                  ? item.selected && this.canSelectLink(check.status)
                  : check.status === 'online';
                next.push({
                  ...item,
                  host: item.host || direct.host,
                  check,
                  selected,
                });
              } else if (extraItems.length) {
                while (extraItems.length) {
                  const child = extraItems.shift()!;
                  if (existingUrls.has(child.url)) continue;
                  existingUrls.add(child.url);
                  next.push({
                    id: requestId(),
                    url: child.url,
                    host: detectHost(child.url),
                    check: child.check,
                    selected: child.check.status === 'online',
                  });
                }
              } else {
                next.push({
                  ...item,
                  check: { status: 'unknown', message: 'No se pudo comprobar el enlace.' },
                  selected: false,
                });
              }
            }
            for (const child of extraItems) {
              if (existingUrls.has(child.url)) continue;
              existingUrls.add(child.url);
              next.push({
                id: requestId(),
                url: child.url,
                host: detectHost(child.url),
                check: child.check,
                selected: child.check.status === 'online',
              });
            }
            return next;
          });
          continue;
        }

        // Fallback to per-URL check if batch crawl failed (e.g. malformed single URL in batch).
        const results = new Map(
          await Promise.all(
            slice.map(async (item) => {
              const check = await this.api
                .request<DownloadLinkCheck>(
                  'downloads/check',
                  accountId ? { url: item.url, accountId } : { url: item.url },
                  request.signal,
                )
                .catch((error: unknown): DownloadLinkCheck => ({
                  status: 'unknown',
                  message:
                    error instanceof Error ? error.message : 'No se pudo comprobar el enlace.',
                }));
              const selected = item.check
                ? item.selected && this.canSelectLink(check.status)
                : check.status === 'online';
              return [item.id, { ...item, check, selected }] as const;
            }),
          ),
        );
        if (!request.signal.aborted)
          this.captured.update((current) => current.map((item) => results.get(item.id) ?? item));
      }
    } finally {
      if (this.captureRequest === request) this.captureRequest = undefined;
      this.checking.set(false);
    }
  }

  canSelectLink(status?: DownloadLinkStatus) {
    // CAPTCHA and account walls can still be completed manually in the browser.
    return (
      status === 'online' ||
      status === 'warning' ||
      status === 'captcha' ||
      status === 'account-required'
    );
  }

  selectLink(id: string, selected: boolean) {
    this.captured.update((items) =>
      items.map((item) =>
        item.id === id && this.canSelectLink(item.check?.status) ? { ...item, selected } : item,
      ),
    );
  }

  selectGroup(group: CaptureGroup, selected: boolean) {
    const ids = new Set(group.links.map((item) => item.id));
    this.captured.update((items) =>
      items.map((item) =>
        ids.has(item.id) && this.canSelectLink(item.check?.status) ? { ...item, selected } : item,
      ),
    );
  }

  selectOnline(selected: boolean) {
    this.captured.update((items) =>
      items.map((item) => (item.check?.status === 'online' ? { ...item, selected } : item)),
    );
  }

  clearCaptureSelection() {
    this.captured.update((items) =>
      items.map((item) => (item.selected ? { ...item, selected: false } : item)),
    );
  }

  removeCaptured(id: string) {
    this.captured.update((items) => items.filter((item) => item.id !== id));
  }

  removeOfflineCaptured() {
    this.captured.update((items) => items.filter((item) => item.check?.status !== 'offline'));
  }

  clearCaptured() {
    this.captureRequest?.abort();
    this.captured.set([]);
    this.captureFilter.set('all');
    this.captureNotice.set('');
  }

  add() {
    if (this.adding() || this.checking()) return;
    const links: Submission['links'] = [];
    const incompleteNames: string[] = [];
    for (const group of this.captureGroups()) {
      const selected = group.links.filter(
        (item) => item.selected && this.canSelectLink(item.check?.status),
      );
      if (!selected.length) continue;
      const parts = new Set(selected.map((item) => item.check?.multipart?.part));
      if (group.expected > parts.size) incompleteNames.push(group.name ?? 'Paquete multiparte');
      for (const item of selected)
        links.push({
          id: item.id,
          url: item.url,
          name: item.check?.name,
          expectedParts: group.expected || undefined,
        });
    }
    if (!links.length) return;
    // Loose links added together (folders, batches) travel as one collapsible package.
    const loose = links.filter((link) => !link.expectedParts);
    if (loose.length > 1) {
      const pkg = { id: requestId(), name: packageName(loose, this.captured()) };
      for (const link of loose) link.package = pkg;
    }
    if (incompleteNames.length) {
      this.confirmDialog.set({
        eyebrow: 'PAQUETE INCOMPLETO',
        title: 'Faltan partes en la selección',
        message: 'Hay paquetes incompletos en la selección. ¿Añadir las partes disponibles?',
        detail: incompleteNames.join(', '),
        confirmLabel: 'Añadir partes disponibles',
        danger: false,
        onConfirm: () => this.submitLinks(links),
      });
      return;
    }
    void this.submitLinks(links);
  }

  private async submitLinks(links: Submission['links']) {
    this.adding.set(true);
    this.error.set('');
    const destination = this.destination();
    const accountId = this.batchAccountId() || undefined;
    let added = 0;
    try {
      for (let offset = 0; offset < links.length && !this.destroyed; offset += 8) {
        const batch = links.slice(offset, offset + 8);
        await this.api.request('downloads', {
          links: batch,
          destination,
          ...(accountId ? { accountId } : {}),
        } satisfies Submission);
        added += batch.length;
        const submitted = new Set(batch.map((item) => item.id));
        this.captured.update((items) => items.filter((item) => !submitted.has(item.id)));
      }
      if (!this.destroyed) {
        this.api.toast(
          added === 1 ? 'Descarga añadida a la cola.' : `${added} descargas añadidas a la cola.`,
        );
        this.tab.set('queue');
        this.filter.set('all');
        this.showPage(0);
      }
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'No se pudieron añadir los enlaces.');
    } finally {
      this.adding.set(false);
    }
  }

  // --- Settings & Accounts ---

  loadSettings() {
    return this.changeSettings(async () => {
      const next = await this.api.request<DownloadSettings>('downloads/settings');
      this.settings.set(next);
      if (this.batchAccountId() && !next.accounts.some((a) => a.id === this.batchAccountId()))
        this.batchAccountId.set('');
    });
  }

  selectDestination(destination: Location) {
    if (this.picker() === 'batch') {
      this.override.set(destination);
      this.picker.set(null);
      return;
    }
    void this.changeSettings(async () => {
      this.settings.set(
        await this.api.request<DownloadSettings>('downloads/settings', { destination }),
      );
      this.picker.set(null);
      this.settingsMessage.set('Carpeta predeterminada guardada.');
      this.api.toast('Carpeta predeterminada guardada.');
    });
  }

  editAccount(account: DownloadAccount | null) {
    this.secret = '';
    this.showSecret.set(false);
    this.accountOriginalEmail.set(account?.id ? account.email : undefined);
    if (account) {
      if (isBuiltinProvider(account.provider)) {
        this.accountSelectValue.set(account.provider);
        this.customProviderDomain.set('');
      } else {
        this.accountSelectValue.set(CUSTOM_PROVIDER_VALUE);
        this.customProviderDomain.set(account.provider);
      }
    }
    this.accountDraft.set(account && { ...account });
    this.settingsError.set('');
    this.settingsMessage.set('');
  }

  onProviderSelectChange(value: string) {
    this.accountSelectValue.set(value);
    const draft = this.accountDraft();
    if (draft && value !== CUSTOM_PROVIDER_VALUE) {
      draft.provider = value;
    }
  }

  async saveAccount(account: DownloadAccount) {
    const provider = this.resolvedDraftProvider();
    if (!account.label.trim() || !provider || (this.accountSecretRequired() && !this.secret))
      return;
    const includeEmail = isBuiltinProvider(provider)
      ? this.usesEmail(provider)
      : Boolean(account.email?.trim());
    await this.changeSettings(async () => {
      const accounts = await this.api.request<DownloadAccount[]>('downloads/accounts', {
        label: account.label.trim(),
        provider,
        id: account.id || undefined,
        email: includeEmail ? account.email?.trim() : undefined,
        secret: this.secret || undefined,
      });
      this.settings.update((current) => current && { ...current, accounts });
      const wasNew = !account.id;
      this.editAccount(null);
      const message = wasNew ? 'Cuenta guardada y comprobada.' : 'Cambios de la cuenta guardados.';
      this.settingsMessage.set(message);
      this.api.toast(message);
    });
  }

  removeAccount(account: DownloadAccount) {
    this.confirmDialog.set({
      eyebrow: 'ELIMINAR CUENTA',
      title: '¿Eliminar esta cuenta?',
      message: `Se eliminará la cuenta «${account.label}» y sus credenciales cifradas del servidor.`,
      confirmLabel: 'Eliminar cuenta',
      danger: true,
      onConfirm: async () => {
        await this.changeSettings(async () => {
          const accounts = await this.api.request<DownloadAccount[]>('downloads/accounts/remove', {
            id: account.id,
          });
          this.settings.update((current) => current && { ...current, accounts });
          if (this.accountDraft()?.id === account.id) this.editAccount(null);
          if (this.batchAccountId() === account.id) this.batchAccountId.set('');
          this.settingsMessage.set('Cuenta eliminada.');
          this.api.toast('Cuenta eliminada.');
        });
      },
    });
  }

  async checkAccount(account: DownloadAccount) {
    if (this.checkingAccounts().has(account.id)) return;
    this.checkingAccounts.update((set) => new Set(set).add(account.id));
    this.settingsError.set('');
    this.settingsMessage.set('');
    try {
      const accounts = await this.api.request<DownloadAccount[]>('downloads/accounts/check', {
        id: account.id,
      });
      this.settings.update((current) => current && { ...current, accounts });
    } catch (error) {
      this.settingsError.set(
        error instanceof Error ? error.message : 'No se pudo comprobar la cuenta.',
      );
    } finally {
      this.checkingAccounts.update((set) => {
        const next = new Set(set);
        next.delete(account.id);
        return next;
      });
    }
  }

  async checkAllAccounts() {
    const list = this.settings()?.accounts ?? [];
    for (const account of list) {
      if (this.destroyed) break;
      await this.checkAccount(account);
    }
    if (!this.destroyed && list.length) this.api.toast('Estado de las cuentas actualizado.');
  }

  usesEmail(provider: DownloadAccountProvider) {
    return isBuiltinProvider(provider) ? PROVIDER_META[provider].usesEmail : false;
  }

  secretLabel(provider: DownloadAccountProvider) {
    return isBuiltinProvider(provider)
      ? PROVIDER_META[provider].secretLabel
      : 'Contraseña o clave API';
  }

  providerHint(provider: DownloadAccountProvider) {
    return isBuiltinProvider(provider)
      ? PROVIDER_META[provider].hint
      : 'Conector nativo de JDownloader. Introduce tu usuario o correo y contraseña, o deja el usuario vacío si el alojamiento/Debrid usa solo clave API o token.';
  }

  providerName(provider: DownloadAccountProvider) {
    return isBuiltinProvider(provider) ? PROVIDER_META[provider].name : provider || 'Otro sitio';
  }

  providerShort(provider: DownloadAccountProvider) {
    if (isBuiltinProvider(provider)) return PROVIDER_META[provider].short;
    const clean = provider.replace(/[^a-z0-9]/gi, '').toUpperCase();
    return clean.slice(0, 2) || 'JD';
  }

  accountStatusTone(status?: DownloadAccountStatus): 'ok' | 'warn' | 'err' | 'muted' {
    if (status === 'connected') return 'ok';
    if (status === 'invalid' || status === 'restricted') return 'err';
    if (
      status === 'captcha' ||
      status === 'two-factor' ||
      status === 'rate-limited' ||
      status === 'unavailable'
    )
      return 'warn';
    return 'muted';
  }

  private async changeSettings(update: () => Promise<void>) {
    if (this.saving()) return;
    this.saving.set(true);
    this.settingsError.set('');
    this.settingsMessage.set('');
    try {
      await update();
    } catch (error) {
      this.settingsError.set(
        error instanceof Error ? error.message : 'No se pudieron actualizar los ajustes.',
      );
    } finally {
      this.saving.set(false);
    }
  }

  // --- Queue & Package Commands ---

  command(task: Download, action: DownloadAction) {
    if (action === 'cancel') {
      this.confirmDialog.set({
        eyebrow: 'CANCELAR DESCARGA',
        title: '¿Cancelar esta descarga?',
        message: 'Se detendrá la descarga y se eliminarán sus archivos parciales temporales.',
        detail: task.name,
        confirmLabel: 'Cancelar descarga',
        danger: true,
        onConfirm: () => this.executeCommand(task.id, action),
      });
      return;
    }
    if (action === 'remove') {
      this.confirmDialog.set({
        eyebrow: 'RETIRAR DEL HISTORIAL',
        title: '¿Retirar esta descarga del gestor?',
        message: 'Se conservarán los archivos ya publicados en tu almacenamiento.',
        detail: task.name,
        confirmLabel: 'Retirar',
        danger: false,
        onConfirm: () => this.executeCommand(task.id, action),
      });
      return;
    }
    void this.executeCommand(task.id, action);
  }

  private executeCommand(id: string, action: DownloadAction) {
    return this.run(id, async () => {
      await this.api.request('downloads/' + id + '/' + action, {});
      await this.refresh();
    });
  }

  bulkAll(action: 'pause' | 'resume' | 'clear-finished') {
    if (this.bulkBusy()) return;
    if (action === 'clear-finished') {
      const count = this.counts().clearable;
      this.confirmDialog.set({
        eyebrow: 'LIMPIAR HISTORIAL',
        title: '¿Limpiar descargas finalizadas?',
        message: `Se retirarán ${count} entradas completadas o canceladas de la lista. Los archivos publicados en tu disco no se eliminan.`,
        confirmLabel: 'Limpiar finalizadas',
        danger: false,
        onConfirm: () => this.executeBulk({ scope: 'all', action }),
      });
      return;
    }
    void this.executeBulk({ scope: 'all', action });
  }

  groupAction(group: DownloadGroup, action: DownloadAction) {
    if (this.bulkBusy()) return;
    const ids = group.tasks.filter((task) => task.actions.includes(action)).map((task) => task.id);
    if (!ids.length) return;
    if (action === 'cancel') {
      this.confirmDialog.set({
        eyebrow: 'CANCELAR PAQUETE',
        title: `¿Cancelar ${ids.length} partes de «${group.name}»?`,
        message:
          'Se detendrán las partes activas o pausadas y se eliminarán sus archivos parciales.',
        confirmLabel: 'Cancelar paquete',
        danger: true,
        onConfirm: () => this.executeBulk({ scope: 'ids', ids, action }),
      });
      return;
    }
    if (action === 'remove') {
      this.confirmDialog.set({
        eyebrow: 'RETIRAR PAQUETE',
        title: `¿Retirar ${ids.length} partes de «${group.name}»?`,
        message: 'Se conservarán todos los archivos ya publicados en tu carpeta de destino.',
        confirmLabel: 'Retirar paquete',
        danger: false,
        onConfirm: () => this.executeBulk({ scope: 'ids', ids, action }),
      });
      return;
    }
    void this.executeBulk({ scope: 'ids', ids, action });
  }

  private async executeBulk(
    payload:
      | { scope: 'all'; action: 'pause' | 'resume' | 'clear-finished' }
      | { scope: 'ids'; ids: string[]; action: DownloadAction },
  ) {
    if (this.bulkBusy()) return;
    this.bulkBusy.set(true);
    this.error.set('');
    try {
      const result = await this.api.request<DownloadBulkResult>('downloads/bulk', payload);
      await this.refresh();
      if (result.failed) {
        this.api.toast(
          new Error(
            `Completadas ${result.ok}, con fallo en ${result.failed}. Revisa el estado del motor.`,
          ),
        );
      } else if (result.ok) {
        const message =
          payload.action === 'pause'
            ? `Pausadas ${result.ok} descargas.`
            : payload.action === 'resume'
              ? `Reanudadas ${result.ok} descargas.`
              : payload.action === 'clear-finished' || payload.action === 'remove'
                ? `Retiradas ${result.ok} entradas de la lista.`
                : payload.action === 'cancel'
                  ? `Canceladas ${result.ok} descargas.`
                  : `Publicación reintentada en ${result.ok} descargas.`;
        this.api.toast(message);
      }
    } catch (error) {
      this.error.set(
        error instanceof Error ? error.message : 'No se pudo completar la acción en lote.',
      );
    } finally {
      this.bulkBusy.set(false);
    }
  }

  async runConfirm() {
    const dialog = this.confirmDialog();
    if (!dialog || this.confirmBusy()) return;
    this.confirmBusy.set(true);
    try {
      await dialog.onConfirm();
      this.confirmDialog.set(null);
    } finally {
      this.confirmBusy.set(false);
    }
  }

  async open(task: Download) {
    await this.run(task.id, async () => {
      const location = await this.api.request<Location>('downloads/' + task.id + '/location');
      if (!this.destroyed) this.reveal.emit(location);
    });
  }

  togglePackage(id: string) {
    this.expandedPackages.update((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  private async run(id: string, work: () => Promise<void>) {
    if (this.busy().has(id)) return;
    this.busy.update((previous) => new Set(previous).add(id));
    this.error.set('');
    try {
      await work();
    } catch (error) {
      this.error.set(
        error instanceof Error ? error.message : 'La operación de descarga ha fallado.',
      );
    } finally {
      this.busy.update((previous) => {
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
    }
  }

  // --- Formatting & Display Helpers ---

  fileIcon(name: string): IconName {
    if (/\.(mkv|mp4|m4v|avi|mov|webm|m2ts|ts)$/i.test(name)) return 'FileVideo';
    if (/\.(rar|zip|7z|tar|gz|xz|tgz|\d{3})$/i.test(name)) return 'FileArchive';
    if (/\.(iso|bdmv)$/i.test(name)) return 'Disc3';
    if (/\.(flac|ac3|eac3|aac|dts|mp3|wav|ogg|opus|m4a)$/i.test(name)) return 'FileAudio';
    return 'File';
  }

  fileIconKind(name: string): string {
    if (/\.(mkv|mp4|m4v|avi|mov|webm|m2ts|ts)$/i.test(name)) return 'video';
    if (/\.(rar|zip|7z|tar|gz|xz|tgz|\d{3})$/i.test(name)) return 'archive';
    if (/\.(iso|bdmv)$/i.test(name)) return 'disc';
    return 'generic';
  }

  statusTone(status: DownloadStatus): 'active' | 'ok' | 'warn' | 'err' | 'muted' {
    if (status === 'running' || status === 'publishing') return 'active';
    if (status === 'completed') return 'ok';
    if (status === 'paused' || status === 'pending' || status === 'manual') return 'warn';
    if (status === 'failed' || status === 'publication-failed' || status === 'missing')
      return 'err';
    return 'muted';
  }

  linkStatusTone(status?: DownloadLinkStatus): 'ok' | 'warn' | 'err' | 'muted' {
    if (status === 'online') return 'ok';
    if (status === 'offline') return 'err';
    if (status === 'warning' || status === 'captcha' || status === 'account-required')
      return 'warn';
    return 'muted';
  }

  actionIcon(action: DownloadAction): IconName {
    switch (action) {
      case 'pause':
        return 'Pause';
      case 'resume':
        return 'Play';
      case 'cancel':
        return 'X';
      case 'remove':
        return 'Trash2';
      case 'publish':
      case 'retry':
        return 'RefreshCw';
    }
  }

  percent(task: Download) {
    if (task.status === 'completed' || task.status === 'publishing') return 100;
    return task.total ? Math.min(100, Math.floor((task.downloaded * 100) / task.total)) : null;
  }

  /** Multipart archives and links added together render as one collapsible package. */
  isPackage(group: DownloadGroup) {
    return !!group.expected || group.tasks.length > 1;
  }

  groupProgress(tasks: Download[]) {
    const total = tasks.reduce((sum, task) => sum + task.total, 0);
    if (total && tasks.every((task) => task.total || task.status === 'completed')) {
      const downloaded = tasks.reduce(
        (sum, task) =>
          sum + (task.status === 'completed' ? task.total : Math.min(task.downloaded, task.total)),
        0,
      );
      return Math.floor((100 * downloaded) / total);
    }
    // Unknown sizes: average each file's share so the package still shows its total progress.
    const shares = tasks.map((task) => this.percent(task));
    if (!shares.some((share) => share !== null)) return null;
    return Math.floor(shares.reduce<number>((sum, share) => sum + (share ?? 0), 0) / tasks.length);
  }

  groupDownloaded(tasks: Download[]) {
    return tasks.reduce(
      (sum, task) =>
        sum +
        (task.status === 'completed'
          ? task.total
          : Math.min(task.downloaded, task.total || task.downloaded)),
      0,
    );
  }

  groupTotal(tasks: Download[]) {
    return tasks.reduce((sum, task) => sum + task.total, 0);
  }

  groupSpeed(tasks: Download[]) {
    return tasks.reduce((sum, task) => sum + task.speed, 0);
  }

  groupEta(tasks: Download[]) {
    const speed = this.groupSpeed(tasks);
    const total = this.groupTotal(tasks);
    const downloaded = this.groupDownloaded(tasks);
    if (!speed || downloaded >= total) return '';
    return this.formatDuration(Math.ceil((total - downloaded) / speed));
  }

  groupStatus(group: DownloadGroup): DownloadStatus {
    const statuses = group.tasks.map((task) => task.status);
    if (statuses.some((s) => s === 'running')) return 'running';
    if (statuses.some((s) => s === 'publishing')) return 'publishing';
    if (statuses.some((s) => s === 'manual')) return 'manual';
    if (statuses.some((s) => s === 'failed' || s === 'publication-failed' || s === 'missing'))
      return 'failed';
    if (statuses.some((s) => s === 'pending')) return 'pending';
    if (statuses.some((s) => s === 'paused')) return 'paused';
    if (statuses.every((s) => s === 'completed')) return 'completed';
    if (statuses.every((s) => s === 'cancelled')) return 'cancelled';
    return statuses[0] ?? 'pending';
  }

  groupCompletedCount(group: DownloadGroup) {
    return group.tasks.filter((task) => task.status === 'completed').length;
  }

  groupActions(group: DownloadGroup): DownloadAction[] {
    const order: DownloadAction[] = ['pause', 'resume', 'retry', 'publish', 'cancel', 'remove'];
    return order.filter((action) => group.tasks.some((task) => task.actions.includes(action)));
  }

  groupFirstCompleted(group: DownloadGroup): Download | undefined {
    return group.tasks.find((task) => task.result);
  }

  filterCount(id: QueueFilter): number {
    return this.counts()[id];
  }

  linkState(status: DownloadLinkStatus | undefined) {
    return status ? this.linkStates[status] : 'Pendiente de comprobar';
  }

  downloadState(status: DownloadStatus) {
    return this.states[status];
  }

  actionLabel(action: DownloadAction) {
    return this.labels[action];
  }

  eta(task: Download) {
    if (!task.speed || task.downloaded >= task.total) return '';
    return this.formatDuration(Math.ceil((task.total - task.downloaded) / task.speed));
  }

  private formatDuration(seconds: number) {
    return seconds < 60
      ? seconds + ' s'
      : seconds < 3600
        ? Math.ceil(seconds / 60) + ' min'
        : Math.floor(seconds / 3600) + ' h ' + (Math.floor(seconds / 60) % 60) + ' min';
  }
}
