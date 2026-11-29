import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { extname } from 'node:path';
import type {
  BuiltinDownloadAccountProvider,
  DownloadAccountProvider,
  DownloadCaptcha,
  DownloadCrawledItem,
  DownloadCrawlResult,
  DownloadLinkCheck,
} from '@muxplorer/shared';
import { DownloadHosts, nativeHost } from './download-hosts';
import { DownloadAccounts } from './download-accounts';
import { freeDownload, type FreeFlowIO } from './download-free';
import { downloadPart, nameFromLink } from './download-parts';
import {
  type CrawlRequest,
  type DownloadProvider,
  HostDownloadError,
  ProviderError,
} from './download-provider';
import { GopeedDownloadProvider } from './gopeed';
import { decryptCnl, JDownloaderEngine } from './jdownloader';
import { MegaDownloads, megaHost } from './mega-downloads';
import { safeName } from './paths';

const BUILTIN_PROVIDERS = new Set<string>([
  '1fichier',
  '1fichier-web',
  'mega',
  'real-debrid',
  'terabox',
  'nitroflare',
  'rapidgator',
  'katfile',
]);

function isBuiltinProvider(
  provider: DownloadAccountProvider,
): provider is BuiltinDownloadAccountProvider {
  return BUILTIN_PROVIDERS.has(provider);
}

function hostLabelFromUrl(raw: string): string {
  const parsed = URL.parse(raw);
  if (!parsed) return 'Enlace';
  if (parsed.protocol === 'magnet:') return 'BitTorrent';
  return parsed.hostname.replace(/^www\./, '') || 'Enlace';
}

// Host pages (XFileSharing & co.) use paths without a file extension, or web pages.
const looksLikePage = (url: URL) => {
  const name = url.pathname.split('/').pop() ?? '';
  return !/\.[a-z0-9]{1,6}$/i.test(name) || /\.(?:html?|php|aspx?)$/i.test(name);
};
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

const providerHost = (provider: DownloadAccountProvider) =>
  provider === '1fichier-web' ? '1fichier' : provider;

@Injectable()
export class DownloadRouting implements DownloadProvider {
  constructor(
    private readonly gopeed: GopeedDownloadProvider,
    private readonly mega: MegaDownloads,
    private readonly accounts: DownloadAccounts,
    @Optional() private readonly jd?: JDownloaderEngine,
  ) {}

  private readonly hosts = new DownloadHosts();

  async supportedHosts(): Promise<string[]> {
    if (!this.jd?.enabled()) return [];
    if (!this.jd.ready()) {
      void this.jd.ensureStarted();
      const ready = await Promise.race([this.jd.ensureStarted(), delay(1500).then(() => false)]);
      if (!ready) return [];
    }
    return this.jd.supportedHosts();
  }

  connectorVersion(): string | undefined {
    return this.jd?.version();
  }

  async saveAccount(input: Parameters<DownloadAccounts['save']>[0]) {
    const accounts = this.accounts.save(input);
    return this.checkAccount(input.id ?? accounts[accounts.length - 1].id);
  }

  checkAccount(id: string) {
    return this.accounts.check(id, async (account) => {
      if (account.provider === 'mega') return this.mega.verify(account);
      if (this.jd?.enabled()) return this.jd.verifyAccount(account);
      if (isBuiltinProvider(account.provider)) return this.hosts.verify(account);
      return 'unavailable';
    });
  }

  removeAccount(id: string) {
    this.hosts.forget(id);
    void this.jd?.removeAccount(id);
    return this.accounts.remove(id);
  }

  validate(url: string, accountId?: string) {
    const source = new URL(url);
    const account = accountId && this.accounts.list().find((item) => item.id === accountId);
    if (accountId && !account)
      throw new BadRequestException('La cuenta seleccionada ya no existe.');
    const host = megaHost(source.hostname) ? 'mega' : nativeHost(source.hostname);
    if (account) {
      if (!['http:', 'https:'].includes(source.protocol))
        throw new BadRequestException('La cuenta seleccionada no admite este enlace.');
      if (isBuiltinProvider(account.provider)) {
        if (account.provider !== 'real-debrid' && providerHost(account.provider) !== host)
          throw new BadRequestException('La cuenta seleccionada no admite este enlace.');
      } else if (megaHost(source.hostname)) {
        throw new BadRequestException('La cuenta seleccionada no admite este enlace.');
      }
    }
    if (
      host === 'mega' &&
      (!account || account.provider === 'mega') &&
      (source.protocol !== 'https:' || source.port || !source.hash)
    )
      throw new BadRequestException(
        'Introduce un enlace HTTPS de MEGA con su clave de descifrado.',
      );
  }

