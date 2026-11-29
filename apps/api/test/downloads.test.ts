import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createCipheriv, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store';
import { Downloads } from '../src/downloads';
import { DownloadPublication } from '../src/download-publication';
import { Files } from '../src/files';
import { Paths, relativePath } from '../src/paths';
import { Processes } from '../src/process';
import { GopeedDownloadProvider, engineDirectory } from '../src/gopeed';
import { HostDownloadError, ProviderError, type EngineTask } from '../src/download-provider';
import { parseHostPage, parseSize } from '../src/download-pages';
import { finalLink, freeDownload, hostWait, type CaptchaRequest } from '../src/download-free';
import { DownloadAccounts } from '../src/download-accounts';
import { DownloadHosts } from '../src/download-hosts';
import { FichierWebsite } from '../src/fichier-website';
import { DownloadRouting } from '../src/download-routing';
import { decryptCnl, jdHostForProvider } from '../src/jdownloader';
import { MegaDownloads } from '../src/mega-downloads';

test('Gopeed v1.9.3 REST contract, credentials, failures and missing tasks', async (t) => {
  const calls: { method: string; path: string; body: unknown }[] = [];
  let fail = 0;
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(Buffer.from(part));
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : null;
    const endpoint = req.url ?? '';
    calls.push({ method: req.method ?? '', path: endpoint, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.headers['x-api-token'] !== 'secret' || fail === 401) {
      res.writeHead(401).end(JSON.stringify({ code: 1001, msg: 'secret' }));
      return;
    }
    if (fail === 1) {
      res.end(JSON.stringify({ code: 0, data: {} }));
      return;
    }
    const data = endpoint.endsWith('/info')
      ? { version: 'v1.9.3' }
      : endpoint.endsWith('/resolve')
        ? { res: fixture('mock').resource }
        : endpoint.endsWith('/tasks') && req.method === 'POST'
          ? 'gopeed-task'
          : endpoint.endsWith('/tasks')
            ? []
            : null;
    res.end(JSON.stringify({ code: endpoint.endsWith('/missing') ? 2001 : 0, data }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const provider = new GopeedDownloadProvider('http://127.0.0.1:' + address.port, 'secret');
  assert.deepEqual(await provider.info(), { version: 'v1.9.3' });
  const id = randomUUID();
  const url = 'https://fixture.invalid/file?private=token';
  assert.equal(await provider.add(url, id), 'gopeed-task');
  assert.deepEqual(calls[1].body, {
    req: { url, labels: { muxplorer: id } },
    opts: { path: engineDirectory(id), extra: { autoExtract: false, autoTorrent: false } },
  });
  assert.deepEqual(await provider.list(), []);
  assert.equal((await provider.resolve(url)).files[0].name, 'fixture.bin');
  assert.equal(await provider.get('missing'), null);
  await provider.pause('gopeed-task');
  await provider.resume('gopeed-task');
  await provider.cancel('gopeed-task');
  assert.deepEqual(
    calls.slice(-3).map((call) => [call.method, call.path]),
    [
      ['PUT', '/api/v1/tasks/gopeed-task/pause'],
      ['PUT', '/api/v1/tasks/gopeed-task/continue'],
      ['DELETE', '/api/v1/tasks/gopeed-task?force=false'],
    ],
  );
  fail = 1;
  await assert.rejects(provider.list(), { kind: 'response' });
  fail = 401;
  await assert.rejects(
    provider.info(),
    (error: ProviderError) => error.kind === 'auth' && !error.message.includes('secret'),
  );
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await assert.rejects(provider.info(), { kind: 'connection' });
});

function fixture(id: string, status: EngineTask['status'] = 'done'): EngineTask {
  return {
    id: 'engine-' + id,
    status,
    requestId: id,
    resource: { name: '', size: 4, files: [{ name: 'fixture.bin', path: '', size: 4 }] },
    downloaded: 4,
    speed: 0,
  };
}

test('download accounts protect credentials and resolve premium links at the corresponding host', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mux-download-accounts-'));
  const store = new Store(root);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const accounts = new DownloadAccounts(store);
  const [fichier] = accounts.save({
    provider: '1fichier',
    label: 'Premium',
    secret: 'private-key',
  });
  assert.deepEqual(Object.keys(fichier).sort(), ['email', 'id', 'label', 'provider']);
  assert.doesNotMatch(store.get('downloadAccounts')!, /private-key/);
  accounts.save({ ...fichier, label: 'Cuenta principal' });
  assert.equal(new DownloadAccounts(store).get(fichier.id).secret, 'private-key');
  const debrid = accounts.save({
    provider: 'real-debrid',
    label: 'Debrid',
    secret: 'private-token',
  })[1];
  const engine = new GopeedDownloadProvider('http://gopeed:9999', 'engine-secret');
  const mega = new MegaDownloads(
    store,
    accounts,
    new DownloadPublication(new Files(new Paths(), new Processes())),
  );
  const routing = new DownloadRouting(engine, mega, accounts);
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit) => {
    switch (new URL(input).hostname) {
      case 'api.1fichier.com':
        assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer private-key');
        assert.equal(JSON.parse(String(init.body)).url, 'https://1fichier.com/?test');
        return Response.json({ status: 'OK', url: 'https://files.example.org/one' });
      case 'api.real-debrid.com':
        assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer private-token');
        assert.equal(String(init.body), 'link=https%3A%2F%2Fhost.example.org%2Ftwo');
        return Response.json({ download: 'https://files.example.org/two' });
      default: {
        assert.equal(new URL(input).host, 'gopeed:9999');
        const { req } = JSON.parse(String(init.body));
        assert.match(req.url, /^https:\/\/files\.example\.org\/(one|two)$/);
        assert.equal(req.extra, undefined);
        return Response.json({ code: 0, data: 'gopeed-task' });
      }
    }
  });
  assert.throws(
    () => routing.validate('https://mega.nz/file/example#key', fichier.id),
    /no admite/,
  );
  assert.equal(
    await routing.add('https://1fichier.com/?test', randomUUID(), fichier.id),
    'gopeed-task',
  );
  assert.equal(
    await routing.add('https://host.example.org/two', randomUUID(), debrid.id),
    'gopeed-task',
  );
  accounts.remove(fichier.id);
  assert.throws(() => routing.validate('https://1fichier.com/?test', fichier.id), /ya no existe/);
});

