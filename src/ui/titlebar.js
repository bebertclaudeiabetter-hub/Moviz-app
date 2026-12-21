'use strict';
/* Barre de titre : boutons → processus principal ; état (page, Rich Presence, mises à jour, téléchargements) ← processus principal. */
(() => {
  const api = window.movizChrome;
  const $ = (id) => document.getElementById(id);
  const body = document.body;
  if (api.platform === 'darwin') body.classList.add('mac');

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    api.send(btn.dataset.action, { x: Math.round(r.left), y: Math.round(r.bottom) });
  });
  // Double-clic sur la barre : agrandir / restaurer (comme une fenêtre classique)
  $('tb').addEventListener('dblclick', (e) => { if (!e.target.closest('button') && api.platform !== 'darwin') api.send('maximize'); });

  let loadedTimer = 0;
  api.on((s) => {
    if (s.accent) document.documentElement.style.setProperty('--accent', s.accent);
    if ('title' in s) { $('tb-title').textContent = s.title || 'Moviz'; }
    if ('canBack' in s) $('tb-back').disabled = !s.canBack;
    if ('canForward' in s) $('tb-forward').disabled = !s.canForward;
    if ('loading' in s) {
      clearTimeout(loadedTimer);
      body.classList.toggle('is-loading', s.loading);
      if (!s.loading) { body.classList.add('is-loaded'); loadedTimer = setTimeout(() => body.classList.remove('is-loaded'), 800); }
      else body.classList.remove('is-loaded');
    }
    if ('maximized' in s) {
      body.classList.toggle('is-max', s.maximized);
      $('tb-max').setAttribute('aria-label', s.maximized ? 'Restaurer' : 'Agrandir');
    }
    if ('fullscreen' in s) body.classList.toggle('is-fullscreen', s.fullscreen);
    if ('focused' in s) body.classList.toggle('blurred', !s.focused);

    if (s.presence) {
      const p = s.presence;
      const pill = $('tb-presence');
      pill.dataset.state = p.state;
      const short = {
        active: p.label, idle: 'Discord connecté', off: 'Présence coupée', 'signed-out': 'Discord', unlinked: 'Lier Discord',
        disabled: 'Présence coupée', 'no-discord': 'Discord fermé', error: 'Discord', starting: 'Discord',
      }[p.state] || 'Discord';
      $('tb-presence-text').textContent = short;
      pill.title = `Rich Presence Discord — ${p.label}${p.user ? ` (${p.user})` : ''}`;
    }

    if (s.update) {
      const u = s.update;
      const pill = $('tb-update');
      pill.dataset.state = u.state;
      const show = ['downloading', 'ready', 'manual'].includes(u.state);
      pill.hidden = !show;
      if (show) {
        $('tb-update-text').textContent = u.state === 'downloading'
          ? `Mise à jour ${u.percent || 0} %`
          : (u.state === 'ready' ? `Redémarrer (v${u.version})` : `Version ${u.version} disponible`);
        $('tb-update-bar').style.width = `${u.percent || 0}%`;
        pill.title = u.state === 'ready'
          ? 'La nouvelle version est prête : clique pour redémarrer maintenant (sinon, elle s\'installera à la fermeture).'
          : (u.notes || 'Nouvelle version de Moviz');
      }
    }

    if (s.downloads) {
      const d = s.downloads;
      $('tb-dl-count').hidden = !d.active;
      $('tb-dl-count').textContent = String(d.active || '');
      $('tb-dl-track').hidden = !d.active;
      $('tb-dl-bar').style.width = `${d.percent || 0}%`;
      $('tb-dl').title = d.active
        ? `Téléchargement : ${d.label} — ${Math.floor(d.percent || 0)} %${d.speed ? ` · ${d.speed}` : ''}`
        : 'Mes téléchargements (Ctrl+J)';
    }
  });
})();
