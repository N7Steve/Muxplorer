// Muxplorer CAPTCHA helper (content script, every frame, from document_start).
(() => {
  const APP = 'muxplorer-app';
  const EXTENSION = 'muxplorer-extension';
  const HASH = '#mx-captcha=';
  const version = chrome.runtime.getManifest().version;

  if (location.hash.startsWith(HASH)) void captcha();
  else if (window === window.top)
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        if (document.querySelector('meta[name="' + APP + '"]')) app();
        else void browser();
      },
      { once: true },
    );

  // --- Muxplorer page: bridge between the web app and the service worker ---
  function app() {
    const post = (message) =>
      window.postMessage({ source: EXTENSION, version, ...message }, location.origin);
    const register = async () => {
      const result = await chrome.runtime.sendMessage({ type: 'register' }).catch(() => null);
      const state = result?.authorized ? 'ready' : 'unauthorized';
      document.documentElement.dataset.muxplorerExtension = state;
      post({ type: 'state', state });
    };
    void register();
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.origins) void register();
    });
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (event.source !== window || event.origin !== location.origin || data?.source !== APP)
        return;
      if (data.type === 'hello') void register();
      if (data.type === 'authorize') void chrome.runtime.sendMessage({ type: 'authorize' });
      if (['open-captcha', 'open-browser'].includes(data.type))
        void chrome.runtime.sendMessage({ type: data.type, id: data.id, url: data.url });
      if (data.type === 'solved') void chrome.runtime.sendMessage({ type: 'solved', id: data.id });
    });
    chrome.runtime.onMessage.addListener((message) => {
      if (message?.type === 'relay' && message.payload) post(message.payload);
    });
  }

  // --- Host domain page that only shows the CAPTCHA widget (JDownloader style) ---
  async function captcha() {
    let request;
    try {
      request = JSON.parse(decodeURIComponent(location.hash.slice(HASH.length)));
    } catch {
      return;
    }
    const widgets = {
      turnstile: {
        script: 'https://challenges.cloudflare.com/turnstile/v0/api.js',
        className: 'cf-turnstile',
        field: '[name="cf-turnstile-response"]',
      },
      recaptcha: {
        script: 'https://www.google.com/recaptcha/api.js',
        className: 'g-recaptcha',
        field: '[name="g-recaptcha-response"]',
      },
      hcaptcha: {
        script: 'https://js.hcaptcha.com/1/api.js',
        className: 'h-captcha',
        field: '[name="h-captcha-response"]',
      },
    };
    const widget = widgets[request?.type];
    if (!widget || typeof request.sitekey !== 'string') return;
    // Stop the host page before any of its scripts run; only the widget is needed.
    window.stop();
    const state = await chrome.runtime.sendMessage({ type: 'hello' }).catch(() => null);
    const framed = state?.mode === 'frame' && window.parent === window.top;
    const tab = state?.mode === 'tab' && window === window.top;
    if (!state?.active || !(framed || tab)) return;

    const root = document.documentElement ?? document.appendChild(document.createElement('html'));
    root.replaceChildren();
    root.innerHTML =
      '<head><meta charset="utf-8"><title>Muxplorer · CAPTCHA</title><style>' +
      'html,body{margin:0;min-height:100%;background:#0d1018;color:#d8dcea;font:14px system-ui,sans-serif}' +
      'body{display:grid;place-items:center;gap:14px;padding:24px;box-sizing:border-box;min-height:100vh}' +
      'p{margin:0;text-align:center;color:#aab1c6}</style></head>' +
      '<body><p id="mx-host"></p><div id="mx-widget"></div><p id="mx-state">Resuelve el CAPTCHA para continuar la descarga.</p></body>';
    document.getElementById('mx-host').textContent = location.hostname;
    const container = document.getElementById('mx-widget');
    container.className = widget.className;
    container.dataset.sitekey = request.sitekey;
    container.dataset.theme = 'dark';
    if (request.action) container.dataset.action = request.action;
    if (request.cdata) container.dataset.cdata = request.cdata;
    const script = document.createElement('script');
    script.src = widget.script;
    script.async = true;
    document.head.append(script);

    const timer = setInterval(() => {
      const token = document.querySelector(widget.field)?.value;
      if (!token) return;
      clearInterval(timer);
      document.getElementById('mx-state').textContent = 'CAPTCHA enviado a Muxplorer.';
      void chrome.runtime.sendMessage({
        type: 'token',
        id: request.id,
        captchaId: request.captchaId,
        token,
      });
    }, 400);
  }

  // --- Host page opened in a tab as a fallback: forward the final link ---
  async function browser() {
    const state = await chrome.runtime.sendMessage({ type: 'hello' }).catch(() => null);
    if (!state?.active || state.mode !== 'tab' || state.kind !== 'browser') return;

    const files =
      /\.(?:rar|zip|7z|r\d\d|\d{3}|mkv|mp4|m4v|avi|mov|webm|m2ts|ts|iso|img|bin|tar|gz|xz|exe|pdf|epub|flac|mp3|srt)$/i;
    const host = location.hostname.replace(/^www\./, '');
    const candidate = (href) => {
      try {
        const url = new URL(href, location.href);
        if (!['http:', 'https:'].includes(url.protocol)) return undefined;
        const name = decodeURIComponent(url.pathname.split('/').pop() || '');
        const sub = url.hostname.replace(/^www\./, '');
        const file = files.test(name) && !/\.html?$/i.test(name);
        // Download servers usually live on a subdomain: s12.katfile.com, a-4.1fichier.com…
        const server = sub !== host && sub.endsWith('.' + host) && url.pathname.length > 4;
        if (/premium|payments|register|login/i.test(url.href)) return undefined;
        return file || server ? url.href : undefined;
      } catch {
        return undefined;
      }
    };
    const sent = new Set();
    const send = (links, clicked) => {
      const fresh = clicked ? links : links.filter((link) => !sent.has(link));
      if (!fresh.length) return;
      for (const link of fresh) sent.add(link);
      void chrome.runtime.sendMessage({
        type: 'links',
        page: location.href,
        links: fresh,
        clicked,
      });
    };
    const scan = () => {
      const links = new Set();
      for (const anchor of document.querySelectorAll('a[href]')) {
        const link = candidate(anchor.href);
        if (link) links.add(link);
      }
      send([...links].slice(0, 50), false);
    };
    // A click on the final link goes to Muxplorer instead of the local browser.
    document.addEventListener(
      'click',
      (event) => {
        const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
        const link = anchor && candidate(anchor.href);
        if (!link) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        send([link], true);
      },
      true,
    );
    scan();
    setInterval(scan, 1500);
  }
})();