test('1fichier distinguishes authentication errors, access restrictions and rate limits', async (t) => {
  const hosts = new DownloadHosts();
  const account = {
    id: randomUUID(),
    label: '1fichier fixture',
    provider: '1fichier' as const,
    secret: 'fixture-api-key',
  };
  let response = Response.json({ status: 'OK' });
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async (input: URL | string, init: RequestInit) => {
      assert.equal(new URL(input).hostname, 'api.1fichier.com');
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture-api-key');
      return response.clone();
    },
  );
  assert.equal(await hosts.verify(account), 'connected');
  response = Response.json({ status: 'KO', message: 'Not authenticated #247' }, { status: 401 });
  assert.equal(await hosts.verify(account), 'invalid');
  response = new Response('Forbidden', { status: 403 });
  assert.equal(await hosts.verify(account), 'restricted');
  response = Response.json({ status: 'KO', message: 'Too many requests' }, { status: 429 });
  assert.equal(await hosts.verify(account), 'rate-limited');
  await assert.rejects(
    hosts.direct(new URL('https://1fichier.com/?fixture'), account, true),
    /limitó las solicitudes/,
  );
  assert.equal(fetch.mock.callCount(), 5);
});

test('1fichier web login uses a scoped session to resolve a download form', async (t) => {
  const website = new FichierWebsite();
  const account = {
    id: randomUUID(),
    label: 'Web',
    provider: '1fichier-web' as const,
    email: 'test@example.org',
    secret: 'web password',
  };
  const source = new URL('https://1fichier.com/?abcde');
  const direct = 'https://cdn.1fichier.com/ticket/file.bin';
  const fetch = t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(input.hostname, '1fichier.com');
    assert.equal(init.redirect, 'manual');
    assert.equal(headers.has('Authorization'), false);
    if (input.pathname === '/login.pl' && init.method === 'GET')
      return new Response('<form></form>');
    if (input.pathname === '/login.pl') {
      const form = init.body as URLSearchParams;
      assert.equal(form.get('mail'), account.email);
      assert.equal(form.get('pass'), account.secret);
      assert.equal(form.has('purge'), false);
      assert.equal(form.has('lt'), false);
      return new Response(null, {
        status: 302,
        headers: {
          Location: '/console/index.pl',
          'Set-Cookie': 'SID=test-session; Path=/; Secure; HttpOnly',
        },
      });
    }
    assert.equal(headers.get('Cookie'), 'SID=test-session');
    if (input.pathname === '/console/index.pl')
      return new Response('<a href="/logout.pl">Logout</a>');
    if (init.method === 'GET')
      return new Response(
        '<form method="post" action="/?abcde"><input type="hidden" name="token" value="A&amp;B" /><input type="submit" value="Download"></form>',
      );
    assert.equal(input.href, source.href);
    assert.equal((init.body as URLSearchParams).get('did'), '1');
    assert.equal((init.body as URLSearchParams).get('token'), 'A&B');
    return new Response(null, { status: 302, headers: { Location: direct } });
  });
  assert.equal(await website.verify(account), 'connected');
  assert.deepEqual(await website.direct(source, account), { link: direct });
  assert.equal(fetch.mock.callCount(), 5);
  await assert.rejects(
    website.direct(new URL('https://1fichier.com.evil.test/?abcde'), account),
    /enlace/,
  );
  assert.equal(fetch.mock.callCount(), 5);
});

test('1fichier web login recognizes a two-factor prompt', async (t) => {
  const website = new FichierWebsite();
  t.mock.method(
    globalThis,
    'fetch',
    async (_input: URL, init: RequestInit) =>
      new Response(init.method === 'POST' ? '<form><input name="tfa"></form>' : '<form></form>'),
  );
  assert.equal(
    await website.verify({
      id: randomUUID(),
      label: 'Web',
      provider: '1fichier-web',
      email: 'test@example.org',
      secret: 'fixture',
    }),
    'two-factor',
  );
});