  private async route<T>(
    url: string,
    accountId: string | undefined,
    use: (source: URL, mega: boolean, accountId?: string) => Promise<T>,
  ): Promise<T> {
    this.validate(url, accountId);
    const source = new URL(url);
    const host = megaHost(source.hostname) ? 'mega' : nativeHost(source.hostname);
    const publicMega =
      host === 'mega' && source.protocol === 'https:' && !source.port && !!source.hash;
    if (accountId)
      return use(source, publicMega && this.accounts.get(accountId).provider === 'mega', accountId);
    if (source.protocol === 'magnet:') return use(source, false);

    const accounts = this.accounts.list().filter((account) => account.status !== 'invalid');
    accounts.sort((a, b) => Number(b.status === 'connected') - Number(a.status === 'connected'));
    const native = accounts.filter(
      (account) => providerHost(account.provider) === host && (host !== 'mega' || publicMega),
    );
    const debrid = accounts.filter((account) => account.provider === 'real-debrid');
    let failure: unknown;
    for (const account of native) {
      try {
        return await use(source, publicMega, account.id);
      } catch (error) {
        if (!(error instanceof HostDownloadError)) throw error;
        if (error.status === 'offline') throw error;
        failure = error;
      }
    }
    if (publicMega) return use(source, true);
    if (debrid.length && (await this.hosts.debridSupports(source.hostname))) {
      for (const account of debrid) {
        try {
          return await use(source, false, account.id);
        } catch (error) {
          if (!(error instanceof HostDownloadError)) throw error;
          if (error.status === 'offline') throw error;
          failure ??= error;
        }
      }
    }
    try {
      return await use(source, false);
    } catch (error) {
      if (error instanceof HostDownloadError && ['offline', 'captcha'].includes(error.status))
        throw error;
      throw failure ?? error;
    }
  }

  private async direct(source: URL, accountId?: string) {
    if (accountId) return (await this.hosts.direct(source, this.accounts.get(accountId))).link;
    if (megaHost(source.hostname))
      throw new HostDownloadError('Introduce un enlace HTTPS de MEGA con su clave de descifrado.');
    const host = nativeHost(source.hostname);
    if (!host) {
      // Muxplorer may not reach every network Gopeed reaches: keep the probe short.
      const page = looksLikePage(source) ? await this.hosts.probe(source, 5000) : undefined;
      if (page && 'status' in page) throw new HostDownloadError(page.message, page.status);
      return source.href;
    }
    const result = await this.hosts.publicLink(source, host).catch((error: unknown) => {
      if (error instanceof HostDownloadError) throw error;
      throw new HostDownloadError('No se pudo conectar con el proveedor de este enlace.');
    });
    if ('link' in result) return result.link;
    throw new HostDownloadError(result.message, result.status);
  }

  private async resolveMega(url: string, accountId?: string) {
    try {
      return await this.mega.resolve(url, accountId);
    } catch (error) {
      if (error instanceof Error && /^ENOENT/.test(error.message) && !accountId)
        throw new HostDownloadError('El enlace de MEGA ya no está disponible.', 'offline');
      throw new HostDownloadError('MEGA no pudo abrir el enlace. Comprueba la clave y el acceso.');
    }
  }

  info() {
    return this.gopeed.info();
  }

  async list() {
    return [
      ...(await this.gopeed.list()),
      ...this.mega.list(),
      ...(this.jd ? await this.jd.list() : []),
    ];
  }

  async get(id: string) {
    if (this.jd?.ownsTaskId(id)) return this.jd.get(id);
    return id.startsWith('mega-') ? this.mega.get(id) : this.gopeed.get(id);
  }

  async add(url: string, id: string, accountId?: string) {
    if (this.jd?.handlesUrl(url)) {
      this.validate(url, accountId);
      try {
        return await this.jd.add(url, id);
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
      }
    }
    try {
      return await this.route(url, accountId, async (source, mega, selected) => {
        if (mega) {
          if (selected && !accountId) await this.resolveMega(source.href, selected);
          return this.mega.add(source.href, id, selected);
        }
        return this.gopeed.add(await this.direct(source, selected), id);
      });
    } catch (error) {
      // Anything the host blocks short of a removed file can still be completed in the
      // browser, like JDownloader's manual CAPTCHA dialog.
      const source = URL.parse(url);
      if (
        error instanceof HostDownloadError &&
        error.status !== 'offline' &&
        source &&
        /^https?:$/.test(source.protocol) &&
        !megaHost(source.hostname)
      )
        throw new HostDownloadError(error.message, error.status, true);
      throw error;
    }
  }

