// Loads the real extension in Chromium and drives it against local pages and the providers'
// public TEST keys. Needs Internet access (google.com, hcaptcha.com) and openssl.
//   node tests/extension.mjs [--headed] [--only=text]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const extension = fileURLToPath(new URL('../apps/extension', import.meta.url));
const temporary = mkdtempSync(path.join(os.tmpdir(), 'mx-extension-'));
const RECAPTCHA = '6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI';
const HCAPTCHA = '10000000-ffff-ffff-ffff-000000000001';
const HCAPTCHA_TOKEN = '10000000-aaaa-bbbb-cccc-000000000001';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Local servers ---

execFileSync(
  'openssl',
  'req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=host.test -keyout key.pem -out cert.pem'.split(
    ' ',
  ),
  { cwd: temporary, stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } },
);

// Plays the part of apps/web/src/app/downloads.ts. ?closed: the downloads view is not open yet.
// ?legacy: a Muxplorer that does not confirm deliveries.
const APP = `<!doctype html><html><head><meta name="muxplorer-app" content="1"></head><body>
<button id="authorize">Autorizar</button><div id="frame"></div><script>
window.log = []; window.view = !location.search.includes('closed');
const legacy = location.search.includes('legacy');
window.post = (message) => window.postMessage({ source: 'muxplorer-app', ...message }, location.origin);
window.hello = () => post(legacy ? { type: 'hello' } : { type: 'hello', acks: true });
window.addEventListener('message', (event) => {
  const data = event.data;
  if (event.source !== window || data?.source !== 'muxplorer-extension') return;
  if (['cnl', 'capture-links'].includes(data.type) && !window.view) return;
  window.log.push(data);
  if (data.type === 'captcha-ready') {
    const frame = document.createElement('iframe');
    frame.style = 'width:420px;height:600px'; frame.src = data.url;
    document.getElementById('frame').replaceChildren(frame);
  }
  if (data.type === 'pending') { window.view = true; window.hello(); }
  if (data.deliveryId && !legacy) post({ type: 'received', deliveryId: data.deliveryId });
});
document.getElementById('authorize').onclick = () => post({ type: 'authorize' });
if (window.view) window.hello();
window.attack = decodeURIComponent(location.hash.slice(1));
if (window.attack) setInterval(() => JSON.parse(window.attack).forEach(window.post), 300);
</script></body></html>`;

// A hostile host page: forbids frames, foreign scripts and string injection.
const HOST =
  "<!doctype html><title>Host</title><script>fetch('/ran',{method:'POST'})</script><p>Host</p>";
const hostHeaders = {
  'content-type': 'text/html',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'self' 'unsafe-inline'; frame-ancestors 'none'; require-trusted-types-for 'script'",
  'cross-origin-embedder-policy': 'require-corp',
};
let hostScripts = 0;

const key = '31323334353637383930393837363534';
function encrypt(text) {
  const bytes = Buffer.from(key, 'hex');
  const cipher = createCipheriv('aes-128-cbc', bytes, bytes);
  cipher.setAutoPadding(false);
  const data = Buffer.from(text);
  const padded = Buffer.concat([data, Buffer.alloc((16 - (data.length % 16)) % 16)]);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}
const crypted = encrypt('https://host.test/a\r\nhttps://host.test/b');
const SITE = `<!doctype html><html><head><title>Site</title>
<script src="http://127.0.0.1:9666/jdcheck.js"></script></head><body>
<button id="click">CNL</button>
<p id="selection"><a href="https://host.test/x1">uno</a> y <a href="https://host.test/x2">dos</a></p>
<iframe name="hidden" style="display:none"></iframe>
<form id="form" method="post" target="hidden" action="http://127.0.0.1:9666/flash/addcrypted2">
<input name="source" value="http://site.test/folder"><input name="passwords" value="secreta">
<input name="crypted" value="${crypted}"><input name="jk" value="function f(){ return '${key}'; }"></form>
<script>document.getElementById('click').onclick = () => window.go();
if (location.hash === '#auto') document.getElementById('form').submit();</script></body></html>`;