test('checks new accounts and routes a mixed set of links independently', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mux-download-hosts-'));
  const store = new Store(root);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const accounts = new DownloadAccounts(store);
  const engine = new GopeedDownloadProvider('http://gopeed:9999', 'engine-secret');
  const routing = new DownloadRouting(
    engine,
    new MegaDownloads(
      store,
      accounts,
      new DownloadPublication(new Files(new Paths(), new Processes())),
    ),
    accounts,
  );
  const links = [
    'https://rapidgator.net/file/123/Movie.part1.rar.html',
    'https://nitroflare.com/view/1AB/Movie.part2.rar',
    'https://www.terabox.com/s/1share',
    'https://katfile.com/abcdefghijkl',
    'https://supported.example.org/share',
    'https://standalone.example.org/local',
  ];
  const transfers: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit) => {
    const url = new URL(input);
    // Links of hosts without an adapter are probed once as web pages.
    if (init.redirect === 'manual' && url.hostname.endsWith('example.org'))
      return new Response('binary', { headers: { 'Content-Type': 'application/octet-stream' } });
    assert.equal(init.redirect, 'error');
    switch (url.hostname) {
      case 'rapidgator.net':
        if (url.pathname.endsWith('/login')) {
          assert.equal(url.searchParams.get('password'), 'premium-password');
          return Response.json({ status: 200, response: { token: 'session-test' } });
        }
        assert.equal(url.searchParams.get('token'), 'session-test');
        return Response.json({
          status: 200,
          response: url.pathname.endsWith('/file/info')
            ? { file: { name: 'Movie.part1.rar', size: 12 } }
            : { download_url: 'https://cdn.example.org/rapid' },
        });
      case 'nitroflare.com':
        if (url.pathname.endsWith('/getFileInfo'))
          return Response.json({
            result: {
              files: {
                [url.searchParams.get('files')!]: {
                  status: 'online',
                  name: 'Movie.part2.rar',
                  size: 12,
                },
              },
            },
          });
        if (url.pathname.endsWith('/getKeyInfo')) {
          assert.equal(url.searchParams.get('premiumKey'), 'nitro-key');
          return Response.json({ result: { status: 'active' } });
        }
        if (url.searchParams.get('file') === 'CHALLENGE')
          return Response.json({ type: 'error', code: 12 });
        return Response.json({ result: { url: 'https://cdn.example.org/nitro' } });
      case 'www.terabox.com':
        assert.equal(url.searchParams.get('access_tokens'), 'open-token');
        if (url.pathname.endsWith('/uinfo')) return Response.json({ errno: 0, uk: '1' });
        if (url.pathname.endsWith('/share/list'))
          return Response.json({
            errno: 0,
            uk: '1',
            shareid: '2',
            list: [{ fs_id: 3, server_filename: 'tera.bin', isdir: 0, size: 8 }],
          });
        assert.equal(url.searchParams.get('fid_list'), '[3]');
        return Response.json({ errno: 0, list: [{ dlink: 'https://cdn.example.org/tera' }] });
      case 'katfile.com':
        if (url.searchParams.get('key') === 'bad-key')
          return Response.json({
            status: 400,
            msg: 'Invalid key',
          });
        if (url.pathname.endsWith('/account/info'))
          return Response.json({ status: 200, result: {} });
        return Response.json({
          msg: 'OK',
          result: { url: 'https://cdn.example.org/kat', size: 12 },
        });
      case 'api.real-debrid.com':
        if (url.pathname.endsWith('/user')) return Response.json({ username: 'test' });
        if (url.pathname.endsWith('/hosts/domains'))
          return Response.json(['supported.example.org']);
        assert.equal(new URLSearchParams(String(init.body)).get('link'), links[4]);
        return Response.json({ download: 'https://cdn.example.org/debrid' });
      case 'gopeed': {
        const link = JSON.parse(String(init.body)).req.url;
        if (url.pathname.endsWith('/resolve')) {
          if (link.endsWith('/missing'))
            return Response.json({
              code: 1000,
              msg: 'http request fail, code:404',
              data: null,
            });
          return Response.json({ code: 0, data: { res: fixture('fixture').resource } });
        }
        transfers.push(link);
        return Response.json({ code: 0, data: 'gopeed-task' });
      }
      default:
        throw new Error('Unexpected request: ' + url.hostname);
    }
  });
  const email = 'fixture@example.org';
  const providers = [
    { provider: 'rapidgator', email, secret: 'premium-password' },
    { provider: 'nitroflare', email, secret: 'nitro-key' },
    { provider: 'terabox', secret: 'open-token' },
    { provider: 'katfile', secret: 'kat-key' },
    { provider: 'real-debrid', secret: 'rd-token' },
  ] as const;
  for (const provider of providers) {
    const list = await routing.saveAccount({ ...provider, label: provider.provider });
    assert.equal(list.at(-1)?.status, 'connected');
    assert.ok(list.at(-1)?.checkedAt);
    assert.equal('secret' in list.at(-1)!, false);
  }
  const invalid = await routing.saveAccount({
    provider: 'katfile',
    label: 'Invalid',
    secret: 'bad-key',
  });
  assert.equal(invalid.at(-1)?.status, 'invalid');
  assert.equal((await routing.check(links[0])).name, 'Movie.part1.rar');
  assert.equal((await routing.check(links[1])).name, 'Movie.part2.rar');
  const challenge = await routing.check('https://nitroflare.com/view/CHALLENGE');
  assert.equal(challenge.status, 'online');
  assert.match(challenge.message ?? '', /CAPTCHA/);
  assert.equal((await routing.check('https://standalone.example.org/missing')).status, 'offline');
  for (const link of links) await routing.add(link, randomUUID());
  assert.deepEqual(transfers, [
    'https://cdn.example.org/rapid',
    'https://cdn.example.org/nitro',
    'https://cdn.example.org/tera',
    'https://cdn.example.org/kat',
    'https://cdn.example.org/debrid',
    links[5],
  ]);
});