  free(url: string, io: FreeFlowIO, name?: string) {
    const source = new URL(url);
    const host = nativeHost(source.hostname);
    // Native hosts are reached through their canonical domain, like publicLink does.
    if (host && host !== 'terabox') {
      const canonical = new URL(source.href);
      canonical.hostname = (
        {
          '1fichier': '1fichier.com',
          rapidgator: 'rapidgator.net',
          nitroflare: 'nitroflare.com',
          katfile: 'katfile.com',
        } as const
      )[host];
      canonical.protocol = 'https:';
      canonical.port = '';
      return freeDownload(canonical, io, name);
    }
    return freeDownload(source, io, name);
  }

  /** Queues the final link that the browser obtained after solving the host's CAPTCHA. */
  addManual(url: string, id: string) {
    return this.gopeed.add(url, id);
  }

  resolve(url: string, accountId?: string) {
    return this.route(url, accountId, async (source, mega, selected) => {
      if (mega) return this.resolveMega(source.href, selected);
      return this.gopeed.resolve(await this.direct(source, selected));
    });
  }

  async check(url: string, accountId?: string): Promise<DownloadLinkCheck> {
    if (this.jd?.handlesUrl(url)) {
      try {
        this.validate(url, accountId);
        const { handled } = await this.jd.crawlUrls([url], undefined, 15_000);
        if (handled.length === 1) return handled[0].check;
        if (handled.length > 1) {
          const total = handled.reduce((sum, item) => sum + (item.check.total ?? 0), 0);
          return {
            status: 'online',
            name: handled[0].check.name,
            total: total > 0 ? total : undefined,
            message: `Contenedor o carpeta con ${handled.length} enlaces detectados.`,
          };
        }
      } catch (error) {
        if (error instanceof BadRequestException) {
          return { status: 'unknown', message: error.message };
        }
      }
    }
    try {
      return await this.route<DownloadLinkCheck>(url, accountId, async (source, mega, selected) => {
        if (mega) {
          const resource = await this.resolveMega(source.href, selected);
          return this.checkMetadata(
            resource.name || resource.files[0]?.name,
            resource.size,
            !!resource.name,
          );
        }
        if (selected) {
          const result = await this.hosts.direct(source, this.accounts.get(selected), true);
          if (result.name) return this.checkMetadata(result.name, result.total);
          return this.checkGopeed(result.link, result);
        }
        if (megaHost(source.hostname))
          throw new HostDownloadError(
            'Introduce un enlace HTTPS de MEGA con su clave de descifrado.',
          );
        const host = nativeHost(source.hostname);
        let result: Awaited<ReturnType<DownloadHosts['probe']>>;
        if (host) result = await this.hosts.publicLink(source, host);
        else {
          // The page probe runs beside Gopeed and never delays the check much: Muxplorer
          // may not reach every network that Gopeed reaches.
          const startProbe = () =>
            this.hosts.probe(source).then(
              (page) => ({ page }),
              (error: unknown) => ({ error }),
            );
          // Host-page-like links start probing at once; file links only if Gopeed is unsure.
          let probe = looksLikePage(source) ? startProbe() : undefined;
          const engine = await this.checkGopeed(source.href).then(
            (check) => ({ check }),
            (error: unknown) => ({ error }),
          );
          // A file or a removal reported by Gopeed is conclusive; only page-like results
          // (or engine failures) wait briefly for the probe.
          const conclusive =
            'check' in engine
              ? !!engine.check.name &&
                !looksLikePage(new URL('http://x/' + encodeURIComponent(engine.check.name)))
              : engine.error instanceof HostDownloadError && engine.error.status === 'offline';
          if (!conclusive) probe ??= startProbe();
          const page =
            probe &&
            (await Promise.race([probe, delay(conclusive ? 0 : 800).then(() => undefined)]));
          if (page && 'error' in page && page.error instanceof HostDownloadError) throw page.error;
          if (page && 'page' in page && page.page) result = page.page;
          else if ('check' in engine) return engine.check;
          else throw engine.error;
        }
        if (result && 'status' in result) {
          // The file exists; only the download itself needs the browser.
          if (result.status === 'captcha' && result.name) {
            const check = this.checkMetadata(result.name, result.total);
            return {
              ...check,
              status: check.status === 'warning' ? 'warning' : 'online',
              message: [check.message, 'Sin cuenta prémium: resolverás el CAPTCHA en el navegador.']
                .filter(Boolean)
                .join(' '),
            };
          }
          return { ...result, name: this.displayName(result.name) };
        }
        if (result) return this.checkGopeed(result.link, result);
        return this.checkGopeed(source.href);
      });
    } catch (error) {
      return error instanceof HostDownloadError
        ? { status: error.status, message: error.message }
        : { status: 'unknown', message: 'No se pudo confirmar la disponibilidad del enlace.' };
    }
  }

