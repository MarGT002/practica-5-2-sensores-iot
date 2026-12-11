import { CONFIG } from './config.js';
import { SensorManager } from './sensor-manager.js';
import { classifyOrientation, neutralFrom, relative, invalidReason } from './orientation-engine.js';
import { stepShake, SHAKE_IDLE, verticalUp } from './shake-engine.js';
import { CommandController, STATES } from './command-controller.js';
import { ApiClient } from './api-client.js';
import { RestCommandAdapter } from './command-adapter.js';
import { WsClient } from './ws-client.js';
import * as ui from './ui.js';
import { initTheme } from './theme.js';
import { integrated, goLogin, pickUnit, savePreferredUnit, onSharedLogout } from './site-session.js';

import { mountTwin, MODES } from './twin/twin-viewer.js';

let twin = null;   // gemelo digital 3D (práctica 5.4): DEMO = órdenes simuladas, REAL = eventos WSS
/**
 * Orquestación: sensores → motores (orientación, sacudidas) → controlador → adaptador REST, y WSS → interfaz.
 * Las reglas viven en los motores y en el controlador (sin DOM); aquí solo se conectan.
 */
const $ = (id) => document.getElementById(id);
const CAL_KEY = 'iot52.calibracion.v1';

// ---------------------------------------------------------------- estado de la página
const api = new ApiClient();
const adapter = new RestCommandAdapter(api);
const sensors = new SensorManager({ sensors: CONFIG.SENSORS, onSample, onLog: (l, m) => ui.log(l, m) });

let neutral = loadCalib();
let unit = null;
let catalogNames = null;
let apiOk = null;
let espOnline = false;
let guestAllowed = null;        // invitado: comandos permitidos por su reserva
let prevGesture = null;
let shakeState = SHAKE_IDLE;
let lastOrient = { gesture: 'SIN_DATOS', kind: 'invalid', motivo: 'sin lecturas' };
let firstDataTimer = 0;
let gotData = false;
let calibration = null;
let lastPaint = 0;
let portrait = true;
const pendingEvents = [];
const earlyEvents = [];

// Ejes con comando en el catálogo: la rotación (cabina) solo se habilita si su comando existe
const enabledAxes = () => ({ pitch: true, roll: true, yaw: Boolean(controller.commandFor('ROTAR_IZQUIERDA') && controller.commandFor('ROTAR_DERECHA') && catalogNames) });

const controller = new CommandController({
  control: CONFIG.CONTROL,
  shake: CONFIG.SHAKE,
  gestureMap: CONFIG.GESTURE_MAP,
  stop: CONFIG.STOP_COMMAND,
  sink: adapter,
  onEvent: onControllerEvent
});

const ws = new WsClient({ onStatus: onWsStatus, onMessage: onWsMessage, onLog: (l, m) => ui.log(l === 'info' ? 'ws' : l, m) });

api.onExpired = () => {
  controller.fault('La sesión expiró (401)', { tryStop: false });
  ws.disconnect();
  if (integrated) { goLogin(); return; }
  showLogin('Tu sesión expiró. Inicia sesión de nuevo.');
};
// Sitio propio: si se cierra la sesión en CONTROL (u otra pestaña), esta página también la cierra
onSharedLogout(() => { controller.fault('Sesión cerrada en otra pestaña', { tryStop: false }); ws.disconnect(); goLogin(); });

// ---------------------------------------------------------------- arranque
ui.renderLegend(CONFIG.GESTURE_MAP, null);
ui.modeBadge(controller.state);
ui.log('info', `Sensores IoT listo. API: ${CONFIG.API_BASE_URL}`);
const sup = SensorManager.supported();
if (!sup.secure) ui.log('error', 'Los sensores requieren HTTPS (contexto seguro).');
if (!sup.orientation || !sup.motion) ui.log('warn', 'Este navegador no expone DeviceOrientation/DeviceMotion: usa el simulador de escritorio.');
if (neutral) ui.log('info', `Calibración guardada: beta ${neutral.beta0.toFixed(1)}°, gamma ${neutral.gamma0.toFixed(1)}°`);
else ui.log('warn', 'Sin calibrar: activa los sensores y pulsa «Calibrar» (obligatorio para habilitar el envío).');
initTheme();
twin = mountTwin(document.getElementById('twin'), { mode: MODES.DEMO, onStop: () => document.getElementById('btn-stop').click() });
ui.initTabs();
ui.initUserMenu();
bindUi();
checkPortrait();
checkHealth();
setInterval(checkHealth, CONFIG.HEALTH_INTERVAL_MS);
setInterval(loop100, 100);
if (integrated) {
  // Sesión compartida con CONTROL: sin sesión -> inicio de sesión de CONTROL (y regresa aquí)
  if (!api.loggedIn) goLogin();
  else api.me().then(afterLogin, (e) => { if (e.status !== 401) ui.log('error', `No se pudo validar la sesión: ${e.message}`); });
} else if (api.loggedIn) afterLogin(); else showLogin();
updateArmButton();