test('deduplicates concurrent submissions and reconciles an uncertain POST after restart', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mux-downloads-'));
  class IsolatedVolume extends DownloadPublication {
    override async staging() {
      return root;
    }
    override async cleanPrepared() {}
  }
  const files = new IsolatedVolume(new Files(new Paths(), new Processes()));
  const tasks = new Map<string, EngineTask>();
  let requests = 0;
  let offline = false;
  const provider = {
    async info() {
      return { version: '1.9.3' };
    },
    async list() {
      if (offline) throw new ProviderError('connection');
      return [...tasks.values()];
    },
    async get(id: string) {
      return tasks.get(id) ?? null;
    },
    async add(_url: string, id: string) {
      requests++;
      const task = fixture(id, 'running');
      tasks.set(task.id, task);
      throw new ProviderError('connection');
    },
    async pause(id: string) {
      tasks.get(id)!.status = 'paused';
    },
    async resume(id: string) {
      tasks.get(id)!.status = 'running';
    },
    async cancel(id: string) {
      tasks.delete(id);
    },
    async remove(id: string) {
      tasks.delete(id);
    },
  };
  let store = new Store(root);
  let service = new Downloads(store, files, provider, 'http://engine', 'token');
  await service.refresh();
  const link = { id: randomUUID(), url: 'https://fixture.invalid/asset?secret=omitted' };
  const other = { ...link, id: randomUUID() };
  const submitted = await Promise.all([service.add([link]), service.add([other])]);
  assert.deepEqual(submitted, [{ ids: [link.id] }, { ids: [link.id] }]);
  assert.equal(requests, 1);
  await service.onModuleDestroy();
  store.close();
  store = new Store(root);
  service = new Downloads(store, files, provider, 'http://engine', 'token');
  t.after(async () => {
    await service.onModuleDestroy();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await service.refresh();
  assert.equal(service.get(link.id).status, 'running');
  assert.doesNotMatch(
    JSON.stringify(store.db.prepare('SELECT data FROM downloads').all()),
    /omitted/,
  );
  offline = true;
  await service.refresh();
  assert.equal(service.status().status, 'unavailable');
  assert.equal(service.get(link.id).status, 'running');
  await assert.rejects(service.command(link.id, 'pause'), /conectar/);
  offline = false;
  await service.refresh();
  await service.command(link.id, 'pause');
  await service.refresh();
  assert.equal(service.get(link.id).status, 'paused');
  await service.command(link.id, 'resume');
  await service.refresh();
  await service.command(link.id, 'cancel');
  await service.refresh();
  assert.equal(service.get(link.id).status, 'cancelled');
  assert.equal(tasks.size, 0);
  assert.ok(!(await readdir(root)).includes(link.id));
  await service.command(link.id, 'remove');
  await service.refresh();
  assert.equal(service.list(0, 30).total, 0);
});

test('publication rejects traversal and reserved paths', () => {
  for (const name of ['../../plex', '/etc', 'sub\\escape', 'sub/.muxplorer-work'])
    assert.throws(() => relativePath(name));
});

test(
  'Linux publication verifies a tree, handles collisions and recovers an interrupted commit',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'mux-download-publish-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const downloads = path.join(root, 'downloads');
    const plex = path.join(root, 'plex');
    const staging = path.join(root, 'staging');
    await Promise.all([downloads, plex, staging].map((item) => mkdir(item)));
    class TestFiles extends Files {
      override async renameExclusive(from: string, to: string) {
        await rename(from, to);
      }
    }
    const files = new TestFiles(new Paths({ downloads, plex }), new Processes());
    const publication = new DownloadPublication(files, staging);
    await assert.rejects(new DownloadPublication(files, downloads).staging());
    const id = randomUUID();
    await publication.createStage(id);
    const task = fixture(id);
    const dir = path.join(staging, id, 'Package');
    await mkdir(path.join(dir, 'nested'), { recursive: true });
    await writeFile(path.join(dir, 'nested', 'first.txt'), 'one');
    await writeFile(path.join(dir, 'second.txt'), 'two');
    await mkdir(path.join(downloads, 'Package'));
    await writeFile(path.join(downloads, 'Package', 'original.txt'), 'original');
    task.resource = {
      name: 'Package',
      size: 6,
      files: [
        { name: 'first.txt', path: 'nested', size: 3 },
        { name: 'second.txt', path: '', size: 3 },
      ],
    };
    assert.deepEqual(
      (await files.list({ root: 'downloads', path: '' })).map((item) => item.name),
      ['Package'],
    );
    const prepared = await publication.prepare(id, task);
    let saved = prepared;
    await assert.rejects(
      publication.commit(
        id,
        prepared,
        (plan) => {
          saved = plan;
        },
        () => {
          throw new Error('crash after rename');
        },
      ),
      /crash after rename/,
    );
    assert.equal(saved.target, 'Package (2)');
    const restarted = new DownloadPublication(files, staging);
    await restarted.commit(
      id,
      saved,
      () => assert.fail('must not rename twice'),
      (name) => assert.equal(name, saved.target),
    );
    assert.equal(
      await readFile(path.join(downloads, 'Package', 'original.txt'), 'utf8'),
      'original',
    );
    assert.equal(
      await readFile(path.join(downloads, saved.target, 'nested', 'first.txt'), 'utf8'),
      'one',
    );
    assert.equal(await readFile(path.join(downloads, saved.target, 'second.txt'), 'utf8'), 'two');
    assert.ok(await restarted.result(saved.target, saved.identity));
    await rename(path.join(downloads, saved.target), path.join(downloads, 'Moved'));
    assert.equal(await restarted.result(saved.target, saved.identity), null);
    await assert.rejects(
      restarted.commit(
        id,
        saved,
        () => {},
        () => assert.fail(),
      ),
      /interrumpida/,
    );

    task.resource.files[0].path = '../nested';
    await assert.rejects(publication.prepare(id, task), /Ruta no válida/);
    task.resource.files[0].path = 'nested';
    const second = path.join(dir, 'second.txt');
    await rm(second);
    await assert.rejects(publication.prepare(id, task), { code: 'ENOENT' });
    await symlink(path.join(downloads, 'Moved', 'second.txt'), second);
    await assert.rejects(publication.prepare(id, task), { code: 'ELOOP' });
    assert.deepEqual(
      await readdir(downloads).then((names) =>
        names.filter((name) => !name.startsWith('.muxplorer-')).sort(),
      ),
      ['Moved', 'Package'],
    );
  },
);

