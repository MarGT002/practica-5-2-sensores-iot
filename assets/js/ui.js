/**
 * Interfaz: solo DOM. Todo texto remoto se escribe con textContent (nunca innerHTML).
 */
const $ = (id) => document.getElementById(id);

export function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'dataset') Object.assign(n.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return n;
}

/** Leyenda de gestos (correspondencia con el catálogo real). */
export const LEGEND = Object.freeze([
  { kind: 'tilt', gesture: 'INCLINAR_ADELANTE', icon: 'bi-arrow-up-circle', name: 'Inclinar hacia adelante', how: 'la parte superior se aleja de ti' },
  { kind: 'tilt', gesture: 'INCLINAR_ATRAS', icon: 'bi-arrow-down-circle', name: 'Inclinar hacia atrás', how: 'la parte superior se acerca a ti' },
  { kind: 'tilt', gesture: 'INCLINAR_IZQUIERDA', icon: 'bi-arrow-left-circle', name: 'Inclinar a la izquierda', how: 'giro de orugas' },
  { kind: 'tilt', gesture: 'INCLINAR_DERECHA', icon: 'bi-arrow-right-circle', name: 'Inclinar a la derecha', how: 'giro de orugas' },
  { kind: 'rot', gesture: 'ROTAR_IZQUIERDA', icon: 'bi-arrow-counterclockwise', name: 'Rotar sobre el eje vertical', how: 'giro de cabina (alpha)' },
  { kind: 'rot', gesture: 'ROTAR_DERECHA', icon: 'bi-arrow-clockwise', name: 'Rotar sobre el eje vertical', how: 'giro de cabina (alpha)' },
  { kind: 'shake', gesture: 'SACUDIR_ARRIBA', icon: 'bi-chevron-double-up', name: 'Sacudida hacia arriba', how: 'pulso de 0.5 s' },
  { kind: 'shake', gesture: 'SACUDIR_ABAJO', icon: 'bi-chevron-double-down', name: 'Sacudida hacia abajo', how: 'pulso de 0.5 s' },
  { kind: 'touch', gesture: 'ABRIR_PALA', icon: 'bi-hand-index', name: 'Botón «Abrir pala»', how: 'mantener presionado' },
  { kind: 'touch', gesture: 'CERRAR_PALA', icon: 'bi-hand-index', name: 'Botón «Cerrar pala»', how: 'mantener presionado' },
  { kind: 'touch', gesture: 'ENCENDER', icon: 'bi-power', name: 'Botón «Encender»', how: 'un toque' },
  { kind: 'touch', gesture: 'LUCES', icon: 'bi-lightbulb', name: 'Botón «Luces»', how: 'un toque' },
  { kind: 'touch', gesture: 'BOCINA', icon: 'bi-megaphone', name: 'Botón «Bocina»', how: 'un toque' }
]);
const KIND_TXT = { tilt: 'Inclinación', rot: 'Rotación', shake: 'Sacudida', touch: 'Táctil' };

export function renderLegend(map, available) {
  const body = $('legend').tBodies[0];
  body.replaceChildren(...LEGEND.map((r) => {
    const cmd = map[r.gesture] ?? r.gesture;
    const off = Boolean(available) && !available.has(cmd);
    return el('tr', { dataset: { g: r.gesture, off: String(off) }, title: off ? 'No existe en el catálogo de esta unidad: deshabilitado' : null },
      el('td', {}, el('span', { class: 'kind', dataset: { k: r.kind } }, KIND_TXT[r.kind])),
      el('td', {}, el('i', { class: `bi ${r.icon}`, 'aria-hidden': 'true' }), ' ', r.name, el('small', {}, r.how)),
      el('td', {}, el('code', {}, cmd), off ? el('small', {}, 'no existe en el catálogo') : null));
  }));
}

export function highlightLegend(gestures) {
  document.querySelectorAll('#legend tbody tr').forEach((tr) => tr.classList.toggle('is-live', gestures.includes(tr.dataset.g)));
}

export function chip(id, state, value, title) {
  const c = $(id);
  c.dataset.s = state;
  c.querySelector('.chip-v').textContent = value;
  if (title !== undefined) c.title = title;
}

export function readout(id, text, state = '', sub) {
  const n = $(id);
  n.textContent = text;
  if (state) n.dataset.s = state; else delete n.dataset.s;
  const subEl = $(`${id}-sub`);
  if (sub !== undefined && subEl) subEl.textContent = sub;
}

export function setText(id, text) { $(id).textContent = text; }

export function modeBadge(state) {
  const b = $('mode-badge');
  b.dataset.state = state;
  b.textContent = { DESARMADO: 'SENSORES APAGADOS', LOCAL: 'LOCAL · simulación', ARMADO: 'ARMADO · envío real', ENVIANDO: 'ENVIANDO…', ERROR: 'ERROR · rearme manual' }[state] ?? state;
}

const MAX_LOG = 150;
export function log(level, msg) {
  const ol = $('log');
  const now = new Date();
  const hh = now.toLocaleTimeString('es-MX', { hour12: false });
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  ol.append(el('li', { dataset: { l: level } }, el('time', { datetime: now.toISOString() }, `${hh}.${ms.slice(0, 1)}`), el('span', {}, msg)));
  while (ol.children.length > MAX_LOG) ol.firstElementChild.remove();
  ol.scrollTop = ol.scrollHeight;
}

export function clearLog() { $('log').replaceChildren(); }

export function toast(msg, kind = 'info', ms = 3500) {
  const t = el('div', { class: 'toast-msg', dataset: { k: kind }, role: kind === 'error' ? 'alert' : 'status' }, msg);
  $('toast-zone').append(t);
  setTimeout(() => t.remove(), ms);
}
