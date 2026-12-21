'use strict';
/*
 * Sons d'ouverture de l'app, synthétisés ici (aucun fichier externe, aucun droit d'auteur) et calés sur
 * l'animation « Éclosion » : éclat 0 s, ondes 0,15 / 0,32 / 0,5 s, nom dévoilé 0,75 s, reflet 1,1 s.
 * Chaque son finit en fondu. L'app garde « Éclat » (2,5 s) : src/ui/sound/ouverture.wav.
 *
 *   node scripts/make-sounds.js                 → src/ui/sound/ouverture.wav (le son de l'app)
 *   node scripts/make-sounds.js --apercu [dir]  → 1-eclat.wav, 2-carillon.wav, 3-neon.wav pour comparer
 */
const fs = require('node:fs');
const path = require('node:path');

const SR = 44100;
let DUR = 2.0;
let N = Math.round(SR * DUR);
const setDur = (d) => { DUR = d; N = Math.round(SR * d); };
const TAU = Math.PI * 2;

// Hasard reproductible : le même script donne toujours exactement les mêmes fichiers.
let seed = 0x6d6f7669;
const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return ((seed >>> 0) / 4294967296) * 2 - 1; };

const track = () => [new Float32Array(N), new Float32Array(N)];
const at = (t) => Math.round(t * SR);
const cents = (f, c) => f * Math.pow(2, c / 1200);

// Ajoute une voix mono (fonction du temps local) dans la piste, avec panoramique (-1 gauche … 1 droite).
function add(tr, start, len, fn, pan = 0, gain = 1) {
  const gl = Math.cos((pan + 1) * Math.PI / 4) * gain;
  const gr = Math.sin((pan + 1) * Math.PI / 4) * gain;
  const s0 = at(start);
  const s1 = Math.min(N, s0 + at(len));
  for (let i = Math.max(0, s0); i < s1; i++) {
    const v = fn((i - s0) / SR);
    tr[0][i] += v * gl;
    tr[1][i] += v * gr;
  }
}

// Enveloppe : attaque linéaire puis décroissance exponentielle.
const env = (t, a, tau) => (t < a ? t / a : Math.exp(-(t - a) / tau));

// Réverbération de Schroeder (4 peignes + 2 passe-tout), longueurs différentes à gauche et à droite.
function reverb(tr, mix, size = 1, damp = 0.35) {
  const combsL = [1116, 1188, 1277, 1356].map((n) => Math.round(n * size));
  const combsR = combsL.map((n) => n + 23);
  const out = track();
  [combsL, combsR].forEach((combs, ch) => {
    const x = tr[ch];
    const wet = new Float32Array(N);
    for (const len of combs) {
      const buf = new Float32Array(len);
      let idx = 0;
      let lp = 0;
      for (let i = 0; i < N; i++) {
        const y = buf[idx];
        lp = y * (1 - damp) + lp * damp;
        buf[idx] = x[i] + lp * 0.84;
        idx = (idx + 1) % len;
        wet[i] += y * 0.25;
      }
    }
    for (const len of [556 + ch * 7, 441 + ch * 5]) {
      const buf = new Float32Array(len);
      let idx = 0;
      for (let i = 0; i < N; i++) {
        const b = buf[idx];
        const y = -wet[i] + b;
        buf[idx] = wet[i] + b * 0.5;
        idx = (idx + 1) % len;
        wet[i] = y;
      }
    }
    for (let i = 0; i < N; i++) out[ch][i] = x[i] * (1 - mix * 0.5) + wet[i] * mix;
  });
  return out;
}

