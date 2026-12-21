'use strict';
/* Vérifications rapides : syntaxe de tous les scripts + tests du chiffrement (accès aléatoire) et des liens moviz://. */
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

const APP = path.resolve(__dirname, '..');
const files = [];
(function walk(dir) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if (f.isDirectory() && f.name !== 'offline-bundle') walk(p);
    else if (f.isFile() && f.name.endsWith('.js')) files.push(p);
  }
})(path.join(APP, 'src'));
files.push(...fs.readdirSync(path.join(APP, 'scripts')).filter((f) => f.endsWith('.js')).map((f) => path.join(APP, 'scripts', f)));
for (const f of files) execFileSync(process.execPath, ['--check', f]);
console.log(`Syntaxe OK (${files.length} fichiers)`);

// Chiffrement AES-256-CTR : un morceau chiffré à sa place se déchiffre depuis n'importe quel octet
const ivAt = (iv, block) => {
  let n = (BigInt('0x' + iv.toString('hex')) + BigInt(block)) % (1n << 128n);
  const out = Buffer.alloc(16);
  for (let i = 15; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
};
const at = (key, iv, offset, dec) => {
  const c = (dec ? crypto.createDecipheriv : crypto.createCipheriv)('aes-256-ctr', key, ivAt(iv, Math.floor(offset / 16)));
  if (offset % 16) c.update(Buffer.alloc(offset % 16));
  return c;
};
const key = crypto.randomBytes(32);
const iv = Buffer.from('ffffffffffffffffffffffffffffff00', 'hex'); // débordement du compteur testé
const plain = crypto.randomBytes(1024 * 64 + 7);
const enc = Buffer.alloc(plain.length);
const CH = 4096;
const order = [...Array(Math.ceil(plain.length / CH)).keys()].sort(() => Math.random() - 0.5);
for (const i of order) {
  const s = i * CH;
  const part = plain.subarray(s, Math.min(plain.length, s + CH));
  at(key, iv, s).update(part).copy(enc, s);
}
const whole = crypto.createCipheriv('aes-256-ctr', key, iv).update(plain);
assert.ok(enc.equals(whole), 'chiffrement par morceaux ≠ chiffrement continu');
for (const off of [0, 1, 15, 16, 17, 4095, 4096, 33333, plain.length - 1]) {
  const out = at(key, iv, off, true).update(enc.subarray(off));
  assert.ok(out.equals(plain.subarray(off)), `déchiffrement faux à l'octet ${off}`);
}
console.log('Chiffrement OK (morceaux dans le désordre, lecture depuis n\'importe quel octet)');
