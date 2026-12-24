// The page that sent the links was replaced by this one before its click could be verified.
const ext = globalThis.browser ?? globalThis.chrome;

async function review() {
  const { held } = await ext.storage.session.get({ held: [] });
  document.getElementById('review').hidden = !held.length;
}

if (window === window.top) {
  document.querySelector('#review button').addEventListener('click', () => {
    void ext.runtime.openOptionsPage();
  });
  ext.storage.onChanged.addListener(() => void review());
  void review();
}