// ---------------------------------------------------------------- sensores
async function activate(source = 'sensores') {
  if (sensors.active) deactivate('Cambio de fuente');
  if (source === 'sensores') {
    // iOS exige pedir el permiso dentro del toque del usuario: esta función se llama directamente desde el clic
    const p = await sensors.requestPermission();
    if (p.orientation !== 'granted' || p.motion !== 'granted') {
      ui.chip('chip-sensors', 'bad', 'Permiso denegado');
      ui.toast('Permiso de sensores denegado. En iOS: Ajustes › Safari › Movimiento y orientación.', 'error', 6000);
      ui.log('error', `Permisos: orientación ${p.orientation}, movimiento ${p.motion}`);
      return;
    }
  }
  sensors.start(source);
  shakeState = SHAKE_IDLE;
  prevGesture = null;
  gotData = false;
  controller.iniciar();
  ui.chip('chip-sensors', 'wait', source === 'simulador' ? 'Simulador' : 'Esperando datos…');
  ui.log('ok', source === 'simulador' ? 'Simulador de escritorio activo (solo local)' : 'Sensores activados: escuchando deviceorientation y devicemotion');
  setSensorButton(true);
  $('btn-calibrate').disabled = false;
  clearTimeout(firstDataTimer);
  if (source === 'sensores') {
    firstDataTimer = setTimeout(() => {
      if (!gotData) {
        ui.chip('chip-sensors', 'bad', 'Sin datos');
        ui.log('warn', 'No llegan lecturas válidas de los sensores (¿escritorio?). Usa el simulador de escritorio.');
      }
    }, 1500);
  } else {
    simPush();
  }
  updateArmButton();
}

function deactivate(reason = 'Sensores desactivados') {
  cancelCalibration();
  sensors.stop();
  controller.apagar(reason);
  clearTimeout(firstDataTimer);
  ui.chip('chip-sensors', 'off', 'Apagados');
  setSensorButton(false);
  $('btn-calibrate').disabled = true;
  setHold(false);
  paintIdle();
  updateArmButton();
}

function setSensorButton(on) {
  const b = $('btn-sensors');
  b.querySelector('span').textContent = on ? 'Desactivar sensores' : 'Activar sensores';
  b.setAttribute('aria-pressed', String(on));
}

/** Cada lectura (orientación o movimiento) pasa por aquí. */
function onSample(s) {
  if (s.kind === 'orientation') {
    const o = { ...s.orientation, screenAngle: s.screenAngle };
    if (calibration) { feedCalibration(o, s.t); return; }
    const bad = invalidReason(o, CONFIG.ORIENTATION);
    if (!bad && !gotData) { gotData = true; ui.chip('chip-sensors', 'ok', s.source === 'simulador' ? 'Simulador' : 'Recibiendo'); }
    lastOrient = classifyOrientation(o, neutral, CONFIG.ORIENTATION, prevGesture, enabledAxes());
    prevGesture = lastOrient.kind === 'move' ? lastOrient.gesture : null;
    controller.actualizar({ t: s.t, orient: lastOrient });
    if (s.t - lastPaint > 80) { lastPaint = s.t; paintOrientation(o, lastOrient, s.raw); }
    return;
  }
  // movimiento
  if (calibration) return;
  if (s.av === null) { paintMotion(s); return; }
  const r = stepShake(shakeState, { t: s.t, av: s.av }, CONFIG.SHAKE);
  shakeState = r.state;
  if (r.event) {
    if (r.event.type === 'sacudida') ui.log('info', `Sacudida ${r.event.dir.toLowerCase()} reconocida (frenado a los ${r.event.dt} ms)`);
    if (r.event.type === 'descartada') ui.log('sim', `Sacudida descartada: ${r.event.motivo}`);
    controller.actualizar({ t: s.t, orient: lastOrient, shake: r.event });
    if (r.event.type === 'sacudida') {
      ui.readout('ro-gesture', `Sacudida ${r.event.dir.toLowerCase()}`, 'ok', `SACUDIR_${r.event.dir} · frenado a ${r.event.dt} ms`);
      ui.highlightLegend([`SACUDIR_${r.event.dir}`]);
    }
  }
  if (s.t - (paintMotion.last ?? 0) > 80) { paintMotion.last = s.t; paintMotion(s); }
}

/** Vigilancia cada 100 ms: lecturas viejas, pulsos de sacudida y eventos WSS pendientes. */
function loop100() {
  const now = performance.now();
  if (sensors.active && gotData && !calibration) {
    const age = sensors.age(now);
    if (age.ori > CONFIG.SENSORS.STALE_MS) {
      controller.actualizar({ t: now, orient: { gesture: 'SIN_DATOS', kind: 'invalid', motivo: 'lecturas viejas' }, stale: true });
      ui.chip('chip-sensors', 'bad', 'Lecturas viejas');
      gotData = false;
    }
  }
  controller.tick(now);
  ui.setText('rate', sensors.active ? `${sensors.rates.ori} Hz orient. · ${sensors.rates.mot} Hz mov.` : '—');
  expireEvents();
}

