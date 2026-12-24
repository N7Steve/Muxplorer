// Muxplorer browser helper (Chrome and Firefox, Manifest V3).
//
// - CAPTCHA: shows the provider's official reCAPTCHA or hCaptcha widget on the host's own domain,
//   inside Muxplorer or in a tab, and returns the token to the Muxplorer page that asked for it.
// - Click'n'Load: answers as JDownloader on 127.0.0.1:9666 and hands the links to Muxplorer.
// - Context menu: sends a link, or the links of a selection, to Muxplorer.
//
// Only origins that the user authorized in the options page can use it. The worker sleeps at any
// time, so all state lives in storage.session and every change goes through update().

const ext = globalThis.browser ?? globalThis.chrome;

const MENU_ID = 'muxplorer-send-links';
const CAPTCHA_SCRIPT = 'muxplorer-captcha';
const CAPTCHA_HASH = '#mx-captcha=';
const CAPTCHA_TTL = 15 * 60_000;
const DELIVERY_TTL = 30 * 60_000;
const ACK_TIMEOUT = 1500;
const MAX_HELD = 20;
const MAX_TOKEN = 8192;
const CNL_HOST = '^https?://(?:127\\.0\\.0\\.1|localhost):9666/';

// --- State ---

let queue = Promise.resolve();
let appliedCaptchaRules = '';

async function load() {
  const [session, local] = await Promise.all([
    // apps: Muxplorer tabs. captchas: open CAPTCHAs. pending: links that Muxplorer has not
    // confirmed yet. held: Click'n'Load without a user gesture, waiting for confirmation.
    ext.storage.session.get({ apps: [], captchas: [], pending: [], held: [] }),
    ext.storage.local.get({ origins: [], cnl: true }),
  ]);
  const now = Date.now();
  session.captchas = session.captchas.filter((item) => now - item.created < CAPTCHA_TTL);
  session.pending = session.pending.filter((item) => now - item.created < DELIVERY_TTL);
  session.held = session.held.filter((item) => now - item.created < DELIVERY_TTL);
  return { ...session, ...local };
}

/** Runs one change at a time over the stored state. */
function update(work) {
  const next = queue.then(async () => {
    const state = await load();
    const result = await work(state);
    const { apps, captchas, pending, held } = state;
    await ext.storage.session.set({ apps, captchas, pending, held });
    await applyCaptchaRules(captchas);
    await ext.action.setBadgeText({ text: held.length ? String(held.length) : '' });
    return result;
  });
  queue = next.catch(() => undefined);
  return next;
}

