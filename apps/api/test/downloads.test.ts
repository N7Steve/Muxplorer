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
import { DownloadAccounts } from '../src/download-accounts';
import { decryptCnl, jdHostForProvider } from '../src/jdownloader';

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
  // An engine that is down keeps its last known state instead of losing the download.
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
  // A crash can bring back a download that was already removed: it must not keep running.
  tasks.set('engine-' + link.id, fixture(link.id, 'running'));
  await service.refresh();
  assert.equal(tasks.size, 0);
});

test('lost downloads and those that waited for the browser before 0.9 return to the queue', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mux-downloads-adopt-'));
  class IsolatedVolume extends DownloadPublication {
    override async staging() {
      return root;
    }
    override async cleanPrepared() {}
  }
  const files = new IsolatedVolume(new Files(new Paths(), new Processes()));
  const store = new Store(root);
  const waiting = randomUUID();
  const gone = randomUUID();
  for (const [id, source] of [
    [waiting, 'https://files.example.net/one'],
    [gone, 'https://files.example.net/gone'],
  ])
    store.db.prepare('INSERT INTO downloads VALUES (?, ?)').run(
      id,
      JSON.stringify({
        id,
        source,
        digest: id,
        phase: 'manual',
        createdAt: new Date().toISOString(),
      }),
    );
  const tasks = new Map<string, EngineTask>();
  const accounts = new DownloadAccounts(store);
  const provider = {
    protect: (url: string, id: string) => accounts.seal(url, id),
    reveal: (value: string, id: string) => accounts.unseal(value, id),
    info: () => Promise.resolve({ version: '1' }),
    list: () => Promise.resolve([...tasks.values()]),
    get: (id: string) => Promise.resolve(tasks.get(id) ?? null),
    add(url: string, id: string) {
      if (url.endsWith('gone')) throw new HostDownloadError('Ya no existe.', 'offline');
      const task = fixture(id, 'running');
      tasks.set(task.id, task);
      return Promise.resolve(task.id);
    },
    pause: () => Promise.resolve(),
    resume: () => Promise.resolve(),
    cancel: () => Promise.resolve(),
    remove: () => Promise.resolve(),
  };
  const service = new Downloads(store, files, provider, 'http://engine', 'token');
  t.after(async () => {
    await service.onModuleDestroy();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  for (let index = 0; index < 3; index++) await service.refresh();
  assert.equal(service.get(waiting).status, 'running');
  assert.equal(service.get(gone).status, 'failed');
  assert.equal(service.get(gone).error, 'Ya no existe.');
  assert.doesNotMatch(
    JSON.stringify(store.db.prepare('SELECT data FROM downloads').all()),
    /files\.example\.net/,
  );
  // The engine dies before saving its list: the download is added again by itself.
  tasks.clear();
  await service.refresh();
  assert.equal(service.get(waiting).status, 'pending');
  await service.refresh();
  assert.equal(service.get(waiting).status, 'running');
  assert.equal(tasks.size, 1);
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

test('JDownloader global connectors: Click-n-Load v2, custom accounts, click CAPTCHAs and global CAPTCHAs', async (t) => {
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
  // The `jk` script comes from any web page: it is read, never executed.
  const escape = `this.constructor.constructor('return process')().env.MUX_CNL_ESCAPED = 'yes';`;
  assert.throws(
    () => decryptCnl({ jk: `${escape} function f(){ return '31' + '32'; }`, crypted }),
    /descifrar la clave/,
  );
  assert.equal(process.env.MUX_CNL_ESCAPED, undefined);

  // 3. Active JDownloader tasks with click CAPTCHAs & global LinkGrabber CAPTCHAs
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
      type: 'recaptcha' as const,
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

  await service.answerGlobal('9001', 'recaptcha-token');
  await service.refresh();
  assert.equal(service.list(0, 30).captchas, undefined);
  assert.deepEqual(solvedCaptchas, [
    { id: '777', answer: '{"x":42,"y":84}' },
    { id: '9001', answer: 'recaptcha-token' },
  ]);

  await service.skipGlobal('9999');
  assert.deepEqual(skippedCaptchas, ['9999']);
});
