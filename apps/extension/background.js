// Muxplorer CAPTCHA helper (service worker), modelled on JDownloader's browser solver.
//
// The Muxplorer server runs the host's free-download flow. CAPTCHA widgets (reCAPTCHA,
// hCaptcha, Turnstile) only work on the host's own domain, so the extension opens that
// domain — framed inside Muxplorer or in a tab — replaces the page with the widget alone
// and relays the token back to the Muxplorer tab, which forwards it to the server.
//
// - "apps": Muxplorer tabs whose origin the user authorized. X-Frame-Options and CSP are
//   removed only for sub-frames of those tabs, so host pages can be framed there.
// - "solvers": tabs that Muxplorer opened on a host (CAPTCHA or browser fallback). Their
//   CSP is removed so the widget scripts can load.

const FRAME_RULE = 1;
const TAB_RULE = 2;
let queue = Promise.resolve();

function serial(work) {
  const next = queue.then(work);
  queue = next.catch(() => undefined);
  return next;
}

async function load() {
  const session = await chrome.storage.session.get({ apps: [], owners: {}, solvers: {} });
  const { origins } = await chrome.storage.local.get({ origins: [] });
  return { ...session, origins };
}

const stripped = (headers) => headers.map((header) => ({ header, operation: 'remove' }));

async function store(state) {
  await chrome.storage.session.set({
    apps: state.apps,
    owners: state.owners,
    solvers: state.solvers,
  });
  const solverTabs = Object.keys(state.solvers).map(Number);
  const rules = [];
  if (state.apps.length)
    rules.push({
      id: FRAME_RULE,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        responseHeaders: stripped(['x-frame-options', 'content-security-policy']),
      },
      condition: { tabIds: state.apps, resourceTypes: ['sub_frame'] },
    });
  if (solverTabs.length)
    rules.push({
      id: TAB_RULE,
      priority: 1,
      action: { type: 'modifyHeaders', responseHeaders: stripped(['content-security-policy']) },
      condition: { tabIds: solverTabs, resourceTypes: ['main_frame'] },
    });
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [FRAME_RULE, TAB_RULE],
    addRules: rules,
  });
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

async function relay(app, payload) {
  await chrome.tabs.sendMessage(app, { type: 'relay', payload }, { frameId: 0 }).catch(() => {});
}

async function openSolver(state, app, sender, entry, url) {
  // Open blank first so the CSP rule exists before the host page loads.
  const tab = await chrome.tabs.create({
    url: 'about:blank',
    openerTabId: app,
    index: (sender.tab.index ?? 0) + 1,
  });
  state.solvers[tab.id] = { app, ...entry };
  await store(state);
  await chrome.tabs.update(tab.id, { url });
}

async function closeSolver(state, solver) {
  const entry = state.solvers[solver];
  if (!entry) return;
  delete state.solvers[solver];
  await store(state);
  await chrome.tabs.remove(Number(solver)).catch(() => {});
  await chrome.tabs.update(entry.app, { active: true }).catch(() => {});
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
        return { authorized: true, origin };
      });
    case 'authorize': {
      const origin = originOf(sender.url);
      if (sender.frameId !== 0 || !origin) return null;
      await chrome.tabs.create({
        url: chrome.runtime.getURL('options.html#authorize=' + encodeURIComponent(origin)),
        openerTabId: tab,
      });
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

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  handle(message, sender).then(respond, () => respond(null));
  return true;
});

chrome.tabs.onRemoved.addListener((tab) =>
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

// Revoking an origin stops framing for its open tabs immediately.
chrome.storage.onChanged.addListener((changes, area) => {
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

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
