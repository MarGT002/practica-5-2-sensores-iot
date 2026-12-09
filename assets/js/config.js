/**
 * Configuración central (sin secretos). Todo lo ajustable de la práctica 5.2 vive aquí.
 * Las credenciales NUNCA se escriben en el código: el usuario inicia sesión y el token vive en sessionStorage.
 */
const API_HOST = 'appt1.deguel.site';

// Para pruebas locales contra otra API: ?api=http://127.0.0.1:8000 (solo se acepta localhost/127.0.0.1).
const override = (() => {
  try {
    const v = new URLSearchParams(location.search).get('api');
    if (!v) return null;
    const u = new URL(v);
    return ['localhost', '127.0.0.1'].includes(u.hostname) ? u.origin : null;
  } catch { return null; }
})();

export const CONFIG = Object.freeze({
  APP: 'Sensores IoT · Práctica 5.2',
  AUTHOR: 'Mario García Terrazas',

  API_BASE_URL: override ?? `https://${API_HOST}`,
  WS_BASE_URL: override ? override.replace(/^http/, 'ws') : `wss://${API_HOST}`,
  SWAGGER_URL: `https://${API_HOST}/docs`,

  // Contratos reales del backend (los mismos 21 endpoints de la práctica 4). No se inventan rutas.
  ENDPOINTS: Object.freeze({
    HEALTH: '/health',
    HEALTH_DB: '/health/db',
    LOGIN: '/auth/login',
    LOGOUT: '/auth/logout',
    ME: '/auth/me',
    RESERVA: '/invitado/reserva',
    UNIDADES_ADMIN: '/admin/unidades',
    MIS_VEHICULOS: '/mis-vehiculos',
    VEHICULO: '/vehiculos/{id}',
    COMANDOS: '/vehiculos/{id}/comandos',
    MOVIMIENTO: '/vehiculos/{id}/movimientos',          // POST {"id_comando", "origen"} -> 201
    WS_VEHICULO: '/ws/vehiculos/{id}'                   // ?token=… ; eventos JSON con "tipo"
  }),

  ORIGEN: 'WEB_SENSORES',        // campo "origen" del movimiento (patrón ^[A-Za-z0-9_-]+$, máx. 30)
  TOKEN_KEY: 'iot52.sesion',
  TIMEOUT_MS: 6000,
  HEALTH_INTERVAL_MS: 20000,
  EVENT_WAIT_MS: 3000,

  // Vehículo físico: true = se puede armar aunque el ESP8266 de la unidad esté en línea (el carrito real se mueve).
  // Con false se vuelve al modo de la práctica: si el ESP está en línea no se permite armar.
  ALLOW_HARDWARE: true,

  WS: Object.freeze({ BACKOFF_MS: [1000, 2000, 4000, 8000, 16000], MAX_ATTEMPTS: 5 }),

  SENSORS: Object.freeze({
    STALE_MS: 400,               // sin muestras nuevas en este tiempo -> datos obsoletos (DETENER)
    SMOOTHING: 0.25,             // filtro paso-bajo de la orientación (1 = sin filtrar)
    GRAVITY_LPF: 0.9,            // estimación de gravedad cuando acceleration es null
    GRAVITY_TOLERANCE: 1.5       // |g| debe estar a ±1.5 m/s² de 9.81 para confiar en la estimación
  }),

  // Inclinaciones relativas al neutro calibrado (grados). Zona muerta inicial de la práctica: 10° orugas, 15° cabina.
  ORIENTATION: Object.freeze({
    TRACK_DEADZONE_DEG: 10,      // avance/retroceso y giro de orugas
    TRACK_ENTER_DEG: 14,         // histéresis: entra a 14°, sale al volver a la zona muerta
    CABIN_DEADZONE_DEG: 15,      // giro de cabina (alpha)
    CABIN_ENTER_DEG: 20,
    DOMINANCE: 1.4,              // un eje debe superar al otro 1.4 veces (normalizado); si no, conflicto -> DETENER
    INVERT_PITCH: false,         // validar con el teléfono real
    INVERT_ROLL: false,
    INVERT_YAW: false,
    MAX_BETA_ABS: 80             // cerca de 90° beta/gamma se vuelven inestables (bloqueo de cardán) -> datos inválidos
  }),

  SHAKE: Object.freeze({
    THRESHOLD: 5,                // m/s² en el eje vertical del mundo
    BRAKE_RATIO: 0.6,            // el frenado debe llegar al 60 % del umbral con signo contrario
    WINDOW_MIN_MS: 100,          // el frenado debe ocurrir entre 100 y 300 ms después del inicio
    WINDOW_MAX_MS: 300,
    LOCKOUT_MS: 800,             // bloqueo después de reconocer una sacudida (no cuenta el rebote)
    PULSE_MS: 500                // pulso simulado: el comando y 500 ms después DETENER
  }),

  CONTROL: Object.freeze({
    STABLE_MS: 250,              // estabilidad antes de convertir una inclinación en comando
    WATCHDOG_MS: 500,            // sin muestras de sensor con movimiento activo -> DETENER
    REPEAT_MS: 0                 // 0 = solo por transición. Con el carrito físico usar 600 (el ESP mantiene cada orden ~1 s)
  }),

  /**
   * Gestos -> comandos del catálogo (nombres EXACTOS de la tabla comandos). Si un nombre no existe en el catálogo
   * de la unidad, el gesto queda deshabilitado y se informa (no se inventan códigos).
   */
  GESTURE_MAP: Object.freeze({
    INCLINAR_ADELANTE: 'AVANZAR',
    INCLINAR_ATRAS: 'RETROCEDER',
    INCLINAR_IZQUIERDA: 'GIRAR_IZQUIERDA',     // giro de orugas
    INCLINAR_DERECHA: 'GIRAR_DERECHA',
    // Giro de CABINA: en el catálogo se llaman ABRIR_PALA (7) y CERRAR_PALA (8), pero el firmware los conecta
    // a la rotación de la cabina del juguete (teclas Q y E del control remoto: «Rotación a la izquierda/derecha»).
    ROTAR_IZQUIERDA: 'ABRIR_PALA',
    ROTAR_DERECHA: 'CERRAR_PALA',
    SACUDIR_ARRIBA: 'SUBIR_BRAZO',              // la práctica dice "subir pala": en el catálogo es el brazo que la levanta
    SACUDIR_ABAJO: 'BAJAR_BRAZO'
  }),
  // Botones táctiles para los mecanismos restantes del catálogo (la cabina ya se gira con alpha)
  TOUCH_HOLD: Object.freeze([]),
  TOUCH_TOGGLE: Object.freeze(['ENCENDER', 'LUCES', 'BOCINA', 'DEMO']),
  STOP_COMMAND: 'DETENER'
});

export const route = (key, params = {}) =>
  CONFIG.ENDPOINTS[key].replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(String(params[k])));
