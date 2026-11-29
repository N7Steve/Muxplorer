// Muxplorer CAPTCHA & solver content script (Firefox & Chrome, every frame, document_start).
(() => {
  const ext = globalThis.browser ?? globalThis.chrome;
  const APP = 'muxplorer-app';
  const EXTENSION = 'muxplorer-extension';
  const HASH = '#mx-captcha=';
  const EVENT_NAME = '__muxplorer_captcha_event__';
  const version = ext.runtime.getManifest().version;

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

  // --- Muxplorer page: bridge between the web app and the background worker ---
  function app() {
    const post = (message) =>
      window.postMessage({ source: EXTENSION, version, ...message }, location.origin);
    const register = async () => {
      const result = await ext.runtime.sendMessage({ type: 'register' }).catch(() => null);
      const state = result?.authorized ? 'ready' : 'unauthorized';
      document.documentElement.dataset.muxplorerExtension = state;
      post({ type: 'state', state });
    };
    void register();
    ext.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.origins) void register();
    });
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (event.source !== window || event.origin !== location.origin || data?.source !== APP)
        return;
      if (data.type === 'hello') void register();
      if (data.type === 'authorize') void ext.runtime.sendMessage({ type: 'authorize' });
      if (['open-captcha', 'open-browser'].includes(data.type))
        void ext.runtime.sendMessage({ type: data.type, id: data.id, url: data.url });
      if (data.type === 'solved') void ext.runtime.sendMessage({ type: 'solved', id: data.id });
    });
    ext.runtime.onMessage.addListener((message) => {
      if (message?.type === 'relay' && message.payload) post(message.payload);
    });
  }

  // --- Host domain page that renders ONLY the official CAPTCHA widget (explicit render) ---
  async function captcha() {
    const rawHash = location.hash.slice(HASH.length);
    let request;
    try {
      request = JSON.parse(decodeURIComponent(rawHash));
    } catch {
      return;
    }
    const supported = ['turnstile', 'recaptcha', 'hcaptcha', 'cutcaptcha'];
    if (!supported.includes(request?.type) || typeof request.sitekey !== 'string') return;

    // Stop the host page before any of its scripts or trackers run.
    window.stop();
    const state = await ext.runtime.sendMessage({ type: 'hello' }).catch(() => null);
    const framed = state?.mode === 'frame' && window.parent === window.top;
    const tab = state?.mode === 'tab' && window === window.top;
    if (!state?.active || !(framed || tab)) return;

    // Restore clean host URL path so Turnstile/reCAPTCHA/hCaptcha see the exact expected page URL.
    try {
      const cleanPath =
        typeof request.pagePath === 'string' && request.pagePath.startsWith('/')
          ? request.pagePath
          : location.pathname + location.search;
      history.replaceState(null, '', cleanPath);
    } catch {
      // Keep current location if replaceState is restricted.
    }

    const root = document.documentElement ?? document.appendChild(document.createElement('html'));
    root.replaceChildren();
    root.innerHTML =
      '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Muxplorer · CAPTCHA</title><style>' +
      'html,body{margin:0;min-height:100%;background:#0d1018;color:#d8dcea;font:14px system-ui,-apple-system,sans-serif}' +
      'body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:22px;box-sizing:border-box;min-height:100vh}' +
      '.host{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#9ba7be;font-weight:600}' +
      '#mx-explain{font-size:13px;color:#d8dcea;max-width:26rem;text-align:center}' +
      '#mx-widget{min-height:74px;display:flex;align-items:center;justify-content:center}' +
      '#mx-state{margin:0;text-align:center;color:#aab1c6;font-size:13px;max-width:26rem}' +
      '</style></head>' +
      '<body>' +
      '<div class="host" id="mx-host"></div>' +
      '<p id="mx-explain" hidden></p>' +
      '<div id="mx-widget"></div>' +
      '<p id="mx-state">Resuelve el CAPTCHA para continuar en Muxplorer.</p>' +
      '</body>';

    document.getElementById('mx-host').textContent = location.hostname.replace(/^www\./, '');
    if (request.explain) {
      const explainEl = document.getElementById('mx-explain');
      explainEl.textContent = request.explain;
      explainEl.hidden = false;
    }

    void ext.runtime.sendMessage({
      type: 'captcha-mounted',
      id: request.id,
      captchaId: request.captchaId,
    });

    let finished = false;
    const reportToken = (token) => {
      if (finished || typeof token !== 'string' || !token) return;
      finished = true;
      const stateEl = document.getElementById('mx-state');
      if (stateEl) stateEl.textContent = 'CAPTCHA resuelto. Enviando respuesta a Muxplorer…';
      void ext.runtime.sendMessage({
        type: 'token',
        id: request.id,
        captchaId: request.captchaId,
        token,
      });
    };

    const reportError = () => {
      if (finished) return;
      if (framed) {
        finished = true;
        void ext.runtime.sendMessage({
          type: 'captcha-error',
          id: request.id,
          captchaId: request.captchaId,
        });
      } else {
        const stateEl = document.getElementById('mx-state');
        if (stateEl) {
          stateEl.textContent =
            'No se pudo cargar el widget del proveedor. Revisa si el bloqueador de rastreo del navegador está bloqueando este dominio.';
        }
      }
    };

    window.addEventListener(EVENT_NAME, (event) => {
      const detail = event.detail;
      if (!detail || typeof detail !== 'object') return;
      if (detail.kind === 'token' && typeof detail.token === 'string') reportToken(detail.token);
      if (detail.kind === 'error') reportError();
    });

    // Fallback DOM polling in case a widget populates its hidden response field directly.
    const pollTimer = setInterval(() => {
      if (finished) {
        clearInterval(pollTimer);
        return;
      }
      const field = document.querySelector(
        '[name="cf-turnstile-response"], [name="g-recaptcha-response"], [name="h-captcha-response"], [name="cutcaptcha_response"], #cutcaptcha_response',
      );
      if (field && typeof field.value === 'string' && field.value.trim().length > 10) {
        clearInterval(pollTimer);
        reportToken(field.value.trim());
      }
    }, 400);

    // Inject explicit widget renderer into the page's main JS world (like MyJDownloader's solver).
    const bootstrap = document.createElement('script');
    bootstrap.textContent = `(${mainWorldMount.toString()})(${JSON.stringify({
      eventName: EVENT_NAME,
      type: request.type,
      sitekey: request.sitekey,
      apiKey: request.apiKey || '',
      enterprise: Boolean(request.enterprise),
      invisible: Boolean(request.invisible),
      v3: Boolean(request.v3),
      stoken: request.stoken || '',
      action: request.action || '',
      cdata: request.cdata || '',
    })});`;
    document.head.append(bootstrap);
  }

  function mainWorldMount(cfg) {
    const emit = (detail) => {
      window.dispatchEvent(new CustomEvent(cfg.eventName, { detail }));
    };
    const onToken = (token) => {
      if (typeof token === 'string' && token.length > 0) emit({ kind: 'token', token });
    };
    const onError = () => {
      emit({ kind: 'error' });
    };
    const loadScript = (src) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.defer = true;
      script.onerror = onError;
      document.head.appendChild(script);
    };

    if (cfg.type === 'turnstile') {
      window.__mxTurnstileReady = () => {
        try {
          window.turnstile.render('#mx-widget', {
            sitekey: cfg.sitekey,
            theme: 'dark',
            ...(cfg.action ? { action: cfg.action } : {}),
            ...(cfg.cdata ? { cData: cfg.cdata } : {}),
            callback: onToken,
            'error-callback': () => {
              onError();
              return true;
            },
          });
        } catch {
          onError();
        }
      };
      loadScript(
        'https://challenges.cloudflare.com/turnstile/v0/api.js?onload=__mxTurnstileReady&render=explicit',
      );
      return;
    }

    if (cfg.type === 'recaptcha') {
      const base = cfg.enterprise
        ? 'https://www.google.com/recaptcha/enterprise.js'
        : 'https://www.google.com/recaptcha/api.js';
      window.__mxRecaptchaReady = () => {
        try {
          const api =
            cfg.enterprise && window.grecaptcha && window.grecaptcha.enterprise
              ? window.grecaptcha.enterprise
              : window.grecaptcha;
          if (cfg.v3) {
            api.ready(() => {
              api.execute(cfg.sitekey, { action: cfg.action || 'verify' }).then(onToken, onError);
            });
            return;
          }
          const widgetId = api.render('mx-widget', {
            sitekey: cfg.sitekey,
            theme: 'dark',
            size: cfg.invisible ? 'invisible' : 'normal',
            ...(cfg.stoken ? { stoken: cfg.stoken } : {}),
            callback: onToken,
            'error-callback': onError,
          });
          if (cfg.invisible) api.execute(widgetId);
        } catch {
          onError();
        }
      };
      const renderParam = cfg.v3 ? encodeURIComponent(cfg.sitekey) : 'explicit';
      loadScript(base + '?onload=__mxRecaptchaReady&render=' + renderParam);
      return;
    }

    if (cfg.type === 'hcaptcha') {
      window.__mxHcaptchaReady = () => {
        try {
          const widgetId = window.hcaptcha.render('mx-widget', {
            sitekey: cfg.sitekey,
            theme: 'dark',
            size: cfg.invisible ? 'invisible' : 'normal',
            callback: onToken,
            'error-callback': onError,
          });
          if (cfg.invisible) window.hcaptcha.execute(widgetId);
        } catch {
          onError();
        }
      };
      loadScript('https://js.hcaptcha.com/1/api.js?onload=__mxHcaptchaReady&render=explicit');
      return;
    }

    if (cfg.type === 'cutcaptcha') {
      const holder = document.getElementById('mx-widget');
      const box = document.createElement('div');
      box.className = 'cutcaptcha';
      box.dataset.sitekey = cfg.sitekey;
      if (cfg.apiKey) box.dataset.apikey = cfg.apiKey;
      holder.appendChild(box);
      window.SAs8610 = cfg.sitekey;
      const key = encodeURIComponent(cfg.apiKey || 'SAs8610');
      loadScript('https://api.cutcaptcha.net/captcha/' + key + '.js');
    }
  }

  // --- Host page opened in a tab as a fallback: forward the final link ---
  async function browser() {
    const state = await ext.runtime.sendMessage({ type: 'hello' }).catch(() => null);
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
      void ext.runtime.sendMessage({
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
