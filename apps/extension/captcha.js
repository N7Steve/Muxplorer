// CAPTCHA page. The background worker registers this script only while a CAPTCHA is open and only
// for that host. It stops the host page before it runs and leaves the provider's official widget.
(() => {
  if (!location.hash.startsWith('#mx-captcha=')) return;
  const ext = globalThis.browser ?? globalThis.chrome;
  const hash = location.hash;
  const EVENT = 'muxplorer-captcha';
  // Google and hCaptcha tokens live about two minutes; the server must confirm long before that.
  const LOAD_TIMEOUT = 20_000;
  const CONFIRM_TIMEOUT = 30_000;
  window.stop();

  const send = async (message) => {
    try {
      return await ext.runtime.sendMessage(message);
    } catch {
      return null;
    }
  };

  void (async () => {
    const session =
      window === window.top || window.parent === window.top
        ? await send({ type: 'captcha-hello', hash })
        : null;
    history.replaceState(null, '', location.pathname + location.search);
    if (!session) {
      // Not a CAPTCHA opened from Muxplorer: give the visitor the page they asked for.
      location.reload();
      return;
    }

    document.documentElement.innerHTML =
      '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>CAPTCHA · Muxplorer</title><style>' +
      'html,body{margin:0;background:#0d1018;color:#d8dcea;font:14px system-ui,-apple-system,sans-serif}' +
      'body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:22px 0;box-sizing:border-box;min-height:100vh}' +
      'p{margin:0;padding:0 16px;text-align:center;max-width:26rem}' +
      '#mx-host{font-size:12px;color:#9ba7be;font-weight:600}' +
      '#mx-widget{min-height:78px}' +
      '#mx-state{color:#aab1c6;font-size:13px}' +
      'button{border:0;border-radius:6px;padding:8px 14px;font:inherit;cursor:pointer;background:#5865c8;color:#fff}' +
      '[hidden]{display:none!important}' +
      '</style></head><body><p id="mx-host"></p><p id="mx-explain" hidden></p><div id="mx-widget"></div>' +
      '<p id="mx-state" role="status">Cargando el CAPTCHA…</p><button id="mx-retry" hidden>Reintentar</button></body>';
    const element = (id) => document.getElementById(id);
    const say = (text, retry = false) => {
      element('mx-state').textContent = text;
      element('mx-retry').hidden = !retry;
    };
    element('mx-host').textContent = location.hostname.replace(/^www\./, '');
    if (session.explain) {
      element('mx-explain').textContent = session.explain;
      element('mx-explain').hidden = false;
    }

    let mounted = false;
    let sent = false;
    let timer;
    const fail = (reason) => {
      clearTimeout(timer);
      if (mounted) {
        say('El proveedor del CAPTCHA no responde. Vuelve a intentarlo.', true);
        return;
      }
      say(
        'No se pudo cargar el CAPTCHA. Comprueba que ningún bloqueador impida cargar google.com, recaptcha.net o hcaptcha.com en esta página.',
      );
      void send({ type: 'captcha-error', reason });
    };
    const reset = (text) => {
      clearTimeout(timer);
      sent = false;
      say(text);
      window.dispatchEvent(new CustomEvent(EVENT + '-reset'));
    };

    // The widget runs in the page's own world; only strings cross over (Firefox included).
    window.addEventListener(EVENT, (event) => {
      let detail;
      try {
        detail = JSON.parse(event.detail);
      } catch {
        return;
      }
      if (detail.kind === 'ready') {
        clearTimeout(timer);
        mounted = true;
        say(
          session.passive ? 'Verificando…' : 'Resuelve el CAPTCHA para continuar en Muxplorer.',
          session.passive,
        );
        void send({ type: 'captcha-mounted' });
      } else if (detail.kind === 'retry') say('El reto se cerró o caducó.', true);
      else if (detail.kind === 'error') fail(String(detail.reason ?? 'widget'));
      else if (detail.kind === 'token' && typeof detail.token === 'string' && !sent) {
        sent = true;
        say('Enviando la respuesta a Muxplorer…');
        timer = setTimeout(
          () => say('Muxplorer no ha confirmado la respuesta. Comprueba que sigue abierto.', true),
          CONFIRM_TIMEOUT,
        );
        void send({ type: 'captcha-token', token: detail.token }).then((result) => {
          if (result?.delivered) return;
          clearTimeout(timer);
          say('No hay ninguna pestaña de Muxplorer abierta. Ábrela y vuelve a intentarlo.', true);
        });
      }
    });
    element('mx-retry').addEventListener('click', () =>
      reset('Resuelve el CAPTCHA para continuar en Muxplorer.'),
    );
    ext.runtime.onMessage.addListener((message) => {
      if (message?.type === 'captcha-reset')
        reset(message.message || 'La respuesta no fue aceptada. Resuelve el CAPTCHA otra vez.');
    });

    timer = setTimeout(() => fail('timeout'), LOAD_TIMEOUT);
    if (!(await send({ type: 'captcha-mount' }))) fail('inject');
  })();
})();