test('list exposes group and action counts and bulk executes safe batch commands', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mux-downloads-bulk-'));
  class IsolatedVolume extends DownloadPublication {
    override async staging() {
      return root;
    }
    override async cleanPrepared() {}
  }
  const files = new IsolatedVolume(new Files(new Paths(), new Processes()));
  const tasks = new Map<string, EngineTask>();
  const provider = {
    async info() {
      return { version: '1.9.3' };
    },
    async list() {
      return [...tasks.values()];
    },
    async get(id: string) {
      return tasks.get(id) ?? null;
    },
    async add(_url: string, id: string) {
      const task = fixture(id, 'running');
      tasks.set(task.id, task);
      return task.id;
    },
    async pause(id: string) {
      tasks.get(id)!.status = 'paused';
    },
    async resume(id: string) {
      tasks.get(id)!.status = 'running';
    },
    async cancel(id: string) {
      tasks.delete(id);
    },
    async remove(id: string) {
      tasks.delete(id);
    },
  };
  const store = new Store(root);
  const service = new Downloads(store, files, provider, 'http://engine', 'token');
  t.after(async () => {
    await service.onModuleDestroy();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await service.refresh();
  const first = randomUUID();
  const second = randomUUID();
  await service.add([
    { id: first, url: 'https://fixture.invalid/one.bin' },
    { id: second, url: 'https://fixture.invalid/two.bin' },
  ]);
  await service.refresh();

  let page = service.list(0, 30);
  assert.equal(page.counts?.all, 2);
  assert.equal(page.counts?.active, 2);
  assert.equal(page.counts?.pausable, 2);
  assert.equal(page.counts?.resumable, 0);
  assert.equal(page.counts?.clearable, 0);

  assert.deepEqual(await service.bulk({ scope: 'all', action: 'pause' }), {
    ok: 2,
    skipped: 0,
    failed: 0,
  });
  await service.refresh();
  page = service.list(0, 30);
  assert.equal(page.counts?.paused, 2);
  assert.equal(page.counts?.resumable, 2);

  assert.deepEqual(await service.bulk({ scope: 'ids', ids: [first], action: 'resume' }), {
    ok: 1,
    skipped: 0,
    failed: 0,
  });
  await service.refresh();
  assert.equal(service.get(first).status, 'running');
  assert.equal(service.get(second).status, 'paused');

  assert.deepEqual(await service.bulk({ scope: 'ids', ids: [second], action: 'cancel' }), {
    ok: 1,
    skipped: 0,
    failed: 0,
  });
  await service.refresh();
  page = service.list(0, 30);
  assert.equal(page.counts?.cancelled, 1);
  assert.equal(page.counts?.clearable, 1);

  assert.deepEqual(await service.bulk({ scope: 'all', action: 'clear-finished' }), {
    ok: 1,
    skipped: 0,
    failed: 0,
  });
  await service.refresh();
  page = service.list(0, 30);
  assert.equal(page.counts?.all, 1);
  assert.equal(page.counts?.cancelled, 0);
});

const xfsPage = (name: string) => `<!doctype html><html><head>
<title>Download ${name} (104.9 MB) - KatFile</title></head><body>
<form method="POST"><input type="hidden" name="op" value="download1">
<input type="hidden" name="fname" value="${name}">
<div class="cf-turnstile"></div>
<button name="method_free" value="1">SLOW SPEED DOWNLOAD</button></form></body></html>`;
const removedPage = `<!doctype html><html><head><title>Download</title></head><body>
<div class="removed-wrap"><img src="/images/404-remove.png" alt="File has been removed"></div>
</body></html>`;

test('file host pages expose name, size, removals and anti-bot challenges', () => {
  assert.deepEqual(parseHostPage(xfsPage('Movie.4K.part16.rar')), {
    name: 'Movie.4K.part16.rar',
    total: 109995622,
    offline: false,
    challenge: false,
    hoster: true,
    premiumOnly: false,
  });
  assert.equal(parseHostPage(removedPage).offline, true);
  assert.equal(parseHostPage('<title>Just a moment...</title><body></body>').challenge, true);
  const rapid = parseHostPage(
    '<title>Download file Show - S01E01.mkv | Rapidgator</title>' +
      '<body>Downloading: Show - S01E01.mkv File size: <strong>1.5 GB</strong></body>',
  );
  assert.equal(rapid.name, 'Show - S01E01.mkv');
  assert.equal(rapid.total, 1610612736);
  assert.equal(parseSize('700 KB'), 716800);
  assert.equal(parseHostPage('<title>Blog post</title><body>Hello</body>').name, undefined);
});

test('free host links are confirmed and wait for a manual CAPTCHA', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mux-download-free-'));
  const store = new Store(root);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const accounts = new DownloadAccounts(store);
  const routing = new DownloadRouting(
    new GopeedDownloadProvider('http://gopeed:9999', 'engine-secret'),
    new MegaDownloads(
      store,
      accounts,
      new DownloadPublication(new Files(new Paths(), new Processes())),
    ),
    accounts,
  );
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(input);
    const html = (body: string) =>
      new Response(body, { headers: { 'Content-Type': 'text/html ; charset=UTF-8' } });
    if (url.hostname === 'katfile.com') {
      assert.match(String(new Headers(init.headers).get('user-agent')), /Mozilla/);
      if (url.pathname === '/abcdefghijkl') return html(xfsPage('Movie.part16.rar'));
      return html(removedPage);
    }
    if (url.hostname === '1fichier.com') {
      assert.equal(url.pathname, '/check_links.pl');
      return new Response('https://1fichier.com/?abc;Movie.mkv;4096\n');
    }
    if (url.hostname === 'files.example.net') return html(xfsPage('Other.part1.rar'));
    throw new Error('Unexpected request: ' + url.href);
  });

  const kat = await routing.check('https://katfile.com/abcdefghijkl');
  assert.equal(kat.status, 'online');
  assert.equal(kat.name, 'Movie.part16.rar');
  assert.equal(kat.total, 109995622);
  assert.match(kat.message ?? '', /CAPTCHA/);
  assert.equal((await routing.check('https://katfile.com/zzzzzzzzzzzz')).status, 'offline');
  const fichier = await routing.check('https://1fichier.com/?abc');
  assert.equal(fichier.status, 'online');
  assert.equal(fichier.total, 4096);
  assert.equal((await routing.check('https://files.example.net/xyz')).name, 'Other.part1.rar');

  for (const link of ['https://katfile.com/abcdefghijkl', 'https://files.example.net/xyz'])
    await assert.rejects(
      routing.add(link, randomUUID()),
      (error) => error instanceof HostDownloadError && error.manual,
    );
  await assert.rejects(
    routing.add('https://katfile.com/zzzzzzzzzzzz', randomUUID()),
    (error) => error instanceof HostDownloadError && !error.manual && error.status === 'offline',
  );
});