function parseUrl(value) {
  try {
    const url = new URL(value);
    const web = ['http:', 'https:'].includes(url.protocol);
    return web && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

const originOf = (value) => parseUrl(value)?.origin ?? '';

async function relay(tab, payload) {
  try {
    await ext.tabs.sendMessage(tab, { type: 'relay', payload }, { frameId: 0 });
    return true;
  } catch {
    return false;
  }
}

// --- CAPTCHA ---

const isAddress = (host) => /^[\d.]+$/.test(host) || host.startsWith('[') || !host.includes('.');
const hostPattern = (host) => (isAddress(host) ? `*://${host}/*` : `*://*.${host}/*`);

function hostMatches(url, host) {
  const name = parseUrl(url)?.hostname ?? '';
  return name === host || (!isAddress(host) && name.endsWith('.' + host));
}

/** Framing and CSP are only relaxed for the host of an open CAPTCHA, in the tab that shows it. */
async function applyCaptchaRules(captchas) {
  const key = JSON.stringify(captchas.map(({ host, mode, tab }) => [host, mode, tab]));
  if (key === appliedCaptchaRules) return;
  const old = await ext.declarativeNetRequest.getSessionRules();
  await ext.declarativeNetRequest.updateSessionRules({
    removeRuleIds: old.map((rule) => rule.id),
    addRules: captchas.map(({ host, mode, tab }, index) => ({
      id: index + 1,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        responseHeaders: [
          'content-security-policy',
          'cross-origin-embedder-policy',
          ...(mode === 'frame' ? ['x-frame-options'] : []),
        ].map((header) => ({ header, operation: 'remove' })),
      },
      condition: {
        tabIds: [tab],
        requestDomains: [host],
        resourceTypes: [mode === 'frame' ? 'sub_frame' : 'main_frame'],
      },
    })),
  });

  const registered = await ext.scripting.getRegisteredContentScripts({ ids: [CAPTCHA_SCRIPT] });
  if (registered.length) await ext.scripting.unregisterContentScripts({ ids: [CAPTCHA_SCRIPT] });
  const matches = [...new Set(captchas.map(({ host }) => hostPattern(host)))];
  if (matches.length)
    await ext.scripting.registerContentScripts([
      {
        id: CAPTCHA_SCRIPT,
        matches,
        js: ['captcha.js'],
        allFrames: true,
        runAt: 'document_start',
        persistAcrossSessions: false,
      },
    ]);
  appliedCaptchaRules = key;
}

/** The widget request travels in the URL fragment, which never reaches the host. */
function parseCaptcha(value) {
  const url = parseUrl(value);
  if (!url?.hash.startsWith(CAPTCHA_HASH)) return null;
  let request;
  try {
    request = JSON.parse(decodeURIComponent(url.hash.slice(CAPTCHA_HASH.length)));
  } catch {
    return null;
  }
  const text = (item, max) => (typeof item === 'string' && item.length <= max ? item : '');
  const type = request?.type;
  const sitekey = text(request?.sitekey, 200);
  const captchaId = text(request?.captchaId, 100);
  if (!['recaptcha', 'hcaptcha'].includes(type) || !/^[\w-]{16,}$/.test(sitekey) || !captchaId)
    return null;
  return {
    captchaId,
    url: url.href,
    hash: url.hash,
    host: url.hostname.replace(/^www\./, ''),
    explain: text(request.explain, 500),
    widget: {
      type,
      sitekey,
      enterprise: request.enterprise === true,
      invisible: request.invisible === true,
      v3: request.v3 === true,
      stoken: text(request.stoken, 4096),
      action: text(request.action, 200),
    },
  };
}

async function openCaptcha(message, sender) {
  const app = sender.tab.id;
  const captcha = parseCaptcha(message.url);
  const id = typeof message.id === 'string' ? message.id : '';
  const mode = message.mode === 'frame' ? 'frame' : 'tab';
  if (!captcha || !id) {
    if (authorized(await load(), sender))
      await relay(app, {
        type: 'captcha-error',
        id,
        captchaId: message.captchaId,
        reason: 'unsupported',
      });
    return;
  }

  const opened = await update(async (state) => {
    if (!authorized(state, sender)) return null;
    const same = state.captchas.find(
      (item) => item.mode === 'tab' && item.captchaId === captcha.captchaId,
    );
    if (same && mode === 'tab') {
      const focused = await ext.tabs.update(same.tab, { active: true }).catch(() => null);
      if (focused) return null;
    }
    // One embedded CAPTCHA per Muxplorer tab, and never the same one twice.
    await closeCaptchas(
      state,
      (item) => item.captchaId === captcha.captchaId || (item.mode === 'frame' && item.app === app),
    );
    let tab = app;
    if (mode === 'tab') {
      const created = await ext.tabs
        .create({ url: 'about:blank', index: sender.tab.index + 1, openerTabId: app })
        .catch(() => ext.tabs.create({ url: 'about:blank' }));
      tab = created.id;
    }
    state.captchas.push({
      ...captcha,
      id,
      mode,
      app,
      tab,
      appOrigin: originOf(sender.url),
      created: Date.now(),
    });
    return { tab };
  });
  if (!opened) return;
  // Rules and script are in place: the host page can load now.
  if (mode === 'tab') await ext.tabs.update(opened.tab, { url: captcha.url });
  else
    await relay(app, {
      type: 'captcha-ready',
      id,
      captchaId: captcha.captchaId,
      url: captcha.url,
    });
}

/** CAPTCHA whose page sent this message. */
function captchaOf(state, sender) {
  return state.captchas.find(
    (item) =>
      item.tab === sender.tab?.id &&
      (item.mode === 'tab' ? sender.frameId === 0 : sender.frameId !== 0) &&
      (item.frame === undefined || item.frame === sender.frameId) &&
      hostMatches(sender.url, item.host),
  );
}

/** Tab of the Muxplorer that asked for the CAPTCHA, or another one of the same server. */
async function relayToApp(state, captcha, payload) {
  const message = { id: captcha.id, captchaId: captcha.captchaId, ...payload };
  const tabs = state.apps
    .filter((app) => app.origin === captcha.appOrigin)
    .sort((a, b) => Number(b.tab === captcha.app) - Number(a.tab === captcha.app));
  for (const { tab } of tabs) if (await relay(tab, message)) return true;
  return false;
}

async function closeCaptchas(state, matches, focus) {
  const closing = state.captchas.filter(matches);
  state.captchas = state.captchas.filter((item) => !closing.includes(item));
  for (const item of closing) {
    if (item.mode !== 'tab') continue;
    await ext.tabs.remove(item.tab).catch(() => {});
    if (focus) await ext.tabs.update(item.app, { active: true }).catch(() => {});
  }
}

/** Runs in the page's own world, where the providers' scripts expect to live. */
function mountWidget(config) {
  const EVENT = 'muxplorer-captcha';
  const emit = (detail) =>
    window.dispatchEvent(new CustomEvent(EVENT, { detail: JSON.stringify(detail) }));
  const onToken = (token) => emit({ kind: 'token', token });
  const onExpired = () => emit({ kind: 'retry' });
  const fail = (reason) => emit({ kind: 'error', reason: String(reason?.message ?? reason) });
  const guard = (work) => () => {
    try {
      work();
    } catch (error) {
      fail(error);
    }
  };
  const load = (sources) => {
    const script = document.createElement('script');
    script.src = sources[0];
    script.async = true;
    script.onerror = () => (sources.length > 1 ? load(sources.slice(1)) : fail('blocked'));
    document.head.appendChild(script);
  };
  /** Both providers share the same widget API. */
  const render = (api, extra) => {
    const widget = api.render('mx-widget', {
      sitekey: config.sitekey,
      theme: 'dark',
      size: config.invisible ? 'invisible' : 'normal',
      callback: onToken,
      'expired-callback': onExpired,
      ...extra,
    });
    window.addEventListener(
      EVENT + '-reset',
      guard(() => {
        api.reset(widget);
        if (config.invisible) api.execute(widget);
      }),
    );
    emit({ kind: 'ready' });
    if (config.invisible) api.execute(widget);
  };

  if (config.type === 'hcaptcha') {
    window.mxCaptchaReady = guard(() =>
      render(window.hcaptcha, {
        'chalexpired-callback': onExpired,
        // Closing the challenge is not a failure of the widget.
        'error-callback': (code) =>
          /closed|expired/.test(String(code)) ? onExpired() : fail(code ?? 'network'),
      }),
    );
    load(['https://js.hcaptcha.com/1/api.js?onload=mxCaptchaReady&render=explicit']);
    return;
  }

  window.mxCaptchaReady = guard(() => {
    const api = config.enterprise ? window.grecaptcha.enterprise : window.grecaptcha;
    if (!config.v3) {
      render(api, {
        ...(config.stoken ? { stoken: config.stoken } : {}),
        'error-callback': () => fail('network'),
      });
      return;
    }
    const execute = guard(() =>
      api
        .execute(config.sitekey, config.action ? { action: config.action } : {})
        .then(onToken, fail),
    );
    window.addEventListener(EVENT + '-reset', execute);
    api.ready(() => {
      emit({ kind: 'ready' });
      execute();
    });
  });
  const path =
    (config.enterprise ? 'enterprise.js' : 'api.js') +
    '?onload=mxCaptchaReady&render=' +
    (config.v3 ? encodeURIComponent(config.sitekey) : 'explicit');
  load([
    'https://www.google.com/recaptcha/' + path,
    // Google's alternative domain, for networks and blockers that reject google.com.
    'https://www.recaptcha.net/recaptcha/' + path,
  ]);
}

// --- Links for Muxplorer ---

/** Keeps the links until a Muxplorer page receives them, even if it must be opened first. */
async function deliver(payload) {
  const target = await update((state) => {
    const app = state.apps.at(-1);
    const origin = app?.origin ?? state.origins.at(-1);
    if (!origin) return null;
    state.pending.push({
      id: globalThis.crypto.randomUUID(),
      created: Date.now(),
      origin,
      payload,
    });
    return { app, origin };
  });
  if (!target) {
    await ext.runtime.openOptionsPage();
    return;
  }
  if (target.app) {
    // Activating a discarded tab reloads it, and then it registers again by itself.
    const tab = await ext.tabs.update(target.app.tab, { active: true }).catch(() => null);
    if (tab) {
      await ext.windows.update(tab.windowId, { focused: true }).catch(() => {});
      await flush(target.app.tab);
      return;
    }
  }
  await ext.tabs.create({ url: target.origin + '/?mx-capture=1' });
}

/** Offered to a page a moment ago. The worker may stop before it knows if the page got it. */
const inFlight = (item) => Date.now() - (item.sent ?? 0) < ACK_TIMEOUT;

/** Offers the waiting links to a Muxplorer tab. They stay stored until it confirms them. */
async function flush(tab) {
  const work = await update((state) => {
    const app = state.apps.find((item) => item.tab === tab);
    const items = state.pending.filter((item) => item.origin === app?.origin && !inFlight(item));
    if (app?.listening) for (const item of items) item.sent = Date.now();
    return { app, items };
  });
  if (!work.items.length) return;
  if (!work.app.listening) {
    // The downloads view is closed: ask the page to open it. It greets again when it is ready.
    await relay(tab, { type: 'pending', count: work.items.length });
    return;
  }
  const ids = [];
  for (const item of work.items)
    if (await relay(tab, { ...item.payload, deliveryId: item.id })) ids.push(item.id);
  if (!work.app.acks) {
    // Pages that do not confirm deliveries get them once.
    await update((state) => {
      state.pending = state.pending.filter((item) => !ids.includes(item.id));
    });
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, ACK_TIMEOUT));
  const missed = await update((state) => {
    const items = state.pending.filter((item) => work.items.some(({ id }) => id === item.id));
    for (const item of items) item.sent = 0;
    const app = state.apps.find((item) => item.tab === tab);
    if (app && items.length) app.listening = false;
    return items.length;
  });
  if (missed) await relay(tab, { type: 'pending', count: missed });
}

