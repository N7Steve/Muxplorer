import { BadRequestException, Injectable } from '@nestjs/common';
import { createDecipheriv, createHash } from 'node:crypto';
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type {
  DownloadAccount,
  DownloadAccountStatus,
  DownloadCaptcha,
  DownloadCrawledItem,
  DownloadLinkCheck,
} from '@muxplorer/shared';
import { config } from './config';
import { diagnostic } from './diagnostics';
import { DownloadAccounts } from './download-accounts';
import {
  HostDownloadError,
  ProviderError,
  type DownloadResource,
  type EngineTask,
} from './download-provider';
import { JdRuntime } from './jd-runtime';
import { safeName } from './paths';
import { Store } from './store';

const ENGINE_PREFIX = 'jd-';
const CAPTCHA_DEFAULT_TTL = 5 * 60_000;
const JOB_START_LIMIT = 8000;
const CRAWL_LIMIT = 90_000;
/** Decrypters may ask for a CAPTCHA while crawling: give the user time to answer it. */
const CRAWL_CAPTCHA_LIMIT = 5 * 60_000;
const CAPTURE_TTL = 48 * 60 * 60_000;
const ACCOUNT_CHECK_LIMIT = 40_000;

const PROVIDER_TO_JD_HOST: Record<string, string> = {
  '1fichier': '1fichier.com',
  '1fichier-web': '1fichier.com',
  mega: 'mega.nz',
  'real-debrid': 'real-debrid.com',
  terabox: 'terabox.com',
  nitroflare: 'nitroflare.com',
  rapidgator: 'rapidgator.net',
  katfile: 'katfile.com',
};

export function jdHostForProvider(provider: string): string {
  return (
    PROVIDER_TO_JD_HOST[provider] ??
    provider
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .replace(/\/.*$/, '')
  );
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface JdCaptchaJob {
  id: number;
  hoster?: string;
  link?: number;
  type?: string;
  challengeType?: string;
  captchaCategory?: string;
  explain?: string;
  remaining?: number;
}

export interface JdCrawledLink {
  uuid: number;
  packageUUID?: number;
  name?: string;
  bytesTotal?: number;
  host?: string;
  url?: string;
  availability?: 'ONLINE' | 'OFFLINE' | 'TEMP_UNKNOWN' | 'UNKNOWN';
  addedDate?: number;
  advancedStatus?: Record<string, { id?: string; label?: string } | undefined>;
}

export interface JdDownloadLink {
  uuid: number;
  packageUUID?: number;
  name?: string;
  bytesTotal?: number;
  bytesLoaded?: number;
  speed?: number;
  finished?: boolean;
  running?: boolean;
  enabled?: boolean;
  host?: string;
  url?: string;
  status?: string;
  advancedStatus?: Record<
    string,
    { id?: string; label?: string; timeout?: number; current?: number } | undefined
  >;
}

interface JdPackage {
  uuid: number;
  name?: string;
  saveTo?: string;
}

interface JdAccount {
  uuid: number;
  hostname?: string;
  username?: string;
  valid?: boolean;
  errorType?: string;
  errorString?: string;
  validUntil?: number;
}

export interface CnlPayload {
  crypted?: string;
  jk?: string;
  k?: string;
  urls?: string;
  source?: string;
  passwords?: string[];
}

function extractUrlsFromText(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"'`\0]+/gi) ?? [];
  return [...new Set(matches.map((item) => item.trim()).filter(Boolean))];
}

/** Decrypts Click'n'Load v2 payloads (`crypted` + `jk` / `k`) using AES-128-CBC. */
export function decryptCnl(payload: CnlPayload): string[] {
  const direct = payload.urls ? extractUrlsFromText(payload.urls) : [];
  if (!payload.crypted) return direct;
  let hexKey = payload.k?.trim() ?? '';
  if (!hexKey && payload.jk) {
    // Never run it: the script comes from any web page and node:vm is not a sandbox. When the key
    // is computed, the browser extension resolves it on that page and sends it as `k`.
    hexKey = /['"]([0-9a-fA-F]{32})['"]/.exec(payload.jk)?.[1] ?? '';
  }
  if (!/^[0-9a-fA-F]{32}$/.test(hexKey))
    throw new BadRequestException('No se pudo descifrar la clave de Click’n’Load.');
  const key = Buffer.from(hexKey, 'hex');
  const encrypted = Buffer.from(payload.crypted.replace(/\s+/g, ''), 'base64');
  if (!encrypted.length || encrypted.length % 16 !== 0)
    throw new BadRequestException('El bloque cifrado de Click’n’Load no es válido.');
  const decipher = createDecipheriv('aes-128-cbc', key, key);
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()])
    .toString('utf8')
    .replace(/\0+$/g, '');
  return [...new Set([...direct, ...extractUrlsFromText(plain)])];
}

function actionOf(v3Action: string): string | undefined {
  try {
    const { action } = JSON.parse(v3Action) as { action?: unknown };
    return typeof action === 'string' ? action : undefined;
  } catch {
    return undefined;
  }
}