test('manual downloads continue with the final link pasted or sent from the browser', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mux-downloads-manual-'));
  class IsolatedVolume extends DownloadPublication {
    override async staging() {
      return root;
    }
    override async cleanPrepared() {}
  }
  const files = new IsolatedVolume(new Files(new Paths(), new Processes()));
  const tasks = new Map<string, EngineTask>();
  const queued: string[] = [];
  let blocked = true;
  const provider = {
    async info() {
      return { version: '1.9.3' };
    },
    async list() {
      return [...tasks.values()];
    },
    async get(id: string) {
      return tasks.get(id) ?? null;
    },
    async add(url: string, id: string) {
      if (url.includes('katfile.com') && blocked)
        throw new HostDownloadError('Descarga gratuita.', 'captcha', true);
      return this.addManual(url, id);
    },
    async addManual(url: string, id: string) {
      queued.push(url);
      const task = fixture(id, 'running');
      tasks.set(task.id, task);
      return task.id;
    },
    async pause() {},
    async resume() {},
    async cancel(id: string) {
      tasks.delete(id);
    },
    async remove(id: string) {
      tasks.delete(id);
    },
  };
  const store = new Store(root);
  const service = new Downloads(store, files, provider, 'http://engine', 'token');
  t.after(async () => {
    await service.onModuleDestroy();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await service.refresh();
  const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
  await service.add([
    { id: first, url: 'https://katfile.com/aaaaaaaaaaaa', name: 'Movie.part1.rar' },
    { id: second, url: 'https://katfile.com/bbbbbbbbbbbb', name: 'Movie.part2.rar' },
    { id: third, url: 'https://katfile.com/cccccccccccc', name: 'Movie.part3.rar' },
  ]);
  const task = service.get(first);
  assert.equal(task.status, 'manual');
  assert.equal(task.manual?.url, 'https://katfile.com/aaaaaaaaaaaa');
  assert.equal(task.manual?.host, 'katfile.com');
  // Without a server-side flow the download falls back to the browser.
  assert.equal(task.manual?.state, 'browser');
  assert.equal(task.manual?.message, 'Descarga gratuita.');
  assert.deepEqual(task.actions, ['retry', 'remove']);
  assert.equal(service.list(0, 30).counts?.manual, 1);
  assert.equal(service.list(0, 30, 'manual').total, 1);
  assert.equal(service.list(0, 30).groups[0].missing, 3);

  // Adding the same link again reuses the waiting entry.
  assert.deepEqual(
    await service.add([{ id: randomUUID(), url: 'https://katfile.com/aaaaaaaaaaaa' }]),
    { ids: [first] },
  );
  await assert.rejects(
    service.complete(first, 'https://www.katfile.com/aaaaaaaaaaaa/'),
    /página del proveedor/,
  );
  await service.complete(first, 'https://s1.katfile.com/d/token/Movie.part1.rar');
  await service.refresh();
  assert.equal(service.get(first).status, 'running');
  assert.equal(service.get(first).manual, undefined);

  assert.deepEqual(
    await service.handoff('https://katfile.com/bbbbbbbbbbbb', [
      'https://s2.katfile.com/d/token/Movie.part2.rar',
      'https://s2.katfile.com/d/token/Unrelated.zip',
    ]),
    { completed: 1, unmatched: 1 },
  );
  assert.equal(service.get(second).status, 'running');

  blocked = false;
  await service.command(third, 'retry');
  await service.refresh();
  assert.equal(service.get(third).status, 'running');
  assert.deepEqual(queued, [
    'https://s1.katfile.com/d/token/Movie.part1.rar',
    'https://s2.katfile.com/d/token/Movie.part2.rar',
    'https://katfile.com/cccccccccccc',
  ]);
  assert.doesNotMatch(
    JSON.stringify(store.db.prepare('SELECT data FROM downloads').all()),
    /katfile\.com\/[abc]{12}/,
  );
});

test('free downloads follow XFileSharing forms, solve text CAPTCHA and honour waits', async (t) => {
  assert.equal(
    hostWait('<strong>You have to wait 1 hour, 55 minutes, 58 seconds till next download</strong>'),
    (3600 + 55 * 60 + 58) * 1000,
  );
  assert.equal(hostWait('Do not want to wait? <a>Premium</a>'), undefined);
  assert.equal(
    finalLink(
      '<a href="https://katfile.com/?op=payments">Premium</a>' +
        '<a id="dlink" href="https://s5088.katfile.com:183/d/abcdefghijklmnopqrstuvwx/Movie.part1.rar">Slow</a>',
      new URL('https://katfile.com/abc'),
    ),
    'https://s5088.katfile.com:183/d/abcdefghijklmnopqrstuvwx/Movie.part1.rar',
  );

  const posts: Record<string, string>[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(input);
    assert.equal(url.hostname, 'files.example.net');
    assert.equal(init.redirect, 'manual');
    const html = (body: string, cookie?: string) =>
      new Response(body, {
        headers: {
          'Content-Type': 'text/html',
          ...(cookie ? { 'Set-Cookie': cookie + '; path=/' } : {}),
        },
      });
    if (!init.body) return html(xfsPage('Movie.part1.rar'), 'xfss=session');
    assert.match(String(new Headers(init.headers).get('cookie')), /xfss=session/);
    const fields = Object.fromEntries(new URLSearchParams(String(init.body)));
    posts.push(fields);
    if (fields.op === 'download1')
      return html(`<form method="POST" action=""><input type="hidden" name="op" value="download2">
        <input type="hidden" name="id" value="abc"><input type="hidden" name="rand" value="r1">
        <input type="hidden" name="device_id" value="">
        <div style="display:none" class="alert">Script quote: till next download</div>
        <div><span style="position:absolute;padding-left:40px">3</span><span style="position:absolute;padding-left:4px">7</span><span style="position:absolute;padding-left:22px">1</span></div>
        <input type="text" name="code"><button name="method_free" value="1">Download</button></form>`);
    return new Response(null, {
      status: 302,
      headers: { Location: 'https://s1.files.example.net/d/token/Movie.part1.rar' },
    });
  });
  const io = {
    signal: new AbortController().signal,
    status() {},
    async captcha(): Promise<string> {
      throw new Error('No CAPTCHA expected');
    },
  };
  assert.equal(
    await freeDownload(new URL('https://files.example.net/abc'), io),
    'https://s1.files.example.net/d/token/Movie.part1.rar',
  );
  assert.equal(posts[0].method_free, '1');
  assert.equal(posts[1].code, '713');
  assert.equal(posts[1].rand, 'r1');
  assert.match(posts[1].device_id, /^[0-9a-f-]{36}$/);
});

test('free downloads ask the browser for widget CAPTCHA tokens on the host origin', async (t) => {
  const posts: Record<string, string>[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: URL | string, init: RequestInit = {}) => {
    const html = (body: string) => new Response(body, { headers: { 'Content-Type': 'text/html' } });
    if (!init.body)
      return html(`<form method="POST"><input type="hidden" name="op" value="download2">
        <input type="hidden" name="id" value="abc">
        <div class="cf-turnstile" data-sitekey="0x4AAA" data-action="download"></div></form>`);
    posts.push(Object.fromEntries(new URLSearchParams(String(init.body))));
    return html('<a href="https://dl.files.example.net/c123456">Click here to download</a>');
  });
  const asked: CaptchaRequest[] = [];
  const link = await freeDownload(new URL('https://files.example.net/abc'), {
    signal: new AbortController().signal,
    status() {},
    async captcha(challenge) {
      asked.push(challenge);
      return 'token-1';
    },
  });
  assert.equal(link, 'https://dl.files.example.net/c123456');
  assert.deepEqual(asked, [
    {
      type: 'turnstile',
      sitekey: '0x4AAA',
      origin: 'https://files.example.net',
      action: 'download',
      cdata: undefined,
    },
  ]);
  assert.equal(posts[0]['cf-turnstile-response'], 'token-1');
});