const extractUrls = (text) => [
  ...new Set(String(text ?? '').match(/(?:https?:\/\/|magnet:\?|ftp:\/\/)[^\s<>"'`]+/gi) ?? []),
];

function setupContextMenu() {
  ext.contextMenus.removeAll(() => {
    ext.contextMenus.create(
      { id: MENU_ID, title: 'Enviar a Muxplorer', contexts: ['link', 'selection'] },
      () => void ext.runtime.lastError,
    );
  });
}

/** Addresses behind the selected text, not only the ones written in it. */
function selectedLinks() {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return [];
  return [...document.links]
    .filter(
      (link) => selection.containsNode(link, true) && /^(https?|magnet|ftp):/i.test(link.href),
    )
    .map((link) => link.href);
}

ext.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  let links = extractUrls(info.linkUrl);
  if (!links.length) {
    const [result] = await ext.scripting
      .executeScript({
        target: { tabId: tab.id, frameIds: [info.frameId ?? 0] },
        injectImmediately: true,
        func: selectedLinks,
      })
      .catch(() => []);
    links = [...new Set([...(result?.result ?? []), ...extractUrls(info.selectionText)])];
  }
  if (links.length) await deliver({ type: 'capture-links', links: links.slice(0, 500) });
});

// --- Click'n'Load (http://127.0.0.1:9666) ---

/**
 * While Muxplorer is authorized the browser never contacts the port: the extension answers, so a
 * JDownloader running on this computer does not receive the links as well.
 */
async function applyCnlRules() {
  const { origins, cnl } = await ext.storage.local.get({ origins: [], cnl: true });
  const answer = (id, path, file, requestMethods, resourceTypes) => ({
    id,
    priority: 1,
    action: { type: 'redirect', redirect: { extensionPath: '/cnl/' + file } },
    condition: { regexFilter: CNL_HOST + path, requestMethods, resourceTypes },
  });
  const added = 'flash/add(?:crypted2?)?/?(?:\\?.*)?$';
  const documents = ['main_frame', 'sub_frame'];
  const fetches = ['xmlhttprequest', 'image', 'object', 'ping', 'other'];
  const old = await ext.declarativeNetRequest.getDynamicRules();
  await ext.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: old.map((rule) => rule.id),
    addRules:
      cnl && origins.length
        ? [
            answer(1, 'jdcheck\\.js', 'jdcheck.js', ['get'], ['script', 'xmlhttprequest']),
            answer(2, 'crossdomain\\.xml', 'crossdomain.xml', ['get'], fetches),
            answer(3, 'flash/?(?:\\?.*)?$', 'hello.txt', ['get'], [...fetches, ...documents]),
            answer(4, added, 'success.txt', ['post'], fetches),
            answer(5, added, 'received.html', ['post'], documents),
          ]
        : [],
  });
}

