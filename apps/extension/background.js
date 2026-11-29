// Muxplorer browser helper (Firefox & Chrome MV3), modelled on MyJDownloader's extension.
//
// - Strips framing restrictions ONLY on outer host subframes inside authorized Muxplorer tabs,
//   preserving native headers on widget providers (Cloudflare Turnstile, Google reCAPTCHA,
//   hCaptcha, CutCaptcha) so widgets pass integrity checks.
// - Falls back automatically to a dedicated tab whenever a provider blocks iframe rendering.
// - Captures Click'n'Load v2 (127.0.0.1:9666), context-menu links, and browser-fallback
//   downloads, forwarding everything to the authorized Muxplorer server.

const ext = globalThis.browser ?? globalThis.chrome;
const FRAME_RULE = 1;
const TAB_RULE = 2;
const CNL_CHECK_RULE = 3;
const CNL_LOCAL_CHECK_RULE = 4;
const MENU_ID = 'muxplorer-send-links';

const WIDGET_DOMAINS = [
  'challenges.cloudflare.com',
  'cloudflare.com',
  'google.com',
  'gstatic.com',
  'recaptcha.net',
  'hcaptcha.com',
  'cutcaptcha.net',
  'cutcaptcha.com',
];

let queue = Promise.resolve();
const pendingPayloads = [];

function serial(work) {
  const next = queue.then(work);
  queue = next.catch(() => undefined);
  return next;
}

async function load() {
  const session = ext.storage.session
    ? await ext.storage.session.get({ apps: [], owners: {}, solvers: {} })
    : { apps: [], owners: {}, solvers: {} };
  const { origins } = await ext.storage.local.get({ origins: [] });
  return { ...session, origins };
}

const stripped = (headers) => headers.map((header) => ({ header, operation: 'remove' }));

