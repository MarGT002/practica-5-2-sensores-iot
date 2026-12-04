/**
 * Controlador de comandos de la práctica 5.2 — filtro temporal, arbitraje y seguridad. SIN DOM y SIN red:
 * envía a través de un adaptador (`sink.send(nombre)`), así se reutiliza en CONTROL con su propio cliente REST.
 *
 * Estados
 *   DESARMADO  sensores apagados; no interpreta.
 *   LOCAL      interpreta y SIMULA los comandos (predeterminado al activar sensores).
 *   ARMADO     envío real habilitado de forma explícita.
 *   ENVIANDO   ARMADO con una solicitud HTTP en curso.
 *   ERROR      fallo de WSS/HTTP/red: se desarmó; requiere rearme manual.
 *
 * Reglas
 *   - Inclinaciones: comando solo si el gesto se sostiene STABLE_MS; se envía por TRANSICIÓN (nunca por muestra).
 *   - En envío real hay "botón de hombre muerto": solo hay movimiento mientras se mantiene presionado; al soltar -> DETENER.
 *   - Sacudida reconocida = PULSO: comando + DETENER a los PULSE_MS. Mientras dura la sacudida se suspende la orientación.
 *   - Un solo movimiento activo. Cambio de dirección -> DETENER y después la nueva orden.
 *   - Conflicto de ejes, datos inválidos/nulos o lecturas viejas -> DETENER inmediato.
 *   - Tras un DETENER de seguridad no se reanuda solo: hay que volver a la posición neutral (enclavamiento).
 *   - DETENER invalida lo pendiente; las respuestas tardías se ignoran.
 *   - Aceptado por HTTP ≠ ejecutado: el controlador nunca declara movimiento físico.
 */
export const STATES = Object.freeze({
  DESARMADO: 'DESARMADO', LOCAL: 'LOCAL', ARMADO: 'ARMADO', ENVIANDO: 'ENVIANDO', ERROR: 'ERROR'
});

export class CommandController {
  #cfg; #shakeCfg; #map; #stopName; #sink; #now; #emit;
  #state = STATES.DESARMADO;
  #available = null;
  #gen = 0;
  #seq = 0;
  #busy = 0;
  #pending = null;
  #active = null;             // { name, source:'orient'|'shake'|'touch', until? }
  #lastSentAt = 0;
  #latched = false;
  #enable = false;            // botón de hombre muerto (solo cuenta en envío real)
  #shaking = false;
  #cand = { key: null, since: 0 };
  #lastSample = 0;

  /**
   * @param {object} o
   * @param {object} o.control   CONFIG.CONTROL
   * @param {object} o.shake     CONFIG.SHAKE (PULSE_MS)
   * @param {object} o.gestureMap CONFIG.GESTURE_MAP
   * @param {string} o.stop      CONFIG.STOP_COMMAND
   * @param {{send:(name:string, opts?:object)=>Promise<{status:number, body:any}>}} o.sink
   * @param {() => number} [o.now]
   * @param {(type:string, data:object) => void} [o.onEvent]
   */
  constructor({ control, shake, gestureMap, stop, sink, now = () => performance.now(), onEvent = () => {} }) {
    this.#cfg = control;
    this.#shakeCfg = shake;
    this.#map = gestureMap;
    this.#stopName = stop;
    this.#sink = sink;
    this.#now = now;
    this.#emit = onEvent;
  }