function originFrom(siteUrl?: string, contextUrl?: string, hoster?: string): string {
  for (const candidate of [siteUrl, contextUrl, hoster ? 'https://' + hoster : undefined]) {
    if (!candidate) continue;
    const parsed = URL.parse(candidate);
    if (parsed && ['http:', 'https:'].includes(parsed.protocol)) return parsed.origin;
  }
  return 'https://localhost';
}

const genericHost = (host?: string) =>
  !host || ['directhttp', 'http links', 'linkcrawlerretry'].includes(host.toLowerCase());

function hostLabel(host: string | undefined, url: string) {
  if (!genericHost(host)) return host!;
  return URL.parse(url)?.hostname.replace(/^www\./, '') || 'Enlace';
}

function displayName(value?: string): string | undefined {
  try {
    return value ? safeName(value) : undefined;
  } catch {
    return undefined;
  }
}

function sameUrl(a: string, b: string) {
  const normal = (value: string) => URL.parse(value)?.href.replace(/\/+$/, '') ?? value;
  return normal(a) === normal(b);
}

/** What JDownloader itself reports; Muxplorer never second-guesses it with its own probes. */
export function checkOf(link: JdCrawledLink): DownloadLinkCheck {
  const name = displayName(link.name);
  const total = link.bytesTotal && link.bytesTotal > 0 ? link.bytesTotal : undefined;
  const reason = link.advancedStatus?.LinkCrawlerRetry?.label;
  if (link.availability === 'OFFLINE')
    return {
      status: 'offline',
      name,
      total,
      message: reason || 'El proveedor indica que el archivo ya no está disponible.',
    };
  if (link.host?.toLowerCase() === 'linkcrawlerretry')
    return {
      status: 'unknown',
      message: reason || 'El alojamiento no permitió leer el enlace. Inténtalo más tarde.',
    };
  if (link.availability !== 'ONLINE')
    return {
      status: 'warning',
      name,
      total,
      message: 'El alojamiento no confirma ahora la disponibilidad. Puedes añadirlo igualmente.',
    };
  return total
    ? { status: 'online', name, total }
    : { status: 'warning', name, message: 'Tamaño sin confirmar.' };
}

type LinkState =
  | { kind: 'done' | 'running' | 'pending' | 'paused' }
  | { kind: 'waiting'; message: string; until?: string }
  | { kind: 'failed'; message: string };

/** Frequent host answers that JDownloader does not translate. */
function translated(message: string) {
  if (/VPN|proxy|datacenter/i.test(message) && /not allowed|CDN|blocked/i.test(message))
    return 'El alojamiento bloquea la IP del servidor: la considera VPN, proxy o centro de datos.';
  return message;
}

const SKIP_MESSAGES: Record<string, string> = {
  CAPTCHA:
    'El alojamiento exige un CAPTCHA que no se ha resuelto. Reintenta para resolverlo o usa una cuenta prémium.',
  NO_ACCOUNT: 'El alojamiento solo permite descargar este archivo con una cuenta.',
  DISK_FULL: 'No hay espacio suficiente para la descarga.',
  FFMPEG_MISSING: 'Este enlace necesita FFmpeg, que no está incluido en el motor.',
  FFPROBE_MISSING: 'Este enlace necesita FFmpeg, que no está incluido en el motor.',
};

export function stateOf(link: JdDownloadLink): LinkState {
  const status = link.advancedStatus ?? {};
  const final = status.FinalLinkState;
  if (link.finished || final?.id?.startsWith('FINISHED')) return { kind: 'done' };
  if (final)
    return {
      kind: 'failed',
      message:
        final.id === 'OFFLINE'
          ? 'El proveedor indica que el archivo ya no está disponible.'
          : final.id === 'PLUGIN_DEFECT'
            ? 'El conector de JDownloader para este alojamiento no funciona ahora. Se actualiza solo: reintenta más tarde.'
            : final.label || link.status || 'JDownloader no pudo completar la descarga.',
    };
  // The API leaves out every field that is false.
  if (!link.enabled) return { kind: 'paused' };
  const skip = status.SkipReason;
  if (skip?.id)
    return {
      kind: 'failed',
      message:
        SKIP_MESSAGES[skip.id] ?? skip.label ?? link.status ?? 'JDownloader omitió el enlace.',
    };
  const until = (ms?: number) =>
    ms && ms > 0 ? new Date(Date.now() + ms).toISOString() : undefined;
  const condition = status.ConditionalSkipReason;
  if (condition)
    return {
      kind: 'waiting',
      message: translated(condition.label || link.status || 'Esperando turno del proveedor…'),
      until: until(condition.timeout),
    };
  const progress = status.PluginProgress;
  if (link.running && progress?.id === 'WAIT')
    return {
      kind: 'waiting',
      message: progress.label || link.status || 'Esperando la cuenta atrás del proveedor…',
      // JDownloader counts the remaining milliseconds down in `current`.
      until: until(progress.current),
    };
  return { kind: link.running ? 'running' : 'pending' };
}

