import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { config } from './config';
import { diagnostic } from './diagnostics';
import { ProviderError } from './download-provider';
import { remoteSettings, startRemote } from './jd-remote';

const BOOT_TIMEOUT = 5 * 60_000; // The first start may download and install an update.
const PING_INTERVAL = 15_000;
const HANG_LIMIT = 4; // Consecutive failed pings before the process is considered hung.
const EXIT_TIMEOUT = 12_000; // JDownloader writes its lists on exit; killing it loses them.
const UPDATE_INTERVAL = 6 * 60 * 60_000;
const STABLE_AFTER = 60_000;
const REINSTALL_AFTER = 3; // Consecutive failed boots before restoring the bundled copy.

export type JdState = 'disabled' | 'starting' | 'ready' | 'stopped';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

/**
 * Runs the official, unmodified JDownloader 2 as a supervised child process.
 *
 * The installation lives in /config so that JDownloader keeps itself (and its host plugins)
 * up to date with its own updater, exactly like a desktop installation. The image only ships
 * a working copy to seed that directory. The local API listens on the container's loopback.
 */
@Injectable()
export class JdRuntime implements OnModuleInit, OnModuleDestroy {
  private child?: ChildProcess;
  private port = 0;
  private remote?: Promise<number>;
  private state: JdState = 'disabled';
  private coreRevision?: string;
  private stopped = false;
  private failures = 0;
  private missedPings = 0;
  private restarting = false;
  private restartTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private updateTimer?: NodeJS.Timeout;
  private readonly readyListeners: (() => Promise<void>)[] = [];
  /** Tells whether an update may restart the engine now (no transfers or captures running). */
  idle: () => Promise<boolean> = () => Promise.resolve(false);

  readonly home = path.join(config.CONFIG_DIR, 'jd2');
  private readonly seed = path.resolve(config.JDOWNLOADER_HOME);

  available() {
    return Boolean(config.GOPEED_URL) && existsSync(path.join(this.seed, 'JDownloader.jar'));
  }

  status() {
    return this.state;
  }

  ready() {
    return this.state === 'ready';
  }

  version() {
    return this.coreRevision;
  }

  onReady(listener: () => Promise<void>) {
    this.readyListeners.push(listener);
  }

