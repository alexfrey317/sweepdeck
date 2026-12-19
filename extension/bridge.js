// Bridges the SweepDeck PWA with the extension service worker.
// Only activates on manifest-pinned origins containing <meta name="sweepdeck-app" content="1">.
if (document.querySelector('meta[name="sweepdeck-app"]')) {
  window.postMessage({ type: 'SWEEPDECK_EXT_READY' }, location.origin);

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin || !event.data) return;
    if (event.data.type === 'SWEEPDECK_PING') {
      window.postMessage({ type: 'SWEEPDECK_EXT_READY' }, location.origin);
    } else if (event.data.type === 'SWEEPDECK_SYNC_CONFIG') {
      chrome.runtime.sendMessage({
        type: 'SWEEPDECK_SYNC_CONFIG',
        apiToken: event.data.apiToken || '',
        profile: event.data.profile || null,
      });
    } else if (event.data.type === 'SWEEPDECK_OPEN' && event.data.sweep) {
      chrome.runtime.sendMessage({
        type: 'SWEEPDECK_OPEN',
        sweep: event.data.sweep,
        apiToken: event.data.apiToken || '',
        profile: event.data.profile || null,
      });
    }
  });

  chrome.runtime.onMessage.addListener(msg => {
    if (msg?.type === 'SWEEPDECK_ENTERED') {
      window.postMessage({ type: 'SWEEPDECK_ENTERED', sweepId: msg.sweepId }, location.origin);
    }
  });
}