interface AccountLink {
  uuid: number;
  digest: string;
}
type AccountResult = { status: DownloadAccountStatus; message?: string };
type FullAccount = DownloadAccount & { secret: string };

/**
 * Muxplorer's adapter for the JDownloader engine. JDownloader detects, checks and downloads;
 * this class only translates between its lists and Muxplorer's queue.
 *
 * A Muxplorer download is one JDownloader package, identified by its private folder
 * (<staging>/<download id>/<package>), which survives restarts of either program.
 */
@Injectable()
export class JDownloaderEngine {
  private cachedHosts?: { expires: number; hosts: string[] };
  private readonly captchaDetails = new Map<number, DownloadCaptcha>();
  private accountQueue: Promise<unknown> = Promise.resolve();
  private crawls = 0;
  private lastPurge = 0;

  constructor(
    readonly runtime: JdRuntime,
    private readonly accounts: DownloadAccounts,
    private readonly store: Store,
  ) {
    runtime.onReady(async () => {
      await this.syncAccounts().catch(() => diagnostic('jdownloader.accounts_retry'));
      await this.purge().catch(() => diagnostic('jdownloader.purge_retry'));
    });
    runtime.idle = async () =>
      !this.crawls && !(await this.queryDownloads()).some((link) => link.running);
  }

  available() {
    return this.runtime.available();
  }

  ready() {
    return this.runtime.ready();
  }

  version() {
    return this.runtime.version();
  }

  private get staging() {
    return path.resolve(config.GOPEED_STAGING_DIR);
  }

  // --- Link capture ---

  /** Drops captured links that nobody added, so JDownloader's list does not grow forever. */
  private async purge() {
    this.lastPurge = Date.now();
    const links = await this.runtime.request<JdCrawledLink[]>('linkgrabberv2/queryLinks', [
      { addedDate: true },
    ]);
    const old = links
      .filter((link) => Date.now() - (link.addedDate ?? 0) > CAPTURE_TTL)
      .map((link) => link.uuid);
    if (old.length) await this.runtime.request('linkgrabberv2/removeLinks', [old, []]);
  }

  private queryCaptured(selector: { jobUUIDs?: number[]; linkUUIDs?: number[] }) {
    return this.runtime.call<JdCrawledLink[]>('linkgrabberv2/queryLinks', [
      {
        ...selector,
        advancedStatus: true,
        availability: true,
        bytesTotal: true,
        host: true,
        url: true,
      },
    ]);
  }

  /**
   * Runs one JDownloader capture and waits until JDownloader itself reports that both its
   * crawler and its online check have finished.
   */
  private async runJob(query: Record<string, unknown>): Promise<JdCrawledLink[]> {
    this.crawls++;
    try {
      const job = await this.runtime.call<{ id?: number }>('linkgrabberv2/addLinks', [
        {
          autostart: false,
          autoExtract: false,
          assignJobID: true,
          overwritePackagizerRules: true,
          ...query,
        },
      ]);
      if (!job?.id) throw new ProviderError('response');
      const started = Date.now();
      let limit = CRAWL_LIMIT;
      let seen = false;
      for (;;) {
        const [state] = await this.runtime.call<{ crawling?: boolean; checking?: boolean }[]>(
          'linkgrabberv2/queryLinkCrawlerJobs',
          [{ jobIds: [job.id], collectorInfo: true }],
        );
        // The job is registered shortly after the call and is forgotten once it ends.
        if (state) seen = true;
        const elapsed = Date.now() - started;
        if (state ? !state.crawling && !state.checking : seen || elapsed > JOB_START_LIMIT) break;
        // A very fast job may end between two polls: its links are already in the list.
        if (!state && elapsed > 1500 && (await this.queryCaptured({ jobUUIDs: [job.id] })).length)
          break;
        if (elapsed > limit) {
          if (limit !== CRAWL_CAPTCHA_LIMIT && (await this.globalCaptchas()).length) {
            limit = CRAWL_CAPTCHA_LIMIT;
            continue;
          }
          await this.runtime.call('linkgrabberv2/abort', [job.id]).catch(() => undefined);
          diagnostic('jdownloader.crawl_timeout', { elapsed });
          break;
        }
        await sleep(200);
      }
      // Checked links reach the list asynchronously: read it until it is stable.
      let links = await this.queryCaptured({ jobUUIDs: [job.id] });
      for (let previous = -1; previous !== links.length;) {
        previous = links.length;
        await sleep(250);
        links = await this.queryCaptured({ jobUUIDs: [job.id] });
      }
      diagnostic('jdownloader.crawled', {
        links: links.length,
        online: links.filter((link) => link.availability === 'ONLINE').length,
        elapsedMs: Date.now() - started,
      });
      return links;
    } finally {
      this.crawls--;
    }
  }