async function store(state) {
  if (ext.storage.session) {
    await ext.storage.session.set({
      apps: state.apps,
      owners: state.owners,
      solvers: state.solvers,
    });
  }
  const solverTabs = Object.keys(state.solvers).map(Number);
  const rules = [];
  if (state.apps.length) {
    rules.push({
      id: FRAME_RULE,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        responseHeaders: stripped([
          'x-frame-options',
          'content-security-policy',
          'cross-origin-opener-policy',
          'cross-origin-embedder-policy',
          'cross-origin-resource-policy',
          'permissions-policy',
        ]),
      },
      condition: {
        tabIds: state.apps,
        resourceTypes: ['sub_frame'],
        excludedRequestDomains: WIDGET_DOMAINS,
      },
    });
  }
  if (solverTabs.length) {
    rules.push({
      id: TAB_RULE,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        responseHeaders: stripped(['content-security-policy']),
      },
      condition: {
        tabIds: solverTabs,
        resourceTypes: ['main_frame'],
        excludedRequestDomains: WIDGET_DOMAINS,
      },
    });
  }
  if (state.origins.length) {
    rules.push(
      {
        id: CNL_CHECK_RULE,
        priority: 2,
        action: { type: 'redirect', redirect: { extensionPath: '/jdcheck.js' } },
        condition: { urlFilter: '||127.0.0.1:9666/jdcheck.js', resourceTypes: ['script'] },
      },
      {
        id: CNL_LOCAL_CHECK_RULE,
        priority: 2,
        action: { type: 'redirect', redirect: { extensionPath: '/jdcheck.js' } },
        condition: { urlFilter: '||localhost:9666/jdcheck.js', resourceTypes: ['script'] },
      },
    );
  }
  await ext.declarativeNetRequest
    .updateSessionRules({
      removeRuleIds: [FRAME_RULE, TAB_RULE, CNL_CHECK_RULE, CNL_LOCAL_CHECK_RULE],
      addRules: rules,
    })
    .catch(() => {});
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function webLink(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function extractUrls(text) {
  if (typeof text !== 'string') return [];
  const matches = text.match(/(?:https?:\/\/[^\s<>"'`]+|magnet:\?[^\s<>"'`]+)/gi) ?? [];
  return [...new Set(matches.map((item) => item.trim()).filter(Boolean))];
}

async function relay(app, payload) {
  await ext.tabs.sendMessage(app, { type: 'relay', payload }, { frameId: 0 }).catch(() => {});
}

async function deliverToMuxplorer(payload) {
  const state = await load();
  const targetApp = state.apps.at(-1);
  if (targetApp !== undefined) {
    await relay(targetApp, payload);
    await ext.tabs.update(targetApp, { active: true }).catch(() => {});
    return;
  }
  const targetOrigin = state.origins[0];
  if (!targetOrigin) return;
  pendingPayloads.push(payload);
  await ext.tabs.create({ url: targetOrigin }).catch(() => {});
}

async function openSolver(state, app, sender, entry, url) {
  let tab;
  try {
    tab = await ext.tabs.create({
      url: 'about:blank',
      openerTabId: app,
      index: (sender.tab?.index ?? 0) + 1,
    });
  } catch {
    tab = await ext.tabs.create({ url: 'about:blank' });
  }
  state.solvers[tab.id] = { app, ...entry };
  await store(state);
  await ext.tabs.update(tab.id, { url });
}

async function closeSolver(state, solver) {
  const entry = state.solvers[solver];
  if (!entry) return;
  delete state.solvers[solver];
  await store(state);
  await ext.tabs.remove(Number(solver)).catch(() => {});
  await ext.tabs.update(entry.app, { active: true }).catch(() => {});
}

async function handle(message, sender) {
  const tab = sender.tab?.id;
  if (tab === undefined) return null;
  switch (message?.type) {
    case 'register':
      return serial(async () => {
        const state = await load();
        const origin = originOf(sender.url);
        if (sender.frameId !== 0 || !state.origins.includes(origin))
          return { authorized: false, origin };
        if (!state.apps.includes(tab) || state.owners[tab] !== origin) {
          state.apps = [...state.apps.filter((item) => item !== tab), tab];
          state.owners[tab] = origin;
          await store(state);
        }
        while (pendingPayloads.length) {
          const next = pendingPayloads.shift();
          if (next) void relay(tab, next);
        }
        return { authorized: true, origin };
      });
    case 'authorize': {
      const origin = originOf(sender.url);
      if (sender.frameId !== 0 || !origin) return null;
      await ext.tabs
        .create({
          url: ext.runtime.getURL('options.html#authorize=' + encodeURIComponent(origin)),
          openerTabId: tab,
        })
        .catch(() =>
          ext.tabs.create({
            url: ext.runtime.getURL('options.html#authorize=' + encodeURIComponent(origin)),
          }),
        );
      return null;
    }
    case 'hello': {
      const state = await load();
      if (state.apps.includes(tab) && sender.frameId !== 0) return { active: true, mode: 'frame' };
      const solver = state.solvers[tab];
      if (solver && sender.frameId === 0) return { active: true, mode: 'tab', kind: solver.kind };
      return { active: false };
    }
    case 'open-captcha':
    case 'open-browser':
      return serial(async () => {
        const state = await load();
        if (!state.apps.includes(tab) || !webLink(message.url) || typeof message.id !== 'string')
          return null;
        const kind = message.type === 'open-captcha' ? 'captcha' : 'browser';
        await openSolver(state, tab, sender, { id: message.id, kind }, message.url);
        return null;
      });
    case 'captcha-mounted':
    case 'captcha-error': {
      const state = await load();
      const solver = state.solvers[tab];
      const app = solver ? solver.app : state.apps.includes(tab) ? tab : undefined;
      if (app === undefined || typeof message.captchaId !== 'string') return null;
      await relay(app, {
        type: message.type,
        id: message.id,
        captchaId: message.captchaId,
      });
      return null;
    }
    case 'token':
      return serial(async () => {
        const state = await load();
        const solver = state.solvers[tab];
        const app = solver ? solver.app : state.apps.includes(tab) ? tab : undefined;
        if (app === undefined || typeof message.token !== 'string') return null;
        await relay(app, {
          type: 'captcha-token',
          id: message.id,
          captchaId: message.captchaId,
          token: message.token.slice(0, 8192),
        });
        if (solver) await closeSolver(state, tab);
        return null;
      });
    case 'links': {
      const state = await load();
      const links = Array.isArray(message.links) ? message.links.filter(webLink).slice(0, 50) : [];
      const solver = state.solvers[tab];
      if (!links.length || !solver) return null;
      await relay(solver.app, {
        type: 'final-links',
        id: solver.id,
        page: webLink(message.page) ? message.page : undefined,
        links,
        clicked: !!message.clicked,
      });
      return null;
    }
    case 'solved':
      return serial(async () => {
        const state = await load();
        for (const [solver, entry] of Object.entries(state.solvers))
          if (entry.app === tab && entry.id === message.id) await closeSolver(state, solver);
        return null;
      });
    default:
      return null;
  }
}

ext.runtime.onMessage.addListener((message, sender, respond) => {
  handle(message, sender).then(respond, () => respond(null));
  return true;
});

ext.tabs.onRemoved.addListener((tab) =>
  serial(async () => {
    const state = await load();
    const apps = state.apps.filter((item) => item !== tab);
    delete state.owners[tab];
    const solvers = Object.fromEntries(
      Object.entries(state.solvers).filter(
        ([solver, entry]) => Number(solver) !== tab && entry.app !== tab,
      ),
    );
    await store({ ...state, apps, solvers });
  }),
);

ext.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.origins)
    void serial(async () => {
      const state = await load();
      const apps = state.apps.filter((tab) => state.origins.includes(state.owners[tab]));
      const solvers = Object.fromEntries(
        Object.entries(state.solvers).filter(([, entry]) => apps.includes(entry.app)),
      );
      await store({ ...state, apps, solvers });
    });
});

// Intercept Click'n'Load v2 POST payloads targeting 127.0.0.1:9666 / localhost:9666
if (ext.webRequest?.onBeforeRequest) {
  ext.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (details.method !== 'POST') return;
      const payload = {};
      const form = details.requestBody?.formData;
      if (form) {
        for (const key of ['crypted', 'jk', 'k', 'urls', 'source', 'passwords']) {
          if (Array.isArray(form[key]) && form[key].length) {
            payload[key] = key === 'passwords' ? form[key] : String(form[key][0]);
          }
        }
      } else if (details.requestBody?.raw?.[0]?.bytes) {
        try {
          const rawText = new TextDecoder().decode(
            new Uint8Array(details.requestBody.raw[0].bytes),
          );
          const params = new URLSearchParams(rawText);
          for (const key of ['crypted', 'jk', 'k', 'urls', 'source']) {
            const val = params.get(key);
            if (val) payload[key] = val;
          }
        } catch {
          // Ignore malformed request bodies.
        }
      }
      if (payload.crypted || payload.urls) {
        void deliverToMuxplorer({ type: 'cnl', payload });
      }
    },
    { urls: ['http://127.0.0.1:9666/flash/*', 'http://localhost:9666/flash/*'] },
    ['requestBody'],
  );
}

