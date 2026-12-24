// Bridge between the Muxplorer page and the extension. Runs in top-level pages only and does
// nothing outside pages that declare themselves as Muxplorer; the background worker decides
// whether their origin was authorized by the user.
(() => {
  if (globalThis.__muxplorerBridge || !document.querySelector('meta[name="muxplorer-app"]')) return;
  globalThis.__muxplorerBridge = true;
  const ext = globalThis.browser ?? globalThis.chrome;
  const { version } = ext.runtime.getManifest();
  const FORWARDED = ['open-captcha', 'close-captcha', 'captcha-rejected', 'solved', 'received'];

  const post = (message) =>
    window.postMessage({ source: 'muxplorer-extension', version, ...message }, location.origin);
  // After an extension update this copy is orphaned and the API throws synchronously.
  const send = async (message) => {
    try {
      return await ext.runtime.sendMessage(message);
    } catch {
      return null;
    }
  };
  const register = async (hello) => {
    const result = await send({ type: 'register', ...hello });
    if (!result) return;
    const state = result.authorized ? 'ready' : 'unauthorized';
    document.documentElement.dataset.muxplorerExtension = state;
    post({ type: 'state', state });
    if (result.pending) post({ type: 'pending', count: result.pending });
  };

  ext.runtime.onMessage.addListener((message) => {
    if (message?.type === 'relay' && message.payload) post(message.payload);
  });
  ext.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.origins) void register({ again: true });
  });
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (event.source !== window || event.origin !== location.origin) return;
    if (data?.source !== 'muxplorer-app') return;
    if (data.type === 'hello')
      void register({ again: true, listening: true, acks: data.acks === true });
    // Opening the authorization page always comes from a click on Muxplorer's button.
    else if (data.type === 'authorize') {
      if (window.navigator.userActivation?.isActive !== false) void send({ type: 'authorize' });
    } else if (FORWARDED.includes(data.type)) void send({ ...data, source: undefined });
  });
  void register({});
})();