  get state() { return this.#state; }
  get armed() { return this.#state === STATES.ARMADO || this.#state === STATES.ENVIANDO; }
  get active() { return this.#active ? { ...this.#active } : null; }
  get latched() { return this.#latched; }
  get enabled() { return !this.armed || this.#enable; }

  setCatalog(names) { this.#available = names ? new Set(names) : null; }

  /** Comando del catálogo para un gesto o nombre; null si no está mapeado o no existe en el catálogo. */
  commandFor(gestureOrName) {
    const name = this.#map[gestureOrName] ?? gestureOrName;
    if (!name) return null;
    return !this.#available || this.#available.has(name) ? name : null;
  }

  // ---------------------------------------------------------------- ciclo de vida
  iniciar() {
    if (this.#state === STATES.DESARMADO) this.#setState(STATES.LOCAL, 'Sensores activos: modo local (simulación)');
    this.#lastSample = this.#now();
  }

  armar() {
    if (this.#state === STATES.DESARMADO) throw new Error('Activa los sensores antes de habilitar el envío');
    this.#gen++;
    this.#pending = null;
    this.#active = null;
    this.#latched = true;
    this.#enable = false;
    this.#cand = { key: null, since: 0 };
    this.#setState(STATES.ARMADO, 'Envío habilitado. Pon el teléfono en neutral y mantén presionado «Mantener para mover».');
  }

  desarmar(reason = 'Envío deshabilitado') {
    if (!this.armed) return;
    if (this.#active) this.#sendStop('desarme');
    this.#enable = false;
    this.#setState(STATES.LOCAL, reason);
  }

  /** DETENER prioritario (botón / teclado). Envía si está armado, desarma y exige rearme manual. */
  detener(reason = 'DETENER manual') {
    const wasArmed = this.armed;
    this.#sendStop(reason);
    this.#latched = true;
    this.#enable = false;
    if (wasArmed) this.#setState(STATES.LOCAL, `${reason}: envío deshabilitado, rearma manualmente`);
  }

  fault(reason, { tryStop = true } = {}) {
    const wasArmed = this.armed;
    this.#gen++;
    this.#pending = null;
    const hadMovement = Boolean(this.#active);
    this.#active = null;
    this.#latched = true;
    this.#enable = false;
    if (this.#state === STATES.DESARMADO) return;
    this.#setState(STATES.ERROR, reason);
    if (wasArmed && tryStop) {
      const seq = ++this.#seq;
      this.#emit('request', { seq, name: this.#stopName, simulated: false, reason: `seguridad tras fallo${hadMovement ? ' (había movimiento)' : ''}` });
      const t0 = this.#now();
      this.#sink.send(this.#stopName, { keepalive: true }).then(
        (r) => this.#emit('response', { seq, name: this.#stopName, status: r.status, ok: r.status >= 200 && r.status < 300, ms: Math.round(this.#now() - t0), afterFault: true }),
        (e) => this.#emit('response', { seq, name: this.#stopName, status: Number.isInteger(e?.status) ? e.status : 0, ok: false, error: e?.message || String(e), ms: Math.round(this.#now() - t0), afterFault: true }));
    }
  }

  /** Sensores desactivados / página oculta / pantalla horizontal. */
  apagar(reason = 'Sensores desactivados') {
    if (this.#active || this.armed) this.#sendStop(reason);
    this.#active = null;
    this.#latched = true;
    this.#enable = false;
    this.#setState(STATES.DESARMADO, reason);
  }

  // ---------------------------------------------------------------- hombre muerto
  setEnable(pressed) {
    const was = this.#enable;
    this.#enable = Boolean(pressed);
    if (was && !this.#enable && this.armed) {
      if (this.#active) this.#sendStop('se soltó «Mantener para mover»');
      this.#latched = true;
    }
  }

  // ---------------------------------------------------------------- táctil
  /** Botón mantenido (ABRIR_PALA / CERRAR_PALA): presionar envía, soltar -> DETENER. */
  touchHold(name, pressed) {
    if (this.#state === STATES.DESARMADO || this.#state === STATES.ERROR) return;
    const cmd = this.commandFor(name);
    if (!cmd) return;
    if (pressed) {
      if (!this.enabled) { this.#emit('log', { level: 'warn', msg: 'Mantén presionado «Mantener para mover» para usar los botones' }); return; }
      if (this.#active?.name === cmd) return;
      if (this.#active) this.#sendStop(`cambio a ${cmd}`);
      this.#active = { name: cmd, source: 'touch' };
      this.#enqueue(cmd, `táctil ${cmd}`);
    } else if (this.#active?.source === 'touch' && this.#active.name === cmd) {
      this.#sendStop(`se soltó ${cmd}`);
    }
  }

  /** Botón de un toque (ENCENDER / LUCES / BOCINA): una orden por toque, sin movimiento activo. */
  touchToggle(name) {
    if (this.#state === STATES.DESARMADO || this.#state === STATES.ERROR) return;
    const cmd = this.commandFor(name);
    if (!cmd) return;
    if (!this.enabled) { this.#emit('log', { level: 'warn', msg: 'Mantén presionado «Mantener para mover» para usar los botones' }); return; }
    if (this.#active) { this.#emit('log', { level: 'warn', msg: `${cmd} ignorado: hay un movimiento activo` }); return; }
    this.#enqueue(cmd, `táctil ${cmd}`);
  }

  // ---------------------------------------------------------------- entrada por muestra
  /**
   * @param {{t:number, orient:{gesture:string, kind:string, motivo?:string}, shake?:{type:string, dir?:string, motivo?:string}|null, stale?:boolean}} s
   */
  actualizar({ t, orient, shake = null, stale = false }) {
    if (this.#state === STATES.DESARMADO || this.#state === STATES.ERROR) return null;
    this.#lastSample = t;

    // 0) Pulso de sacudida vencido
    this.#expirePulse(t);

    // 1) Datos viejos o inválidos -> DETENER inmediato
    if (stale || orient?.kind === 'invalid') {
      if (this.#active && this.#active.source !== 'touch') { this.#sendStop(stale ? 'lecturas viejas' : `datos inválidos: ${orient?.motivo ?? ''}`); this.#latched = true; }
      this.#cand = { key: 'invalid', since: t };
      return this.#intent('invalid', null, orient?.gesture ?? 'INVALIDO');
    }

    // 2) Sacudidas: suspenden la orientación mientras duran
    if (shake?.type === 'inicio') {
      this.#shaking = true;
      if (this.#active?.source === 'orient') { this.#sendStop('sacudida en curso'); }
    }
    if (shake?.type === 'sacudida') {
      this.#shaking = true;
      const cmd = this.commandFor(`SACUDIR_${shake.dir}`);
      if (cmd && this.enabled && !this.#latched && (!this.#active || this.#active.source !== 'touch')) {
        if (this.#active) this.#sendStop(`cambio a ${cmd}`);
        this.#active = { name: cmd, source: 'shake', until: t + this.#shakeCfg.PULSE_MS };
        this.#enqueue(cmd, `sacudida ${shake.dir.toLowerCase()}`);
      } else if (cmd) {
        this.#emit('log', { level: 'warn', msg: `Sacudida ${shake.dir.toLowerCase()} ignorada (${!this.enabled ? 'sin «Mantener para mover»' : this.#latched ? 'falta volver a neutral' : 'botón táctil activo'})` });
      }
      this.#latched = true;            // después de la sacudida hay que volver a neutral
    }
    if (shake?.type === 'descartada') { this.#shaking = true; this.#latched = true; }
    if (shake?.type === 'fin') this.#shaking = false;
    if (this.#shaking) {
      this.#cand = { key: 'shake', since: t };
      return this.#intent('shake', this.#active?.source === 'shake' ? this.#active.name : null, 'SACUDIDA');
    }

    // 3) Hombre muerto suelto en envío real: la orientación no mueve
    if (!this.enabled) {
      if (this.#active && this.#active.source !== 'touch') this.#sendStop('sin «Mantener para mover»');
      this.#cand = { key: 'disabled', since: t };
      return this.#intent('disabled', null, orient.gesture);
    }

    // 4) Conflicto de ejes -> DETENER inmediato
    if (orient.kind === 'conflict') {
      if (this.#active?.source === 'orient') this.#sendStop(`conflicto: ${orient.motivo ?? 'dos ejes a la vez'}`);
      this.#latched = true;
      this.#cand = { key: 'conflict', since: t };
      return this.#intent('conflict', null, 'CONFLICTO');
    }

    // 5) Filtro temporal
    const cmd = orient.kind === 'move' ? this.commandFor(orient.gesture) : null;
    const key = cmd ? `move:${cmd}` : 'neutral';
    if (key !== this.#cand.key) this.#cand = { key, since: t };
    if (t - this.#cand.since < this.#cfg.STABLE_MS) return this.#intent('filtering', cmd, orient.gesture);

    // 6) Acción por transición estable
    if (!cmd) {
      if (this.#active?.source === 'orient') this.#sendStop('posición neutral');
      if (this.#latched) { this.#latched = false; this.#emit('log', { level: 'info', msg: 'Posición neutral: listo para recibir gestos' }); }
    } else if (!this.#latched && this.#active?.source !== 'touch' && this.#active?.source !== 'shake') {
      if (this.#active?.name === cmd) {
        if (this.#cfg.REPEAT_MS > 0 && t - this.#lastSentAt >= this.#cfg.REPEAT_MS) this.#enqueue(cmd, 'mantener');
      } else {
        if (this.#active) this.#sendStop(`cambio de dirección a ${cmd}`);
        this.#active = { name: cmd, source: 'orient' };
        this.#enqueue(cmd, orient.gesture);
      }
    }
    return this.#intent('stable', cmd, orient.gesture);
  }

  /** Vigilancia y fin de pulsos. Llamar cada ~100 ms. */
  tick(now = this.#now()) {
    this.#expirePulse(now);
    if (this.#active && this.#active.source !== 'touch' && now - this.#lastSample >= this.#cfg.WATCHDOG_MS) {
      this.#sendStop('sin muestras de sensores (vigilancia)');
      this.#latched = true;
    }
  }

  #expirePulse(t) {
    if (this.#active?.source === 'shake' && t >= this.#active.until) this.#sendStop(`fin del pulso de ${this.#active.name}`);
  }

  // ---------------------------------------------------------------- envío
  #intent(phase, name, gesture) {
    const r = { phase, command: name, gesture, active: this.#active?.name ?? null, latched: this.#latched, state: this.#state };
    this.#emit('intent', r);
    return r;
  }

  #enqueue(name, why) { this.#pending = { name, why }; this.#pump(); }

  #pump() {
    if (this.#busy > 0 || !this.#pending) return;
    const { name, why } = this.#pending;
    this.#pending = null;
    this.#dispatch(name, why);
  }

  #sendStop(why) {
    this.#gen++;
    this.#pending = null;
    this.#active = null;
    this.#dispatch(this.#stopName, why);
  }

  #dispatch(name, why) {
    const seq = ++this.#seq;
    const gen = this.#gen;
    this.#lastSentAt = this.#now();
    if (!this.armed) {
      this.#emit('request', { seq, name, why, simulated: true });
      this.#emit('response', { seq, name, simulated: true, ok: true, status: null, ms: 0 });
      return;
    }
    this.#busy++;
    this.#setState(STATES.ENVIANDO);
    this.#emit('request', { seq, name, why, simulated: false });
    const t0 = this.#now();
    const isStop = name === this.#stopName;
    this.#sink.send(name, { keepalive: isStop }).then((r) => {
      const ok = r.status >= 200 && r.status < 300;
      const late = gen !== this.#gen && !isStop;
      this.#emit('response', { seq, name, status: r.status, ok, late, body: r.body, ms: Math.round(this.#now() - t0) });
      this.#done();
      if (!ok && !late) this.fault(`HTTP ${r.status} en ${name}${r.body?.detail ? `: ${r.body.detail}` : ''}`);
    }, (e) => {
      const late = gen !== this.#gen && !isStop;
      const status = Number.isInteger(e?.status) ? e.status : 0;
      this.#emit('response', { seq, name, status, ok: false, late, error: e?.message || String(e), ms: Math.round(this.#now() - t0) });
      this.#done();
      if (!late) this.fault(`${status ? `HTTP ${status} en ` : ''}${name}: ${e?.message || 'sin respuesta'}`, { tryStop: !isStop });
    });
  }

  #done() {
    this.#busy = Math.max(0, this.#busy - 1);
    if (this.#busy === 0 && this.#state === STATES.ENVIANDO) this.#setState(STATES.ARMADO);
    if (this.armed) this.#pump(); else this.#pending = null;
  }

  #setState(s, reason = '') {
    if (s === this.#state && !reason) return;
    const prev = this.#state;
    this.#state = s;
    this.#emit('state', { state: s, prev, reason });
  }
}
