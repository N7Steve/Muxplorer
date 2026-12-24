import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { config } from '../src/config';
import { DownloadAccounts } from '../src/download-accounts';
import { DownloadRouting } from '../src/download-routing';
import { ProviderError } from '../src/download-provider';
import type { GopeedDownloadProvider } from '../src/gopeed';
import type { JdRuntime } from '../src/jd-runtime';
import {
  checkOf,
  JDownloaderEngine,
  stateOf,
  type JdCrawledLink,
  type JdDownloadLink,
} from '../src/jdownloader';
import { Store } from '../src/store';

type Handler = (...params: never[]) => unknown;

/** Stands in for JDownloader's local API with the behaviour observed in the real one. */
async function engine(t: TestContext, api: Record<string, Handler>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mux-jd-'));
  const store = new Store(root);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const calls: { endpoint: string; params: unknown[] }[] = [];
  const ready: (() => Promise<void>)[] = [];
  const request = async (endpoint: string, params: unknown[] = []) => {
    calls.push({ endpoint, params });
    const handler = api[endpoint] as ((...args: unknown[]) => unknown) | undefined;
    if (!handler) throw new ProviderError('missing');
    return handler(...params);
  };
  const runtime = {
    call: request,
    request,
    onReady: (listener: () => Promise<void>) => ready.push(listener),
    ready: () => true,
    available: () => true,
    version: () => '1',
    idle: () => Promise.resolve(false),
  } as unknown as JdRuntime;
  const accounts = new DownloadAccounts(store);
  const jd = new JDownloaderEngine(runtime, accounts, store);
  return {
    jd,
    accounts,
    calls,
    store,
    start: () => Promise.all(ready.map((listener) => listener())),
  };
}

const online = (uuid: number, url: string, name = `file-${uuid}.rar`): JdCrawledLink => ({
  uuid,
  url,
  name,
  host: 'files.example',
  bytesTotal: 10,
  availability: 'ONLINE',
});

test('a capture waits for the whole JDownloader job, not for its first links', async (t) => {
  const urls = [1, 2, 3].map((index) => 'https://files.example/' + index);
  let polls = 0;
  const { jd } = await engine(t, {
    'linkgrabberv2/addLinks': () => ({ id: 7 }),
    // The job appears late; its first link is ready long before the others.
    'linkgrabberv2/queryLinkCrawlerJobs': () => {
      polls++;
      if (polls === 1) return [];
      return polls < 5 ? [{ crawling: polls < 3, checking: polls >= 3 }] : [];
    },
    'linkgrabberv2/queryLinks': () =>
      (polls < 5 ? urls.slice(0, 1) : urls).map((url, index) => online(index + 1, url)),
  });
  const items = await jd.crawl(urls);
  assert.deepEqual(
    items.map((item) => [item.source, item.ref, item.check.status]),
    urls.map((url, index) => [url, String(index + 1), 'online']),
  );
});

test('every pasted address gets a result: folders, redirects and unknown pages', async (t) => {
  const folder = 'https://files.example/folder/a';
  const short = 'https://files.example/?abc&af=1';
  const page = 'https://blog.example/post';
  const jobs = new Map<number, JdCrawledLink[]>();
  const { jd, calls } = await engine(t, {
    'linkgrabberv2/addLinks': (({ links, deepDecrypt }: Record<string, unknown>) => {
      const id = jobs.size + 1;
      assert.equal(deepDecrypt === true, links === page);
      jobs.set(
        id,
        deepDecrypt
          ? []
          : [
              online(1, 'https://files.example/x'),
              online(2, 'https://files.example/y'),
              online(3, 'https://files.example/?abc'),
            ],
      );
      return { id };
    }) as Handler,
    'linkgrabberv2/queryLinkCrawlerJobs': () => [{}],
    'linkgrabberv2/queryLinks': (({ jobUUIDs }: { jobUUIDs?: number[] }) =>
      jobUUIDs ? jobs.get(jobUUIDs[0]) : []) as Handler,
    'linkgrabberv2/getDownloadUrls': ((_ids: number[], _packages: number[], [type]: string[]) =>
      type === 'ORIGIN' ? { [short]: [3] } : { [folder]: [1, 2] }) as Handler,
  });
  const items = await jd.crawl([folder, short, page]);
  assert.deepEqual(
    items.map((item) => [item.source, item.ref, item.check.status]),
    [
      [folder, '1', 'online'],
      [folder, '2', 'online'],
      [short, '3', 'online'],
      [page, undefined, 'unknown'],
    ],
  );
  assert.equal(calls.filter((call) => call.endpoint === 'linkgrabberv2/addLinks').length, 2);
});

