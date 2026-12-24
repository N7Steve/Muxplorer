import { BadRequestException, Injectable } from '@nestjs/common';
import type { DownloadCaptcha, DownloadCrawledItem, DownloadCrawlResult } from '@muxplorer/shared';
import { DownloadAccounts } from './download-accounts';
import { downloadPart, nameFromLink } from './download-parts';
import {
  type CrawlRequest,
  type DownloadProvider,
  type EngineTask,
  ProviderError,
} from './download-provider';
import { GopeedDownloadProvider } from './gopeed';
import { decryptCnl, JDownloaderEngine } from './jdownloader';
import { safeName } from './paths';

const isMagnet = (url: string) => /^magnet:/i.test(url);

/**
 * JDownloader handles every web link and Gopeed only BitTorrent magnets. Each engine is
 * tracked separately: one being down never hides or loses the downloads of the other.
 */
@Injectable()
export class DownloadRouting implements DownloadProvider {
  private torrents: EngineTask[] = [];
  private torrentsDown = false;

  constructor(
    private readonly gopeed: GopeedDownloadProvider,
    private readonly accounts: DownloadAccounts,
    private readonly jd: JDownloaderEngine,
  ) {}

  supportedHosts() {
    return this.jd.supportedHosts();
  }

  async saveAccount(input: Parameters<DownloadAccounts['save']>[0]) {
    const accounts = this.accounts.save(input);
    return this.checkAccount(input.id ?? accounts[accounts.length - 1].id);
  }

  checkAccount(id: string) {
    return this.accounts.check(id, (account) => this.jd.verifyAccount(account));
  }

  async removeAccount(id: string) {
    const accounts = this.accounts.remove(id);
    await this.jd.removeAccount(id);
    return accounts;
  }

  info() {
    if (!this.jd.available()) return Promise.reject(new ProviderError('missing-engine'));
    if (!this.jd.ready()) return Promise.reject(new ProviderError('starting'));
    return Promise.resolve({ version: 'JDownloader ' + (this.jd.version() ?? '') });
  }

  async list() {
    const [web, torrents] = await Promise.allSettled([this.jd.list(), this.gopeed.list()]);
    if (web.status === 'rejected') throw web.reason;
    this.torrentsDown = torrents.status === 'rejected';
    // Keep the last known torrents while Gopeed is away, without a stale speed.
    if (torrents.status === 'fulfilled') this.torrents = torrents.value;
    else this.torrents = this.torrents.map((task) => ({ ...task, speed: 0 }));
    return [...web.value, ...this.torrents];
  }

  /** Reason why the owner of a task cannot tell now whether the task exists. */
  unavailable(engineId?: string) {
    return this.torrentsDown && engineId && !this.jd.ownsTaskId(engineId)
      ? 'El motor de torrents (Gopeed) no responde. La descarga continuará cuando vuelva.'
      : undefined;
  }

  protect(url: string, id: string) {
    return this.accounts.seal(url, id);
  }

  reveal(value: string, id: string) {
    return this.accounts.unseal(value, id);
  }

  private engine(id: string) {
    return this.jd.ownsTaskId(id) ? this.jd : this.gopeed;
  }

  get(id: string) {
    return this.engine(id).get(id);
  }

  add(url: string, id: string, ref?: string) {
    return isMagnet(url) ? this.gopeed.add(url, id) : this.jd.add(url, id, ref);
  }

  private async crawlMagnet(url: string): Promise<DownloadCrawledItem> {
    const item = { url, source: url, host: 'BitTorrent' };
    try {
      const resource = await this.gopeed.resolve(url);
      return {
        ...item,
        check: {
          status: 'online',
          name: resource.name || resource.files[0]?.name,
          total: resource.size || undefined,
        },
      };
    } catch (error) {
      // Peers may take longer than the check: the torrent can still be queued.
      return {
        ...item,
        check: {
          status: 'warning',
          message:
            error instanceof ProviderError && error.kind === 'connection'
              ? 'El motor de torrents (Gopeed) no responde o tarda en encontrar pares.'
              : 'Todavía no se han encontrado pares para leer el torrent.',
        },
      };
    }
  }

  async crawl(request: CrawlRequest): Promise<DownloadCrawlResult> {
    const urls = [
      ...new Set([...(request.urls ?? []), ...(request.cnl ? decryptCnl(request.cnl) : [])]),
    ];
    const web = urls.filter((url) => !isMagnet(url));
    const items: DownloadCrawledItem[] = [];
    if (request.container) {
      const { dataBase64, name } = request.container;
      const found = await this.jd.crawlContainer(dataBase64, name);
      if (!found.length)
        throw new BadRequestException('JDownloader no encontró enlaces en el contenedor.');
      items.push(...found);
    }
    items.push(
      ...(await Promise.all([
        this.jd.crawl(web, request.password),
        ...urls.filter(isMagnet).map((url) => this.crawlMagnet(url)),
      ]).then((lists) => lists.flat())),
    );
    return { items: items.map((item) => this.decorate(item)) };
  }

  private decorate(item: DownloadCrawledItem): DownloadCrawledItem {
    let name = item.check.name ?? nameFromLink(item.url);
    try {
      name = name && safeName(name);
    } catch {
      name = undefined;
    }
    return {
      ...item,
      check: { ...item.check, name, multipart: name ? downloadPart(name) : undefined },
    };
  }

  globalCaptchas(): Promise<DownloadCaptcha[]> {
    return this.jd.globalCaptchas();
  }

  answerCaptcha(captchaId: string, answer: string) {
    return this.jd.solveCaptcha(captchaId, answer);
  }

  skipCaptcha(captchaId: string) {
    return this.jd.skipCaptcha(captchaId);
  }

  pause(id: string) {
    return this.engine(id).pause(id);
  }

  resume(id: string) {
    return this.engine(id).resume(id);
  }

  remove(id: string) {
    return this.engine(id).remove(id);
  }

  cancel(id: string) {
    return this.remove(id);
  }
}
