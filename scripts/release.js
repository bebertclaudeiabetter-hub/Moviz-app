'use strict';
/*
 * Publication d'une version : compile l'installateur Windows puis copie dans ../downloads/desktop/ (dossier du site) :
 * Moviz-Setup-x.y.z.exe, son .blockmap (mises à jour partielles) et latest.yml (version annoncée aux applications).
 * Sur un Mac : « node scripts/release.js --mac » copie le .dmg, le .zip et latest-mac.yml.
 * Ensuite : envoyer ces fichiers par FTP dans downloads/desktop/ — les applications installées se mettent à jour seules.
 */
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.resolve(__dirname, '..');
const DIST = path.join(APP, 'dist');
const DEST = path.resolve(APP, '..', 'downloads', 'desktop');
const mac = process.argv.includes('--mac');
const skipBuild = process.argv.includes('--no-build');
const { version } = require('../package.json');

if (!skipBuild) execSync(`npm run ${mac ? 'dist:mac' : 'dist:win'}`, { cwd: APP, stdio: 'inherit' });

const wanted = mac
  ? [`Moviz-${version}-universal.dmg`, `Moviz-${version}-universal.dmg.blockmap`, `Moviz-${version}-universal.zip`, `Moviz-${version}-universal.zip.blockmap`, 'latest-mac.yml']
  : [`Moviz-Setup-${version}.exe`, `Moviz-Setup-${version}.exe.blockmap`, 'latest.yml'];

fs.mkdirSync(DEST, { recursive: true });
const copied = [];
for (const f of wanted) {
  const from = path.join(DIST, f);
  if (!fs.existsSync(from)) {
    if (f.endsWith('.blockmap')) continue; // facultatif
    throw new Error(`Fichier manquant après la compilation : ${f}`);
  }
  fs.copyFileSync(from, path.join(DEST, f));
  copied.push(f);
}
// Ménage : anciennes versions du même système (on garde la précédente pour les mises à jour partielles)
const pattern = mac ? /^Moviz-(\d+\.\d+\.\d+)-universal\.(dmg|zip)(\.blockmap)?$/ : /^Moviz-Setup-(\d+\.\d+\.\d+)\.exe(\.blockmap)?$/;
const versions = [...new Set(fs.readdirSync(DEST).map((f) => (f.match(pattern) || [])[1]).filter(Boolean))]
  .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
for (const old of versions.slice(2)) {
  for (const f of fs.readdirSync(DEST)) if (pattern.test(f) && f.includes(old)) fs.rmSync(path.join(DEST, f));
}

console.log(`\nVersion ${version} prête dans downloads/desktop/ :`);
for (const f of copied) console.log(`  - ${f} (${(fs.statSync(path.join(DEST, f)).size / 1024 / 1024).toFixed(1)} Mo)`);
console.log('\nEnvoie ces fichiers par FTP dans downloads/desktop/ : les applications installées se mettront à jour toutes seules.');
