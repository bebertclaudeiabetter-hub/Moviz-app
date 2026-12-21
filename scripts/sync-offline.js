'use strict';
/*
 * Copie dans l'application les fichiers du site nécessaires hors connexion (lancé avant chaque compilation) :
 * - src/offline-bundle/ : page « Téléchargements » identique à offline/index.php (version de secours, l'application
 *   en garde ensuite une copie à jour depuis le site) ;
 * - src/ui/fonts, src/ui/img : police Inter et logo pour la barre de titre, l'écran de démarrage et la page d'erreur.
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');      // dossier du site
const APP = path.resolve(__dirname, '..');
const OUT = path.join(APP, 'src', 'offline-bundle');
const UI = path.join(APP, 'src', 'ui');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const copy = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(ROOT, from), to); };

// Dépôt GitHub (sans le site autour) : on garde la copie déjà présente dans src/offline-bundle et src/ui
if (!fs.existsSync(path.join(ROOT, 'app', 'Views', 'offline', 'index.php'))) {
  if (!fs.existsSync(path.join(OUT, 'index.html'))) throw new Error('src/offline-bundle manquant et site introuvable.');
  console.log('Site absent : copie hors ligne existante conservée (src/offline-bundle).');
  process.exit(0);
}

fs.rmSync(OUT, { recursive: true, force: true });
for (const f of ['app.css', 'appearance.css', 'offline.css']) copy(`assets/css/${f}`, path.join(OUT, 'css', f));
for (const f of ['offline-db.js', 'offline.js', 'offline-page.js']) copy(`assets/js/${f}`, path.join(OUT, 'js', f));
copy('assets/fonts/inter.woff2', path.join(OUT, 'fonts', 'inter.woff2'));
copy('assets/img/moviz-wordmark.png', path.join(OUT, 'img', 'moviz-wordmark.png'));
copy('assets/img/moviz-new.192.png', path.join(OUT, 'img', 'icon.png'));

copy('assets/fonts/inter.woff2', path.join(UI, 'fonts', 'inter.woff2'));
copy('assets/img/moviz-new.192.png', path.join(UI, 'img', 'icon.png'));

// Sprite d'icônes du site (partials/icons.php sans l'en-tête PHP)
const icons = read('app/Views/partials/icons.php').replace(/^<\?php[\s\S]*?\?>\s*/, '').trim();
const brand = '<span class="logo__mark logo__mark--word"><img src="img/moviz-wordmark.png" alt="" width="40" height="40"></span>';

// Gabarit : mêmes blocs que app/Views/offline/index.php (version application de bureau)
const tpl = read('app/Views/offline/index.php');
const pick = (re) => { const m = tpl.match(re); if (!m) throw new Error(`offline/index.php : bloc introuvable ${re}`); return m[0]; };
const main = pick(/<main class="offline">[\s\S]*?<\/main>/)
  .replace(/<div class="offline__tips muted small">[\s\S]*?<\/div>/, () => {
    const tips = pick(/<\?php if \(desktop_app\(\)\): \?>([\s\S]*?)<\?php else: \?>/).replace(/<\?php if \(desktop_app\(\)\): \?>|<\?php else: \?>/g, '');
    return `<div class="offline__tips muted small">${tips}</div>`;
  });
const player = pick(/<div class="offline-player" id="off-player"[\s\S]*?(?=\s*<div id="toasts")/);

const php = (s) => s
  .replace(/<\?= e\(url\('\/'\)\) \?>/g, '{{SITE}}/')
  .replace(/<\?= e\(\$siteName\) \?>/g, 'Moviz')
  .replace(/<\?php[\s\S]*?\?>/g, '');

const html = `<!doctype html>
<html lang="fr">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <title>Téléchargements — Moviz</title>
    <meta name="theme-color" content="#09090b">
    <meta name="robots" content="noindex">
    <meta name="base-url" content="">
    <link rel="icon" href="img/icon.png">
    <link rel="stylesheet" href="css/app.css">
    <link rel="stylesheet" href="css/appearance.css">
    <link rel="stylesheet" href="css/offline.css">
</head>
<body class="offline-page desktop-app">
${icons}
<header class="offline__bar">
    <a class="logo" href="{{SITE}}/" data-online-link>${brand}<span class="logo__text">Moviz</span></a>
    <span class="offline__net" id="off-net" role="status"></span>
</header>

${php(main)}

${php(player)}

<div id="toasts" aria-live="polite"></div>
<script src="js/offline-db.js"></script>
<script src="js/offline.js"></script>
<script src="js/offline-page.js"></script>
</body>
</html>
`;
if (/<\?|\?>/.test(html)) throw new Error('Il reste du PHP dans la page générée.');
fs.writeFileSync(path.join(OUT, 'index.html'), html);
console.log('Page hors ligne et ressources copiées dans src/offline-bundle et src/ui.');
