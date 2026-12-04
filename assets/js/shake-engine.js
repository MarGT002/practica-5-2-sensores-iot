/**
 * Motor de SACUDIDAS — funciones puras (sin DOM, sin red). Se reutilizan tal cual en CONTROL.
 *
 * 1) verticalUp(beta, gamma): vector "arriba" del mundo expresado en los ejes del teléfono, a partir de la orientación.
 *    Con DeviceOrientation (Z-X'-Y'' = alpha, beta, gamma):  up = (−cosβ·sinγ, sinβ, cosβ·cosγ).
 * 2) linearFrom(...): aceleración lineal (sin gravedad). Si el navegador no da `acceleration`, se estima la gravedad con
 *    un filtro paso-bajo de accelerationIncludingGravity y se valida que |g| ≈ 9.81 m/s²; si no es fiable, se deshabilita.
 * 3) verticalAccel: proyección de la aceleración lineal al eje vertical del mundo (positivo = hacia arriba).
 * 4) stepShake: máquina de estados. Una sacudida es la PRIMERA fase (|a| ≥ umbral) seguida de su FRENADO con signo
 *    contrario dentro de la ventana 100–300 ms. Se reconoce UNA orden por la primera fase y el frenado no cuenta
 *    como otra; después hay un bloqueo de 800 ms.
 */
export const G = 9.80665;
const rad = (d) => (d * Math.PI) / 180;
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

export function verticalUp(beta, gamma) {
  const b = rad(beta);
  const g = rad(gamma);
  return { x: -Math.cos(b) * Math.sin(g), y: Math.sin(b), z: Math.cos(b) * Math.cos(g) };
}

const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const vec = (v) => (v && finite(v.x) && finite(v.y) && finite(v.z) ? { x: v.x, y: v.y, z: v.z } : null);

/**
 * Aceleración lineal del teléfono (m/s²) y estado del estimador de gravedad.
 * @param {{acceleration?, accelerationIncludingGravity?}} motion  muestra de DeviceMotionEvent
 * @param {{x,y,z}|null} gravity  estimación anterior (paso-bajo)
 * @param {object} cfg  CONFIG.SENSORS
 * @returns {{linear:{x,y,z}|null, gravity:{x,y,z}|null, source:'acceleration'|'estimada'|'no_fiable'|'sin_datos'}}
 */
export function linearFrom(motion, gravity, cfg) {
  const a = vec(motion?.acceleration);
  const aig = vec(motion?.accelerationIncludingGravity);
  let g = gravity;
  if (aig) {
    const k = cfg.GRAVITY_LPF;
    g = g ? { x: k * g.x + (1 - k) * aig.x, y: k * g.y + (1 - k) * aig.y, z: k * g.z + (1 - k) * aig.z } : aig;
  }
  if (a) return { linear: a, gravity: g, source: 'acceleration' };
  if (!aig || !g) return { linear: null, gravity: g, source: 'sin_datos' };
  const mag = Math.hypot(g.x, g.y, g.z);
  if (Math.abs(mag - G) > cfg.GRAVITY_TOLERANCE) return { linear: null, gravity: g, source: 'no_fiable' };
  return { linear: { x: aig.x - g.x, y: aig.y - g.y, z: aig.z - g.z }, gravity: g, source: 'estimada' };
}

/** Componente vertical (mundo) de la aceleración lineal: + hacia arriba. null si falta algún dato. */
export function verticalAccel(linear, beta, gamma) {
  if (!linear || !finite(beta) || !finite(gamma)) return null;
  return dot(linear, verticalUp(beta, gamma));
}

export const SHAKE_IDLE = Object.freeze({ phase: 'idle' });

/**
 * Un paso de la máquina de estados.
 * @param {object} state  estado anterior (SHAKE_IDLE al empezar)
 * @param {{t:number, av:number|null}} s  tiempo monotónico (ms) y aceleración vertical (m/s²)
 * @param {object} cfg    CONFIG.SHAKE
 * @returns {{state:object, event:null|{type:'inicio'|'sacudida'|'descartada'|'fin', dir?:'ARRIBA'|'ABAJO', motivo?:string}}}
 */
export function stepShake(state, s, cfg) {
  const st = state || SHAKE_IDLE;
  const t = s.t;
  if (st.phase === 'lockout') {
    return t >= st.until ? { state: SHAKE_IDLE, event: { type: 'fin' } } : { state: st, event: null };
  }
  if (!finite(s.av)) {
    if (st.phase === 'first') return lock(t, cfg, 'datos inválidos durante la sacudida');
    return { state: st, event: null };
  }
  if (st.phase === 'idle') {
    if (Math.abs(s.av) >= cfg.THRESHOLD) {
      return { state: { phase: 'first', dir: Math.sign(s.av), t0: t, peak: Math.abs(s.av) }, event: { type: 'inicio', dir: s.av > 0 ? 'ARRIBA' : 'ABAJO' } };
    }
    return { state: st, event: null };
  }
  // phase 'first': se espera el frenado contrario
  const dt = t - st.t0;
  const braking = s.av * st.dir <= -cfg.THRESHOLD * cfg.BRAKE_RATIO;
  if (braking) {
    if (dt < cfg.WINDOW_MIN_MS) return lock(t, cfg, `frenado demasiado rápido (${Math.round(dt)} ms): vibración`);
    if (dt <= cfg.WINDOW_MAX_MS) {
      return { state: { phase: 'lockout', until: t + cfg.LOCKOUT_MS }, event: { type: 'sacudida', dir: st.dir > 0 ? 'ARRIBA' : 'ABAJO', dt: Math.round(dt) } };
    }
  }
  if (dt > cfg.WINDOW_MAX_MS) return lock(t, cfg, 'sin frenado dentro de la ventana');
  return { state: { ...st, peak: Math.max(st.peak, Math.abs(s.av)) }, event: null };
}

function lock(t, cfg, motivo) {
  return { state: { phase: 'lockout', until: t + cfg.LOCKOUT_MS }, event: { type: 'descartada', motivo } };
}