// ---------------------------------------------------------------- pintado
const fmt = (v, d = 1, u = '°') => (typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(d)}${u}` : 'null');
const GESTURE_TXT = {
  INCLINAR_ADELANTE: 'Inclinado hacia adelante', INCLINAR_ATRAS: 'Inclinado hacia atrás', INCLINAR_IZQUIERDA: 'Inclinado a la izquierda',
  INCLINAR_DERECHA: 'Inclinado a la derecha', ROTAR_IZQUIERDA: 'Rotado a la izquierda', ROTAR_DERECHA: 'Rotado a la derecha',
  NEUTRO: 'Neutral', CONFLICTO: 'Conflicto de ejes', INVALIDO: 'Datos inválidos', SIN_CALIBRAR: 'Sin calibrar', SIN_DATOS: 'Sin datos'
};

function paintOrientation(o, g, raw) {
  ui.setText('v-alpha', fmt(raw?.alpha));
  ui.setText('v-beta', fmt(raw?.beta));
  ui.setText('v-gamma', fmt(raw?.gamma));
  ui.setText('fig-beta', fmt(o.beta, 0));
  ui.setText('fig-gamma', fmt(o.gamma, 0));
  const rel = g.rel ?? (neutral && Number.isFinite(o.beta) ? relative(o, neutral, CONFIG.ORIENTATION) : null);
  ui.setText('v-pitch', fmt(rel?.pitch));
  ui.setText('v-roll', fmt(rel?.roll));
  ui.setText('v-yaw', fmt(rel?.yaw));
  // Teléfono: se dibuja con la orientación relativa (o la absoluta si aún no hay calibración)
  const pitch = rel?.pitch ?? 0;
  const roll = rel?.roll ?? 0;
  $('phone').style.transform = `rotateX(${(pitch).toFixed(1)}deg) rotateY(${(roll).toFixed(1)}deg)`;
  $('phone').dataset.k = g.kind;
  ui.setText('phone-gesture', g.kind === 'move' ? GESTURE_TXT[g.gesture].replace(/^(Inclinado|Rotado) /, '') : GESTURE_TXT[g.gesture] ?? g.gesture);
  // Brújula relativa y nivel
  $('compass-needle').setAttribute('transform', `rotate(${(-(rel?.yaw ?? 0)).toFixed(1)} 50 50)`);
  ui.setText('fig-yaw', rel?.yaw === null || rel?.yaw === undefined ? 'sin alpha' : fmt(rel.yaw, 0));
  const k = 36 / 40;                         // 40° llega al borde
  const bx = 50 + Math.max(-36, Math.min(36, roll * k));
  const by = 50 - Math.max(-36, Math.min(36, pitch * k));
  $('level-bubble').setAttribute('cx', bx.toFixed(1));
  $('level-bubble').setAttribute('cy', by.toFixed(1));
  $('level-dead').setAttribute('r', (CONFIG.ORIENTATION.TRACK_DEADZONE_DEG * k).toFixed(1));
  ui.setText('fig-level', rel ? `${Math.round(Math.hypot(pitch, roll))}°` : '—');

  if (shakeState.phase !== 'idle') return;          // durante la sacudida el lector muestra la sacudida
  const cmd = g.kind === 'move' ? controller.commandFor(g.gesture) : null;
  const sub = g.motivo ?? (rel ? `pitch ${fmt(rel.pitch, 0)} · roll ${fmt(rel.roll, 0)}${rel.yaw !== null ? ` · yaw ${fmt(rel.yaw, 0)}` : ''}` : '');
  const txt = `${GESTURE_TXT[g.gesture] ?? g.gesture}${cmd ? ` → ${cmd}` : g.kind === 'move' ? ' (sin comando en el catálogo)' : ''}`;
  ui.readout('ro-gesture', txt, g.kind === 'invalid' || g.kind === 'conflict' ? 'bad' : cmd ? 'ok' : '', sub);
  ui.highlightLegend(g.kind === 'move' ? [g.gesture] : []);
}

function paintMotion(s) {
  const v = s.linear;
  ui.setText('v-ax', fmt(v?.x, 2, ' m/s²'));
  ui.setText('v-ay', fmt(v?.y, 2, ' m/s²'));
  ui.setText('v-az', fmt(v?.z, 2, ' m/s²'));
  ui.setText('v-av', fmt(s.av, 2, ' m/s²'));
  const SRC = { acceleration: 'acceleration (sin gravedad)', estimada: 'accelerationIncludingGravity − gravedad estimada', no_fiable: 'gravedad no fiable: sacudidas deshabilitadas', sin_datos: 'sin datos de aceleración' };
  ui.setText('v-src', SRC[s.linearSource] ?? '—');
}

function paintIdle() {
  for (const id of ['v-alpha', 'v-beta', 'v-gamma', 'v-pitch', 'v-roll', 'v-yaw', 'v-ax', 'v-ay', 'v-az', 'v-av', 'v-src', 'fig-beta', 'fig-gamma', 'fig-yaw', 'fig-level']) ui.setText(id, '—');
  $('phone').style.transform = '';
  delete $('phone').dataset.k;
  ui.setText('phone-gesture', '—');
  ui.readout('ro-gesture', '—', '', 'sin datos');
  ui.highlightLegend([]);
}

// ---------------------------------------------------------------- calibración (posición neutral)
function startCalibration() {
  if (!sensors.active) return;
  if (controller.armed) controller.desarmar('Calibración: envío deshabilitado');
  calibration = { since: null, samples: [], deadline: performance.now() + 12000 };
  $('calib').hidden = false;
  paintCalib('Sostén el teléfono en vertical, en tu posición cómoda, y no lo muevas.', 0);
  ui.log('info', 'Calibración iniciada');
}

function paintCalib(text, p) {
  ui.setText('calib-text', text);
  $('calib-progress').style.width = `${Math.round(p * 100)}%`;
}

function cancelCalibration(msg) {
  if (!calibration) return;
  calibration = null;
  $('calib').hidden = true;
  if (msg) { ui.log('warn', msg); ui.toast(msg, 'warn'); }
}

function feedCalibration(o, t) {
  const c = calibration;
  if (t > c.deadline) { cancelCalibration('Calibración cancelada: tiempo agotado'); return; }
  const bad = invalidReason(o, CONFIG.ORIENTATION);
  if (bad) { c.since = null; c.samples = []; paintCalib(`No se puede calibrar: ${bad}.`, 0); return; }
  // Quietud: la muestra nueva no se aleja más de 3° del promedio acumulado
  if (c.samples.length) {
    const n = neutralFrom(c.samples);
    if (Math.abs(o.beta - n.beta0) > 3 || Math.abs(o.gamma - n.gamma0) > 3) { c.since = null; c.samples = []; paintCalib('Te moviste: mantén el teléfono quieto…', 0); return; }
  }
  c.since ??= t;
  c.samples.push(o);
  const p = Math.min(1, (t - c.since) / 1500);
  paintCalib('Mantén el teléfono quieto…', p);
  if (p < 1) return;
  neutral = { ...neutralFrom(c.samples), at: new Date().toISOString() };
  try { localStorage.setItem(CAL_KEY, JSON.stringify(neutral)); } catch { /* */ }
  calibration = null;
  $('calib').hidden = true;
  prevGesture = null;
  ui.log('ok', `Calibrado: beta ${neutral.beta0.toFixed(1)}°, gamma ${neutral.gamma0.toFixed(1)}°${neutral.alpha0 !== null ? `, alpha ${neutral.alpha0.toFixed(0)}°` : ''}`);
  ui.toast('Posición neutral guardada', 'ok');
  updateArmButton();
}

function loadCalib() {
  try {
    const c = JSON.parse(localStorage.getItem(CAL_KEY) || 'null');
    if (c && Number.isFinite(c.beta0) && Number.isFinite(c.gamma0)) return c;
  } catch { /* */ }
  return null;
}

// ---------------------------------------------------------------- orientación de la pantalla
function checkPortrait() {
  const angle = SensorManager.screenAngle();
  const coarse = matchMedia('(pointer: coarse)').matches;
  const now = !(coarse && (angle === 90 || angle === 270 || matchMedia('(orientation: landscape)').matches));
  if (now === portrait) return;
  portrait = now;
  $('rotate').hidden = portrait;
  if (!portrait && (controller.armed || controller.active)) emergencyStop('Pantalla horizontal');
  ui.log(portrait ? 'info' : 'warn', portrait ? 'Pantalla vertical' : 'Pantalla horizontal: control suspendido');
  updateArmButton();
}

// ---------------------------------------------------------------- simulador de escritorio (solo local)
function simValues() {
  return { beta: Number($('sim-beta').value), gamma: Number($('sim-gamma').value), alpha: Number($('sim-alpha').value) };
}

let simTimer = 0;
let simShaking = false;
function simPush() {
  clearInterval(simTimer);
  if (sensors.source !== 'simulador') return;
  // Un sensor real emite ~60 Hz aunque no cambie: el simulador repite la última posición a 30 Hz
  simTimer = setInterval(() => {
    if (sensors.source !== 'simulador') { clearInterval(simTimer); return; }
    sensors.inject({ ...simValues(), linear: simShaking ? undefined : { x: 0, y: 0, z: 0 } });
  }, 33);
}

function simShake(curve) {
  if (sensors.source !== 'simulador') { ui.toast('Activa primero «Usar simulador»', 'warn'); return; }
  const { beta, gamma } = simValues();
  const up = verticalUp(beta, gamma);
  const t0 = performance.now();
  simShaking = true;
  setTimeout(() => { simShaking = false; }, curve[curve.length - 1][0] + 20);
  for (const [ms, av] of curve) {
    setTimeout(() => sensors.inject({ linear: { x: up.x * av, y: up.y * av, z: up.z * av } }, t0 + ms), ms);
  }
}
const CURVE_UP = [[0, 3], [20, 6.5], [50, 8], [90, 4], [130, -2], [170, -5.5], [210, -6], [250, -2], [300, 0]];
const CURVE_DOWN = CURVE_UP.map(([t, a]) => [t, -a]);
const CURVE_VIBE = [[0, 6], [30, -6], [60, 6], [90, -6], [120, 0]];

// ---------------------------------------------------------------- eventos del controlador
function onControllerEvent(type, d) {
  twinHook(type, d);
  switch (type) {
    case 'state':
      ui.modeBadge(d.state);
      $('btn-arm').setAttribute('aria-pressed', String(d.state === STATES.ARMADO || d.state === STATES.ENVIANDO));
      $('btn-local').setAttribute('aria-pressed', String(!(d.state === STATES.ARMADO || d.state === STATES.ENVIANDO)));
      if (d.reason) ui.log(d.state === STATES.ERROR ? 'error' : d.state === STATES.ARMADO ? 'ok' : 'info', `[${d.state}] ${d.reason}`);
      if (d.state === STATES.ERROR) ui.toast(`Envío deshabilitado: ${d.reason}`, 'error', 6000);
      if (!(d.state === STATES.ARMADO || d.state === STATES.ENVIANDO)) setHold(false);
      updateArmButton();
      break;
    case 'intent':
      if (d.phase === 'filtering' && d.command) ui.readout('ro-cmd', `${d.command} …`, 'wait', 'Estabilizando (0.25 s)');
      else if (d.phase === 'conflict') ui.readout('ro-cmd', 'CONFLICTO → DETENER', 'bad', 'Dos ejes inclinados a la vez');
      else if (d.phase === 'invalid') ui.readout('ro-cmd', d.active ?? '—', d.active ? 'ok' : 'bad', 'Datos inválidos o viejos: sin movimiento por orientación');
      else if (d.phase === 'disabled') ui.readout('ro-cmd', d.active ?? '—', d.active ? 'ok' : '', 'Mantén presionado «Mantener para mover»');
      else if (d.phase === 'shake') ui.readout('ro-cmd', d.command ? `${d.command} (pulso)` : 'Sacudida…', d.command ? 'ok' : 'wait', 'Orientación suspendida durante la sacudida');
      else if (d.phase === 'stable') {
        ui.readout('ro-cmd', d.active ?? '—', d.active ? 'ok' : '',
          d.latched ? 'Enclavado: vuelve a la posición neutral para continuar' : d.active ? 'Movimiento activo' : 'Sin movimiento activo');
      }
      break;
    case 'request':
      ui.log(d.simulated ? 'sim' : 'info', `${d.simulated ? 'SIMULADO' : 'POST'} #${d.seq} ${d.name}${d.why ? ` (${d.why})` : ''}${d.reason ? ` (${d.reason})` : ''}`);
      if (!d.simulated) ui.readout('ro-http', `#${d.seq} ${d.name} · enviando…`, 'wait');
      break;
    case 'response':
      if (d.simulated) { ui.readout('ro-http', `${d.name} · simulado (modo local)`, 'sim', 'No se llamó a la API'); break; }
      if (d.late) { ui.log('warn', `Respuesta tardía #${d.seq} ${d.name} ignorada (HTTP ${d.status || 'sin respuesta'})`); break; }
      if (d.ok) {
        ui.readout('ro-http', `HTTP ${d.status} · ${d.name} · ${d.ms} ms`, 'ok', 'Aceptado por la API (no implica movimiento físico)');
        ui.log('ok', `HTTP ${d.status} #${d.seq} ${d.name} aceptado en ${d.ms} ms${d.afterFault ? ' (DETENER de seguridad)' : ''}`);
        const early = earlyEvents.findIndex((e) => e.name === d.name);
        if (early >= 0) {
          const e = earlyEvents.splice(early, 1)[0];
          ui.log('ws', `Evento WSS ${d.name} = #${d.seq} (llegó ${Math.round(performance.now() - e.at)} ms antes que la respuesta HTTP)`);
          ui.readout('ro-ws', $('ro-ws').textContent, 'ok', `origen ${CONFIG.ORIGEN} · corresponde a #${d.seq}`);
        } else {
          pendingEvents.push({ seq: d.seq, name: d.name, at: performance.now() });
        }
      } else {
        const txt = d.status ? `HTTP ${d.status}` : (d.error || 'sin respuesta');
        ui.readout('ro-http', `${txt} · ${d.name}`, 'bad', d.afterFault ? 'DETENER de seguridad NO confirmado' : 'Rechazado o sin respuesta');
        ui.log('error', `#${d.seq} ${d.name}: ${txt}${d.body?.detail ? ` · ${d.body.detail}` : ''}`);
      }
      break;
    case 'log':
      ui.log(d.level, d.msg);
      break;
    default:
  }
}