test('a download starts the captured link itself and belongs to its private folder', async (t) => {
  const id = randomUUID();
  const staging = path.join(os.tmpdir(), 'mux-jd-stage-' + id);
  t.mock.property(config, 'GOPEED_STAGING_DIR', staging);
  t.after(() => rm(staging, { recursive: true, force: true }));
  const packages: { uuid: number; saveTo: string }[] = [];
  let link: JdDownloadLink = { uuid: 5, packageUUID: 9, name: 'a.rar', bytesTotal: 10 };
  let controller = 'STOPPED_STATE';
  const moved: unknown[] = [];
  const { jd } = await engine(t, {
    'downloadsV2/queryPackages': () => packages,
    'downloadsV2/queryLinks': () => [link],
    'linkgrabberv2/queryLinks': () => [{ ...online(5, 'https://files.example/a'), packageUUID: 3 }],
    'linkgrabberv2/queryPackages': () => [{ uuid: 3, name: 'Serie' }],
    'linkgrabberv2/movetoNewPackage': ((...params: unknown[]) => {
      moved.push(...params);
    }) as Handler,
    'linkgrabberv2/setEnabled': () => undefined,
    'linkgrabberv2/moveToDownloadlist': () => {
      packages.push({ uuid: 9, saveTo: moved[3] as string });
    },
    'downloadcontroller/start': () => {
      controller = 'RUNNING';
    },
    'downloadcontroller/getCurrentState': () => controller,
    'captcha/list': () => [],
  });
  assert.equal(await jd.add('https://files.example/a', id, '5'), 'jd-' + id);
  assert.deepEqual(moved, [[5], [], 'Serie', path.join(staging, id, 'Serie')]);

  link = { ...link, enabled: true };
  controller = 'IDLE';
  const [task] = await jd.list();
  assert.deepEqual([task.requestId, task.status], [id, 'pending']);
  // JDownloader's scheduler may stop by itself: pending links start it again.
  assert.equal(controller, 'RUNNING');

  link = {
    ...link,
    advancedStatus: { ConditionalSkipReason: { label: 'Espera', timeout: 60_000 } },
  };
  assert.equal((await jd.get('jd-' + id))?.manual?.state, 'working');
  // Finished in JDownloader but without a file: never reported as done.
  link = { ...link, advancedStatus: { FinalLinkState: { id: 'FINISHED_SHA1' } }, finished: true };
  assert.equal((await jd.get('jd-' + id))?.status, 'failed');
});

test('JDownloader states become clear queue states', () => {
  const kind = (link: Partial<JdDownloadLink>) => stateOf({ uuid: 1, enabled: true, ...link }).kind;
  assert.equal(kind({}), 'pending');
  assert.equal(kind({ running: true }), 'running');
  // The API omits false values.
  assert.equal(kind({ enabled: undefined }), 'paused');
  assert.equal(kind({ finished: true, enabled: undefined }), 'done');
  assert.equal(kind({ advancedStatus: { SkipReason: { id: 'CAPTCHA' } } }), 'failed');
  assert.equal(kind({ advancedStatus: { FinalLinkState: { id: 'OFFLINE' } } }), 'failed');
  const wait = stateOf({
    uuid: 1,
    enabled: true,
    running: true,
    advancedStatus: { PluginProgress: { id: 'WAIT', current: 30_000 } },
  });
  assert.ok(wait.kind === 'waiting' && Date.parse(wait.until!) > Date.now() + 20_000);

  assert.equal(checkOf({ uuid: 1, availability: 'TEMP_UNKNOWN' }).status, 'warning');
  assert.equal(checkOf({ uuid: 1, availability: 'OFFLINE' }).status, 'offline');
  assert.equal(
    checkOf({ uuid: 1, host: 'LinkCrawlerRetry', availability: 'ONLINE' }).status,
    'unknown',
  );
});

test('accounts keep their JDownloader session and report the real login answer', async (t) => {
  let uuid = 100;
  let polls = 0;
  let list: { uuid: number; valid?: boolean; errorType?: string; errorString?: string }[] = [];
  const { jd, accounts, calls, start } = await engine(t, {
    // Wrong credentials look valid until the host answers.
    'accountsV2/listAccounts': () =>
      ++polls < 14
        ? list
        : list.map((item) => ({ ...item, errorType: 'INVALID', errorString: 'Logins wrong' })),
    'accountsV2/addAccount': () => {
      list = [...list, { uuid: ++uuid, valid: true }];
    },
    'accountsV2/removeAccounts': ((ids: number[]) => {
      list = list.filter((item) => !ids.includes(item.uuid));
    }) as Handler,
    'linkgrabberv2/queryLinks': () => [],
    'captcha/list': () => [],
  });
  const [saved] = accounts.save({
    provider: '1fichier-web',
    label: 'Mi cuenta',
    email: 'user@example.org',
    secret: 'pass',
  });
  list = [{ uuid: 1 }];
  await start();
  assert.deepEqual(
    list.map((item) => item.uuid),
    [101],
  );
  // A second start finds the same credentials and must not log in again.
  await start();
  assert.equal(calls.filter((call) => call.endpoint === 'accountsV2/addAccount').length, 1);
  polls = 10;
  assert.deepEqual(await jd.verifyAccount(accounts.get(saved.id)), {
    status: 'invalid',
    message: 'Logins wrong',
  });
  await jd.removeAccount(saved.id);
  assert.equal(list.length, 0);
});

test('each engine fails on its own: torrents never hide web downloads', async (t) => {
  let torrentsDown = false;
  const magnet = 'magnet:?xt=urn:btih:' + 'a'.repeat(40);
  const added: string[] = [];
  const gopeed = {
    list: () =>
      torrentsDown
        ? Promise.reject(new ProviderError('connection'))
        : Promise.resolve([{ id: 'g1', status: 'running', downloaded: 1, speed: 9 }]),
    add: (url: string) => {
      added.push(url);
      return Promise.resolve('g1');
    },
    resolve: () => Promise.reject(new ProviderError('connection')),
  } as unknown as GopeedDownloadProvider;
  const { jd, accounts } = await engine(t, { 'downloadsV2/queryPackages': () => [] });
  const routing = new DownloadRouting(gopeed, accounts, jd);
  assert.equal((await routing.list())[0].speed, 9);
  torrentsDown = true;
  assert.equal((await routing.list())[0].speed, 0);
  assert.match(routing.unavailable('g1')!, /torrents/);
  assert.equal(routing.unavailable('jd-' + randomUUID()), undefined);
  assert.equal(await routing.add(magnet, randomUUID()), 'g1');
  assert.deepEqual(added, [magnet]);
  const { items } = await routing.crawl({ urls: [magnet] });
  assert.equal(items[0].check.status, 'warning');
});
