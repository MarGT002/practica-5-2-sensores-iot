/**
 * Motor de ORIENTACIÓN — funciones puras (sin DOM, sin red, sin estado global).
 * Recibe una muestra de DeviceOrientationEvent ya filtrada, la calibración neutral y la configuración,
 * y devuelve un gesto candidato. Se puede reutilizar tal cual en CONTROL.
 *
 *  alpha (eje Z, 0…360): rotación horizontal (brújula relativa)      -> giro de CABINA
 *  beta  (eje X, −180…180): inclinación adelante/atrás                -> AVANZAR / RETROCEDER
 *  gamma (eje Y, −90…90): inclinación lateral                         -> giro de ORUGAS
 *
 * Convenciones (teléfono en vertical, pantalla hacia la persona):
 *  - pitch = −(beta − beta0): positivo cuando la parte superior se aleja de ti (inclinar hacia adelante).
 *  - roll  =   gamma − gamma0: positivo cuando el lado derecho baja (inclinar a la derecha).
 *  - yaw   =   diferencia circular de alpha en −180…180: positivo al girar a la izquierda (alpha crece en sentido antihorario).
 *  Los signos se verifican con el teléfono real; config.js permite invertirlos.
 */

/** Diferencia circular a − b normalizada a (−180, 180]. Resuelve el cruce 359° → 0°. */
export function angleDiff(a, b) {
  let d = ((a - b) % 360 + 360) % 360;
  if (d > 180) d -= 360;
  return d;
}

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** Valida una muestra. Devuelve null si es válida o el motivo si no. */
export function invalidReason(sample, cfg, { requireAlpha = false } = {}) {
  if (!sample) return 'sin muestra';
  if (!finite(sample.beta) || !finite(sample.gamma)) return 'lecturas nulas';
  if (requireAlpha && !finite(sample.alpha)) return 'alpha no disponible';
  if (sample.screenAngle && sample.screenAngle % 360 !== 0) return 'pantalla horizontal: usa el teléfono en vertical';
  if (Math.abs(sample.beta) > cfg.MAX_BETA_ABS) return 'teléfono demasiado vertical u horizontal (ejes inestables)';
  return null;
}

/** Calibración neutral: promedio de varias muestras (alpha con media circular). */
export function neutralFrom(samples) {
  const ok = samples.filter((s) => finite(s?.beta) && finite(s?.gamma));
  if (!ok.length) return null;
  const avg = (k) => ok.reduce((a, s) => a + s[k], 0) / ok.length;
  const withAlpha = ok.filter((s) => finite(s.alpha));
  let alpha0 = null;
  if (withAlpha.length) {
    const sx = withAlpha.reduce((a, s) => a + Math.cos((s.alpha * Math.PI) / 180), 0);
    const sy = withAlpha.reduce((a, s) => a + Math.sin((s.alpha * Math.PI) / 180), 0);
    alpha0 = ((Math.atan2(sy, sx) * 180) / Math.PI + 360) % 360;
  }
  return { beta0: avg('beta'), gamma0: avg('gamma'), alpha0 };
}

/** Ángulos relativos al neutro con los signos de la convención. */
export function relative(sample, neutral, cfg) {
  let pitch = -(sample.beta - neutral.beta0);
  let roll = sample.gamma - neutral.gamma0;
  let yaw = finite(sample.alpha) && finite(neutral.alpha0) ? angleDiff(sample.alpha, neutral.alpha0) : null;
  if (cfg.INVERT_PITCH) pitch = -pitch;
  if (cfg.INVERT_ROLL) roll = -roll;
  if (cfg.INVERT_YAW && yaw !== null) yaw = -yaw;
  return { pitch, roll, yaw };
}

const AXIS_GESTURE = {
  pitch: (v) => (v > 0 ? 'INCLINAR_ADELANTE' : 'INCLINAR_ATRAS'),
  roll: (v) => (v > 0 ? 'INCLINAR_DERECHA' : 'INCLINAR_IZQUIERDA'),
  yaw: (v) => (v > 0 ? 'ROTAR_IZQUIERDA' : 'ROTAR_DERECHA')
};
const axisOf = (g) => ({ INCLINAR_ADELANTE: 'pitch', INCLINAR_ATRAS: 'pitch', INCLINAR_IZQUIERDA: 'roll', INCLINAR_DERECHA: 'roll', ROTAR_IZQUIERDA: 'yaw', ROTAR_DERECHA: 'yaw' }[g] ?? null);

/**
 * @param {{alpha:number|null, beta:number, gamma:number, screenAngle?:number}} sample  muestra filtrada
 * @param {{beta0, gamma0, alpha0}} neutral  calibración (neutralFrom)
 * @param {object} cfg       CONFIG.ORIENTATION
 * @param {string|null} prev gesto anterior (histéresis)
 * @param {{pitch?:boolean, roll?:boolean, yaw?:boolean}} enabled  ejes con comando en el catálogo
 * @returns {{gesture:string, kind:'move'|'neutral'|'conflict'|'invalid', rel?:object, motivo?:string}}
 */
export function classifyOrientation(sample, neutral, cfg, prev = null, enabled = { pitch: true, roll: true, yaw: false }) {
  const bad = invalidReason(sample, cfg);
  if (bad) return { gesture: 'INVALIDO', kind: 'invalid', motivo: bad };
  if (!neutral) return { gesture: 'SIN_CALIBRAR', kind: 'invalid', motivo: 'falta calibrar' };
  const rel = relative(sample, neutral, cfg);
  const T = {
    pitch: { dead: cfg.TRACK_DEADZONE_DEG, enter: cfg.TRACK_ENTER_DEG },
    roll: { dead: cfg.TRACK_DEADZONE_DEG, enter: cfg.TRACK_ENTER_DEG },
    yaw: { dead: cfg.CABIN_DEADZONE_DEG, enter: cfg.CABIN_ENTER_DEG }
  };
  const prevAxis = axisOf(prev);
  // Umbral de entrada para un eje nuevo; el eje activo sigue hasta volver a su zona muerta (histéresis)
  const over = [];
  for (const axis of ['pitch', 'roll', 'yaw']) {
    const v = rel[axis];
    if (!enabled[axis] || v === null) continue;
    const thr = axis === prevAxis ? T[axis].dead : T[axis].enter;
    if (Math.abs(v) >= thr) over.push({ axis, v, n: Math.abs(v) / T[axis].enter });
  }
  if (!over.length) return { gesture: 'NEUTRO', kind: 'neutral', rel };
  over.sort((a, b) => b.n - a.n);
  const [top, second] = over;
  if (second && top.n < second.n * cfg.DOMINANCE) {
    // Mantener el eje activo si sigue dominando ligeramente; si no, es un conflicto real
    if (!(prevAxis && top.axis === prevAxis && top.n >= second.n)) {
      return { gesture: 'CONFLICTO', kind: 'conflict', rel, motivo: `${top.axis} y ${second.axis} a la vez` };
    }
  }
  return { gesture: AXIS_GESTURE[top.axis](top.v), kind: 'move', rel };
}