const LOGIN = '<!doctype html><meta name="muxplorer-app" content="1"><title>login</title>';
let login = false;
const fakeJd = [];
const html = (body) => (_request, response) => {
  response.setHeader('content-type', 'text/html');
  response.end(body);
};
const certificate = {
  key: readFileSync(path.join(temporary, 'key.pem')),
  cert: readFileSync(path.join(temporary, 'cert.pem')),
};
const servers = [
  http.createServer((request, response) => html(login ? LOGIN : APP)(request, response)),
  http.createServer(html(SITE)),
  https.createServer(certificate, (request, response) => {
    if (request.url === '/ran') hostScripts++;
    response.writeHead(200, hostHeaders);
    response.end(HOST);
  }),
  // Stands for a JDownloader of this computer. Never the real port: it could be in use.
  http.createServer((request, response) => {
    fakeJd.push(request.method + ' ' + request.url);
    response.setHeader('access-control-allow-origin', '*');
    response.end('FAKE-JD');
  }),
];
const [appPort, sitePort, hostPort, jdPort] = await Promise.all(
  servers.map(
    (server) =>
      new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
  ),
);
// Plain HTTP and a non-local name, like a Muxplorer on the NAS.
const app = `http://mux.test:${appPort}`;
const site = `http://site.test:${sitePort}`;
const host = `https://www.host.test:${hostPort}`;

// --- Helpers ---