  private toItem(link: JdCrawledLink, source?: string): DownloadCrawledItem {
    // Protected containers (DLC) hide their addresses: the reference is enough to add them.
    const url = link.url ?? `https://${link.host ?? 'enlace.invalid'}/#${link.uuid}`;
    return {
      url,
      source,
      ref: String(link.uuid),
      host: hostLabel(link.host, url),
      check: checkOf(link),
    };
  }

  /** Which pasted address each captured link comes from (redirects, folders, shorteners). */
  private async sources(links: JdCrawledLink[], urls: string[]) {
    const found = new Map<number, string>();
    for (const link of links) {
      const same = link.url && urls.find((url) => sameUrl(url, link.url!));
      if (same) found.set(link.uuid, same);
      else if (urls.length === 1) found.set(link.uuid, urls[0]);
    }
    for (const type of ['ORIGIN', 'CONTAINER']) {
      const rest = links.filter((link) => !found.has(link.uuid)).map((link) => link.uuid);
      if (!rest.length) break;
      const map = await this.runtime
        .call<Record<string, number[]>>('linkgrabberv2/getDownloadUrls', [rest, [], [type]])
        .catch((): Record<string, number[]> => ({}));
      for (const [address, uuids] of Object.entries(map)) {
        const source = urls.find((url) => sameUrl(url, address));
        if (source) for (const uuid of uuids) if (!found.has(uuid)) found.set(uuid, source);
      }
    }
    return found;
  }

  /** Captures the pasted addresses. Every address gets at least one result. */
  async crawl(urls: string[], password?: string): Promise<DownloadCrawledItem[]> {
    if (!urls.length) return [];
    if (Date.now() - this.lastPurge > CAPTURE_TTL / 4) await this.purge().catch(() => undefined);
    const passwords = password ? { downloadPassword: password, extractPassword: password } : {};
    const results = new Map<string, DownloadCrawledItem[]>(urls.map((url) => [url, []]));
    const links = await this.runJob({ links: urls.join('\n'), ...passwords });
    const sources = await this.sources(links, urls);
    let loose: DownloadCrawledItem[] = [];
    for (const link of links) {
      const source = sources.get(link.uuid);
      if (source) results.get(source)!.push(this.toItem(link, source));
      else loose.push(this.toItem(link));
    }
    // Addresses without a host plugin: same deep analysis as JDownloader's "Add links" dialog.
    const pending = urls.filter((url) => !results.get(url)!.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < pending.length) {
        const url = pending[cursor++];
        const items = (await this.runJob({ links: url, deepDecrypt: true, ...passwords })).map(
          (link) => this.toItem(link, url),
        );
        const again = new Set(items.map((item) => item.url));
        loose = loose.filter((item) => !again.has(item.url));
        results.set(
          url,
          items.length
            ? items
            : [
                {
                  url,
                  source: url,
                  host: hostLabel(undefined, url),
                  check: {
                    status: 'unknown',
                    message: 'JDownloader no encuentra ningún archivo descargable en este enlace.',
                  },
                },
              ],
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
    return [...urls.flatMap((url) => results.get(url)!), ...loose];
  }

  async crawlContainer(dataBase64: string, filename: string): Promise<DownloadCrawledItem[]> {
    const type = path.extname(filename).slice(1).toLowerCase();
    const links = await this.runJob({
      links: '',
      dataURLs: [`data:application/${type};base64,${dataBase64.replace(/\s+/g, '')}`],
    });
    return links.map((link) => this.toItem(link));
  }

  // --- Accounts ---

  async supportedHosts(): Promise<string[]> {
    if (!this.ready()) return [];
    if (this.cachedHosts && this.cachedHosts.expires > Date.now()) return this.cachedHosts.hosts;
    const list = await this.runtime
      .call<string[]>('accountsV2/listPremiumHoster')
      .catch((): string[] => []);
    const hosts = [...new Set(list.map((item) => item.toLowerCase()))].sort((a, b) =>
      a.localeCompare(b),
    );
    if (hosts.length) this.cachedHosts = { expires: Date.now() + 10 * 60_000, hosts };
    return hosts;
  }

  private serialAccount<T>(work: () => Promise<T>): Promise<T> {
    const next = this.accountQueue.then(work);
    this.accountQueue = next.catch(() => undefined);
    return next;
  }

  private accountLinks(): Record<string, AccountLink> {
    return JSON.parse(this.store.get('jdAccounts') ?? '{}') as Record<string, AccountLink>;
  }

  private listAccounts() {
    return this.runtime.request<JdAccount[]>('accountsV2/listAccounts', [
      { userName: true, valid: true, enabled: true, error: true, validUntil: true },
    ]);
  }

  private digestOf(account: FullAccount) {
    return createHash('sha256')
      .update(JSON.stringify([account.id, account.provider, account.email ?? '', account.secret]))
      .digest('hex');
  }

  private async addAccount(account: FullAccount) {
    const before = new Set((await this.listAccounts()).map((item) => item.uuid));
    await this.runtime.request('accountsV2/addAccount', [
      jdHostForProvider(account.provider),
      account.email?.trim() ?? '',
      account.secret,
    ]);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const created = (await this.listAccounts()).find((item) => !before.has(item.uuid));
      if (created) {
        const link: AccountLink = { uuid: created.uuid, digest: this.digestOf(account) };
        this.store.set(
          'jdAccounts',
          JSON.stringify({ ...this.accountLinks(), [account.id]: link }),
        );
        return created.uuid;
      }
      await sleep(200);
    }
    return undefined;
  }

  /**
   * JDownloader keeps its accounts and sessions between restarts. Only differences are
   * applied: logging in again on every start gets accounts blocked by some hosts.
   */
  private syncAccounts() {
    return this.serialAccount(async () => {
      const links = this.accountLinks();
      const present = new Set((await this.listAccounts()).map((item) => item.uuid));
      const kept = new Set<number>();
      const missing: FullAccount[] = [];
      for (const { id } of this.accounts.list()) {
        const account = this.accounts.get(id);
        const link = links[id];
        if (link && present.has(link.uuid) && link.digest === this.digestOf(account))
          kept.add(link.uuid);
        else {
          delete links[id];
          missing.push(account);
        }
      }
      this.store.set('jdAccounts', JSON.stringify(links));
      const stale = [...present].filter((uuid) => !kept.has(uuid));
      if (stale.length) await this.runtime.request('accountsV2/removeAccounts', [stale]);
      for (const account of missing) await this.addAccount(account);
    });
  }

  private accountState(account: JdAccount): AccountResult {
    const text = `${account.errorType ?? ''} ${account.errorString ?? ''}`;
    const message = account.errorString?.replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!account.errorType) return { status: 'connected' };
    if (/2fa|two[- ]?factor|verification code|\botp\b/i.test(text))
      return { status: 'two-factor', message };
    if (/captcha/i.test(text)) return { status: 'captcha', message };
    if (/not allowed|denied|forbidden|banned|blocked|vpn/i.test(text))
      return { status: 'restricted', message };
    if (/too many|flood|rate limit/i.test(text)) return { status: 'rate-limited', message };
    if (account.errorType === 'TEMP_DISABLED' || account.errorType === 'PLUGIN_ERROR')
      return { status: 'unavailable', message };
    return { status: 'invalid', message };
  }