// Intercept file downloads started inside browser-fallback solver tabs and forward to Muxplorer
if (ext.downloads?.onCreated) {
  ext.downloads.onCreated.addListener((item) => {
    void serial(async () => {
      const state = await load();
      const directTab = typeof item.tabId === 'number' ? state.solvers[item.tabId] : undefined;
      let matchedTabId = directTab ? item.tabId : undefined;
      let solver = directTab;
      if (!solver && item.referrer) {
        const refOrigin = originOf(item.referrer);
        for (const [tabId, entry] of Object.entries(state.solvers)) {
          if (entry.kind !== 'browser') continue;
          const tabInfo = await ext.tabs.get(Number(tabId)).catch(() => null);
          if (tabInfo?.url && originOf(tabInfo.url) === refOrigin) {
            matchedTabId = Number(tabId);
            solver = entry;
            break;
          }
        }
      }
      const finalUrl = item.finalUrl || item.url;
      if (!solver || solver.kind !== 'browser' || !webLink(finalUrl)) return;
      await ext.downloads.cancel(item.id).catch(() => {});
      await ext.downloads.erase({ id: item.id }).catch(() => {});
      await relay(solver.app, {
        type: 'final-links',
        id: solver.id,
        page: item.referrer || undefined,
        links: [finalUrl],
        clicked: true,
      });
      if (matchedTabId !== undefined) await closeSolver(state, matchedTabId);
    });
  });
}

// Context menu: send links or selected text URLs directly to Muxplorer
function setupContextMenu() {
  if (!ext.contextMenus) return;
  ext.contextMenus.removeAll(() => {
    ext.contextMenus.create(
      {
        id: MENU_ID,
        title: 'Enviar a Muxplorer',
        contexts: ['link', 'selection'],
      },
      () => {
        void ext.runtime.lastError;
      },
    );
  });
}

ext.runtime.onInstalled.addListener(() => {
  setupContextMenu();
  void serial(async () => store(await load()));
});
if (ext.runtime.onStartup) {
  ext.runtime.onStartup.addListener(() => {
    setupContextMenu();
    void serial(async () => store(await load()));
  });
}

if (ext.contextMenus?.onClicked) {
  ext.contextMenus.onClicked.addListener((info) => {
    if (info.menuItemId !== MENU_ID) return;
    const links = [
      ...(info.linkUrl ? extractUrls(info.linkUrl) : []),
      ...(info.selectionText ? extractUrls(info.selectionText) : []),
    ];
    const unique = [...new Set(links)];
    if (unique.length) void deliverToMuxplorer({ type: 'capture-links', links: unique });
  });
}

ext.action.onClicked.addListener(() => ext.runtime.openOptionsPage());