async function launch(rules = []) {
  const context = await chromium.launchPersistentContext(mkdtempSync(path.join(temporary, 'p-')), {
    channel: 'chromium',
    headless: !process.argv.includes('--headed'),
    ignoreHTTPSErrors: true,
    args: [
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
      '--host-resolver-rules=' +
        ['MAP *.test 127.0.0.1', `MAP 127.0.0.1:9666 127.0.0.1:${jdPort}`, ...rules].join(','),
    ],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const id = new URL(worker.url()).host;
  // Extension page that stays open: reads the state even while the worker is stopped.
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${id}/options.html`);
  return { context, panel };
}

async function until(read, label, timeout = 20_000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value && (!Array.isArray(value) || value.length)) return value;
    if (Date.now() > end) throw new Error('Tiempo agotado: ' + label);
    await wait(100);
  }
}
const messages = (page, type) =>
  page.evaluate((name) => globalThis.log.filter((item) => item.type === name), type);
const clear = (page) => page.evaluate(() => (globalThis.log = []));
const post = (page, message) => page.evaluate((value) => globalThis.post(value), message);
const ready = (page) =>
  until(
    async () => (await messages(page, 'state')).some((item) => item.state === 'ready'),
    'extensión lista',
  );

async function authorize(context) {
  const page = await context.newPage();
  await page.goto(app);
  await until(() => messages(page, 'state'), 'estado de la extensión');
  const [options] = await Promise.all([context.waitForEvent('page'), page.click('#authorize')]);
  await options.waitForLoadState();
  await options.click('#accept');
  await ready(page);
  return page;
}

function captchaUrl(captchaId, request) {
  const body = { id: 'task-1', captchaId, explain: 'Explicación', ...request };
  return host + '/file/abc?x=1#mx-captcha=' + encodeURIComponent(JSON.stringify(body));
}
const recaptcha = (captchaId, extra) =>
  captchaUrl(captchaId, { type: 'recaptcha', sitekey: RECAPTCHA, ...extra });
const hcaptcha = (captchaId) => captchaUrl(captchaId, { type: 'hcaptcha', sitekey: HCAPTCHA });
const open = (page, mode, url) => post(page, { type: 'open-captcha', id: 'task-1', mode, url });
const solved = (page, captchaId) => post(page, { type: 'solved', id: 'task-1', captchaId });

/** Marks the checkbox of the official widget; the test keys always accept it. */
async function tick(scope, provider) {
  const [frame, box] =
    provider === 'hcaptcha'
      ? ['iframe[src*="hcaptcha.com"]', '#checkbox']
      : ['iframe[title="reCAPTCHA"]', '#recaptcha-anchor'];
  await scope.locator('#mx-widget').frameLocator(frame).first().locator(box).click();
}

const only = process.argv.find((item) => item.startsWith('--only='))?.slice(7);
const results = [];
async function check(name, work) {
  if (only && !name.includes(only)) return;
  const started = Date.now();
  try {
    const note = await work();
    results.push(true);
    console.log(`ok     ${name}${note ? ' · ' + note : ''} (${Date.now() - started} ms)`);
  } catch (error) {
    results.push(false);
    const detail = String(error?.stack ?? error)
      .split('\n')
      .slice(0, 5);
    console.log(`FALLO  ${name}\n       ${detail.join('\n       ')}`);
  }
}

const { context, panel } = await launch();
const session = (name) =>
  panel.evaluate(async (item) => (await globalThis.chrome.storage.session.get(item))[item], name);
const captchaRules = () =>
  panel.evaluate(async () => {
    const { declarativeNetRequest, scripting } = globalThis.chrome;
    return {
      rules: await declarativeNetRequest.getSessionRules(),
      scripts: (await scripting.getRegisteredContentScripts()).map((item) => item.matches),
    };
  });
const noRules = async () => !(await captchaRules()).rules.length;

/** What the browser does by itself after 30 idle seconds. */
async function stopWorker() {
  const cdp = await context.browser().newBrowserCDPSession();
  const running = async () =>
    (await cdp.send('Target.getTargets', { filter: [{}] })).targetInfos.find(
      (item) => item.type === 'service_worker',
    );
  const worker = await until(running, 'service worker en marcha');
  await cdp.send('Target.closeTarget', { targetId: worker.targetId });
  await until(async () => !(await running()), 'parada del service worker');
  await cdp.detach();
}

// Nothing may reach the real 9666 of this computer.
{
  const probe = await context.newPage();
  await probe.goto(site);
  const answer = await probe.evaluate(() =>
    globalThis.fetch('http://127.0.0.1:9666/flash/').then((item) => item.text()),
  );
  assert.equal(answer, 'FAKE-JD', 'El puerto 9666 no está desviado: se detiene la prueba');
  await probe.close();
}

// --- CAPTCHA ---

let tab;
await check('autorización: sin autorizar, botón y servidor listo', async () => {
  const before = await context.newPage();
  await before.goto(app);
  const [state] = await until(() => messages(before, 'state'), 'state');
  assert.equal(state.state, 'unauthorized');
  await before.close();
  tab = await authorize(context);
});
tab ??= await authorize(context);

await check('reCAPTCHA v2 incrustado: token en Muxplorer', async () => {
  hostScripts = 0;
  await open(tab, 'frame', recaptcha('c1'));
  await until(() => messages(tab, 'captcha-mounted'), 'montaje');
  const { rules, scripts } = await captchaRules();
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].condition.requestDomains, ['host.test']);
  assert.deepEqual(rules[0].condition.resourceTypes, ['sub_frame']);
  assert.deepEqual(scripts, [['*://*.host.test/*']]);
  const frame = tab.frameLocator('#frame iframe');
  assert.equal(await frame.locator('#mx-host').textContent(), 'host.test');
  await tick(frame, 'recaptcha');
  const [token] = await until(() => messages(tab, 'captcha-token'), 'token');
  assert.equal(token.id, 'task-1');
  assert.equal(token.captchaId, 'c1');
  assert.match(token.token, /^[\w-]{30,}$/);
  assert.equal(hostScripts, 0, 'La página del alojamiento llegó a ejecutarse');
  await solved(tab, 'c1');
  await until(noRules, 'limpieza de reglas');
  assert.deepEqual((await captchaRules()).scripts, []);
  return `token de ${token.token.length} caracteres`;
});

await check('hCaptcha incrustado: token, respuesta rechazada y otra vez', async () => {
  await clear(tab);
  await open(tab, 'frame', hcaptcha('c2'));
  await until(() => messages(tab, 'captcha-mounted'), 'montaje');
  const frame = tab.frameLocator('#frame iframe');
  await tick(frame, 'hcaptcha');
  const [token] = await until(() => messages(tab, 'captcha-token'), 'token');
  assert.equal(token.token, HCAPTCHA_TOKEN);
  await post(tab, { type: 'captcha-rejected', captchaId: 'c2', message: 'Incorrecta.' });
  await until(
    async () => (await frame.locator('#mx-state').textContent()) === 'Incorrecta.',
    'aviso de rechazo',
  );
  await wait(800);
  await tick(frame, 'hcaptcha');
  await until(async () => (await messages(tab, 'captcha-token')).length === 2, 'segundo token');
  await solved(tab, 'c2');
});

await check('reCAPTCHA invisible: se ejecuta solo', async () => {
  await clear(tab);
  await open(tab, 'frame', recaptcha('c3', { invisible: true }));
  const [token] = await until(() => messages(tab, 'captcha-token'), 'token');
  await solved(tab, 'c3');
  return `token de ${token.token.length} caracteres`;
});

await check('reCAPTCHA Enterprise: enterprise.js y token', async () => {
  await clear(tab);
  const [request] = await Promise.all([
    context.waitForEvent('request', (item) => item.url().includes('/recaptcha/enterprise.js')),
    open(tab, 'frame', recaptcha('c4', { enterprise: true })),
  ]);
  assert.match(request.url(), /^https:\/\/www\.google\.com\//);
  await until(() => messages(tab, 'captcha-mounted'), 'montaje');
  await tick(tab.frameLocator('#frame iframe'), 'recaptcha');
  await until(() => messages(tab, 'captcha-token'), 'token');
  await solved(tab, 'c4');
});

await check('reCAPTCHA v3: execute() con acción', async () => {
  await clear(tab);
  await open(tab, 'frame', recaptcha('c5', { v3: true, action: 'download' }));
  const [token] = await until(() => messages(tab, 'captcha-token'), 'token');
  await solved(tab, 'c5');
  return `token de ${token.token.length} caracteres`;
});

await check('pestaña: token, cierre y vuelta a Muxplorer', async () => {
  await clear(tab);
  const [solver] = await Promise.all([
    context.waitForEvent('page'),
    open(tab, 'tab', recaptcha('c6')),
  ]);
  await until(() => messages(tab, 'captcha-mounted'), 'montaje');
  // Asking again for the same CAPTCHA does not open another tab.
  const count = context.pages().length;
  await open(tab, 'tab', recaptcha('c6'));
  await wait(500);
  assert.equal(context.pages().length, count);
  await tick(solver, 'recaptcha');
  await until(() => messages(tab, 'captcha-token'), 'token');
  const closed = solver.waitForEvent('close');
  await solved(tab, 'c6');
  await closed;
});

await check('pestaña cerrada por el usuario: Muxplorer se entera', async () => {
  await clear(tab);
  const [solver] = await Promise.all([
    context.waitForEvent('page'),
    open(tab, 'tab', hcaptcha('c7')),
  ]);
  await until(() => messages(tab, 'captcha-mounted'), 'montaje');
  await solver.close();
  const [closed] = await until(() => messages(tab, 'captcha-closed'), 'aviso');
  assert.equal(closed.captchaId, 'c7');
});

await check('worker detenido a mitad de un CAPTCHA: el token llega', async () => {
  await clear(tab);
  await open(tab, 'frame', recaptcha('c8'));
  await until(() => messages(tab, 'captcha-mounted'), 'montaje');
  await stopWorker();
  await tick(tab.frameLocator('#frame iframe'), 'recaptcha');
  await until(() => messages(tab, 'captcha-token'), 'token');
  await solved(tab, 'c8');
});

await check('Turnstile y otros tipos: error inmediato', async () => {
  await clear(tab);
  await open(tab, 'frame', captchaUrl('c9', { type: 'turnstile', sitekey: '1x00000000000000AA' }));
  const [failed] = await until(() => messages(tab, 'captcha-error'), 'error');
  assert.equal(failed.reason, 'unsupported');
});

// --- Security ---

// Playwright's evaluate() counts as a click, so these pages act by themselves.
await check('una web ajena no puede abrir CAPTCHA ni la autorización', async () => {
  const evil = await context.newPage();
  const count = context.pages().length;
  const attack = [
    { type: 'open-captcha', id: 'task-1', mode: 'tab', url: recaptcha('e1') },
    { type: 'open-captcha', id: 'task-1', mode: 'frame', url: recaptcha('e2') },
    { type: 'authorize' },
  ];
  await evil.goto(`http://evil.test:${appPort}/#` + encodeURIComponent(JSON.stringify(attack)));
  await wait(1500);
  assert.equal(context.pages().length, count);
  const log = await evil.evaluate(() => globalThis.log);
  assert.deepEqual(
    [...new Set(log.map((item) => `${item.type}:${item.state}`))],
    ['state:unauthorized'],
  );
  assert.ok(await noRules());
  await evil.close();
});

await check('#mx-captcha en un enlace ajeno no rompe la página del alojamiento', async () => {
  const visitor = await context.newPage();
  await visitor.goto(recaptcha('zz'));
  assert.equal(await visitor.title(), 'Host');
  await visitor.goto('about:blank');
  // Also while another CAPTCHA of the same host is open.
  await clear(tab);
  await open(tab, 'frame', recaptcha('c10'));
  await until(() => messages(tab, 'captcha-mounted'), 'montaje');
  hostScripts = 0;
  await visitor.goto(recaptcha('zz')).catch(() => {});
  await until(() => hostScripts, 'la página normal se ejecuta');
  assert.equal(await visitor.title(), 'Host');
  await solved(tab, 'c10');
  await visitor.close();
});

await check('al salir de Muxplorer la pestaña pierde el acceso', async () => {
  const leaving = await context.newPage();
  await leaving.goto(app);
  await ready(leaving);
  await open(leaving, 'frame', recaptcha('c11'));
  await until(() => messages(leaving, 'captcha-mounted'), 'montaje');
  await leaving.goto(site);
  await until(noRules, 'reglas retiradas');
  assert.equal((await session('apps')).length, 1);
  await leaving.close();
});

// --- Click'n'Load ---

const received = async () => (await messages(tab, 'cnl')).map((item) => item.payload);
/** Opens the site and runs the code from a real click. */
async function press(code) {
  const source = await context.newPage();
  await source.goto(site);
  await source.evaluate((body) => {
    globalThis.go = async () => {
      globalThis.result = await new Function(`return (async () => {${body}})()`)();
    };
  }, code);
  await source.click('#click');
  return source;
}
async function cnl(name, code, expected, result) {
  await check('Click’n’Load: ' + name, async () => {
    await clear(tab);
    fakeJd.length = 0;
    const keep = context.pages();
    const source = await press(code);
    const [payload] = await until(received, 'entrega');
    for (const field of Object.keys(expected))
      assert.deepEqual(payload[field], expected[field], field);
    if (result) assert.equal(await source.evaluate(() => globalThis.result), result);
    await wait(300);
    assert.deepEqual(fakeJd, [], 'La petición llegó también al JDownloader local');
    assert.equal((await received()).length, 1, 'Entrega duplicada');
    for (const page of context.pages()) if (!keep.includes(page)) await page.close();
  });
}
const v2 = { crypted, k: key, source: 'http://site.test/folder', passwords: ['secreta'] };
const form = 'const form = document.getElementById("form");';
await check('Click’n’Load: jdcheck.js anuncia JDownloader', async () => {
  const source = await context.newPage();
  await source.goto(site);
  assert.equal(await source.evaluate(() => globalThis.jdownloader), true);
  await source.close();
});
await cnl('formulario hacia un iframe', form + 'form.submit()', v2);
await cnl('formulario en pestaña nueva', form + 'form.target = "_blank"; form.submit()', v2);
await cnl('formulario en la misma página', form + 'form.target = "_self"; form.submit()', v2);
await cnl(
  'fetch con comprobación previa',
  `${form} const get = async (path, options) =>
    (await (await fetch("http://127.0.0.1:9666/" + path, options)).text()).trim();
  const hello = await get("flash/"), cross = await get("crossdomain.xml");
  const body = new URLSearchParams(new FormData(form));
  return [hello, cross.includes("cross-domain-policy"),
    await get("flash/addcrypted2", { method: "POST", body })].join()`,
  v2,
  'JDownloader,true,success',
);
await cnl(
  'XMLHttpRequest como jQuery.post, por localhost',
  `${form} return await new Promise((resolve) => {
    const request = new XMLHttpRequest();
    request.open("POST", "http://localhost:9666/flash/addcrypted2");
    request.setRequestHeader("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8");
    request.onload = () => resolve(request.status + " " + request.responseText.trim());
    request.onerror = () => resolve("error");
    request.send(String(new URLSearchParams(new FormData(form))));
  })`,
  v2,
  '200 success',
);
await cnl(
  'clave calculada por la página',
  form +
    `form.jk.value = "function f(){ return ['${key.slice(0, 16)}', '${key.slice(16)}'].join(''); }";
    form.submit()`,
  v2,
);
const raw = (route, body) => `await fetch("http://127.0.0.1:9666/flash/${route}", { method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" }, body: ${JSON.stringify(body)} })`;
await cnl('base64 con los + sin codificar', raw('addcrypted2', `crypted=ab+cd/ef==&k=${key}`), {
  crypted: 'ab+cd/ef==',
  k: key,
});
await cnl('v1, enlaces en claro', raw('add', 'urls=https%3A%2F%2Fhost.test%2F1%0D%0Ahttps://b/2'), {
  urls: 'https://host.test/1\r\nhttps://b/2',
});
await cnl('DLC (addcrypted)', raw('addcrypted', 'crypted=QUJD%2B%2F%3D%3D'), { dlc: 'QUJD+/==' });

await check('Click’n’Load sin clic del usuario: espera confirmación', async () => {
  await clear(tab);
  const source = await context.newPage();
  await source.goto(site + '/#auto');
  await until(() => session('held'), 'retenido');
  assert.deepEqual(await received(), []);
  assert.match(await panel.locator('#held-list code').textContent(), /site\.test/);
  await panel.click('#held-list button.primary');
  await until(received, 'entrega');
  assert.deepEqual(await session('held'), []);
  await source.close();
});

// --- Deliveries ---

const submit = form + 'form.submit()';
await check('entrega con la vista de Descargas sin abrir', async () => {
  await tab.goto(app + '/?closed');
  await ready(tab);
  const source = await press(submit);
  await until(() => messages(tab, 'pending'), 'aviso');
  await until(received, 'entrega');
  await until(async () => !(await session('pending')).length, 'confirmación');
  await source.close();
});

await check('entrega con la vista cerrada después de abrirla', async () => {
  await tab.goto(app);
  await ready(tab);
  await tab.evaluate(() => globalThis.hello());
  await until(async () => (await session('apps')).at(-1).listening, 'vista registrada');
  await tab.evaluate(() => (globalThis.view = false));
  const source = await press(submit);
  await until(received, 'entrega tras reabrir la vista');
  await wait(2000);
  assert.equal((await received()).length, 1);
  await source.close();
});

await check('Muxplorer cerrado, sin sesión y con el worker detenido: no se pierde', async () => {
  await tab.close();
  // The person is still on the login screen: nobody receives the links yet.
  login = true;
  const source = await press(submit);
  tab = await until(() => context.pages().find((page) => page.url().startsWith(app)), 'pestaña');
  await until(async () => (await tab.title()) === 'login', 'pantalla de acceso');
  assert.match(tab.url(), /mx-capture=1$/);
  await stopWorker();
  assert.equal((await session('pending')).length, 1);
  login = false;
  await tab.reload();
  const [payload] = await until(received, 'entrega');
  assert.equal(payload.crypted, crypted);
  await source.close();
});

await check('worker detenido entre enviar y confirmar: se vuelve a entregar', async () => {
  await tab.goto(app);
  await ready(tab);
  await tab.evaluate(() => globalThis.hello());
  await until(async () => (await session('apps')).at(-1).listening, 'vista registrada');
  await tab.evaluate(() => (globalThis.view = false));
  const source = await press(submit);
  await until(async () => (await session('pending')).some((item) => item.sent), 'envío');
  await stopWorker();
  await tab.reload();
  await until(received, 'entrega');
  await until(async () => !(await session('pending')).length, 'confirmación');
  await source.close();
});

await check('menú contextual: enlace y selección (evento simulado)', async () => {
  await clear(tab);
  const source = await context.newPage();
  await source.goto(site);
  await source.evaluate(() => {
    const range = globalThis.document.createRange();
    range.selectNodeContents(globalThis.document.getElementById('selection'));
    globalThis.getSelection().addRange(range);
  });
  const click = (info) =>
    context
      .serviceWorkers()
      .at(-1)
      .evaluate(async (data) => {
        const [target] = await globalThis.chrome.tabs.query({ url: 'http://site.test/*' });
        globalThis.chrome.contextMenus.onClicked.dispatch(
          { menuItemId: 'muxplorer-send-links', frameId: 0, ...data },
          target,
        );
      }, info);
  await click({ linkUrl: 'https://host.test/one' });
  await until(() => messages(tab, 'capture-links'), 'enlace');
  await click({ selectionText: 'uno y dos magnet:?xt=urn:btih:abc' });
  await until(async () => (await messages(tab, 'capture-links')).length === 2, 'selección');
  assert.deepEqual(
    (await messages(tab, 'capture-links')).map((item) => item.links),
    [
      ['https://host.test/one'],
      ['https://host.test/x1', 'https://host.test/x2', 'magnet:?xt=urn:btih:abc'],
    ],
  );
  await source.close();
});

await check('Click’n’Load desactivado: vuelve al JDownloader local', async () => {
  await panel.click('#cnl');
  await wait(500);
  await clear(tab);
  fakeJd.length = 0;
  const source = await press(submit);
  await until(() => fakeJd.includes('POST /flash/addcrypted2'), 'petición local');
  assert.deepEqual(await received(), []);
  await panel.click('#cnl');
  await wait(500);
  await source.close();
});

await check('contrato de la web 0.8.0: pestaña por defecto y entrega sin confirmar', async () => {
  await tab.goto(app + '/?legacy');
  await ready(tab);
  const [solver] = await Promise.all([
    context.waitForEvent('page'),
    open(tab, undefined, recaptcha('l1')),
  ]);
  await until(() => messages(tab, 'captcha-mounted'), 'montaje');
  await tick(solver, 'recaptcha');
  await until(() => messages(tab, 'captcha-token'), 'token');
  const closed = solver.waitForEvent('close');
  await post(tab, { type: 'solved', id: 'task-1' });
  await closed;
  const source = await press(submit);
  await until(received, 'entrega');
  await until(async () => !(await session('pending')).length, 'sin restos');
  await source.close();
});
await context.close();

// --- Networks that block the provider ---

const google = 'MAP www.google.com ~NOTFOUND';
for (const [name, rules, expected] of [
  ['google.com bloqueado: usa recaptcha.net', [google], 'captcha-mounted'],
  [
    'proveedor bloqueado del todo: error explícito',
    [google, 'MAP www.recaptcha.net ~NOTFOUND'],
    'captcha-error',
  ],
])
  await check(name, async () => {
    const other = await launch(rules);
    try {
      const page = await authorize(other.context);
      await open(page, 'frame', recaptcha('b1'));
      const [message] = await until(() => messages(page, expected), expected);
      return message.reason;
    } finally {
      await other.context.close();
    }
  });

for (const server of servers) {
  server.closeAllConnections();
  server.close();
}
rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
const failed = results.filter((item) => !item).length;
console.log(`\n${results.length - failed} correctas, ${failed} con fallos`);
process.exit(failed ? 1 : 0);