// Fondu de sortie, normalisation (crête à -8 dB : son d'ouverture discret) et écriture WAV 16 bits stéréo.
function finish(tr, file) {
  const fadeFrom = at(DUR - 0.45);
  for (let i = fadeFrom; i < N; i++) {
    const g = Math.cos(((i - fadeFrom) / (N - fadeFrom)) * Math.PI / 2) ** 2;
    tr[0][i] *= g;
    tr[1][i] *= g;
  }
  for (let i = 0; i < 64; i++) { tr[0][i] *= i / 64; tr[1][i] *= i / 64; }
  let peak = 0;
  for (let i = 0; i < N; i++) peak = Math.max(peak, Math.abs(tr[0][i]), Math.abs(tr[1][i]));
  const norm = 0.4 / (peak || 1);
  const data = Buffer.alloc(N * 4);
  for (let i = 0; i < N; i++) {
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, tr[0][i] * norm)) * 32767), i * 4);
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, tr[1][i] * norm)) * 32767), i * 4 + 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8);
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(2, 22);
  head.writeUInt32LE(SR, 24); head.writeUInt32LE(SR * 4, 28); head.writeUInt16LE(4, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([head, data]));
}

// --- 1 · Éclat : montée de souffle, impact grave et accord lumineux, scintillement sur le reflet ------------------------
function eclat() {
  const tr = track();
  const HIT = 0.2;
  // Souffle qui monte (bruit filtré dont le filtre s'ouvre).
  let lp = 0;
  add(tr, 0, HIT + 0.03, (t) => {
    const fc = 300 * Math.pow(20, Math.min(1, t / HIT));
    lp += (1 - Math.exp(-TAU * fc / SR)) * (rnd() - lp);
    const g = Math.pow(Math.min(1, t / HIT), 2) * (t > HIT ? Math.max(0, 1 - (t - HIT) / 0.03) : 1);
    return lp * g * 0.5;
  });
  // Impact : sinus grave qui plonge + petit clic.
  let ph = 0;
  add(tr, HIT, 1.2, (t) => {
    ph += TAU * (45 + 50 * Math.exp(-t / 0.08)) / SR;
    return Math.sin(ph) * env(t, 0.004, 0.32) * 0.9;
  });
  let cl = 0;
  add(tr, HIT, 0.02, (t) => { cl += 0.5 * (rnd() - cl); return cl * Math.exp(-t / 0.004) * 0.6; });
  // Accord La majeur 9 (A2 E3 A3 C#4 E4 B4), deux voix légèrement désaccordées par note.
  [110, 164.81, 220, 277.18, 329.63, 493.88].forEach((f, k) => {
    const pan = (k % 2 ? 1 : -1) * 0.35;
    add(tr, HIT, DUR, (t) => {
      const e = env(t, 0.015, 1.15);
      let v = 0;
      for (const c of [-4, 4]) {
        const ff = cents(f, c);
        v += Math.sin(TAU * ff * t) + 0.3 * Math.sin(TAU * 2 * ff * t) * Math.exp(-t / 0.4) + 0.1 * Math.sin(TAU * 3 * ff * t) * Math.exp(-t / 0.2);
      }
      return v * e * 0.19;
    }, pan);
  });
  // Scintillement (gamme pentatonique de La) quand le reflet traverse le nom.
  [1760, 2217.46, 2637.02, 3520, 4434.92].forEach((f, k) => {
    add(tr, 1.08 + k * 0.045, 0.6, (t) => Math.sin(TAU * f * t) * env(t, 0.002, 0.18) * 0.12, k % 2 ? 0.6 : -0.6);
  });
  return reverb(tr, 0.38, 1.1);
}

// --- 2 · Carillon : trois cloches qui montent avec les trois ondes, nappe douce quand le nom apparaît --------------------
function carillon() {
  const tr = track();
  const bell = (f, pan, gain) => (t) => {
    const idx = 3.2 * Math.exp(-t / 0.25) + 0.4;
    const mod = Math.sin(TAU * f * 1.4 * t) * idx;
    return (Math.sin(TAU * f * t + mod) + 0.25 * Math.sin(TAU * f * 2.76 * t) * Math.exp(-t / 0.15)) * env(t, 0.002, 0.75) * gain;
  };
  add(tr, 0.15, DUR, bell(659.26, -0.45, 0.32), -0.45);   // Mi 5
  add(tr, 0.32, DUR, bell(880.0, 0, 0.3), 0);             // La 5
  add(tr, 0.5, DUR, bell(1108.73, 0.45, 0.28), 0.45);     // Do# 6
  // Nappe : La 3 + Mi 4 + La 4 en sinus doux qui gonflent.
  [220, 329.63, 440].forEach((f, k) => {
    add(tr, 0.7, DUR, (t) => {
      const e = Math.min(1, t / 0.35) * Math.exp(-Math.max(0, t - 0.35) / 1.2);
      return (Math.sin(TAU * f * t) + 0.5 * Math.sin(TAU * cents(f, 6) * t)) * e * 0.07;
    }, (k - 1) * 0.5);
  });
  // Petit tintement final sur le reflet.
  add(tr, 1.1, 0.8, bell(1760, 0.2, 0.09), 0.2);
  return reverb(tr, 0.5, 1.25, 0.3);
}