  /** Logs in through JDownloader and waits for the host's real answer. */
  async verifyAccount(account: FullAccount): Promise<AccountResult> {
    if (!this.ready())
      return { status: 'unavailable', message: 'JDownloader todavía se está iniciando.' };
    return this.serialAccount(async () => {
      // A clean login: refreshing an account forgets its error before the new check ends, and
      // for a moment wrong credentials look valid.
      const link = this.accountLinks()[account.id] as AccountLink | undefined;
      if (link) await this.runtime.call('accountsV2/removeAccounts', [[link.uuid]]);
      const uuid = await this.addAccount(account);
      if (uuid === undefined)
        return { status: 'unavailable', message: 'JDownloader no admite cuentas de este sitio.' };
      const deadline = Date.now() + ACCOUNT_CHECK_LIMIT;
      for (;;) {
        await sleep(700);
        const item = (await this.listAccounts()).find((entry) => entry.uuid === uuid);
        // An account counts as "valid" until its first check ends and adds an expiry date.
        if (item && (item.errorType || item.validUntil !== undefined))
          return this.accountState(item);
        if (Date.now() > deadline)
          return (await this.globalCaptchas()).length
            ? { status: 'captcha', message: 'Resuelve el CAPTCHA del inicio de sesión.' }
            : { status: 'unavailable', message: 'El proveedor no respondió a tiempo.' };
      }
    });
  }

  async removeAccount(id: string): Promise<void> {
    await this.serialAccount(async () => {
      const { [id]: link, ...rest } = this.accountLinks();
      this.store.set('jdAccounts', JSON.stringify(rest));
      // If the engine is not running, the next start removes the account.
      if (link && this.ready())
        await this.runtime
          .call('accountsV2/removeAccounts', [[link.uuid]])
          .catch(() => diagnostic('jdownloader.accounts_retry'));
    });
  }

  // --- CAPTCHAs ---

