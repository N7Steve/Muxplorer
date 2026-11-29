import { BadRequestException, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { type ChildProcess, spawn } from 'node:child_process';
import { createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import vm from 'node:vm';
import type {
  DownloadAccount,
  DownloadAccountProvider,
  DownloadAccountStatus,
  DownloadCaptcha,
  DownloadCrawledItem,
  DownloadLinkCheck,
  DownloadManual,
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
import { safeName } from './paths';

const COMMENT_PREFIX = 'muxplorer:';
const ENGINE_PREFIX = 'jd-';
const CAPTCHA_DEFAULT_TTL = 5 * 60_000;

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

export function jdHostForProvider(provider: DownloadAccountProvider): string {
  const mapped = PROVIDER_TO_JD_HOST[provider];
  if (mapped) return mapped;
  return provider
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '');
}

interface JdCaptchaJob {
  id: number;
  hoster?: string;
  link?: number;
  type?: string;
  challengeType?: string;
  captchaCategory?: string;
  explain?: string;
  timeout?: number;
  created?: number;
  remaining?: number;
}

interface JdCrawledLink {
  uuid: number;
  name?: string;
  bytesTotal?: number;
  host?: string;
  url?: string;
  availability?: 'ONLINE' | 'OFFLINE' | 'TEMP_UNKNOWN' | 'UNKNOWN';
  comment?: string;
  jobUUID?: number;
}

interface JdDownloadLink {
  uuid: number;
  name?: string;
  bytesTotal?: number;
  bytesLoaded?: number;
  speed?: number;
  eta?: number;
  finished?: boolean;
  running?: boolean;
  skipped?: boolean;
  enabled?: boolean;
  host?: string;
  url?: string;
  status?: string;
  comment?: string;
  advancedStatus?: Record<string, Record<string, unknown>>;
}

interface JdAccount {
  uuid: number;
  hostname?: string;
  username?: string;
  valid?: boolean;
  enabled?: boolean;
  errorType?: string;
  errorString?: string;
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
    const literal = /['"]([0-9a-fA-F]{32})['"]/.exec(payload.jk)?.[1];
    if (literal) hexKey = literal;
    else {
      const sandbox: Record<string, unknown> = {};
      vm.runInNewContext(payload.jk + '\n;__res = typeof f === "function" ? f() : "";', sandbox, {
        timeout: 200,
      });
      if (typeof sandbox.__res === 'string') hexKey = sandbox.__res.trim();
    }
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

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function originFrom(siteUrl?: string, contextUrl?: string, hoster?: string): string {
  for (const candidate of [siteUrl, contextUrl, hoster ? 'https://' + hoster : undefined]) {
    if (!candidate) continue;
    const parsed = URL.parse(candidate);
    if (parsed && ['http:', 'https:'].includes(parsed.protocol)) return parsed.origin;
  }
  return 'https://localhost';
}

function isGenericHttpHost(jdHost?: string): boolean {
  const normalized = (jdHost ?? '').toLowerCase();
  return !normalized || normalized === 'directhttp' || normalized === 'http links';
}

@Injectable()
export class JDownloaderEngine implements OnModuleInit, OnModuleDestroy {
  private child?: ChildProcess;
  private port = 0;
  private readonly apiToken = randomBytes(32).toString('hex');
  private readyPromise?: Promise<boolean>;
  private isReady = false;
  private stopped = false;
  private revision?: string;
  private cachedHosts?: { expires: number; hosts: string[] };
  private readonly captchaDetails = new Map<number, DownloadCaptcha>();
  private accountSyncQueue: Promise<unknown> = Promise.resolve();
  /** Maps Muxplorer account UUID -> JDownloader account UUID. */
  private readonly accountMap = new Map<string, number>();

  constructor(private readonly accounts: DownloadAccounts) {}

  private get installDir() {
    return path.resolve(config.JDOWNLOADER_HOME);
  }

  private get workDir() {
    return path.join(config.CONFIG_DIR, 'jdownloader');
  }

  enabled(): boolean {
    return (
      !this.stopped &&
      Boolean(config.GOPEED_URL) &&
      existsSync(path.join(this.installDir, 'JDownloader.jar'))
    );
  }

  ready(): boolean {
    return this.isReady && !this.stopped;
  }

  version(): string | undefined {
    return this.revision;
  }

  onModuleInit() {
    if (this.enabled()) void this.ensureStarted();
  }

  async onModuleDestroy() {
    this.stopped = true;
    this.isReady = false;
    const proc = this.child;
    this.child = undefined;
    if (!proc || proc.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      }, 4000);
      killTimer.unref();
      proc.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  async ensureStarted(): Promise<boolean> {
    if (!this.enabled()) return false;
    if (this.isReady && this.child && this.child.exitCode === null) return true;
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = this.boot().finally(() => {
      this.readyPromise = undefined;
    });
    return this.readyPromise;
  }

  private async prepareWorkspace(port: number) {
    const cfgDir = path.join(this.workDir, 'cfg');
    const tmpDir = path.join(this.workDir, 'tmp');
    const logsDir = path.join(this.workDir, 'logs');
    await Promise.all([
      mkdir(cfgDir, { recursive: true }),
      mkdir(tmpDir, { recursive: true }),
      mkdir(logsDir, { recursive: true }),
    ]);

    const linkedEntries = [
      'Core.jar',
      'JDownloader.jar',
      'build.json',
      'extensions',
      'jd',
      'libs',
      'licenses',
      'themes',
      'translations',
    ];
    for (const entry of linkedEntries) {
      const target = path.join(this.installDir, entry);
      if (!existsSync(target)) continue;
      const linkPath = path.join(this.workDir, entry);
      try {
        const current = await lstat(linkPath);
        if (current.isSymbolicLink() && (await readlink(linkPath)) === target) continue;
        await rm(linkPath, { recursive: true, force: true });
      } catch {
        // Entry does not exist yet.
      }
      await symlink(target, linkPath);
    }
    await unlink(path.join(this.workDir, 'JDownloader.pid')).catch(() => undefined);

    const writeConfig = (name: string, value: Record<string, unknown>) =>
      writeFile(path.join(cfgDir, name), JSON.stringify(value, null, 2));

    await Promise.all([
      writeConfig('org.jdownloader.api.RemoteAPIConfig.json', {
        deprecatedapienabled: true,
        deprecatedapilocalhostonly: true,
        deprecatedapiport: port,
        headlessmyjdownloadermandatory: false,
        externinterfaceenabled: false,
      }),
      writeConfig('org.jdownloader.extensions.extraction.ExtractionConfig.json', {
        enabled: false,
      }),
      writeConfig('org.jdownloader.settings.SilentModeSettings.json', {
        manualenabled: false,
        autoenabled: false,
        oncaptchaduringsilentmodeaction: 'WAIT_IN_BACKGROUND_UNTIL_WINDOW_GETS_FOCUS_OR_TIMEOUT',
      }),
      writeConfig('org.jdownloader.api.captcha.CaptchaMyJDownloaderRemoteSolverSettingsV3.json', {
        enabled: true,
        migratetimestamp: 1,
      }),
      writeConfig('org.jdownloader.captcha.v2.solver.browser.BrowserCaptchaSolverConfigV3.json', {
        enabled: false,
        migratetimestamp: 1,
      }),
      writeConfig('org.jdownloader.captcha.v2.solver.gui.DialogCaptchaSolverConfigV3.json', {
        enabled: false,
        migratetimestamp: 1,
      }),
      writeConfig('org.jdownloader.settings.GeneralSettings.json', {
        maxsimultanedownloads: 10,
        maxsimultanedownloadsperhost: 3,
        maxdownloadsperhostenabled: false,
        maxchunksperfile: 2,
        autostartdownloadoption: 'ALWAYS',
        showcountdownonautostartdownloads: false,
        autostartcountdownseconds: 0,
        iffileexistsaction: 'OVERWRITE_FILE',
        cleanupafterdownloadaction: 'NEVER',
        useavailableaccounts: true,
      }),
      writeConfig('org.jdownloader.controlling.packagizer.PackagizerSettings.json', {
        packagizerenabled: false,
      }),
    ]);
  }

  private async boot(): Promise<boolean> {
    try {
      this.port = await freePort();
      await this.prepareWorkspace(this.port);
      const args = [
        '--add-exports=java.desktop/sun.swing=ALL-UNNAMED',
        '--add-exports=java.desktop/sun.swing.table=ALL-UNNAMED',
        '--add-exports=java.desktop/sun.swing.plaf.synth=ALL-UNNAMED',
        '--add-exports=java.desktop/sun.awt.shell=ALL-UNNAMED',
        '--add-exports=java.desktop/com.sun.awt=ALL-UNNAMED',
        '--add-exports=java.base/sun.security.action=ALL-UNNAMED',
        '--add-opens=java.desktop/javax.swing.plaf.synth=ALL-UNNAMED',
        '--add-opens=java.desktop/javax.swing.plaf.basic=ALL-UNNAMED',
        '--add-opens=java.desktop/javax.swing=ALL-UNNAMED',
        '--add-opens=java.desktop/javax.swing.tree=ALL-UNNAMED',
        '--add-opens=java.desktop/java.awt.event=ALL-UNNAMED',
        '-Djava.awt.headless=true',
        '-DROOT=' + this.workDir,
        '-Dmuxplorer.jd.token=' + this.apiToken,
        '-Xmx384m',
        '-jar',
        path.join(this.workDir, 'JDownloader.jar'),
        '-norestart',
        '-n',
      ];
      const child = spawn(config.JAVA_BIN, args, {
        cwd: this.workDir,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      this.child = child;
      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.isReady = false;
          this.child = undefined;
          if (!this.stopped) diagnostic('jdownloader.exit', { code, signal });
        }
      });

      const deadline = Date.now() + 35_000;
      while (Date.now() < deadline && !this.stopped && child.exitCode === null) {
        try {
          const rev = await this.call<number>('jd/version', undefined, 1500);
          this.revision = String(rev);
          this.isReady = true;
          diagnostic('jdownloader.ready', { revision: this.revision });
          await this.syncAllAccounts().catch(() => undefined);
          await this.call('downloadcontroller/start').catch(() => undefined);
          return true;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
      }
      return false;
    } catch {
      this.isReady = false;
      return false;
    }
  }

  private async call<T>(endpoint: string, params?: unknown[], timeout = 8000): Promise<T> {
    if (!this.port) throw new ProviderError('connection');
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${this.port}/${endpoint}`, {
        method: params === undefined ? 'GET' : 'POST',
        headers: {
          'X-Muxplorer-Token': this.apiToken,
          ...(params !== undefined ? { 'Content-Type': 'application/json; charset=UTF-8' } : {}),
        },
        body: params !== undefined ? JSON.stringify(params) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new ProviderError('connection');
    }
    if (response.status === 401 || response.status === 403) throw new ProviderError('auth');
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderError('response');
    }
    const body = (await response.json().catch(() => null)) as { data?: T } | null;
    if (!body || !('data' in body)) throw new ProviderError('response');
    return body.data as T;
  }

  // --- Accounts synchronization with JDownloader ---

  async supportedHosts(): Promise<string[]> {
    if (!(await this.ensureStarted())) return [];
    if (this.cachedHosts && this.cachedHosts.expires > Date.now()) return this.cachedHosts.hosts;
    const list = await this.call<string[]>('accountsV2/listPremiumHoster').catch(() => []);
    const sorted = [...new Set(list.filter((item) => typeof item === 'string' && item.length > 1))]
      .map((item) => item.toLowerCase())
      .sort((a, b) => a.localeCompare(b));
    this.cachedHosts = { expires: Date.now() + 10 * 60_000, hosts: sorted };
    return sorted;
  }

  private serialAccount<T>(work: () => Promise<T>): Promise<T> {
    const next = this.accountSyncQueue.then(work);
    this.accountSyncQueue = next.catch(() => undefined);
    return next;
  }

  async syncAllAccounts(): Promise<void> {
    if (!this.ready()) return;
    await this.serialAccount(async () => {
      const existing = await this.call<JdAccount[]>('accountsV2/listAccounts', [
        { userName: true, valid: true, enabled: true, error: true },
      ]);
      if (existing.length) {
        await this.call('accountsV2/removeAccounts', [existing.map((acc) => acc.uuid)]);
      }
      this.accountMap.clear();
      for (const summary of this.accounts.list()) {
        const full = this.accounts.get(summary.id);
        await this.upsertJdAccount(full, false);
      }
    });
  }

  private async upsertJdAccount(
    account: DownloadAccount & { secret: string },
    forceCheck: boolean,
  ): Promise<JdAccount | undefined> {
    const host = jdHostForProvider(account.provider);
    const username = account.email?.trim() ?? '';
    const existingId = this.accountMap.get(account.id);
    if (existingId !== undefined) {
      await this.call('accountsV2/removeAccounts', [[existingId]]).catch(() => undefined);
      this.accountMap.delete(account.id);
    }
    const before = new Set(
      (await this.call<JdAccount[]>('accountsV2/listAccounts', [{}])).map((item) => item.uuid),
    );
    await this.call('accountsV2/addAccount', [host, username, account.secret], 8000);
    const deadline = Date.now() + (forceCheck ? 7500 : 2500);
    let created: JdAccount | undefined;
    let refreshed = false;
    while (Date.now() < deadline) {
      const list = await this.call<JdAccount[]>('accountsV2/listAccounts', [
        { userName: true, valid: true, enabled: true, error: true },
      ]);
      created = list.find((item) => !before.has(item.uuid));
      if (created) {
        this.accountMap.set(account.id, created.uuid);
        if (!forceCheck || created.valid || created.errorType) break;
        if (!refreshed) {
          refreshed = true;
          void this.call('accountsV2/refreshAccounts', [[created.uuid], true], 7000).catch(
            () => undefined,
          );
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return created;
  }

  async verifyAccount(
    account: DownloadAccount & { secret: string },
  ): Promise<DownloadAccountStatus> {
    if (!(await this.ensureStarted())) return 'unavailable';
    return this.serialAccount(async () => {
      const jdAccount = await this.upsertJdAccount(account, true);
      if (!jdAccount) return 'invalid';
      if (jdAccount.valid) return 'connected';
      const err = `${jdAccount.errorType ?? ''} ${jdAccount.errorString ?? ''}`;
      if (/2fa|two[- ]?factor|verification code|otp/i.test(err)) return 'two-factor';
      if (/captcha/i.test(err)) return 'captcha';
      if (/temp_disabled|rate|flood|too many|wait/i.test(err)) return 'rate-limited';
      if (/invalid|expired/i.test(err)) return 'invalid';
      if (/denied|forbidden|banned|blocked/i.test(err)) return 'restricted';
      return jdAccount.errorType ? 'invalid' : 'connected';
    });
  }

  async removeAccount(id: string): Promise<void> {
    if (!this.ready()) return;
    await this.serialAccount(async () => {
      const jdId = this.accountMap.get(id);
      this.accountMap.delete(id);
      if (jdId !== undefined) {
        await this.call('accountsV2/removeAccounts', [[jdId]]).catch(() => undefined);
      }
    });
  }

  // --- CAPTCHAs ---

  private async buildCaptcha(job: JdCaptchaJob): Promise<DownloadCaptcha | undefined> {
    const cached = this.captchaDetails.get(job.id);
    if (cached) return cached;
    const kind = `${job.challengeType ?? ''} ${job.type ?? ''} ${job.captchaCategory ?? ''}`;
    const expires = new Date(
      Date.now() + (job.remaining && job.remaining > 0 ? job.remaining : CAPTCHA_DEFAULT_TTL),
    ).toISOString();
    const id = String(job.id);
    const host = job.hoster?.replace(/^www\./, '');

    if (/MultiClick|ClickCaptcha/i.test(kind)) {
      const raw = await this.call<string>('captcha/get', [job.id]).catch(() => '');
      if (!raw) return undefined;
      const captcha: DownloadCaptcha = {
        id,
        type: 'click',
        origin: originFrom(undefined, undefined, host),
        host,
        image: raw.startsWith('data:') ? raw : 'data:' + raw,
        explain: job.explain,
        singleClick: /SingleClick/i.test(kind),
        expires,
      };
      this.captchaDetails.set(job.id, captcha);
      return captcha;
    }

    if (/Image|BasicCaptcha/i.test(kind)) {
      const raw = await this.call<string>('captcha/get', [job.id]).catch(() => '');
      if (!raw) return undefined;
      const captcha: DownloadCaptcha = {
        id,
        type: 'image',
        origin: originFrom(undefined, undefined, host),
        host,
        image: raw.startsWith('data:') ? raw : 'data:' + raw,
        explain: job.explain,
        expires,
      };
      this.captchaDetails.set(job.id, captcha);
      return captcha;
    }

    const detail = await this.call<Record<string, unknown>>('captcha/get', [
      job.id,
      'rawtoken',
    ]).catch(() => null);
    if (!detail || typeof detail.siteKey !== 'string') return undefined;
    const siteUrl = typeof detail.siteUrl === 'string' ? detail.siteUrl : undefined;
    const contextUrl = typeof detail.contextUrl === 'string' ? detail.contextUrl : undefined;
    const origin = originFrom(siteUrl, contextUrl, host);
    const rawType = String(detail.type ?? kind);

    let type: DownloadCaptcha['type'] = 'recaptcha';
    if (/turnstile/i.test(kind) || /turnstile/i.test(rawType)) type = 'turnstile';
    else if (/hcaptcha/i.test(kind) || /hcaptcha/i.test(rawType)) type = 'hcaptcha';
    else if (/cutcaptcha/i.test(kind) || /cutcaptcha/i.test(rawType)) type = 'cutcaptcha';

    const captcha: DownloadCaptcha = {
      id,
      type,
      origin,
      pageUrl: siteUrl && URL.parse(siteUrl)?.origin === origin ? siteUrl : undefined,
      host,
      sitekey: detail.siteKey,
      apiKey: typeof detail.apiKey === 'string' ? detail.apiKey : undefined,
      enterprise: detail.enterprise === true,
      invisible: /INVISIBLE|V3/i.test(rawType),
      v3: /V3/i.test(rawType),
      stoken: typeof detail.stoken === 'string' ? detail.stoken : undefined,
      action: typeof detail.v3Action === 'string' ? detail.v3Action : undefined,
      explain: job.explain,
      expires,
    };
    this.captchaDetails.set(job.id, captcha);
    return captcha;
  }

  private async activeCaptchas(): Promise<{
    byLink: Map<number, DownloadCaptcha>;
    global: DownloadCaptcha[];
  }> {
    const jobs = await this.call<JdCaptchaJob[]>('captcha/list').catch(() => []);
    const activeIds = new Set(jobs.map((job) => job.id));
    for (const cachedId of this.captchaDetails.keys()) {
      if (!activeIds.has(cachedId)) this.captchaDetails.delete(cachedId);
    }
    const byLink = new Map<number, DownloadCaptcha>();
    const global: DownloadCaptcha[] = [];
    for (const job of jobs) {
      const captcha = await this.buildCaptcha(job);
      if (!captcha) continue;
      if (job.link && job.link > 0) {
        if (!byLink.has(job.link)) byLink.set(job.link, captcha);
      } else {
        global.push(captcha);
      }
    }
    return { byLink, global };
  }

  async globalCaptchas(): Promise<DownloadCaptcha[]> {
    if (!this.ready()) return [];
    return (await this.activeCaptchas()).global;
  }

  async solveCaptcha(captchaId: string, answer: string): Promise<boolean> {
    if (!/^\d+$/.test(captchaId) || !(await this.ensureStarted())) return false;
    const numericId = Number(captchaId);
    const solved = await this.call<boolean>('captcha/solve', [numericId, answer, 'rawtoken']).catch(
      () => false,
    );
    if (solved) this.captchaDetails.delete(numericId);
    return solved;
  }

  async skipCaptcha(captchaId: string): Promise<boolean> {
    if (!/^\d+$/.test(captchaId) || !this.ready()) return false;
    const numericId = Number(captchaId);
    const skipped = await this.call<boolean>('captcha/skip', [numericId, 'SINGLE']).catch(
      () => false,
    );
    this.captchaDetails.delete(numericId);
    return skipped;
  }

  // --- LinkGrabber crawling, DLC containers, and host link checking ---

  async crawlContainer(
    dataBase64: string,
    filename = 'container.dlc',
  ): Promise<DownloadCrawledItem[]> {
    if (!(await this.ensureStarted()))
      throw new HostDownloadError('El motor de conectores JDownloader no está disponible.');
    const type = path.extname(filename).replace(/^\./, '').toUpperCase() || 'DLC';
    const before = new Set(
      (await this.call<JdCrawledLink[]>('linkgrabberv2/queryLinks', [{ url: true }])).map(
        (item) => item.uuid,
      ),
    );
    await this.call(
      'linkgrabberv2/addContainer',
      [type, 'data:application/octet-stream;base64,' + dataBase64],
      20_000,
    );
    return this.collectCrawledLinks(undefined, before);
  }

  async crawlUrls(
    urls: string[],
    password?: string,
    timeoutMs = 25_000,
  ): Promise<{ handled: DownloadCrawledItem[]; passthrough: string[] }> {
    if (!urls.length || !(await this.ensureStarted())) {
      return { handled: [], passthrough: urls };
    }
    const passthrough: string[] = [];
    const candidates: string[] = [];
    for (const raw of urls) {
      const parsed = URL.parse(raw);
      const host = parsed?.hostname.replace(/^www\./, '').toLowerCase() ?? '';
      if (
        !parsed ||
        parsed.protocol === 'magnet:' ||
        host === 'mega.nz' ||
        host === 'mega.co.nz' ||
        (parsed.protocol === 'http:' && Boolean(parsed.port))
      ) {
        passthrough.push(raw);
      } else {
        candidates.push(raw);
      }
    }
    if (!candidates.length) return { handled: [], passthrough };

    const added = await this.call<{ id?: number }>(
      'linkgrabberv2/addLinks',
      [
        {
          links: candidates.join('\n'),
          autostart: false,
          autoExtract: false,
          overwritePackagizerRules: true,
          assignJobID: true,
          ...(password ? { downloadPassword: password, extractPassword: password } : {}),
        },
      ],
      15_000,
    );
    const jobId = added?.id;
    const crawled = await this.collectCrawledLinks(jobId, undefined, timeoutMs);
    if (!crawled.length) return { handled: [], passthrough: [...passthrough, ...candidates] };

    // If single non-folder URLs resolved only via generic DirectHTTP, let Gopeed check them too.
    const handled: DownloadCrawledItem[] = [];
    for (const item of crawled) {
      if (item.host === '__directhttp__' && candidates.includes(item.url)) {
        passthrough.push(item.url);
      } else {
        handled.push(item);
      }
    }
    return { handled, passthrough };
  }

  private async collectCrawledLinks(
    jobId?: number,
    ignoreIds?: Set<number>,
    timeoutMs = 25_000,
  ): Promise<DownloadCrawledItem[]> {
    const deadline = Date.now() + timeoutMs;
    let links: JdCrawledLink[] = [];
    let settledPolls = 0;
    while (Date.now() < deadline) {
      const crawling = await this.call<boolean>('linkcrawler/isCrawling').catch(() => false);
      const queried = await this.call<JdCrawledLink[]>('linkgrabberv2/queryLinks', [
        {
          availability: true,
          bytesTotal: true,
          host: true,
          url: true,
          jobUUID: true,
          ...(jobId !== undefined ? { jobUUIDs: [jobId] } : {}),
        },
      ]);
      links = ignoreIds ? queried.filter((item) => !ignoreIds.has(item.uuid)) : queried;
      const allChecked =
        links.length > 0 &&
        links.every((link) => link.availability === 'ONLINE' || link.availability === 'OFFLINE');
      if (!crawling && (allChecked || settledPolls >= 2)) break;
      if (!crawling) settledPolls++;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    if (links.length) {
      await this.call('linkgrabberv2/removeLinks', [links.map((item) => item.uuid), []]).catch(
        () => undefined,
      );
    }

    return links
      .filter((link) => Boolean(link.url))
      .map((link): DownloadCrawledItem => {
        const generic = isGenericHttpHost(link.host);
        const rawName = link.name ? this.safeDisplayName(link.name) : undefined;
        const total =
          typeof link.bytesTotal === 'number' && link.bytesTotal > 0 ? link.bytesTotal : undefined;
        let check: DownloadLinkCheck;
        if (link.availability === 'OFFLINE') {
          check = {
            status: 'offline',
            name: rawName,
            total,
            message: 'El proveedor indica que el archivo ya no está disponible.',
          };
        } else if (link.availability === 'ONLINE') {
          check = {
            status: rawName ? 'online' : 'warning',
            name: rawName,
            total,
            message: rawName ? undefined : 'Nombre de archivo sin confirmar.',
          };
        } else {
          check = {
            status: rawName ? 'warning' : 'unknown',
            name: rawName,
            total,
            message: 'Disponibilidad pendiente de confirmar al iniciar la descarga.',
          };
        }
        return {
          url: link.url!,
          host: generic ? '__directhttp__' : (link.host ?? 'Enlace'),
          check,
        };
      });
  }

  private safeDisplayName(value: string): string | undefined {
    try {
      return safeName(value);
    } catch {
      return undefined;
    }
  }

  /** Decides whether a URL should be handled by JDownloader rather than plain Gopeed HTTP. */
  handlesUrl(url: string): boolean {
    const parsed = URL.parse(url);
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) return false;
    if (parsed.protocol === 'http:' && parsed.port) return false;
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'mega.nz' || host === 'mega.co.nz') return false;
    if (!this.enabled()) return false;
    const ext = path.posix.extname(parsed.pathname).toLowerCase();
    // Direct binary URLs on unknown hosts can still be handled by Gopeed, while any hoster page
    // or known hoster domain goes through JDownloader's 6,000+ connector plugins.
    const knownDirectBinary =
      ext.length > 1 &&
      !/^\.(?:html?|php|aspx?|jsp|dlc|rsdf|ccf)$/i.test(ext) &&
      !this.isKnownHosterDomain(parsed.hostname);
    return !knownDirectBinary;
  }

  private isKnownHosterDomain(hostname: string): boolean {
    const host = hostname.replace(/^www\./, '').toLowerCase();
    if (
      [
        '1fichier.com',
        'mega.nz',
        'mega.co.nz',
        'rapidgator.net',
        'rapidgator.asia',
        'rg.to',
        'nitroflare.com',
        'nitroflare.net',
        'nitro.download',
        'katfile.com',
        'fileq.net',
        'terabox.com',
        'terabox.app',
        '1024terabox.com',
        'pixeldrain.com',
        'gofile.io',
        'mediafire.com',
        'ddownload.com',
        'keep2share.cc',
        'k2s.cc',
        'fikper.com',
        'vikingfile.com',
        'qiwi.gg',
        'krakenfiles.com',
        'send.cm',
        'uploadrar.com',
        'usersdrive.com',
        'dailyuploads.net',
        'filefactory.com',
        'turbobit.net',
        'hitfile.net',
        'alfafile.net',
        'filer.net',
        'filejoker.net',
        'drop.download',
        'hexupload.net',
        'bowfile.com',
        'clicknupload.name',
        'clicknupload.space',
      ].some((domain) => host === domain || host.endsWith('.' + domain))
    )
      return true;
    const cached = this.cachedHosts?.hosts ?? [];
    return cached.some((domain) => host === domain || host.endsWith('.' + domain));
  }

  // --- Downloads execution & EngineTask mapping ---

  ownsTaskId(engineId: string): boolean {
    return engineId.startsWith(ENGINE_PREFIX);
  }

  async add(url: string, requestId: string): Promise<string> {
    if (!(await this.ensureStarted())) throw new ProviderError('connection');
    const stageDir = path.join(path.resolve(config.GOPEED_STAGING_DIR), requestId);
    const comment = COMMENT_PREFIX + requestId;
    const added = await this.call<{ id?: number }>(
      'linkgrabberv2/addLinks',
      [
        {
          links: url,
          destinationFolder: stageDir,
          packageName: 'mux-' + requestId,
          comment,
          autostart: true,
          autoExtract: false,
          overwritePackagizerRules: true,
          assignJobID: true,
        },
      ],
      15_000,
    );
    await this.call('downloadcontroller/start').catch(() => undefined);

    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const dl = await this.findDownloadByRequestId(requestId);
      if (dl) return ENGINE_PREFIX + dl.uuid;
      const crawled = await this.call<JdCrawledLink[]>('linkgrabberv2/queryLinks', [
        {
          comment: true,
          availability: true,
          ...(added?.id !== undefined ? { jobUUIDs: [added.id] } : {}),
        },
      ]);
      const match = crawled.find((item) => item.comment === comment);
      if (match) {
        if (match.availability === 'OFFLINE') {
          await this.call('linkgrabberv2/removeLinks', [[match.uuid], []]).catch(() => undefined);
          throw new HostDownloadError(
            'El proveedor indica que el archivo ya no está disponible.',
            'offline',
          );
        }
        await this.call('linkgrabberv2/moveToDownloadlist', [[match.uuid], []]).catch(
          () => undefined,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return ENGINE_PREFIX + requestId;
  }

  private async findDownloadByRequestId(requestId: string): Promise<JdDownloadLink | undefined> {
    const target = COMMENT_PREFIX + requestId;
    const links = await this.queryDownloads();
    return links.find((item) => item.comment === target);
  }

  private queryDownloads(): Promise<JdDownloadLink[]> {
    return this.call<JdDownloadLink[]>('downloadsV2/queryLinks', [
      {
        bytesLoaded: true,
        bytesTotal: true,
        comment: true,
        enabled: true,
        eta: true,
        finished: true,
        host: true,
        running: true,
        skipped: true,
        speed: true,
        status: true,
        advancedStatus: true,
        url: true,
      },
    ]);
  }

  private async inspectStagedResource(
    requestId: string,
    fallbackName?: string,
  ): Promise<DownloadResource | undefined> {
    const root = path.join(path.resolve(config.GOPEED_STAGING_DIR), requestId);
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return undefined;
    }
    const visible = entries.filter(
      (entry) => !entry.name.endsWith('.part') && !entry.name.startsWith('.'),
    );
    if (!visible.length) return undefined;
    if (visible.length === 1 && visible[0].isFile()) {
      const fileStat = await lstat(path.join(root, visible[0].name));
      return {
        name: '',
        size: fileStat.size,
        files: [{ name: visible[0].name, path: '', size: fileStat.size }],
      };
    }
    if (visible.length === 1 && visible[0].isDirectory()) {
      const folderName = visible[0].name;
      const files = await this.walkFiles(path.join(root, folderName), '');
      if (!files.length) return undefined;
      return {
        name: folderName,
        size: files.reduce((sum, item) => sum + item.size, 0),
        files,
      };
    }
    const pkgName = this.safeDisplayName(fallbackName ?? 'Paquete') ?? 'Paquete';
    const pkgDir = path.join(root, pkgName);
    await mkdir(pkgDir, { recursive: true });
    const files: { name: string; path: string; size: number }[] = [];
    for (const entry of visible) {
      if (!entry.isFile()) continue;
      const stat = await lstat(path.join(root, entry.name));
      files.push({ name: entry.name, path: '', size: stat.size });
    }
    if (!files.length) return undefined;
    if (files.length === 1) {
      return { name: '', size: files[0].size, files };
    }
    return {
      name: pkgName,
      size: files.reduce((sum, item) => sum + item.size, 0),
      files,
    };
  }

  private async walkFiles(
    dir: string,
    prefix: string,
  ): Promise<{ name: string; path: string; size: number }[]> {
    const out: { name: string; path: string; size: number }[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.endsWith('.part') || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        out.push(...(await this.walkFiles(full, nextPrefix)));
      } else if (entry.isFile()) {
        const stat = await lstat(full);
        out.push({ name: entry.name, path: prefix, size: stat.size });
      }
    }
    return out;
  }

  private async toEngineTask(
    link: JdDownloadLink,
    captchas: Map<number, DownloadCaptcha>,
  ): Promise<EngineTask | undefined> {
    if (!link.comment?.startsWith(COMMENT_PREFIX)) return undefined;
    const requestId = link.comment.slice(COMMENT_PREFIX.length);
    const id = ENGINE_PREFIX + link.uuid;
    const total = Math.max(0, link.bytesTotal ?? 0);
    const downloaded = Math.max(0, link.bytesLoaded ?? 0);
    const speed = link.running ? Math.max(0, link.speed ?? 0) : 0;
    const cleanName = link.name ? this.safeDisplayName(link.name) : undefined;
    const host = (link.host ?? URL.parse(link.url ?? '')?.hostname ?? 'proveedor').replace(
      /^www\./,
      '',
    );
    const sourceUrl = link.url ?? 'https://' + host;

    if (link.finished) {
      const staged = await this.inspectStagedResource(requestId, cleanName);
      if (staged) {
        return {
          id,
          requestId,
          status: 'done',
          resource: staged,
          downloaded: staged.size,
          speed: 0,
        };
      }
    }

    const captcha = captchas.get(link.uuid);
    if (captcha) {
      return {
        id,
        requestId,
        status: 'running',
        resource: cleanName
          ? { name: '', size: total, files: [{ name: cleanName, path: '', size: total }] }
          : undefined,
        downloaded,
        speed: 0,
        manual: {
          url: sourceUrl,
          host,
          state: 'captcha',
          message: link.status || 'Esperando que resuelvas el CAPTCHA.',
          captcha,
        },
      };
    }

    const adv = link.advancedStatus ?? {};
    const finalState = adv.FinalLinkState as { id?: string; label?: string } | undefined;
    const skipReason = adv.SkipReason as { id?: string; label?: string } | undefined;
    const condSkip = adv.ConditionalSkipReason as
      { id?: string; label?: string; timeout?: number; cause?: string } | undefined;
    const prog = adv.PluginProgress as { id?: string; label?: string; eta?: number } | undefined;

    if (finalState?.id === 'OFFLINE') {
      return {
        id,
        requestId,
        status: 'failed',
        downloaded,
        speed: 0,
        error: 'El proveedor indica que el archivo ya no está disponible.',
      };
    }

    if (
      skipReason &&
      ['CAPTCHA', 'NO_ACCOUNT', 'BLOCKED_BY', 'COUNTRY_BLOCKED'].includes(skipReason.id ?? '')
    ) {
      return {
        id,
        requestId,
        status: 'pending',
        downloaded,
        speed: 0,
        manual: {
          url: sourceUrl,
          host,
          state: 'browser',
          message: skipReason.label || link.status || 'Completa este paso en el navegador.',
        },
      };
    }

    if (
      finalState &&
      ['FAILED', 'FAILED_FATAL', 'PLUGIN_DEFECT', 'FAILED_CRC', 'FAILED_MD5'].includes(
        finalState.id ?? '',
      )
    ) {
      if (finalState.id === 'PLUGIN_DEFECT') {
        return {
          id,
          requestId,
          status: 'pending',
          downloaded,
          speed: 0,
          manual: {
            url: sourceUrl,
            host,
            state: 'browser',
            message:
              'El conector encontró una protección adicional del sitio. Ábrelo en una pestaña.',
          },
        };
      }
      return {
        id,
        requestId,
        status: 'failed',
        downloaded,
        speed: 0,
        error: finalState.label || link.status || 'Error al descargar desde el proveedor.',
      };
    }

    let manual: DownloadManual | undefined;
    if (link.enabled !== false) {
      const waitMs =
        typeof condSkip?.timeout === 'number' && condSkip.timeout > 0
          ? condSkip.timeout
          : prog?.id === 'WAIT' && typeof prog.eta === 'number' && prog.eta > 0
            ? prog.eta * 1000
            : undefined;
      if (waitMs || condSkip?.label || prog?.id === 'WAIT') {
        manual = {
          url: sourceUrl,
          host,
          state: 'working',
          message:
            condSkip?.label || prog?.label || link.status || 'Esperando turno del proveedor…',
          until: waitMs ? new Date(Date.now() + waitMs).toISOString() : undefined,
        };
      }
    }

    const status: EngineTask['status'] =
      link.enabled === false
        ? 'paused'
        : link.running
          ? 'running'
          : link.skipped && !condSkip
            ? 'failed'
            : 'pending';

    return {
      id,
      requestId,
      status,
      resource: cleanName
        ? { name: '', size: total, files: [{ name: cleanName, path: '', size: total }] }
        : undefined,
      downloaded,
      speed,
      error: status === 'failed' ? skipReason?.label || link.status : undefined,
      manual,
    };
  }

  async list(): Promise<EngineTask[]> {
    if (!this.enabled()) return [];
    if (!(await this.ensureStarted())) return [];
    const [links, { byLink }, crawled] = await Promise.all([
      this.queryDownloads(),
      this.activeCaptchas(),
      this.call<JdCrawledLink[]>('linkgrabberv2/queryLinks', [{ comment: true }]).catch(() => []),
    ]);
    // Promote any muxplorer-tagged links still sitting in LinkGrabber into DownloadList.
    const pendingCrawled = crawled
      .filter((item) => item.comment?.startsWith(COMMENT_PREFIX))
      .map((item) => item.uuid);
    if (pendingCrawled.length) {
      await this.call('linkgrabberv2/moveToDownloadlist', [pendingCrawled, []]).catch(
        () => undefined,
      );
    }
    const tasks: EngineTask[] = [];
    for (const link of links) {
      const mapped = await this.toEngineTask(link, byLink);
      if (mapped) tasks.push(mapped);
    }
    return tasks;
  }

  async get(engineId: string): Promise<EngineTask | null> {
    if (!this.ownsTaskId(engineId) || !(await this.ensureStarted())) return null;
    const rawId = engineId.slice(ENGINE_PREFIX.length);
    const [links, { byLink }] = await Promise.all([this.queryDownloads(), this.activeCaptchas()]);
    const match = /^\d+$/.test(rawId)
      ? links.find((item) => item.uuid === Number(rawId))
      : links.find((item) => item.comment === COMMENT_PREFIX + rawId);
    if (!match) return null;
    return (await this.toEngineTask(match, byLink)) ?? null;
  }

  private async resolveLinkUuid(engineId: string): Promise<number | undefined> {
    const rawId = engineId.slice(ENGINE_PREFIX.length);
    if (/^\d+$/.test(rawId)) return Number(rawId);
    const match = await this.findDownloadByRequestId(rawId);
    return match?.uuid;
  }

  async pause(engineId: string): Promise<void> {
    if (!(await this.ensureStarted())) throw new ProviderError('connection');
    const uuid = await this.resolveLinkUuid(engineId);
    if (uuid !== undefined) await this.call('downloadsV2/setEnabled', [false, [uuid], []]);
  }

  async resume(engineId: string): Promise<void> {
    if (!(await this.ensureStarted())) throw new ProviderError('connection');
    const uuid = await this.resolveLinkUuid(engineId);
    if (uuid === undefined) return;
    await this.call('downloadsV2/unskip', [[], [uuid], null]).catch(() => undefined);
    await this.call('downloadsV2/setEnabled', [true, [uuid], []]);
    await this.call('downloadsV2/resumeLinks', [[uuid], []]).catch(() => undefined);
    await this.call('downloadcontroller/start').catch(() => undefined);
  }

  async remove(engineId: string): Promise<void> {
    if (!this.ready()) return;
    const uuid = await this.resolveLinkUuid(engineId);
    if (uuid !== undefined) {
      await this.call('downloadsV2/removeLinks', [[uuid], []]).catch(() => undefined);
    }
  }

  cancel(engineId: string): Promise<void> {
    return this.remove(engineId);
  }
}
