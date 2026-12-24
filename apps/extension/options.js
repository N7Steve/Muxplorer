const ext = globalThis.browser ?? globalThis.chrome;
const element = (id) => document.getElementById(id);

function originOf(value) {
  try {
    const url = new URL(value.trim());
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : '';
  } catch {
    return '';
  }
}

async function origins() {
  return (await ext.storage.local.get({ origins: [] })).origins;
}

async function render() {
  const list = await origins();
  element('empty').hidden = list.length > 0;
  element('list').replaceChildren(
    ...list.map((origin) => {
      const item = document.createElement('li');
      const code = document.createElement('code');
      code.textContent = origin;
      const remove = document.createElement('button');
      remove.textContent = 'Quitar';
      remove.addEventListener('click', async () => {
        await ext.storage.local.set({
          origins: (await origins()).filter((entry) => entry !== origin),
        });
        await render();
      });
      item.append(code, remove);
      return item;
    }),
  );
}

async function renderHeld() {
  const { held } = await ext.storage.session.get({ held: [] });
  element('held').hidden = !held.length;
  element('held-list').replaceChildren(
    ...held.map(({ id, site }) => {
      const item = document.createElement('li');
      const code = document.createElement('code');
      code.textContent = site || 'Página desconocida';
      const button = (label, accept) => {
        const node = document.createElement('button');
        node.textContent = label;
        node.className = accept ? 'primary' : '';
        node.addEventListener('click', () =>
          ext.runtime.sendMessage({ type: 'held', id, accept }).then(renderHeld),
        );
        return node;
      };
      item.append(code, button('Enviar a Muxplorer', true), button('Descartar', false));
      return item;
    }),
  );
}

async function requestHostAccess() {
  if (!ext.permissions?.request) return;
  try {
    await ext.permissions.request({ origins: ['<all_urls>'] });
  } catch {
    // Chrome grants host_permissions at install time; Firefox prompts on user gesture.
  }
}

async function authorize(origin) {
  await requestHostAccess();
  const list = await origins();
  if (origin && !list.includes(origin)) await ext.storage.local.set({ origins: [...list, origin] });
  await render();
}

element('add').addEventListener('submit', async (event) => {
  event.preventDefault();
  const origin = originOf(element('origin').value);
  if (!origin) return;
  element('origin').value = '';
  await authorize(origin);
});

const cnl = element('cnl');
cnl.addEventListener('change', () => ext.storage.local.set({ cnl: cnl.checked }));

async function closeTab() {
  const tab = await ext.tabs.getCurrent();
  if (tab?.id !== undefined) await ext.tabs.remove(tab.id);
}

const requested = originOf(new URLSearchParams(location.hash.slice(1)).get('authorize') ?? '');
if (requested) {
  element('ask').hidden = false;
  element('ask-origin').textContent = requested;
  element('accept').addEventListener('click', async () => {
    await authorize(requested);
    await closeTab();
  });
  element('reject').addEventListener('click', () => void closeTab());
}
void render();
void renderHeld();
void ext.storage.local.get({ cnl: true }).then((stored) => {
  cnl.checked = stored.cnl;
});
ext.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.held) void renderHeld();
  if (area === 'local' && changes.origins) void render();
});
