'use strict';
/* Page « connexion impossible » : réessaie seule dès que le réseau revient. */
(() => {
  const q = new URLSearchParams(location.search);
  const target = q.get('u') || '';
  const code = q.get('c') || '';
  const retry = document.getElementById('er-retry');
  const site = new URL(retry.href).origin;
  let back = site + '/';
  try { if (new URL(target).origin === site) back = target; } catch { /* adresse absente */ }
  retry.href = back;
  if (code && !/^-(10[0-9]|1[0-9]{2}|2\d\d)$/.test(code)) {
    document.getElementById('er-title').textContent = 'Le site ne répond pas';
    document.getElementById('er-text').textContent = 'Moviz a rencontré un problème. Réessaie dans un instant.';
  }
  if (code) document.getElementById('er-code').textContent = `Code ${code}`;

  const go = () => { location.href = back; };
  window.addEventListener('online', () => setTimeout(go, 800));
  // Nouvel essai régulier (le réseau peut revenir sans événement « online »)
  let delay = 5000;
  const tick = () => {
    if (!navigator.onLine) { setTimeout(tick, 4000); return; }
    const probe = new Image();
    probe.onload = go;
    probe.onerror = () => {
      delay = Math.min(60000, delay * 1.6);
      setTimeout(tick, delay);
    };
    probe.src = `${site}/assets/img/favicon.svg?ping=${Date.now()}`;
  };
  setTimeout(tick, delay);
})();
