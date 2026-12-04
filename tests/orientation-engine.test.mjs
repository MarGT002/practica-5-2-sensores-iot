/** Pruebas del motor de orientación: neutro, límites, ruido, cruce 359/0, conflicto y datos nulos. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { angleDiff, classifyOrientation, neutralFrom, invalidReason } from '../assets/js/orientation-engine.js';
import { CONFIG } from '../assets/js/config.js';

const C = CONFIG.ORIENTATION;
const N = { beta0: 30, gamma0: 0, alpha0: 350 };      // teléfono en la mano, ligeramente inclinado
const s = (beta, gamma, alpha = 350) => ({ beta, gamma, alpha });
const cls = (sample, prev = null, en) => classifyOrientation(sample, N, C, prev, en);

test('diferencia circular: cruce 359° -> 0° no produce saltos', () => {
  assert.equal(angleDiff(5, 355), 10);
  assert.equal(angleDiff(355, 5), -10);
  assert.equal(angleDiff(180, 0), 180);
  assert.equal(angleDiff(0, 0), 0);
});

test('neutro: dentro de la zona muerta no hay gesto', () => {
  assert.equal(cls(s(30, 0)).gesture, 'NEUTRO');
  assert.equal(cls(s(36, 5)).gesture, 'NEUTRO');
});

test('límites: entra a 14° y sale al volver a la zona muerta (histéresis)', () => {
  assert.equal(cls(s(30 - 13, 0)).gesture, 'NEUTRO');
  assert.equal(cls(s(30 - 14, 0)).gesture, 'INCLINAR_ADELANTE');           // beta baja = parte superior se aleja
  assert.equal(cls(s(30 - 12, 0), 'INCLINAR_ADELANTE').gesture, 'INCLINAR_ADELANTE');
  assert.equal(cls(s(30 - 9, 0), 'INCLINAR_ADELANTE').gesture, 'NEUTRO');
  assert.equal(cls(s(30 + 20, 0)).gesture, 'INCLINAR_ATRAS');
  assert.equal(cls(s(30, 20)).gesture, 'INCLINAR_DERECHA');
  assert.equal(cls(s(30, -20)).gesture, 'INCLINAR_IZQUIERDA');
});

test('ruido alrededor del umbral no hace parpadear el gesto', () => {
  let prev = null;
  const seq = [];
  for (const d of [14.5, 13.2, 12.1, 13.8, 11.0, 12.9, 10.5]) {
    prev = cls(s(30 - d, 0), prev).gesture;
    seq.push(prev);
  }
  assert.ok(seq.every((g) => g === 'INCLINAR_ADELANTE'), seq.join(','));
});

test('dos ejes parecidos a la vez = conflicto; uno dominante gana', () => {
  assert.equal(cls(s(30 - 20, 19)).kind, 'conflict');
  assert.equal(cls(s(30 - 30, 15)).gesture, 'INCLINAR_ADELANTE');
});

test('cabina (alpha) deshabilitada por defecto; habilitada usa diferencia circular', () => {
  assert.equal(cls(s(30, 0, 20)).gesture, 'NEUTRO');                         // 350 -> 20 = +30°, pero sin comando
  const en = { pitch: true, roll: true, yaw: true };
  assert.equal(cls(s(30, 0, 20), null, en).gesture, 'ROTAR_IZQUIERDA');
  assert.equal(cls(s(30, 0, 320), null, en).gesture, 'ROTAR_DERECHA');
  assert.equal(cls(s(30, 0, 1), null, en).gesture, 'NEUTRO');                // +11°, dentro de 15°
});

test('valores nulos, beta extremo y pantalla horizontal son inválidos', () => {
  assert.equal(cls({ beta: null, gamma: 3, alpha: 1 }).kind, 'invalid');
  assert.equal(cls(s(85, 0)).kind, 'invalid');
  assert.match(invalidReason({ beta: 10, gamma: 0, screenAngle: 90 }, C), /horizontal/);
  assert.equal(classifyOrientation(s(30, 0), null, C).kind, 'invalid');
});

test('calibración: promedio y media circular de alpha', () => {
  const n = neutralFrom([s(10, 2, 358), s(12, 4, 2), { beta: null, gamma: 1, alpha: 1 }]);
  assert.equal(n.beta0, 11);
  assert.equal(n.gamma0, 3);
  assert.ok(Math.abs(angleDiff(n.alpha0, 0)) < 0.01, String(n.alpha0));
  assert.equal(neutralFrom([]), null);
});
