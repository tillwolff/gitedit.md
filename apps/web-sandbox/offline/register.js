// The sandbox origin's offline support (D-60, src/sw.ts): the web app frames this page, hidden, once a repository or
// the demo opens (apps/web src/sandbox-offline.ts). It registers the service worker that keeps Mermaid, the Word and
// PowerPoint viewer and draw.io working offline, and tells the app how that went: `ready`, `failed` or `unsupported`.
// The message says nothing else, so it goes to whatever page frames this one; only the web app may (frame-ancestors).
(function () {
  'use strict';
  function tell(state) {
    if (window.parent !== window) window.parent.postMessage({ type: 'gitedit-sandbox-offline', state: state }, '*');
  }
  if (!('serviceWorker' in navigator)) {
    tell('unsupported');
    return;
  }
  navigator.serviceWorker
    .register('/sw.js', { scope: '/' })
    .then(function () {
      return navigator.serviceWorker.ready;
    })
    .then(
      function () {
        tell('ready');
      },
      function () {
        tell('failed');
      },
    );
})();