function expireEvents() {
  const now = performance.now();
  while (earlyEvents.length && now - earlyEvents[0].at > CONFIG.EVENT_WAIT_MS) earlyEvents.shift();
  while (pendingEvents.length && now - pendingEvents[0].at > CONFIG.EVENT_WAIT_MS) {
    const p = pendingEvents.shift();
    ui.log('warn', `Discrepancia: #${p.seq} ${p.name} fue aceptado pero no llegó su evento WSS en ${CONFIG.EVENT_WAIT_MS / 1000} s`);
  }
}

// ---------------------------------------------------------------- WSS
function onWsStatus(status, prev, reason) {
  twin?.connection(status === 'ONLINE');
  const map = { ONLINE: ['ok', 'En línea'], CONNECTING: ['wait', 'Conectando'], RETRY: ['wait', 'Reintentando'], FAILED: ['bad', 'Falló'], OFFLINE: ['off', 'Desconectado'] };
  const [s, txt] = map[status] ?? ['off', status];
  ui.chip('chip-ws', s, txt, reason || undefined);
  if (reason) ui.log(status === 'FAILED' ? 'error' : 'warn', reason);
  if (status !== 'ONLINE' && controller.armed) controller.fault(`WSS ${txt.toLowerCase()}${reason ? `: ${reason}` : ''}`);
  if (status === 'ONLINE' && prev && prev !== 'CONNECTING') ui.log('info', 'WSS reconectado. El envío sigue deshabilitado: rearma manualmente (no se reenvía nada).');
  updateArmButton();
}