  private async checkGopeed(url: string, metadata?: { name?: string; total?: number }) {
    const resource = await this.gopeed.resolve(url);
    const source = new URL(url);
    const name = metadata?.name || resource.name || resource.files[0]?.name;
    const isCollection = resource.files.length > 1 || !!resource.files[0]?.path;
    const hostname = /^https?:$/.test(source.protocol) ? source.hostname : undefined;
    return this.checkMetadata(
      name,
      metadata?.total || resource.size,
      isCollection,
      metadata?.name ? undefined : hostname,
    );
  }

  private checkMetadata(
    rawName: string | undefined,
    total?: number,
    isCollection = false,
    httpHostname?: string,
  ): DownloadLinkCheck {
    const name = this.displayName(rawName);
    const extension = name ? extname(name) : '';
    const hasSize = typeof total === 'number' && Number.isSafeInteger(total) && total > 0;
    const reasons: string[] = [];
    if (!name || name.toLowerCase() === httpHostname)
      reasons.push('Nombre de archivo sin confirmar.');
    else if (!isCollection && extension.length <= 1) reasons.push('Archivo sin extensión.');
    else if (!isCollection && httpHostname && /^\.(?:html?|xhtml|php|aspx?)$/i.test(extension))
      reasons.push('El enlace puede apuntar a una página web.');
    if (!hasSize) reasons.push('Tamaño sin confirmar.');
    return {
      status: reasons.length ? 'warning' : 'online',
      name,
      total: hasSize ? total : undefined,
      message: reasons.length ? reasons.join(' ') : undefined,
    };
  }

  private displayName(name?: string) {
    if (!name) return undefined;
    try {
      return safeName(name);
    } catch {
      return undefined;
    }
  }

  async crawl(request: CrawlRequest): Promise<DownloadCrawlResult> {
    const cnlUrls = request.cnl ? decryptCnl(request.cnl) : [];
    const inputUrls = [...new Set([...(request.urls ?? []), ...cnlUrls])];
    const items: DownloadCrawledItem[] = [];

    if (request.container) {
      if (!this.jd?.enabled())
        throw new BadRequestException(
          'El motor JDownloader no está activo para abrir contenedores.',
        );
      const fromContainer = await this.jd.crawlContainer(
        request.container.dataBase64,
        request.container.name,
      );
      items.push(...fromContainer.map((item) => this.decorateCrawled(item)));
    }

    if (inputUrls.length) {
      const { handled, passthrough } = this.jd?.enabled()
        ? await this.jd.crawlUrls(inputUrls, request.password)
        : { handled: [], passthrough: inputUrls };

      for (const item of handled) items.push(this.decorateCrawled(item));

      const concurrency = 4;
      const checkedPassthrough = new Array<DownloadCrawledItem>(passthrough.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < passthrough.length) {
          const index = cursor++;
          const targetUrl = passthrough[index];
          const check = await this.check(targetUrl, request.accountId);
          checkedPassthrough[index] = this.decorateCrawled({
            url: targetUrl,
            host: hostLabelFromUrl(targetUrl),
            check,
          });
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(concurrency, passthrough.length) }, () => worker()),
      );
      items.push(...checkedPassthrough);
    }

    return { items };
  }

  private decorateCrawled(item: DownloadCrawledItem): DownloadCrawledItem {
    const rawName = item.check.name ?? nameFromLink(item.url);
    const cleanName = this.displayName(rawName);
    return {
      url: item.url,
      host: item.host === '__directhttp__' ? hostLabelFromUrl(item.url) : item.host,
      check: {
        ...item.check,
        name: cleanName,
        multipart: cleanName ? downloadPart(cleanName) : undefined,
      },
    };
  }

  globalCaptchas(): Promise<DownloadCaptcha[]> {
    return this.jd ? this.jd.globalCaptchas() : Promise.resolve([]);
  }

  answerCaptcha(captchaId: string, answer: string): Promise<boolean> {
    return this.jd ? this.jd.solveCaptcha(captchaId, answer) : Promise.resolve(false);
  }

  skipCaptcha(captchaId: string): Promise<boolean> {
    return this.jd ? this.jd.skipCaptcha(captchaId) : Promise.resolve(false);
  }

  pause(id: string) {
    if (this.jd?.ownsTaskId(id)) return this.jd.pause(id);
    return id.startsWith('mega-') ? this.mega.pause(id) : this.gopeed.pause(id);
  }

  resume(id: string) {
    if (this.jd?.ownsTaskId(id)) return this.jd.resume(id);
    return id.startsWith('mega-') ? this.mega.resume(id) : this.gopeed.resume(id);
  }

  remove(id: string) {
    if (this.jd?.ownsTaskId(id)) return this.jd.remove(id);
    return id.startsWith('mega-') ? this.mega.remove(id) : this.gopeed.remove(id);
  }

  cancel(id: string) {
    if (this.jd?.ownsTaskId(id)) return this.jd.cancel(id);
    return this.remove(id);
  }
}