function readCnl(details) {
  let field;
  const { formData, raw } = details.requestBody ?? {};
  if (formData) field = (name) => formData[name] ?? [];
  else if (raw?.length) {
    const decoder = new TextDecoder();
    const params = new URLSearchParams(
      raw.map(({ bytes }) => (bytes ? decoder.decode(bytes, { stream: true }) : '')).join(''),
    );
    field = (name) => params.getAll(name);
  } else return null;
  const value = (name) => {
    const [item] = field(name);
    return typeof item === 'string' && item.trim() ? item.trim() : undefined;
  };
  // Pages that forget to encode the "+" of base64 send it as a space.
  const base64 = (name) =>
    value(name)
      ?.replace(/[\r\n\t]+/g, '')
      .replace(/ /g, '+');
  const page = details.documentUrl ?? details.originUrl ?? details.initiator;
  const common = {
    source: parseUrl(value('source'))?.href ?? parseUrl(page)?.href,
    passwords: field('passwords')
      .flatMap((item) => String(item).split(/\r?\n/))
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 20),
  };
  switch (new URL(details.url).pathname.replace(/\/$/, '')) {
    case '/flash/addcrypted2': {
      const crypted = base64('crypted');
      return crypted ? { ...common, crypted, jk: value('jk'), k: value('k') } : null;
    }
    case '/flash/addcrypted': {
      const dlc = base64('crypted');
      return dlc ? { ...common, dlc } : null;
    }
    case '/flash/add': {
      const urls = value('urls');
      return urls ? { ...common, urls } : null;
    }
    default:
      return null;
  }
}