function onWsMessage(m) {
  twin?.wss(m);
  const hora = typeof m.timestamp === 'string' ? new Date(m.timestamp).toLocaleTimeString('es-MX', { hour12: false }) : '';
  switch (m.tipo) {
    case 'estado':
      setEsp(m.dispositivo_en_linea);
      ui.readout('ro-ws', `estado · último ${m.comando ?? '—'} · ${hora}`, '', 'Estado inicial emitido por el backend al conectar');
      break;
    case 'dispositivo':
      setEsp(m.conectado);
      ui.log('ws', `WSS dispositivo · ESP ${m.conectado ? 'conectado' : 'desconectado'}`);
      break;
    case 'movimiento': {
      const mine = m.origen === CONFIG.ORIGEN;
      let match = null;
      if (mine) {
        const i = pendingEvents.findIndex((p) => p.name === m.comando);
        if (i >= 0) match = pendingEvents.splice(i, 1)[0];
        else earlyEvents.push({ name: m.comando, at: performance.now() });
      }
      const lag = match ? ` · +${Math.round(performance.now() - match.at)} ms tras HTTP` : '';
      ui.readout('ro-ws', `movimiento · ${m.comando} (código ${m.codigo}) · ${hora}`, mine ? 'ok' : '',
        `origen ${m.origen}${match ? ` · corresponde a #${match.seq}${lag}` : mine ? '' : ' · enviado por otra fuente'}`);
      ui.log('ws', `WSS movimiento ${m.comando} código ${m.codigo} origen ${m.origen}${match ? ` = #${match.seq}${lag}` : ''}`);
      break;
    }
    case 'acceso_revocado':
    case 'reserva_fin':
      controller.fault(`El backend revocó el acceso (${m.tipo})`);
      break;
    default:
      ui.log('ws', `WSS ${m.tipo}${m.comando ? ` ${m.comando}` : ''}`);
  }
}

function setEsp(online) {
  if (typeof online !== 'boolean') return;
  espOnline = online;
  const hw = CONFIG.ALLOW_HARDWARE;
  ui.chip('chip-esp', online ? (hw ? 'ok' : 'bad') : (hw ? 'off' : 'ok'), online ? 'EN LÍNEA' : 'Desconectado',
    online ? (hw ? 'El microcontrolador está conectado: las órdenes confirmadas mueven el carrito real' : 'El microcontrolador de esta unidad está conectado: la práctica no debe mover hardware')
      : (hw ? 'El carrito real no está conectado' : 'Sin hardware conectado (correcto para la práctica)'));
  if (online && controller.armed && !CONFIG.ALLOW_HARDWARE) controller.fault('El ESP8266 de esta unidad se conectó: envío bloqueado (práctica sin hardware)');
  updateArmButton();
}

// ---------------------------------------------------------------- salud API / RDS
async function checkHealth() {
  try {
    await api.health();
    apiOk = true;
    ui.chip('chip-api', 'ok', 'En línea');
  } catch (e) {
    apiOk = false;
    ui.chip('chip-api', 'bad', 'Caída', e.message);
    if (controller.armed) controller.fault(`API no responde: ${e.message}`);
  }
  try {
    await api.healthDb();
    ui.chip('chip-rds', 'ok', 'Disponible');
  } catch (e) {
    if (e.status === 404) ui.chip('chip-rds', 'off', 'Sin verificar', 'El backend no expone diagnóstico de base de datos');
    else ui.chip('chip-rds', apiOk ? 'bad' : 'off', apiOk ? 'No disponible' : 'Sin verificar', e.message);
  }
  updateArmButton();
}

// ---------------------------------------------------------------- sesión y unidad
function showLogin(msg) {
  $('login-form').hidden = false;
  $('session-box').hidden = true;
  unit = null;
  ui.chip('chip-unit', 'off', '—');
  if (msg) { $('login-error').textContent = msg; $('login-error').hidden = false; }
  ui.chip('chip-ws', 'off', 'Desconectado');
  ui.chip('chip-esp', 'off', '—');
  updateArmButton();
}

async function login(e) {
  e.preventDefault();
  const user = $('login-user').value.trim();
  const pass = $('login-pass').value;
  $('login-error').hidden = true;
  if (!user || !pass) { $('login-error').textContent = 'Escribe usuario y contraseña.'; $('login-error').hidden = false; return; }
  $('login-submit').disabled = true;
  try {
    await api.login(user, pass);
    $('login-pass').value = '';
    ui.log('ok', `Sesión iniciada como ${api.user.nombre} (${api.user.tipo})`);
    await afterLogin();
  } catch (err) {
    $('login-error').textContent = err.status === 401 ? 'Usuario o contraseña incorrectos.' : err.message;
    $('login-error').hidden = false;
  } finally {
    $('login-submit').disabled = false;
  }
}

async function afterLogin() {
  $('login-form').hidden = true;
  $('session-box').hidden = false;
  ui.setUser(api.user);
  try {
    let list;
    guestAllowed = null;
    if (api.user?.tipo === 'INVITADO') {
      // Invitado: solo la unidad de exhibición de su reserva y sus comandos permitidos (los impone el backend)
      if (!integrated) { showLogin('Usa una cuenta de Administrador o Usuario.'); return; }
      let r = null;
      try { r = await api.reserva(); } catch (e) { if (e.status !== 404) throw e; }
      if (!r?.id) {
        ui.setText('unit-note', 'No tienes una unidad reservada. Resérvala en el catálogo de CONTROL.');
        $('unit-note').dataset.s = 'bad';
        ui.log('warn', 'Invitado sin reserva vigente: reserva una unidad de exhibición en CONTROL (Catálogo).');
        return;
      }
      guestAllowed = r.permitidos ? new Set(r.permitidos) : null;
      list = [{ id: r.id, codigo: 'Exhibición', nombre: 'Unidad reservada', modelo: '', estado: 'EXHIBICION', activo: true, dispositivo: false }];
    } else {
      list = await api.unidades();        // Admin: inventario · Usuario: solo sus vehículos (lo filtra el backend)
    }
    const sel = $('unit-select');
    sel.replaceChildren(...list.map((u) => ui.el('option', { value: u.id },
      `${u.dispositivo ? '● ' : ''}${u.codigo} · ${u.modelo || u.nombre}${u.estado ? ` · ${u.estado}` : ''}`)));
    sel.disabled = list.length < 2;
    if (!list.length) { ui.setText('unit-note', 'Esta cuenta no tiene unidades.'); return; }
    // Misma unidad que CONTROL (y que el otro dispositivo con la misma cuenta)
    const pick = pickUnit(list);
    sel.value = String(pick.id);
    await selectUnit(pick.id);
  } catch (err) {
    ui.log('error', `No se pudieron cargar las unidades: ${err.message}`);
  }
}

async function selectUnit(id) {
  twin?.setVehicle(id);
  if (controller.armed) controller.desarmar('Cambio de unidad: envío deshabilitado');
  pendingEvents.length = 0;
  catalogNames = null;
  controller.setCatalog([]);
  unit = null;
  updateArmButton();
  ws.disconnect();
  try {
    const [v, cat] = await Promise.all([api.vehiculo(id), api.comandos(id)]);
    unit = { id: v.id, nombre: v.nombre, codigo: v.codigo };
    savePreferredUnit(v.id);
    adapter.configure(v.id, guestAllowed ? cat.filter((c) => guestAllowed.has(c.nombre)) : cat);
    ui.chip('chip-unit', 'ok', v.codigo || `#${v.id}`, v.nombre);
    catalogNames = new Set(adapter.names);
    controller.setCatalog(adapter.names);
    ui.renderLegend(CONFIG.GESTURE_MAP, catalogNames);
    setEsp(v.dispositivo);
    const wanted = [...new Set([...Object.values(CONFIG.GESTURE_MAP), ...CONFIG.TOUCH_HOLD, ...CONFIG.TOUCH_TOGGLE])];
    const missing = wanted.filter((n) => !catalogNames.has(n));
    ui.setText('unit-note', `${cat.length} comandos en el catálogo${missing.length ? ` · sin: ${missing.join(', ')} (gesto deshabilitado)` : ''}`);
    $('unit-note').dataset.s = missing.length ? 'wait' : 'ok';
    document.querySelectorAll('.btn-touch').forEach((b) => { b.disabled = !catalogNames.has(b.dataset.hold || b.dataset.tap); });
    ui.log('info', `Unidad ${v.id} ${v.codigo} (${v.nombre}): catálogo ${[...catalogNames].join(', ')}`);
    if (missing.length) ui.log('warn', `Sin comando en el catálogo: ${missing.join(', ')}. Esos gestos quedan deshabilitados (no se inventan códigos).`);
    ws.connect(v.id, api.token);
  } catch (err) {
    ui.setText('unit-note', err.message);
    $('unit-note').dataset.s = 'bad';
    ui.log('error', `Unidad ${id}: ${err.message}`);
  }
  updateArmButton();
}

async function logout() {
  controller.desarmar('Sesión cerrada');
  ws.disconnect();
  await api.logout();                       // en el sitio propio también cierra la sesión de CONTROL
  ui.log('info', 'Sesión cerrada');
  if (integrated) { goLogin(); return; }
  showLogin();
}

// ---------------------------------------------------------------- armado
function armBlockers() {
  const r = [];
  if (!sensors.active) r.push('sensores apagados');
  else if (sensors.source === 'simulador') r.push('el simulador de escritorio está activo (solo local)');
  if (!portrait) r.push('pantalla horizontal');
  if (!api.loggedIn) r.push('sin sesión');
  if (!unit) r.push('sin unidad');
  if (!catalogNames?.size) r.push('sin catálogo');
  if (ws.status !== 'ONLINE') r.push('WSS no está en línea');
  if (apiOk !== true) r.push('API AWS no verificada');
  if (espOnline && !CONFIG.ALLOW_HARDWARE) r.push('el ESP8266 de esta unidad está en línea (la práctica no conecta hardware)');
  if (calibration) r.push('calibración en curso');
  else if (!neutral) r.push('falta calibrar (botón Calibrar)');
  return r;
}

function updateArmButton() {
  const blockers = armBlockers();
  $('btn-arm').title = blockers.length && !controller.armed ? `No disponible: ${blockers.join(', ')}` : 'Envía los comandos reales a la API';
}

function toggleArm() {
  if (controller.armed) { controller.desarmar('Envío deshabilitado por el usuario'); return; }
  const blockers = armBlockers();
  if (blockers.length) {
    const msg = `No se puede habilitar el envío: ${blockers.join(', ')}`;
    ui.log('warn', msg);
    ui.toast(msg, 'warn', 5000);
    return;
  }
  controller.armar();
}

function emergencyStop(reason) {
  setHold(false);
  controller.detener(reason);
  ui.readout('ro-cmd', 'DETENER', 'bad', reason);
}

function setHold(on) {
  controller.setEnable(on);
  $('btn-hold').setAttribute('aria-pressed', String(on));
}

// ---------------------------------------------------------------- enlaces de interfaz
function bindUi() {
  $('btn-sensors').addEventListener('click', () => (sensors.active ? deactivate() : activate($('sim-on').checked ? 'simulador' : 'sensores')));
  $('btn-calibrate').addEventListener('click', startCalibration);
  $('calib-cancel').addEventListener('click', () => cancelCalibration('Calibración cancelada'));
  $('btn-local').addEventListener('click', () => controller.desarmar('Modo local'));
  $('btn-arm').addEventListener('click', toggleArm);
  $('btn-stop').addEventListener('click', () => emergencyStop('DETENER (botón)'));
  $('btn-log-clear').addEventListener('click', ui.clearLog);
  $('login-form').addEventListener('submit', login);
  $('btn-logout').addEventListener('click', logout);
  $('unit-select').addEventListener('change', (e) => selectUnit(Number(e.target.value)));

  // Botón de hombre muerto: presionar = habilitar; soltar, salir o cancelar el toque = DETENER
  const hold = $('btn-hold');
  hold.addEventListener('pointerdown', (e) => { e.preventDefault(); hold.setPointerCapture?.(e.pointerId); setHold(true); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) hold.addEventListener(ev, () => setHold(false));
  hold.addEventListener('contextmenu', (e) => e.preventDefault());

  // Botones táctiles: mantener (TOUCH_HOLD, vacío por ahora) y tocar (encender, luces, bocina)
  document.querySelectorAll('.btn-touch[data-hold]').forEach((b) => {
    const name = b.dataset.hold;
    const down = (e) => { e.preventDefault(); b.setPointerCapture?.(e.pointerId); b.setAttribute('aria-pressed', 'true'); controller.touchHold(name, true); };
    const up = () => { if (b.getAttribute('aria-pressed') !== 'true') return; b.setAttribute('aria-pressed', 'false'); controller.touchHold(name, false); };
    b.addEventListener('pointerdown', down);
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, up);
    b.addEventListener('keydown', (e) => { if ((e.key === 'Enter') && !e.repeat) { b.setAttribute('aria-pressed', 'true'); controller.touchHold(name, true); } });
    b.addEventListener('keyup', (e) => { if (e.key === 'Enter') up(); });
    b.addEventListener('contextmenu', (e) => e.preventDefault());
  });
  document.querySelectorAll('.btn-touch[data-tap]').forEach((b) => b.addEventListener('click', () => controller.touchToggle(b.dataset.tap)));

  // Simulador
  for (const k of ['beta', 'gamma', 'alpha']) {
    $(`sim-${k}`).addEventListener('input', (e) => { $(`sim-${k}-o`).textContent = `${e.target.value}°`; });
  }
  $('sim-on').addEventListener('change', (e) => {
    if (sensors.active) deactivate(e.target.checked ? 'Cambio a simulador' : 'Simulador desactivado');
    if (e.target.checked) activate('simulador');
  });
  $('sim-center').addEventListener('click', () => {
    const b = neutral ? Math.round(neutral.beta0) : 45;
    const g = neutral ? Math.round(neutral.gamma0) : 0;
    const a = neutral?.alpha0 !== null && neutral?.alpha0 !== undefined ? Math.round(neutral.alpha0) : 0;
    Object.entries({ beta: b, gamma: g, alpha: a }).forEach(([k, v]) => { $(`sim-${k}`).value = v; $(`sim-${k}-o`).textContent = `${v}°`; });
  });
  $('sim-up').addEventListener('click', () => simShake(CURVE_UP));
  $('sim-down').addEventListener('click', () => simShake(CURVE_DOWN));
  $('sim-vibe').addEventListener('click', () => simShake(CURVE_VIBE));

  // Teclado: Espacio/Escape = DETENER; M (mantener) = hombre muerto
  const typing = () => /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') && document.activeElement.type !== 'range' && document.activeElement.type !== 'checkbox';
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || (e.code === 'Space' && !typing())) {
      e.preventDefault();
      if (!e.repeat) emergencyStop(`DETENER (tecla ${e.key === 'Escape' ? 'Escape' : 'Espacio'})`);
    } else if ((e.key === 'm' || e.key === 'M') && !typing() && !e.repeat) {
      setHold(true);
    }
  }, true);
  document.addEventListener('keyup', (e) => {
    if (e.code === 'Space' && !typing()) e.preventDefault();
    if (e.key === 'm' || e.key === 'M') setHold(false);
  }, true);
  window.addEventListener('blur', () => setHold(false));

  // No confiar en el cierre de la página para detener
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && (controller.armed || controller.active)) emergencyStop('Página oculta');
  });
  window.addEventListener('pagehide', () => { if (controller.armed) controller.detener('Cierre de página'); });
  window.addEventListener('offline', () => {
    ui.chip('chip-api', 'bad', 'Sin red');
    if (controller.armed) controller.fault('Se perdió la conexión de red (no se puede afirmar un DETENER remoto)');
  });
  window.addEventListener('online', () => { ui.log('info', 'Red restablecida. El envío sigue deshabilitado hasta rearmar.'); checkHealth(); });
  screen.orientation?.addEventListener?.('change', checkPortrait);
  window.addEventListener('orientationchange', checkPortrait);
  window.addEventListener('resize', checkPortrait);
}

/** Gemelo 3D: en modo local las órdenes simuladas lo mueven (DEMO); con envío real solo los eventos WSS (REAL). */
function twinHook(type, d) {
  if (!twin) return;
  if (type === 'request' && d.simulated) twin.local(d.name);
  if (type === 'state' || type === 'armed') twin.setMode(controller.armed ? MODES.REAL : MODES.DEMO);
}