  onModuleInit() {
    if (!this.available()) return;
    this.state = 'starting';
    void this.start();
    this.pingTimer = setInterval(() => void this.ping(), PING_INTERVAL);
    this.pingTimer.unref();
    this.updateTimer = setInterval(() => void this.update(), UPDATE_INTERVAL);
    this.updateTimer.unref();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.restartTimer);
    clearInterval(this.pingTimer);
    clearInterval(this.updateTimer);
    const child = this.child;
    const wasReady = this.state === 'ready';
    this.state = 'stopped';
    if (!child || child.exitCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    if (wasReady) await this.request('system/exitJD', undefined, 3000).catch(() => undefined);
    else child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), EXIT_TIMEOUT);
    await exited;
    clearTimeout(timer);
  }

  // --- Installation and settings ---

  private async install() {
    await mkdir(this.home, { recursive: true });
    // Engine state of Muxplorer 0.8, built from source and not readable by the official one.
    await rm(path.join(config.CONFIG_DIR, 'jdownloader'), { recursive: true, force: true });
    if (this.failures >= REINSTALL_AFTER) {
      // A broken self-update must not leave downloads out of order until someone notices.
      diagnostic('jdownloader.reinstall', { failures: this.failures });
      for (const entry of ['Core.jar', 'JDownloader.jar', 'jd', 'libs', 'update', 'tmp'])
        await rm(path.join(this.home, entry), { recursive: true, force: true });
      this.failures = 0;
    }
    if (!['Core.jar', 'JDownloader.jar'].every((file) => existsSync(path.join(this.home, file))))
      await cp(this.seed, this.home, { recursive: true, force: true });
    for (const lock of ['JDownloader.pid', 'JD2.lock'])
      await rm(path.join(this.home, lock), { force: true });
  }

  private async configure() {
    const directory = path.join(this.home, 'cfg');
    await mkdir(directory, { recursive: true });
    this.remote ??= startRemote();
    const settings: Record<string, unknown> = {
      'org.jdownloader.api.myjdownloader.MyJDownloaderSettings': remoteSettings(await this.remote),
      'org.jdownloader.api.RemoteAPIConfig': {
        deprecatedapienabled: true,
        deprecatedapilocalhostonly: true,
        deprecatedapiport: this.port,
        headlessmyjdownloadermandatory: false,
        // Click'n'Load arrives through the browser extension and Muxplorer's API.
        externinterfaceenabled: false,
      },
      // A link already listed would be dropped as a duplicate and look as "not detected".
      'jd.controlling.linkcollector.LinkCollectorConfig': { dupemanagerenabled: false },
      'org.jdownloader.settings.GeneralSettings': {
        // Muxplorer's queue decides what runs; JDownloader keeps its own per-host limits.
        maxsimultanedownloads: 20,
        maxsimultanedownloadsperhost: 20,
        maxdownloadsperhostenabled: false,
        maxchunksperfile: 4,
        defaultdownloadfolder: path.join(this.home, 'unclaimed'),
        autostartdownloadoption: 'ALWAYS',
        iffileexistsaction: 'OVERWRITE_FILE',
        cleanupafterdownloadaction: 'NEVER',
        useavailableaccounts: true,
        dupemanagerenabled: false,
        savelinkgrabberlistenabled: true,
      },
      // When a host blocks the IP, JDownloader stops every download to renew it by restarting
      // the router. That can never succeed from a NAS container and freezes the whole queue.
      'jd.controlling.reconnect.ReconnectConfig': {
        autoreconnectenabled: false,
        downloadcontrollerprefersreconnectenabled: false,
        reconnectallowedtointerruptresumabledownloads: false,
      },
      'org.jdownloader.extensions.extraction.ExtractionExtension': { enabled: false },
      'org.jdownloader.controlling.packagizer.PackagizerSettings': { packagizerenabled: false },
      'org.jdownloader.settings.SilentModeSettings': { manualenabled: false, autoenabled: false },
      'org.jdownloader.updatev2.UpdateSettings': {
        autoupdatecheckenabled: true,
        installupdatessilentlyifpossibleenabled: true,
        doaskmebeforeinstallinganupdateenabled: false,
        doaskbeforedownloadinganupdate: false,
      },
    };
    await Promise.all(
      Object.entries(settings).map(([name, value]) =>
        writeFile(path.join(directory, name + '.json'), JSON.stringify(value)),
      ),
    );
    await writeFile(path.join(directory, 'language.json'), JSON.stringify('es'));
  }

  // --- Process supervision ---

  private async start() {
    if (this.stopped) return;
    const started = Date.now();
    try {
      await this.install();
      this.port = await freePort();
      await this.configure();
      const child = spawn(
        config.JAVA_BIN,
        [
          '-Djava.awt.headless=true',
          '-Duser.home=' + this.home,
          '-Xmx512m',
          '-jar',
          'JDownloader.jar',
          '-norestart',
        ],
        // JDownloader writes its own logs in /config/jd2/logs. Its output includes links.
        { cwd: this.home, stdio: 'ignore' },
      );
      this.child = child;
      const exited = new Promise<void>((resolve) => {
        child.once('error', () => resolve());
        child.once('exit', (code, signal) => {
          if (!this.stopped)
            diagnostic('jdownloader.exit', {
              code,
              signal,
              ready: this.state === 'ready',
              update: this.restarting,
            });
          resolve();
        });
      });
      void this.awaitReady(child);
      await exited;
      // JDownloader exits by itself to install an update; that is not a failure.
      if (this.state === 'ready' || this.restarting || child.exitCode === 0) this.failures = 0;
      else this.failures++;
    } catch (error) {
      this.failures++;
      diagnostic('jdownloader.start_failed', { code: (error as NodeJS.ErrnoException).code });
    }
    this.child = undefined;
    this.restarting = false;
    if (this.stopped) return;
    this.state = 'starting';
    const quick = Date.now() - started < STABLE_AFTER;
    this.restartTimer = setTimeout(
      () => void this.start(),
      quick ? Math.min(60_000, 2000 * 2 ** Math.min(this.failures, 5)) : 1000,
    );
    this.restartTimer.unref();
  }

  private async awaitReady(child: ChildProcess) {
    const deadline = Date.now() + BOOT_TIMEOUT;
    while (!this.stopped && this.child === child && child.exitCode === null) {
      try {
        this.coreRevision = String(await this.request<number>('jd/version', undefined, 2000));
        for (const listener of this.readyListeners) await listener();
        if (this.child !== child || this.stopped) return;
        this.missedPings = 0;
        this.state = 'ready';
        diagnostic('jdownloader.ready', { revision: this.coreRevision });
        return;
      } catch {
        if (Date.now() > deadline) {
          diagnostic('jdownloader.boot_timeout');
          child.kill('SIGKILL');
          return;
        }
        await sleep(500);
      }
    }
  }

  private async ping() {
    const child = this.child;
    if (this.state !== 'ready' || !child) return;
    try {
      await this.request('jd/version', undefined, 10_000);
      this.missedPings = 0;
    } catch {
      if (++this.missedPings < HANG_LIMIT || this.child !== child) return;
      diagnostic('jdownloader.hung');
      child.kill('SIGKILL');
    }
  }

  /** Host plugins update silently; the core needs a restart, done only while idle. */
  private async update() {
    if (this.state !== 'ready') return;
    try {
      await this.request('update/runUpdateCheck', undefined, 60_000);
      await sleep(60_000);
      if (!(await this.request<boolean>('update/isUpdateAvailable')) || !(await this.idle()))
        return;
      diagnostic('jdownloader.update');
      this.restarting = true;
      this.state = 'starting';
      await this.request('update/restartAndUpdate');
    } catch {
      diagnostic('jdownloader.update_retry');
    }
  }

  // --- Local API ---

  /** Calls the local API once JDownloader is ready. */
  call<T>(endpoint: string, params?: unknown[], timeout = 15_000): Promise<T> {
    if (this.state !== 'ready') return Promise.reject(new ProviderError('starting'));
    return this.request<T>(endpoint, params, timeout);
  }

  /** Used by ready listeners, which run just before the engine is announced as ready. */
  async request<T>(endpoint: string, params?: unknown[], timeout = 15_000): Promise<T> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(`http://127.0.0.1:${this.port}/${endpoint}`, {
        method: params ? 'POST' : 'GET',
        headers: params ? { 'Content-Type': 'application/json; charset=UTF-8' } : {},
        body: params && JSON.stringify({ url: '/' + endpoint, id: Date.now(), params }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
      });
      text = await response.text();
    } catch {
      throw new ProviderError('connection');
    }
    if (!response.ok) {
      diagnostic('jdownloader.api_error', { endpoint, status: response.status });
      throw new ProviderError(response.status === 404 ? 'missing' : 'rejected');
    }
    try {
      return (text ? (JSON.parse(text) as { data?: T }).data : undefined) as T;
    } catch {
      throw new ProviderError('response');
    }
  }
}