  private async buildCaptcha(job: JdCaptchaJob): Promise<DownloadCaptcha | undefined> {
    const expires = new Date(
      Date.now() + (job.remaining && job.remaining > 0 ? job.remaining : CAPTCHA_DEFAULT_TTL),
    ).toISOString();
    // JDownloader extends the time of the others whenever one CAPTCHA is answered.
    const cached = this.captchaDetails.get(job.id);
    if (cached) return { ...cached, expires };
    // Not captchaCategory: for images it is the name of the host.
    const kind = job.challengeType ?? job.type ?? '';
    const id = String(job.id);
    const host = job.hoster?.replace(/^www\./, '');
    const save = (captcha: DownloadCaptcha) => {
      this.captchaDetails.set(job.id, captcha);
      return captcha;
    };

    if (/Click|Image|BasicCaptcha/i.test(kind)) {
      const raw = await this.runtime.call<string>('captcha/get', [job.id]).catch(() => '');
      if (!raw) return undefined;
      const click = /Click/i.test(kind);
      return save({
        id,
        type: click ? 'click' : 'image',
        origin: originFrom(undefined, undefined, host),
        host,
        image: raw.startsWith('data:') ? raw : 'data:' + raw,
        explain: job.explain,
        ...(click ? { singleClick: !/Multi/i.test(kind) } : {}),
        expires,
      });
    }

    const detail = await this.runtime
      .call<Record<string, unknown> | null>('captcha/get', [job.id, 'rawtoken'])
      .catch(() => null);
    if (!detail || typeof detail.siteKey !== 'string') return undefined;
    const siteUrl = typeof detail.siteUrl === 'string' ? detail.siteUrl : undefined;
    const contextUrl = typeof detail.contextUrl === 'string' ? detail.contextUrl : undefined;
    const origin = originFrom(siteUrl, contextUrl, host);
    const v3 = typeof detail.v3Action === 'string' && detail.v3Action !== '';
    return save({
      id,
      type: /hcaptcha/i.test(kind) ? 'hcaptcha' : 'recaptcha',
      origin,
      pageUrl: siteUrl && URL.parse(siteUrl)?.origin === origin ? siteUrl : undefined,
      host,
      sitekey: detail.siteKey,
      enterprise: detail.enterprise === true,
      // JDownloader reports v3 as INVISIBLE with an action, {"action":"name"} written as JSON.
      invisible: detail.type === 'INVISIBLE' && !v3,
      v3,
      stoken: typeof detail.stoken === 'string' ? detail.stoken : undefined,
      action: v3 ? actionOf(detail.v3Action as string) : undefined,
      explain: job.explain,
      expires,
    });
  }

  private async activeCaptchas() {
    const jobs = await this.runtime.call<JdCaptchaJob[]>('captcha/list');
    const active = new Set(jobs.map((job) => job.id));
    for (const id of this.captchaDetails.keys())
      if (!active.has(id)) this.captchaDetails.delete(id);
    const byLink = new Map<number, DownloadCaptcha>();
    const global: DownloadCaptcha[] = [];
    for (const job of jobs) {
      const captcha = await this.buildCaptcha(job);
      if (!captcha) continue;
      if (!job.link || job.link <= 0) global.push(captcha);
      else if (!byLink.has(job.link)) byLink.set(job.link, captcha);
    }
    return { byLink, global };
  }

  async globalCaptchas(): Promise<DownloadCaptcha[]> {
    return this.ready() ? (await this.activeCaptchas()).global : [];
  }