test('the queue shows a pending CAPTCHA and continues when it is answered', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mux-downloads-captcha-'));
  class IsolatedVolume extends DownloadPublication {
    override async staging() {
      return root;
    }
    override async cleanPrepared() {}
  }
  const files = new IsolatedVolume(new Files(new Paths(), new Processes()));
  const tasks = new Map<string, EngineTask>();
  const queued: string[] = [];
  const provider = {
    async info() {
      return { version: '1.9.3' };
    },
    async list() {
      return [...tasks.values()];
    },
    async get(id: string) {
      return tasks.get(id) ?? null;
    },
    async add(): Promise<string> {
      throw new HostDownloadError('Descarga gratuita.', 'captcha', true);
    },
    async addManual(url: string, id: string) {
      queued.push(url);
      const task = fixture(id, 'running');
      tasks.set(task.id, task);
      return task.id;
    },
    async free(_url: string, io: FreeFlowIOLike) {
      io.status('Cuenta atrás del proveedor.', Date.now() + 30_000);
      const token = await io.captcha({
        type: 'recaptcha',
        sitekey: 'site-key',
        origin: 'https://files.example.net',
      });
      assert.equal(token, 'token-2');
      return 'https://s1.files.example.net/d/token/Movie.mkv';
    },
    async pause() {},
    async resume() {},
    async cancel(id: string) {
      tasks.delete(id);
    },
    async remove(id: string) {
      tasks.delete(id);
    },
  };
  const store = new Store(root);
  const service = new Downloads(store, files, provider, 'http://engine', 'token');
  t.after(async () => {
    await service.onModuleDestroy();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await service.refresh();
  const id = randomUUID();
  await service.add([{ id, url: 'https://files.example.net/abc', name: 'Movie.mkv' }]);
  let manual = service.get(id).manual;
  for (let attempt = 0; manual?.state !== 'captcha' && attempt < 50; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    manual = service.get(id).manual;
  }
  assert.equal(manual?.state, 'captcha');
  assert.equal(manual?.captcha?.type, 'recaptcha');
  assert.equal(manual?.captcha?.sitekey, 'site-key');
  assert.throws(() => service.answer(id, randomUUID(), 'x'), /ya no está pendiente/);
  service.answer(id, manual!.captcha!.id, 'token-2');
  for (let attempt = 0; !queued.length && attempt < 50; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  await service.refresh();
  assert.deepEqual(queued, ['https://s1.files.example.net/d/token/Movie.mkv']);
  assert.equal(service.get(id).status, 'running');
});

type FreeFlowIOLike = Parameters<typeof freeDownload>[1];

test('the queue runs downloads by priority and order within the active limit', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mux-downloads-queue-'));
  class IsolatedVolume extends DownloadPublication {
    override async staging() {
      return root;
    }
    override async cleanPrepared() {}
  }
  const files = new IsolatedVolume(new Files(new Paths(), new Processes()));
  const tasks = new Map<string, EngineTask>();
  const provider = {
    async info() {
      return { version: '1.9.3' };
    },
    async list() {
      return [...tasks.values()].map((task) => ({ ...task }));
    },
    async get(id: string) {
      return tasks.get(id) ?? null;
    },
    async add(_url: string, id: string) {
      const task = fixture(id, 'running');
      tasks.set(task.id, task);
      return task.id;
    },
    async pause(id: string) {
      tasks.get(id)!.status = 'paused';
    },
    async resume(id: string) {
      tasks.get(id)!.status = 'running';
    },
    async cancel(id: string) {
      tasks.delete(id);
    },
    async remove(id: string) {
      tasks.delete(id);
    },
  };
  const store = new Store(root);
  const service = new Downloads(store, files, provider, 'http://engine', 'token');
  t.after(async () => {
    await service.onModuleDestroy();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await service.refresh();
  service.setMaxActive(2);
  const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await service.add(ids.map((id, index) => ({ id, url: `https://fixture.invalid/${index}.bin` })));
  await service.refresh();
  const states = () =>
    ids.map((id) => (service.get(id).queued ? 'queued' : service.get(id).status));
  assert.deepEqual(states(), ['running', 'running', 'queued', 'queued']);
  assert.deepEqual(service.get(ids[2]).actions, ['pause', 'cancel']);
  assert.deepEqual(
    service.list(0, 30).groups.map((group) => [group.tasks[0].id, group.position]),
    ids.map((id, index) => [id, index + 1]),
  );

  await service.move([ids[3]], 'top');
  await service.refresh();
  assert.deepEqual(states(), ['running', 'queued', 'queued', 'running']);

  await service.prioritize([ids[2]], 'high');
  await service.refresh();
  assert.deepEqual(states(), ['queued', 'queued', 'running', 'running']);
  assert.deepEqual(
    service.list(0, 30).groups.map((group) => group.tasks[0].id),
    [ids[2], ids[3], ids[0], ids[1]],
  );
  // Moving stays within the priority band: the high-priority download remains first.
  await service.move([ids[1]], 'top');
  assert.deepEqual(
    service.list(0, 30).groups.map((group) => group.tasks[0].id),
    [ids[2], ids[1], ids[3], ids[0]],
  );
  await service.move([ids[1]], 'down');
  assert.deepEqual(
    service.list(0, 30).groups.map((group) => group.tasks[0].id),
    [ids[2], ids[3], ids[1], ids[0]],
  );

  // A user pause takes a queued download out of the scheduler.
  await service.refresh();
  await service.command(ids[0], 'pause');
  await service.refresh();
  assert.equal(service.get(ids[0]).status, 'paused');
  assert.equal(service.get(ids[0]).queued, undefined);
  assert.deepEqual(service.get(ids[0]).actions, ['resume', 'cancel']);

  // Links added together form one package that lists and moves as a unit.
  const pkg = { id: randomUUID(), name: 'Temporada 1' };
  const members = [randomUUID(), randomUUID()];
  await service.add(
    members.map((id, index) => ({
      id,
      url: `https://fixture.invalid/s01e0${index}.mkv`,
      package: pkg,
    })),
  );
  await service.refresh();
  const packaged = service.list(0, 30).groups.find((group) => group.name === 'Temporada 1');
  assert.deepEqual(
    packaged?.tasks.map((task) => task.id),
    members,
  );
  assert.equal(packaged?.expected, undefined);
  await service.move([members[1]], 'top');
  // The whole package moves to the top of the normal band, after the high-priority download.
  assert.deepEqual(
    service
      .list(0, 30)
      .groups.slice(0, 2)
      .map((group) => group.tasks.map((task) => task.id)),
    [[ids[2]], members],
  );
  assert.deepEqual(
    service
      .list(0, 30)
      .groups.filter((group) => group.tasks.length > 1)
      .map((g) => g.name),
    ['Temporada 1'],
  );
  service.setMaxActive(15);
  assert.equal(service.maxActive(), 15);
});

test('JDownloader global connectors: Click-n-Load v2, custom accounts, Turnstile/Click CAPTCHAs and global CAPTCHAs', async (t) => {
  // 1. Provider domain mapping
  assert.equal(jdHostForProvider('1fichier'), '1fichier.com');
  assert.equal(jdHostForProvider('1fichier-web'), '1fichier.com');
  assert.equal(jdHostForProvider('https://www.FileQ.net/folder'), 'fileq.net');
  assert.equal(jdHostForProvider('alldebrid.com'), 'alldebrid.com');

  // 2. Click'n'Load v2 AES-128-CBC decryption
  const hexKey = '31323334353637383930616263646566';
  const keyBuf = Buffer.from(hexKey, 'hex');
  const plainLinks = 'https://fileq.net/part1.rar\r\nhttps://katfile.com/part2.rar\0\0\0\0';
  const padded = Buffer.alloc(Math.ceil(Buffer.byteLength(plainLinks) / 16) * 16);
  padded.write(plainLinks, 'utf8');
  const cipher = createCipheriv('aes-128-cbc', keyBuf, keyBuf);
  cipher.setAutoPadding(false);
  const crypted = Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
  const decrypted = decryptCnl({
    jk: `function f(){ return '${hexKey}'; }`,
    crypted,
    urls: 'https://1fichier.com/?extra',
  });
  assert.deepEqual(decrypted, [
    'https://1fichier.com/?extra',
    'https://fileq.net/part1.rar',
    'https://katfile.com/part2.rar',
  ]);

  // 3. Active JDownloader tasks with Turnstile/Click CAPTCHAs & global LinkGrabber CAPTCHAs
  const root = await mkdtemp(path.join(os.tmpdir(), 'mux-jd-unit-'));
  class IsolatedVolume extends DownloadPublication {
    override async staging() {
      return root;
    }
    override async cleanPrepared() {}
  }
  const files = new IsolatedVolume(new Files(new Paths(), new Processes()));
  const tasks = new Map<string, EngineTask>();
  const solvedCaptchas: { id: string; answer: string }[] = [];
  const skippedCaptchas: string[] = [];
  let globalList = [
    {
      id: '9001',
      type: 'turnstile' as const,
      origin: 'https://fileq.net',
      pageUrl: 'https://fileq.net/dl/xyz',
      host: 'fileq.net',
      sitekey: '0x4AAAAAABi3ASJw5OkvrA5n',
      expires: new Date(Date.now() + 60_000).toISOString(),
    },
  ];
  const provider = {
    async info() {
      return { version: '1.9.3' };
    },
    async list() {
      return [...tasks.values()];
    },
    async get(id: string) {
      return tasks.get(id) ?? null;
    },
    async add(_url: string, id: string) {
      const engineId = 'jd-555';
      tasks.set(engineId, {
        id: engineId,
        requestId: id,
        status: 'running',
        downloaded: 0,
        speed: 0,
        manual: {
          url: 'https://fileq.net/f1',
          host: 'fileq.net',
          state: 'captcha',
          message: 'Esperando CAPTCHA',
          captcha: {
            id: '777',
            type: 'click',
            origin: 'https://fileq.net',
            host: 'fileq.net',
            image: 'data:image/png;base64,iVBORw0KGgo=',
            singleClick: true,
            expires: new Date(Date.now() + 60_000).toISOString(),
          },
        },
      });
      return engineId;
    },
    async addManual(_url: string, id: string) {
      const task = fixture(id, 'running');
      tasks.set(task.id, task);
      return task.id;
    },
    async globalCaptchas() {
      return globalList;
    },
    async answerCaptcha(captchaId: string, answer: string) {
      solvedCaptchas.push({ id: captchaId, answer });
      if (captchaId === '777') {
        const current = tasks.get('jd-555');
        if (current) tasks.set('jd-555', { ...current, manual: undefined });
        return true;
      }
      if (captchaId === '9001') {
        globalList = [];
        return true;
      }
      return false;
    },
    async skipCaptcha(captchaId: string) {
      skippedCaptchas.push(captchaId);
      globalList = globalList.filter((item) => item.id !== captchaId);
      return true;
    },
    async pause() {},
    async resume() {},
    async cancel(id: string) {
      tasks.delete(id);
    },
    async remove(id: string) {
      tasks.delete(id);
    },
  };

  const store = new Store(root);
  const accounts = new DownloadAccounts(store);
  const [customAcc] = accounts.save({
    provider: 'fileq.net',
    label: 'FileQ Premium',
    email: 'steve',
    secret: 'top-secret',
  });
  assert.equal(customAcc.provider, 'fileq.net');
  assert.equal(accounts.get(customAcc.id).secret, 'top-secret');

  const service = new Downloads(store, files, provider, 'http://engine', 'token');
  t.after(async () => {
    await service.onModuleDestroy();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  await service.refresh();
  const pageBefore = service.list(0, 30);
  assert.equal(pageBefore.captchas?.length, 1);
  assert.equal(pageBefore.captchas?.[0].sitekey, '0x4AAAAAABi3ASJw5OkvrA5n');

  const taskId = randomUUID();
  await service.add([{ id: taskId, url: 'https://fileq.net/f1', name: 'Archive.part16.rar' }]);
  await service.refresh();

  const view = service.get(taskId);
  assert.equal(view.status, 'manual');
  assert.equal(view.manual?.captcha?.type, 'click');
  assert.equal(view.manual?.captcha?.id, '777');

  await service.answer(taskId, '777', '{"x":42,"y":84}');
  await service.refresh();
  assert.equal(service.get(taskId).status, 'running');
  assert.equal(service.get(taskId).manual, undefined);

  await service.answerGlobal('9001', 'cf-turnstile-token');
  await service.refresh();
  assert.equal(service.list(0, 30).captchas, undefined);
  assert.deepEqual(solvedCaptchas, [
    { id: '777', answer: '{"x":42,"y":84}' },
    { id: '9001', answer: 'cf-turnstile-token' },
  ]);

  await service.skipGlobal('9999');
  assert.deepEqual(skippedCaptchas, ['9999']);
});
