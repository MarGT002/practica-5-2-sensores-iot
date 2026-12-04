import { angleDiff } from './orientation-engine.js';
import { linearFrom, verticalAccel } from './shake-engine.js';

/**
 * Administrador de sensores del navegador: DeviceOrientationEvent + DeviceMotionEvent.
 *  - Pide permiso cuando el navegador lo exige (iOS 13+: requestPermission dentro de un toque del usuario).
 *  - Registra y RETIRA los listeners al desactivar.
 *  - Marca cada lectura con un reloj monotónico (performance.now), no con la hora del sistema.
 *  - Suaviza beta/gamma (paso-bajo) y alpha con diferencia circular (sin saltos 359° -> 0°).
 *  - Calcula aceleración lineal y su componente vertical; valida nulos.
 *  - Permite inyectar muestras del simulador de escritorio (solo local) por el MISMO camino.
 */
export class SensorManager {
  #cfg; #onSample; #onLog;
  #active = false;
  #source = null;          // 'sensores' | 'simulador'
  #ori = null;             // { alpha, beta, gamma, absolute }
  #raw = null;
  #gravity = null;
  #lastOri = 0;
  #lastMot = 0;
  #count = { ori: 0, mot: 0 };
  #rate = { ori: 0, mot: 0, at: 0 };
  #h = {};

  /** @param {{sensors:object, onSample:(s:object)=>void, onLog?:(level:string,msg:string)=>void}} o */
  constructor({ sensors, onSample, onLog = () => {} }) {
    this.#cfg = sensors;
    this.#onSample = onSample;
    this.#onLog = onLog;
    this.#h.ori = (e) => this.#orientation(e.alpha, e.beta, e.gamma, e.absolute, performance.now());
    this.#h.mot = (e) => this.#motion({ acceleration: e.acceleration, accelerationIncludingGravity: e.accelerationIncludingGravity, rotationRate: e.rotationRate, interval: e.interval }, performance.now());
  }

  static supported() {
    return { secure: globalThis.isSecureContext !== false, orientation: 'DeviceOrientationEvent' in globalThis, motion: 'DeviceMotionEvent' in globalThis };
  }

  static screenAngle() {
    const a = globalThis.screen?.orientation?.angle ?? globalThis.orientation ?? 0;
    return ((Number(a) || 0) % 360 + 360) % 360;
  }

  get active() { return this.#active; }
  get source() { return this.#source; }
  get rates() { return { ...this.#rate }; }
  get orientation() { return this.#ori ? { ...this.#ori } : null; }

  /** Antigüedad (ms) de la última orientación y del último movimiento. */
  age(now = performance.now()) {
    return { ori: this.#lastOri ? now - this.#lastOri : Infinity, mot: this.#lastMot ? now - this.#lastMot : Infinity };
  }

  /** Debe llamarse DENTRO del manejador de un toque/clic (requisito de iOS). */
  async requestPermission() {
    const out = { orientation: 'granted', motion: 'granted' };
    const ask = async (Ev, k) => {
      if (typeof Ev?.requestPermission !== 'function') return;          // Android/escritorio: no se pide
      try { out[k] = await Ev.requestPermission(); } catch (e) { out[k] = 'denied'; this.#onLog('error', `Permiso de ${k}: ${e?.message || e}`); }
    };
    await ask(globalThis.DeviceOrientationEvent, 'orientation');
    await ask(globalThis.DeviceMotionEvent, 'motion');
    return out;
  }

  start(source = 'sensores') {
    this.stop();
    this.#active = true;
    this.#source = source;
    this.#reset();
    if (source === 'sensores') {
      window.addEventListener('deviceorientation', this.#h.ori);
      window.addEventListener('devicemotion', this.#h.mot);
    }
  }

  stop() {
    window.removeEventListener('deviceorientation', this.#h.ori);
    window.removeEventListener('devicemotion', this.#h.mot);
    this.#active = false;
    this.#source = null;
    this.#reset();
  }

  /** Simulador de escritorio: inyecta orientación y/o aceleración lineal por el mismo camino. */
  inject({ alpha, beta, gamma, linear } = {}, t = performance.now()) {
    if (!this.#active || this.#source !== 'simulador') return;
    if (beta !== undefined) this.#orientation(alpha ?? null, beta, gamma, false, t);
    if (linear) {
      const g = { x: 0, y: 0, z: 9.80665 };
      this.#motion({ acceleration: linear, accelerationIncludingGravity: { x: linear.x + g.x, y: linear.y + g.y, z: linear.z + g.z }, rotationRate: null, interval: 16 }, t);
    }
  }

  #reset() {
    this.#ori = null; this.#raw = null; this.#gravity = null;
    this.#lastOri = 0; this.#lastMot = 0;
    this.#count = { ori: 0, mot: 0 };
    this.#rate = { ori: 0, mot: 0, at: performance.now() };
  }

  #orientation(alpha, beta, gamma, absolute, t) {
    if (!this.#active) return;
    const ok = (v) => typeof v === 'number' && Number.isFinite(v);
    this.#count.ori++;
    this.#tickRate(t);
    if (!ok(beta) || !ok(gamma)) {                     // escritorio o sensor sin datos: null
      this.#emit({ t, kind: 'orientation', orientation: { alpha: null, beta: null, gamma: null }, raw: { alpha, beta, gamma } });
      return;
    }
    const k = this.#cfg.SMOOTHING;
    const p = this.#ori;
    const a = ok(alpha) ? alpha : null;
    this.#ori = p && ok(p.beta)
      ? {
          beta: p.beta + k * (beta - p.beta),
          gamma: p.gamma + k * (gamma - p.gamma),
          alpha: a === null ? null : p.alpha === null ? a : ((p.alpha + k * angleDiff(a, p.alpha)) % 360 + 360) % 360,
          absolute: Boolean(absolute)
        }
      : { alpha: a, beta, gamma, absolute: Boolean(absolute) };
    this.#raw = { alpha, beta, gamma };
    this.#lastOri = t;
    this.#emit({ t, kind: 'orientation', orientation: { ...this.#ori }, raw: this.#raw });
  }

  #motion(m, t) {
    if (!this.#active) return;
    this.#count.mot++;
    this.#tickRate(t);
    const r = linearFrom(m, this.#gravity, this.#cfg);
    this.#gravity = r.gravity;
    this.#lastMot = t;
    const o = this.#ori;
    const av = verticalAccel(r.linear, o?.beta, o?.gamma);
    this.#emit({
      t, kind: 'motion', linear: r.linear, linearSource: r.source, av,
      accel: m.acceleration ?? null, accelG: m.accelerationIncludingGravity ?? null, rotationRate: m.rotationRate ?? null, interval: m.interval ?? null
    });
  }

  #tickRate(t) {
    const dt = t - this.#rate.at;
    if (dt >= 1000) {
      this.#rate = { ori: Math.round((this.#count.ori * 1000) / dt), mot: Math.round((this.#count.mot * 1000) / dt), at: t };
      this.#count = { ori: 0, mot: 0 };
    }
  }

  #emit(s) { this.#onSample({ ...s, screenAngle: SensorManager.screenAngle(), source: this.#source }); }
}
