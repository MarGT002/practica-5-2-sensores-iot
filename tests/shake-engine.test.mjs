/** Pruebas del motor de sacudidas: proyección vertical, frenado sin doble conteo, vibración y datos nulos. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { verticalUp, verticalAccel, linearFrom, stepShake, SHAKE_IDLE, G } from '../assets/js/shake-engine.js';
import { CONFIG } from '../assets/js/config.js';

const S = CONFIG.SHAKE;
const close = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) < e, `${a} ≉ ${b}`);

function run(samples) {
  let st = SHAKE_IDLE;
  const ev = [];
  for (const s of samples) { const r = stepShake(st, s, S); st = r.state; if (r.event) ev.push({ t: s.t, ...r.event }); }
  return ev;
}
const curve = (pairs) => pairs.map(([t, av]) => ({ t, av }));

test('vector arriba: plano boca arriba = +Z, vertical = +Y', () => {
  const flat = verticalUp(0, 0); close(flat.x, 0); close(flat.y, 0); close(flat.z, 1);
  const up = verticalUp(90, 0); close(up.y, 1); close(up.z, 0);
  close(verticalAccel({ x: 0, y: 0, z: 3 }, 0, 0), 3);
  close(verticalAccel({ x: 0, y: 3, z: 0 }, 90, 0), 3);
  assert.equal(verticalAccel(null, 0, 0), null);
  assert.equal(verticalAccel({ x: 0, y: 0, z: 1 }, null, 0), null);
});

test('sacudida hacia arriba con su frenado = UNA orden ARRIBA (el frenado no cuenta como ABAJO)', () => {
  const ev = run(curve([[0, 0], [20, 6.5], [60, 8], [120, 1], [180, -5], [220, -7], [400, -2], [600, 6], [900, 0], [1100, 0]]));
  const shakes = ev.filter((e) => e.type === 'sacudida');
  assert.equal(shakes.length, 1);
  assert.equal(shakes[0].dir, 'ARRIBA');
  assert.ok(ev.some((e) => e.type === 'fin'));
});

test('sacudida hacia abajo', () => {
  const ev = run(curve([[0, -6], [80, -3], [160, 4.5], [1000, 0]]));
  assert.deepEqual(ev.filter((e) => e.type === 'sacudida').map((e) => e.dir), ['ABAJO']);
});

test('vibración (frenado < 100 ms) y empujón sin frenado se descartan', () => {
  assert.equal(run(curve([[0, 6], [40, -6], [1000, 0]])).filter((e) => e.type === 'sacudida').length, 0);
  const ev = run(curve([[0, 6], [100, 5], [200, 3], [350, 1], [1500, 0]]));
  assert.equal(ev.filter((e) => e.type === 'sacudida').length, 0);
  assert.ok(ev.some((e) => e.type === 'descartada'));
});

test('debajo del umbral no inicia; valores nulos no rompen y descartan una sacudida en curso', () => {
  assert.deepEqual(run(curve([[0, 4.9], [100, -4.9]])), []);
  const ev = run([{ t: 0, av: 6 }, { t: 50, av: null }, { t: 1000, av: 0 }]);
  assert.ok(ev.some((e) => e.type === 'descartada'));
});

test('aceleración lineal: usa acceleration; si es null estima la gravedad y valida |g|', () => {
  const cfg = CONFIG.SENSORS;
  assert.equal(linearFrom({ acceleration: { x: 1, y: 2, z: 3 } }, null, cfg).source, 'acceleration');
  let g = null; let r;
  for (let i = 0; i < 60; i++) { r = linearFrom({ acceleration: null, accelerationIncludingGravity: { x: 0, y: 0, z: G } }, g, cfg); g = r.gravity; }
  assert.equal(r.source, 'estimada');
  r = linearFrom({ accelerationIncludingGravity: { x: 0, y: 0, z: G + 4 } }, g, cfg);
  close(r.linear.z, 4 * cfg.GRAVITY_LPF, 1e-6);           // la gravedad estimada absorbe solo el 10 % del pico
  assert.equal(linearFrom({ accelerationIncludingGravity: { x: 0, y: 0, z: 3 } }, null, cfg).source, 'no_fiable');
  assert.equal(linearFrom({}, null, cfg).source, 'sin_datos');
});