// --- 3 · Néon : battement sourd, nappe synthé qui s'ouvre, arpège qui grimpe -----------------------------------------------
function neon() {
  const tr = track();
  // Battement grave.
  let ph = 0;
  add(tr, 0, 0.6, (t) => { ph += TAU * (50 + 90 * Math.exp(-t / 0.03)) / SR; return Math.sin(ph) * env(t, 0.002, 0.16) * 0.7; });
  // Nappe : dents de scie anti-repliement (polyBLEP), filtre qui s'ouvre puis se referme un peu.
  const blep = (p, dt) => {
    if (p < dt) { const x = p / dt; return x + x - x * x - 1; }
    if (p > 1 - dt) { const x = (p - 1) / dt; return x * x + x + x + 1; }
    return 0;
  };
  [146.83, 220, 277.18, 369.99].forEach((f, k) => {
    [-8, 8].forEach((c, j) => {
      const ff = cents(f, c);
      const dt = ff / SR;
      let p = (k * 0.31 + j * 0.57) % 1;
      let y1 = 0;
      let y2 = 0;
      add(tr, 0.05, DUR, (t) => {
        p += dt;
        if (p >= 1) p -= 1;
        const saw = 2 * p - 1 - blep(p, dt);
        const fc = t < 0.8 ? 220 + 3300 * Math.pow(t / 0.8, 1.6) : 3520 - 2000 * Math.min(1, (t - 0.8) / 1.0);
        const a = 1 - Math.exp(-TAU * fc / SR);
        y1 += a * (saw - y1);
        y2 += a * (y1 - y2);
        const e = Math.min(1, t / 0.45);
        return y2 * e * 0.085;
      }, (j ? 1 : -1) * 0.55);
    });
  });
  // Arpège Ré majeur qui monte (Ré5 Fa#5 La5 Ré6), un peu de gauche à droite.
  [587.33, 739.99, 880, 1174.66].forEach((f, k) => {
    add(tr, 0.25 + k * 0.15, 0.9, (t) => {
      const tri = (2 / Math.PI) * Math.asin(Math.sin(TAU * f * t));
      return (tri * 0.6 + Math.sin(TAU * f * 2 * t) * 0.2) * env(t, 0.003, 0.16) * 0.2;
    }, -0.6 + k * 0.4);
  });
  // Écho de la dernière note quand le reflet passe.
  add(tr, 1.1, 0.8, (t) => Math.sin(TAU * 1174.66 * t) * env(t, 0.003, 0.2) * 0.07, 0.6);
  return reverb(tr, 0.32, 0.9, 0.45);
}

const SOUNDS = [['1-eclat', eclat, 2.5], ['2-carillon', carillon, 2.0], ['3-neon', neon, 2.0]];
function write(fn, dur, file) {
  setDur(dur);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  finish(fn(), file);
  console.log(`${path.relative(process.cwd(), file)}  ${dur} s  ${(fs.statSync(file).size / 1024).toFixed(0)} Ko`);
}
if (process.argv.includes('--apercu')) {
  const dir = path.resolve(process.argv.find((a, i) => i > 1 && !a.startsWith('--')) || path.join(__dirname, '..', 'apercu-splash', 'sons'));
  for (const [name, fn, dur] of SOUNDS) write(fn, dur, path.join(dir, `${name}.wav`));
} else {
  write(eclat, 2.5, path.join(__dirname, '..', 'src', 'ui', 'sound', 'ouverture.wav'));
}
