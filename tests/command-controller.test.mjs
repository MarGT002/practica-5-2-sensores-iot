/**
 * Pruebas del controlador 5.2: filtro temporal, hombre muerto, pulsos de sacudida, táctil, DETENER,
 * datos viejos, conflicto, fallos y respuestas tardías. Reloj y adaptador falsos: no hay red ni DOM.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CommandController, STATES } from '../assets/js/command-controller.js';
import { CONFIG } from '../assets/js/config.js';

const CATALOG = ['AVANZAR', 'RETROCEDER', 'GIRAR_IZQUIERDA', 'GIRAR_DERECHA', 'SUBIR_BRAZO', 'BAJAR_BRAZO',
  'ABRIR_PALA', 'CERRAR_PALA', 'DETENER', 'ENCENDER', 'LUCES', 'BOCINA', 'DEMO'];
const tick = () => new Promise((r) => setImmediate(r));

function rig({ status = 201, fail = false } = {}) {
  const sent = []; const events = []; let now = 0; const resolvers = [];
  const sink = {
    manual: false,
    send(name) {
      sent.push(name);
      if (sink.manual) return new Promise((res, rej) => resolvers.push({ name, res, rej }));
      return fail ? Promise.reject(new Error('sin red')) : Promise.resolve({ status, body: {} });
    }
  };
  const c = new CommandController({ control: CONFIG.CONTROL, shake: CONFIG.SHAKE, gestureMap: CONFIG.GESTURE_MAP,
    stop: CONFIG.STOP_COMMAND, sink, now: () => now, onEvent: (t, d) => events.push([t, d]) });
  c.setCatalog(CATALOG);
  const sample = (orient, extra = {}, dt = 50) => { now += dt; return c.actualizar({ t: now, orient, ...extra }); };
  const hold = async (orient, ms, dt = 50) => { for (let t = 0; t < ms; t += dt) { sample(orient, {}, dt); await tick(); } };
  return { c, sent, events, sample, hold, sink, resolvers, get now() { return now; }, adv: (ms) => { now += ms; } };
}
const O = (gesture, kind = 'move') => ({ gesture, kind });
const NEU = O('NEUTRO', 'neutral');

async function armed(o) {
  const r = rig(o);
  r.c.iniciar(); r.c.armar(); r.c.setEnable(true);
  await r.hold(NEU, 300);
  r.sent.length = 0;
  return r;
}

test('inicia DESARMADO; LOCAL simula sin llamar a la API y sin botón de hombre muerto', async () => {
  const r = rig();
  assert.equal(r.c.state, STATES.DESARMADO);
  r.c.iniciar();
  assert.equal(r.c.state, STATES.LOCAL);
  await r.hold(NEU, 300);
  await r.hold(O('INCLINAR_ADELANTE'), 400);
  assert.deepEqual(r.sent, []);
  assert.ok(r.events.some(([t, d]) => t === 'request' && d.simulated && d.name === 'AVANZAR'));
});

test('armado: exige neutral y STABLE_MS; envía una sola vez por transición', async () => {
  const r = rig(); r.c.iniciar(); r.c.armar(); r.c.setEnable(true);
  await r.hold(O('INCLINAR_ADELANTE'), 500);
  assert.deepEqual(r.sent, [], 'enclavado hasta ver neutral');
  await r.hold(NEU, 300);
  await r.hold(O('INCLINAR_ADELANTE'), 200);
  assert.deepEqual(r.sent, [], 'menos de 250 ms');
  await r.hold(O('INCLINAR_ADELANTE'), 600);
  assert.deepEqual(r.sent, ['AVANZAR']);
  await r.hold(NEU, 300);
  assert.deepEqual(r.sent, ['AVANZAR', 'DETENER']);
});

test('cambio de dirección -> DETENER y después la nueva orden', async () => {
  const r = await armed();
  await r.hold(O('INCLINAR_ADELANTE'), 300);
  await r.hold(O('INCLINAR_ATRAS'), 300);
  assert.deepEqual(r.sent, ['AVANZAR', 'DETENER', 'RETROCEDER']);
});

test('hombre muerto: soltar en movimiento -> DETENER y enclavamiento', async () => {
  const r = await armed();
  await r.hold(O('INCLINAR_DERECHA'), 300);
  r.c.setEnable(false);
  await tick();
  assert.deepEqual(r.sent, ['GIRAR_DERECHA', 'DETENER']);
  await r.hold(O('INCLINAR_DERECHA'), 400);
  assert.deepEqual(r.sent, ['GIRAR_DERECHA', 'DETENER'], 'sin botón no hay movimiento');
  r.c.setEnable(true);
  await r.hold(O('INCLINAR_DERECHA'), 400);
  assert.equal(r.sent.length, 2, 'tras soltar requiere neutral');
});

test('conflicto, datos inválidos y lecturas viejas -> DETENER inmediato', async () => {
  for (const extra of [{ orient: O('CONFLICTO', 'conflict') }, { orient: O('INVALIDO', 'invalid') }, { orient: O('INCLINAR_ADELANTE'), stale: true }]) {
    const r = await armed();
    await r.hold(O('INCLINAR_ADELANTE'), 300);
    r.sample(extra.orient, { stale: extra.stale });
    await tick();
    assert.deepEqual(r.sent, ['AVANZAR', 'DETENER'], JSON.stringify(extra));
  }
});

test('sacudida = pulso: comando y DETENER a los 500 ms; suspende la orientación; luego exige neutral', async () => {
  const r = await armed();
  r.sample(NEU, { shake: { type: 'inicio', dir: 'ARRIBA' } });
  r.sample(O('INCLINAR_ADELANTE'), { shake: { type: 'sacudida', dir: 'ARRIBA' } });
  await tick();
  assert.deepEqual(r.sent, ['SUBIR_BRAZO']);
  await r.hold(O('INCLINAR_ADELANTE'), 400);
  assert.deepEqual(r.sent, ['SUBIR_BRAZO'], 'orientación suspendida');
  r.adv(100); r.c.tick(r.now);
  await tick();
  assert.deepEqual(r.sent, ['SUBIR_BRAZO', 'DETENER']);
  r.sample(O('INCLINAR_ADELANTE'), { shake: { type: 'fin' } });
  await r.hold(O('INCLINAR_ADELANTE'), 400);
  assert.equal(r.sent.length, 2, 'enclavado tras la sacudida');
  await r.hold(NEU, 300);
  await r.hold(O('INCLINAR_ADELANTE'), 300);
  assert.deepEqual(r.sent.slice(2), ['AVANZAR']);
});

test('sacudida durante una inclinación activa detiene la inclinación primero', async () => {
  const r = await armed();
  await r.hold(O('INCLINAR_ADELANTE'), 300);
  r.sample(O('INCLINAR_ADELANTE'), { shake: { type: 'inicio', dir: 'ABAJO' } });
  await tick();
  assert.deepEqual(r.sent, ['AVANZAR', 'DETENER']);
});

test('táctil: mantener = comando, soltar = DETENER; toque = una orden sin movimiento activo', async () => {
  const r = await armed();
  r.c.touchHold('ABRIR_PALA', true); await tick();
  r.c.touchToggle('LUCES'); await tick();
  r.c.touchHold('ABRIR_PALA', false); await tick();
  r.c.touchToggle('LUCES'); await tick();
  assert.deepEqual(r.sent, ['ABRIR_PALA', 'DETENER', 'LUCES']);
});

test('DETENER manual desarma y exige rearme', async () => {
  const r = await armed();
  await r.hold(O('INCLINAR_IZQUIERDA'), 300);
  r.c.detener(); await tick();
  assert.deepEqual(r.sent, ['GIRAR_IZQUIERDA', 'DETENER']);
  assert.equal(r.c.state, STATES.LOCAL);
});

test('vigilancia: sin muestras con movimiento activo -> DETENER', async () => {
  const r = await armed();
  await r.hold(O('INCLINAR_ADELANTE'), 300);
  r.adv(600); r.c.tick(r.now); await tick();
  assert.deepEqual(r.sent, ['AVANZAR', 'DETENER']);
});

test('fallo de red -> ERROR, intenta DETENER y ya no interpreta', async () => {
  const r = rig({ fail: true }); r.c.iniciar(); r.c.armar(); r.c.setEnable(true);
  await r.hold(NEU, 300);
  await r.hold(O('INCLINAR_ADELANTE'), 300);
  await tick(); await tick();
  assert.equal(r.c.state, STATES.ERROR);
  assert.deepEqual(r.sent, ['AVANZAR', 'DETENER']);
  await r.hold(O('INCLINAR_ATRAS'), 400);
  assert.equal(r.sent.length, 2);
});

test('respuesta tardía tras DETENER se ignora (no provoca ERROR)', async () => {
  const r = await armed();
  r.sink.manual = true;
  await r.hold(O('INCLINAR_ADELANTE'), 300);
  r.c.detener();
  r.resolvers[0].res({ status: 409, body: {} });
  r.resolvers[1].res({ status: 201, body: {} });
  await tick(); await tick();
  assert.notEqual(r.c.state, STATES.ERROR);
  assert.ok(r.events.some(([t, d]) => t === 'response' && d.late));
});

test('rotación (cabina) usa los códigos 7/8 del catálogo; sin ese comando no envía nada', async () => {
  const r = await armed();
  await r.hold(O('ROTAR_IZQUIERDA'), 300);
  await r.hold(O('ROTAR_DERECHA'), 300);
  assert.deepEqual(r.sent, ['ABRIR_PALA', 'DETENER', 'CERRAR_PALA']);
  const s = await armed();
  s.c.setCatalog(CATALOG.filter((n) => n !== 'ABRIR_PALA'));
  await s.hold(O('ROTAR_IZQUIERDA'), 500);
  assert.deepEqual(s.sent, []);
});