/** Frame where the user clicked. A page that posts by itself gets no direct access to Muxplorer. */
async function clickedFrame(details) {
  const site = originOf(details.initiator ?? details.originUrl);
  // A form can post into a tab that it has just opened: look at the other tabs of the site too.
  const candidates = details.tabId >= 0 ? [details.tabId] : [];
  for (const tab of await ext.tabs.query({}))
    if (site && originOf(tab.url) === site) candidates.push(tab.id);
  for (const tabId of new Set(candidates)) {
    const frames = await ext.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        injectImmediately: true,
        func: () => window.navigator.userActivation?.hasBeenActive === true,
      })
      .catch(() => []);
    const clicked = frames.find((frame) => frame.result);
    if (clicked) return { tabId, frameId: clicked.frameId };
  }
  return null;
}

/** The key is a small script of the page: only the page itself runs it, never the server. */
async function resolveKey(payload, clicked) {
  const key = /^[0-9a-f]{32}$/i;
  if (key.test(payload.k ?? '')) return payload.k;
  const literal = /return\s*\(?\s*(['"])([0-9a-f]{32})\1/i.exec(payload.jk ?? '');
  if (literal) return literal[2];
  if (!payload.jk || !clicked) return undefined;
  const [result] = await ext.scripting
    .executeScript({
      target: { tabId: clicked.tabId, frameIds: [clicked.frameId] },
      world: 'MAIN',
      injectImmediately: true,
      func: (code) => {
        try {
          return String(new Function(code + '\n;return f();')());
        } catch {
          return '';
        }
      },
      args: [payload.jk],
    })
    .catch(() => []);
  return key.test(result?.result ?? '') ? result.result : undefined;
}

async function receiveCnl(payload, details) {
  const { origins, cnl } = await ext.storage.local.get({ origins: [], cnl: true });
  if (!cnl || !origins.length) return;
  const clicked = await clickedFrame(details);
  if (payload.crypted) payload.k = await resolveKey(payload, clicked);
  const message = { type: 'cnl', payload };
  if (clicked) {
    await deliver(message);
    return;
  }
  await update((state) => {
    if (state.held.length >= MAX_HELD) return;
    state.held.push({
      id: globalThis.crypto.randomUUID(),
      created: Date.now(),
      site: originOf(details.initiator ?? details.originUrl) || payload.source || '',
      payload: message,
    });
  });
}

ext.webRequest.onBeforeRequest.addListener(
  (details) => {
    // Firefox does not accept ports in these patterns.
    if (details.method !== 'POST' || new URL(details.url).port !== '9666') return;
    const payload = readCnl(details);
    if (payload) void receiveCnl(payload, details);
  },
  { urls: ['*://127.0.0.1/flash/*', '*://localhost/flash/*'] },
  ['requestBody'],
);

// --- Messages ---

function authorized(state, sender) {
  const origin = originOf(sender.url);
  return (
    sender.frameId === 0 &&
    state.origins.includes(origin) &&
    state.apps.some((app) => app.tab === sender.tab.id && app.origin === origin)
  );
}

async function register(message, sender) {
  const tab = sender.tab.id;
  const origin = originOf(sender.url);
  const result = await update((state) => {
    const known = state.apps.find((app) => app.tab === tab && app.origin === origin);
    if (!message.again) {
      // A new document: the frame which showed a CAPTCHA and the unconfirmed links are gone.
      state.captchas = state.captchas.filter((item) => item.mode !== 'frame' || item.app !== tab);
      for (const item of state.pending) if (item.origin === origin) item.sent = 0;
    }
    state.apps = state.apps.filter((app) => app.tab !== tab);
    if (sender.frameId !== 0 || !state.origins.includes(origin)) return { authorized: false };
    state.apps.push({
      tab,
      origin,
      listening: message.listening === true || (message.again === true && !!known?.listening),
      acks: message.listening === true ? message.acks === true : !!known?.acks,
    });
    return {
      authorized: true,
      pending: state.pending.filter((item) => item.origin === origin && !inFlight(item)).length,
    };
  });
  if (result.authorized && message.listening) {
    void flush(tab);
    return { authorized: true };
  }
  return result;
}

async function handle(message, sender) {
  if (sender.id !== ext.runtime.id) return null;
  if (sender.url?.startsWith(ext.runtime.getURL('options.html'))) {
    if (message?.type !== 'held') return null;
    const item = await update((state) => {
      const found = state.held.find((entry) => entry.id === message.id);
      state.held = state.held.filter((entry) => entry !== found);
      return found;
    });
    if (item && message.accept === true) await deliver(item.payload);
    return true;
  }
  if (sender.tab?.id === undefined) return null;

  switch (message?.type) {
    // Messages of bridge.js, on Muxplorer.
    case 'register':
      return register(message, sender);
    case 'authorize': {
      const origin = originOf(sender.url);
      if (sender.frameId === 0 && origin)
        await ext.tabs.create({
          url: ext.runtime.getURL('options.html#authorize=' + encodeURIComponent(origin)),
        });
      return null;
    }
    case 'open-captcha':
      await openCaptcha(message, sender);
      return null;
    case 'solved':
    case 'close-captcha':
      return update(async (state) => {
        if (!authorized(state, sender)) return null;
        const origin = originOf(sender.url);
        const same = (item) =>
          typeof message.captchaId === 'string'
            ? item.captchaId === message.captchaId
            : item.id === message.id;
        await closeCaptchas(
          state,
          (item) => item.appOrigin === origin && same(item),
          message.type === 'solved',
        );
        return null;
      });
    case 'captcha-rejected': {
      const state = await load();
      const captcha = state.captchas.find((item) => item.captchaId === message.captchaId);
      if (!captcha || !authorized(state, sender) || captcha.appOrigin !== originOf(sender.url))
        return null;
      await ext.tabs
        .sendMessage(
          captcha.tab,
          { type: 'captcha-reset', message: String(message.message ?? '').slice(0, 300) },
          { frameId: captcha.frame ?? 0 },
        )
        .catch(() => {});
      return null;
    }
    case 'received':
      return update((state) => {
        if (authorized(state, sender))
          state.pending = state.pending.filter((item) => item.id !== message.deliveryId);
        return null;
      });

    // Messages of captcha.js, on the host's page.
    case 'captcha-hello':
      return update((state) => {
        const captcha = captchaOf(state, sender);
        if (!captcha || captcha.hash !== message.hash) return null;
        captcha.frame = sender.frameId;
        const { invisible, v3 } = captcha.widget;
        return { explain: captcha.explain, passive: invisible || v3 };
      });
    case 'captcha-mount': {
      const captcha = captchaOf(await load(), sender);
      if (!captcha) return false;
      await ext.scripting.executeScript({
        target: { tabId: sender.tab.id, frameIds: [sender.frameId] },
        world: 'MAIN',
        // The stopped page never becomes idle, which is the default moment.
        injectImmediately: true,
        func: mountWidget,
        args: [captcha.widget],
      });
      return true;
    }
    case 'captcha-mounted':
    case 'captcha-error': {
      const state = await load();
      const captcha = captchaOf(state, sender);
      const reason = message.reason ? { reason: String(message.reason).slice(0, 200) } : {};
      if (captcha) await relayToApp(state, captcha, { type: message.type, ...reason });
      return null;
    }
    case 'captcha-token': {
      const state = await load();
      const captcha = captchaOf(state, sender);
      const { token } = message;
      if (!captcha || typeof token !== 'string' || !token || token.length > MAX_TOKEN) return null;
      return { delivered: await relayToApp(state, captcha, { type: 'captcha-token', token }) };
    }
    default:
      return null;
  }
}

ext.runtime.onMessage.addListener((message, sender, respond) => {
  handle(message, sender).then(respond, () => respond(null));
  return true;
});

// --- Lifecycle ---

ext.tabs.onRemoved.addListener((tab) => {
  void update(async (state) => {
    state.apps = state.apps.filter((app) => app.tab !== tab);
    const closed = state.captchas.filter((item) => item.tab === tab);
    state.captchas = state.captchas.filter((item) => item.tab !== tab);
    for (const captcha of closed)
      if (captcha.mode === 'tab') await relayToApp(state, captcha, { type: 'captcha-closed' });
  });
});

// A tab that leaves Muxplorer loses its access at once.
ext.tabs.onUpdated.addListener((tab, change) => {
  if (!change.url) return;
  void update((state) => {
    const app = state.apps.find((item) => item.tab === tab);
    if (!app || app.origin === originOf(change.url)) return;
    state.apps = state.apps.filter((item) => item !== app);
    state.captchas = state.captchas.filter((item) => item.mode !== 'frame' || item.app !== tab);
  });
});

ext.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  void applyCnlRules();
  if (changes.origins)
    void update((state) => {
      const allowed = (origin) => state.origins.includes(origin);
      state.apps = state.apps.filter((app) => allowed(app.origin));
      state.captchas = state.captchas.filter((item) => allowed(item.appOrigin));
      state.pending = state.pending.filter((item) => allowed(item.origin));
    });
});

ext.runtime.onInstalled.addListener(async () => {
  setupContextMenu();
  await applyCnlRules();
  // Pages that were already open keep a dead copy of the bridge after an update.
  const { origins } = await ext.storage.local.get({ origins: [] });
  for (const tab of await ext.tabs.query({}))
    if (origins.includes(originOf(tab.url)))
      await ext.scripting
        .executeScript({ target: { tabId: tab.id }, files: ['bridge.js'] })
        .catch(() => {});
});

ext.runtime.onStartup.addListener(() => {
  setupContextMenu();
  void applyCnlRules();
});

ext.action.onClicked.addListener(() => ext.runtime.openOptionsPage());