  async solveCaptcha(captchaId: string, answer: string): Promise<boolean> {
    if (!/^\d+$/.test(captchaId)) return false;
    const id = Number(captchaId);
    const solved = await this.runtime
      .call<boolean>('captcha/solve', [id, answer, 'rawtoken'])
      .catch((error: unknown) => {
        if (error instanceof ProviderError && ['missing', 'rejected'].includes(error.kind))
          return false;
        throw error;
      });
    if (!solved) return false;
    // It also answers true when it discards a malformed answer, and then keeps asking.
    for (let attempt = 0; attempt < 6; attempt++) {
      const jobs = await this.runtime.call<JdCaptchaJob[]>('captcha/list');
      if (!jobs.some((job) => job.id === id)) {
        this.captchaDetails.delete(id);
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new BadRequestException('La respuesta del CAPTCHA no es válida. Vuelve a resolverlo.');
  }

  async skipCaptcha(captchaId: string): Promise<boolean> {
    if (!/^\d+$/.test(captchaId)) return false;
    const id = Number(captchaId);
    this.captchaDetails.delete(id);
    return this.runtime.call<boolean>('captcha/skip', [id, 'SINGLE']).catch(() => false);
  }

  // --- Downloads ---

  ownsTaskId(engineId: string): boolean {
    return engineId.startsWith(ENGINE_PREFIX);
  }

  /**
   * Starts exactly the links that the user saw in the capture (`ref`). Without a valid
   * reference the address is captured again, and all of its files travel together.
   */
  async add(url: string, requestId: string, ref?: string): Promise<string> {
    const engineId = ENGINE_PREFIX + requestId;
    if ((await this.packagesOf(requestId)).length) return engineId;
    let links = ref ? await this.queryCaptured({ linkUUIDs: [Number(ref)] }) : [];
    if (!links.length) {
      const refs = (await this.crawl([url])).flatMap((item) =>
        item.ref ? [Number(item.ref)] : [],
      );
      links = refs.length ? await this.queryCaptured({ linkUUIDs: refs }) : [];
    }
    if (!links.length)
      throw new HostDownloadError(
        'JDownloader no encuentra ningún archivo descargable en este enlace.',
      );
    const usable = links.filter((link) => link.availability !== 'OFFLINE');
    if (!usable.length)
      throw new HostDownloadError(
        'El proveedor indica que el archivo ya no está disponible.',
        'offline',
      );
    const uuids = usable.map((link) => link.uuid);
    const [source] = await this.runtime.call<JdPackage[]>('linkgrabberv2/queryPackages', [
      { packageUUIDs: [usable[0].packageUUID] },
    ]);
    const name = displayName(source?.name) ?? 'Paquete';
    const folder = path.join(this.staging, requestId, name);
    await mkdir(folder, { recursive: true, mode: 0o750 });
    await this.runtime.call('linkgrabberv2/movetoNewPackage', [uuids, [], name, folder]);
    await this.runtime.call('linkgrabberv2/setEnabled', [true, uuids, []]);
    await this.runtime.call('linkgrabberv2/moveToDownloadlist', [uuids, []]);
    const deadline = Date.now() + 15_000;
    while (!(await this.packagesOf(requestId)).length) {
      if (Date.now() > deadline) throw new ProviderError('response');
      await sleep(150);
    }
    await this.runtime.call('downloadcontroller/start');
    return engineId;
  }

  private requestOf(pkg: JdPackage): string | undefined {
    if (!pkg.saveTo) return undefined;
    const [id, name, ...rest] = path.relative(this.staging, pkg.saveTo).split(path.sep);
    return name && !rest.length && /^[0-9a-f-]{36}$/.test(id) ? id : undefined;
  }

  private queryPackages() {
    return this.runtime.call<JdPackage[]>('downloadsV2/queryPackages', [{ saveTo: true }]);
  }

  private async packagesOf(requestId: string) {
    return (await this.queryPackages()).filter((pkg) => this.requestOf(pkg) === requestId);
  }

  private queryDownloads(packageUUIDs?: number[]): Promise<JdDownloadLink[]> {
    return this.runtime.call<JdDownloadLink[]>('downloadsV2/queryLinks', [
      {
        ...(packageUUIDs ? { packageUUIDs } : {}),
        advancedStatus: true,
        bytesLoaded: true,
        bytesTotal: true,
        enabled: true,
        eta: true,
        finished: true,
        host: true,
        running: true,
        skipped: true,
        speed: true,
        status: true,
        url: true,
      },
    ]);
  }

  /** Files that JDownloader really wrote for a finished package. */
  private async finishedResource(folder: string): Promise<DownloadResource | undefined> {
    const name = path.basename(folder);
    const files: DownloadResource['files'] = [];
    const walk = async (relative: string) => {
      const entries = await readdir(path.join(folder, relative), { withFileTypes: true }).catch(
        () => [],
      );
      for (const entry of entries) {
        const next = relative ? relative + '/' + entry.name : entry.name;
        if (entry.isDirectory()) await walk(next);
        else if (entry.isFile() && !entry.name.endsWith('.part'))
          files.push({
            name: entry.name,
            path: relative,
            size: (await stat(path.join(folder, next))).size,
          });
      }
    };
    await walk('');
    if (!files.length) return undefined;
    const size = files.reduce((sum, file) => sum + file.size, 0);
    // A single file is published by itself; several keep their package folder.
    if (files.length === 1)
      return {
        name: '',
        size,
        files: [{ ...files[0], path: [name, files[0].path].filter(Boolean).join('/') }],
      };
    return { name, size, files };
  }

  private async toTask(
    requestId: string,
    folder: string,
    links: JdDownloadLink[],
    captchas: Map<number, DownloadCaptcha>,
  ): Promise<EngineTask> {
    const states = links.map((link) => stateOf(link));
    const sum = (value: (link: JdDownloadLink) => number | undefined) =>
      links.reduce((total, link) => total + Math.max(0, value(link) ?? 0), 0);
    const name = displayName(links.length === 1 ? links[0].name : path.basename(folder));
    const total = sum((link) => link.bytesTotal);
    const task: EngineTask = {
      id: ENGINE_PREFIX + requestId,
      requestId,
      status: 'pending',
      resource: name
        ? { name: '', size: total, files: [{ name, path: '', size: total }] }
        : undefined,
      downloaded: Math.min(
        total || Infinity,
        sum((link) => link.bytesLoaded),
      ),
      speed: sum((link) => (link.running ? link.speed : 0)),
    };
    const has = (kind: LinkState['kind']) => states.some((state) => state.kind === kind);
    const placeOf = (link: JdDownloadLink) => {
      const url = URL.parse(link.url ?? '') ? link.url! : 'https://' + (link.host ?? 'localhost');
      return { url, host: hostLabel(link.host, url) };
    };

    const asking = links.find((link) => captchas.has(link.uuid));
    const waiting = states.findIndex((state) => state.kind === 'waiting');
    if (asking) {
      task.status = 'running';
      task.manual = {
        ...placeOf(asking),
        state: 'captcha',
        message: asking.status || 'Esperando que resuelvas el CAPTCHA.',
        captcha: captchas.get(asking.uuid),
      };
    } else if (has('running')) task.status = 'running';
    else if (waiting >= 0) {
      const state = states[waiting] as Extract<LinkState, { kind: 'waiting' }>;
      task.manual = {
        ...placeOf(links[waiting]),
        state: 'working',
        message: state.message,
        until: state.until,
      };
    } else if (has('pending')) task.status = 'pending';
    else if (has('paused')) task.status = 'paused';
    else if (has('failed')) {
      const failed = states.flatMap((state) => (state.kind === 'failed' ? [state.message] : []));
      task.status = 'failed';
      task.error =
        links.length > 1 ? `${failed.length} de ${links.length} archivos: ${failed[0]}` : failed[0];
    } else {
      const resource = await this.finishedResource(folder);
      if (resource)
        return { ...task, status: 'done', resource, downloaded: resource.size, speed: 0 };
      task.status = 'failed';
      task.error = 'JDownloader terminó, pero el archivo no está en la carpeta privada.';
    }
    return task;
  }

  private async tasksOf(packages: JdPackage[], links: JdDownloadLink[]) {
    const byPackage = new Map<number, JdDownloadLink[]>();
    for (const link of links) {
      const key = link.packageUUID ?? -1;
      byPackage.set(key, [...(byPackage.get(key) ?? []), link]);
    }
    const { byLink } = await this.activeCaptchas();
    const tasks = new Map<string, EngineTask>();
    for (const pkg of packages) {
      const requestId = this.requestOf(pkg);
      const own = byPackage.get(pkg.uuid);
      if (!requestId || !own || tasks.has(requestId)) continue;
      tasks.set(requestId, await this.toTask(requestId, pkg.saveTo!, own, byLink));
    }
    return [...tasks.values()];
  }

  /**
   * JDownloader stops its scheduler when it finds nothing to do, and a start request that
   * coincides with that stop is lost. Pending links must never depend on it.
   */
  private async keepRunning(links: JdDownloadLink[]) {
    if (!links.some((link) => ['pending', 'waiting'].includes(stateOf(link).kind))) return;
    const state = await this.runtime.call<string>('downloadcontroller/getCurrentState');
    if (state !== 'RUNNING') await this.runtime.call('downloadcontroller/start');
  }

  async list(): Promise<EngineTask[]> {
    const packages = await this.queryPackages();
    if (!packages.length) return [];
    const links = await this.queryDownloads();
    await this.keepRunning(links);
    return this.tasksOf(packages, links);
  }

  async get(engineId: string): Promise<EngineTask | null> {
    const packages = await this.packagesOf(engineId.slice(ENGINE_PREFIX.length));
    if (!packages.length) return null;
    const links = await this.queryDownloads(packages.map((pkg) => pkg.uuid));
    return (await this.tasksOf(packages, links))[0] ?? null;
  }

  private async unfinished(engineId: string) {
    const packages = await this.packagesOf(engineId.slice(ENGINE_PREFIX.length));
    const links = packages.length ? await this.queryDownloads(packages.map((pkg) => pkg.uuid)) : [];
    const pending = links.filter((link) => stateOf(link).kind !== 'done');
    if (!pending.length) throw new ProviderError('missing');
    return pending;
  }

  async pause(engineId: string): Promise<void> {
    const uuids = (await this.unfinished(engineId)).map((link) => link.uuid);
    await this.runtime.call('downloadsV2/setEnabled', [false, uuids, []]);
  }

  async resume(engineId: string): Promise<void> {
    const links = await this.unfinished(engineId);
    const uuids = links.map((link) => link.uuid);
    // A link with a final error only starts again after a reset.
    const failed = links
      .filter((link) => link.advancedStatus?.FinalLinkState)
      .map((link) => link.uuid);
    if (failed.length) await this.runtime.call('downloadsV2/resetLinks', [failed, []]);
    await this.runtime.call('downloadsV2/setEnabled', [true, uuids, []]);
    await this.runtime.call('downloadsV2/resumeLinks', [uuids, []]);
    await this.runtime.call('downloadcontroller/start');
  }

  async remove(engineId: string): Promise<void> {
    const requestId = engineId.slice(ENGINE_PREFIX.length);
    const packages = (await this.packagesOf(requestId)).map((pkg) => pkg.uuid);
    if (!packages.length) return;
    // A running transfer keeps its file open: stop it before removing the package.
    await this.runtime.call('downloadsV2/setEnabled', [false, [], packages]);
    await this.runtime.call('downloadsV2/removeLinks', [[], packages]);
    const deadline = Date.now() + 10_000;
    while ((await this.packagesOf(requestId)).length) {
      if (Date.now() > deadline) throw new ProviderError('response');
      await sleep(150);
    }
  }
}
