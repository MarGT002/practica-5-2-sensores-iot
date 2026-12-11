# Práctica 5.2 · Sensores del teléfono para IoT

Aplicación web independiente que lee la **orientación** (`DeviceOrientationEvent`: alpha, beta, gamma) y el **movimiento** (`DeviceMotionEvent`: aceleración X/Y/Z) del teléfono, los interpreta como gestos y los convierte en comandos del catálogo real de la excavadora IoT. Los comandos viajan por las mismas APIs de FastAPI en AWS EC2 (con Amazon RDS) y su confirmación se observa por WSS.

**Desarrollado por:** Mario García Terrazas · Instituto Tecnológico de Pachuca

- **Aplicación (GitHub Pages):** https://margt002.github.io/practica-5-2-sensores-iot/
- **También en el sitio propio:** https://appt1.deguel.site/sensores/ (se publica con `deploy/publicar-sitio.sh` del repositorio de CONTROL)
- **API:** https://appt1.deguel.site (Swagger en `/docs`)

> `ALLOW_HARDWARE` está en `true`: con el ESP8266 en línea, el envío real mueve el carrito físico. Con `false` se vuelve al modo de la práctica, que no permite habilitar el envío si el ESP está en línea.

## Gemelo digital 3D (práctica 5.4)

La columna lateral muestra el modelo 3D articulado de la excavadora 970. Usa los mismos módulos `twin/` y el mismo `models/excavadora_970.glb` que CONTROL:

- **Modo local:** las órdenes simuladas mueven el modelo (DEMO).
- **Envío real:** solo los eventos WSS válidos lo mueven (REAL).
- **Pérdida de WSS:** el modelo se detiene y la pose se marca como desconocida.

La documentación completa está en el README de CONTROL, rama `practica-5-4-gemelo-digital`.

## Arquitectura

```
Teléfono (giroscopio + acelerómetro)
  └─ sensor-manager.js ── permisos, listeners, reloj monotónico, suavizado, aceleración lineal
       ├─ orientation-engine.js (puro) ── beta/gamma/alpha relativos → INCLINAR_* / ROTAR_* / NEUTRO / CONFLICTO / INVALIDO
       └─ shake-engine.js (puro) ──────── aceleración vertical del mundo → máquina de estados → SACUDIR_ARRIBA / SACUDIR_ABAJO
            └─ command-controller.js (sin DOM ni red) ── estabilidad, arbitraje, hombre muerto, pulsos, DETENER
                 └─ command-adapter.js ── nombre del catálogo → id_comando
                      └─ api-client.js ── POST /vehiculos/{id}/movimientos (HTTPS)
AWS EC2 / FastAPI ↔ RDS MySQL
  └─ ws-client.js ── WSS /ws/vehiculos/{id} → evento «movimiento» (se empareja con la respuesta HTTP)
ui.js / app.js ── solo interfaz y orquestación
```

```
practica-5-2-sensores-iot/
├── index.html
├── assets/
│   ├── css/styles.css
│   ├── img/favicon.svg
│   └── js/
│       ├── config.js              configuración central (umbrales, mapa de gestos, rutas)
│       ├── sensor-manager.js      lectura de sensores y simulador de escritorio
│       ├── orientation-engine.js  motor de orientación (puro)
│       ├── shake-engine.js        motor de sacudidas (puro)
│       ├── command-controller.js  controlador de comandos (sin DOM ni red)
│       ├── command-adapter.js     adaptador REST del controlador
│       ├── api-client.js          cliente REST (Fetch + async/await, timeout, errores)
│       ├── ws-client.js           cliente WSS con reconexión limitada
│       ├── ui.js                  utilidades de interfaz (textContent, nunca innerHTML)
│       └── app.js                 orquestación
├── tests/                         pruebas unitarias con muestras sintéticas (node --test)
└── package.json
```

## Contratos usados (sin rutas nuevas)

| Uso | Método y ruta |
| --- | --- |
| Salud de la API / RDS | `GET /health`, `GET /health/db` (si no existe: «Sin verificar») |
| Sesión | `POST /auth/login`, `POST /auth/logout` |
| Unidades | `GET /admin/unidades` (Admin) · `GET /mis-vehiculos` (Usuario) |
| Detalle y catálogo | `GET /vehiculos/{id}` · `GET /vehiculos/{id}/comandos` |
| Comando | `POST /vehiculos/{id}/movimientos` con `{"id_comando", "origen": "WEB_SENSORES"}` → `201` |
| Eventos | `WSS /ws/vehiculos/{id}?token=…` (tipos `estado`, `movimiento`, `dispositivo`, …) |

## Gestos, comandos y umbrales

| Gesto | Eje | Comando del catálogo | Código |
| --- | --- | --- | --- |
| Inclinar hacia adelante | beta relativo | `AVANZAR` | 1 |
| Inclinar hacia atrás | beta relativo | `RETROCEDER` | 2 |
| Inclinar a la izquierda | gamma relativo | `GIRAR_IZQUIERDA` (orugas) | 3 |
| Inclinar a la derecha | gamma relativo | `GIRAR_DERECHA` (orugas) | 4 |
| Rotar a la izquierda | alpha relativo | `ABRIR_PALA` → rotación de cabina a la izquierda | 7 |
| Rotar a la derecha | alpha relativo | `CERRAR_PALA` → rotación de cabina a la derecha | 8 |
| Sacudida hacia arriba | aceleración vertical | `SUBIR_BRAZO` (sube el brazo/garra) | 5 |
| Sacudida hacia abajo | aceleración vertical | `BAJAR_BRAZO` (baja el brazo/garra) | 6 |
| Posición neutral, conflicto, datos inválidos | — | `DETENER` | 9 |
| Botones «Encender», «Luces», «Bocina» (un toque) | táctil | `ENCENDER`, `LUCES`, `BOCINA` | 10, 11, 12 |
| Botón «Demo» (un toque) | táctil | `DEMO` (demostración del carrito) | 13 |

**Giro de orugas vs. giro de cabina:** el carrito tiene dos giros. `GIRAR_IZQUIERDA`/`GIRAR_DERECHA` (códigos 3 y 4) giran el carrito con las orugas; los códigos 7 y 8 giran solo la cabina. En el catálogo esos dos se llaman `ABRIR_PALA` y `CERRAR_PALA`, pero el firmware del ESP8266 los conecta a las teclas Q y E del control remoto («Rotación a la izquierda/derecha»). No se inventan códigos: la rotación del teléfono (alpha) usa esos dos. No se promete que el ángulo de la cabina coincida con el del teléfono: es un movimiento mientras dura la rotación.

| Parámetro (`config.js`) | Valor |
| --- | --- |
| Zona muerta orugas / entrada (histéresis) | 10° / 14° |
| Zona muerta cabina / entrada | 15° / 20° |
| Dominancia entre ejes (si no, conflicto → DETENER) | 1.4 |
| Estabilidad antes de enviar | 250 ms |
| Umbral de sacudida | 5 m/s² |
| Frenado contrario | ≥ 60 % del umbral, entre 100 y 300 ms |
| Bloqueo después de una sacudida | 800 ms |
| Pulso simulado | 500 ms (comando y luego DETENER) |
| Lecturas viejas | sin orientación en 400 ms → DETENER |
| Vigilancia | sin muestras en 500 ms con movimiento activo → DETENER |

### Cómo se calcula

- **Orientación relativa:** al calibrar se promedian 1.5 s de lecturas quietas (alpha con media circular). `pitch = −(beta − beta0)`, `roll = gamma − gamma0`, `yaw = diferencia circular de alpha` en −180…180 (el cruce 359° → 0° no produce saltos). Con |beta| > 80° los ejes son inestables y la lectura se toma como inválida.
- **Sacudida:** el vector «arriba» del mundo en ejes del teléfono es `(−cosβ·sinγ, sinβ, cosβ·cosγ)`; la aceleración vertical es la proyección de la aceleración lineal sobre ese vector. Si el navegador no da `acceleration`, se estima la gravedad con un filtro paso-bajo de `accelerationIncludingGravity` y solo se usa si |g| ≈ 9.81 ± 1.5 m/s².
- **Máquina de estados de sacudida:** la primera fase (|a| ≥ 5 m/s²) fija la dirección; su frenado con signo contrario dentro de la ventana confirma **una** orden; después hay un bloqueo de 800 ms, así el frenado y el rebote no cuentan como otra orden. Un frenado antes de 100 ms se descarta como vibración.

## Seguridad del control

- Inicia **desarmado**. Al activar los sensores pasa a **modo local** (simula y no llama a la API).
- **Envío real** solo con sesión, unidad, catálogo, API y WSS en línea, calibración hecha, pantalla vertical, ESP desconectado y sin el simulador.
- **Habilitación mantenida:** en envío real solo hay movimiento mientras se mantiene presionado «Mantener para mover» (o la tecla <kbd>M</kbd>); al soltar se envía DETENER.
- Un solo movimiento activo; cambio de dirección = DETENER y luego la nueva orden. Tras cualquier DETENER de seguridad hay que volver a la posición neutral.
- **DETENER** (botón, Espacio o Escape) siempre tiene prioridad y deshabilita el envío. Página oculta, pantalla horizontal, fallo de red/HTTP/WSS o sesión expirada también detienen y desarman.
- Aceptado por HTTP no significa movimiento físico; las respuestas tardías tras un DETENER se ignoran.
- Las lecturas de los sensores no se transmiten: solo se envían comandos. El token vive en `sessionStorage`; no hay claves de AWS/RDS en el código. Los textos remotos se pintan con `textContent`.
- CSP declarada en `index.html` (GitHub Pages no permite cabeceras propias). El backend ya autoriza el origen `https://margt002.github.io` en CORS; CORS no sustituye la autenticación.

**Aspecto:** la página usa el mismo diseño que CONTROL (encabezado con WSS/API/RDS, mismos botones y DETENER, modo claro/oscuro y todo en una pantalla sin desplazamiento). `assets/css/ecosistema.css` y `ecosistema-admin.css` son copias de los estilos de CONTROL; `assets/css/styles.css` solo acomoda los paneles de esta práctica.

## Inicio de sesión

- **En el sitio propio** (`https://appt1.deguel.site/cv/` y `/sensores/`) el inicio de sesión es el de CONTROL y vale para todas las páginas: sin sesión se abre el inicio de sesión de CONTROL y, al entrar, se regresa a esta página. Se respetan los roles: Administrador ve todo el inventario, Usuario solo sus vehículos e Invitado solo la unidad que reservó (con sus comandos permitidos). La unidad elegida es la misma que en CONTROL, y «Salir» cierra la sesión en todo el sitio.
- **En GitHub Pages** (otro dominio) la página conserva su propio formulario de inicio de sesión.

## Uso

1. Abre la URL de GitHub Pages en el teléfono (HTTPS es obligatorio para los sensores).
2. Inicia sesión con la cuenta de CONTROL y elige una unidad sin el ESP conectado.
3. Pulsa **Activar sensores** (en iOS acepta el permiso de movimiento y orientación).
4. Sostén el teléfono en vertical en tu posición cómoda y pulsa **Calibrar**.
5. En **modo local** prueba los gestos: la consola muestra cada comando como «SIMULADO».
6. Pulsa **Envío real**, vuelve a neutral y mantén presionado **Mantener para mover** mientras haces el gesto.

En una computadora sin sensores se puede abrir el panel **Simulador de escritorio** (solo local; nunca permite envío real).

## Compatibilidad

| Plataforma | Notas |
| --- | --- |
| Android · Chrome | No pide permiso; requiere HTTPS. Entrega `acceleration` (sin gravedad). |
| iOS 13+ · Safari | Pide permiso con `requestPermission()` dentro del toque en «Activar sensores». Si se negó: Ajustes › Safari › Movimiento y orientación. |
| Escritorio | Normalmente no hay sensores (lecturas `null`): usar el simulador. |

En cualquier plataforma, los signos de los ejes pueden cambiar según el navegador; si un gesto sale invertido se corrige con `INVERT_PITCH`, `INVERT_ROLL` o `INVERT_YAW` en `config.js`.

## Pruebas

```bash
npm test      # Node 22+: 27 pruebas de los motores y el controlador
```

Cubren: neutral, límites e histéresis, ruido alrededor del umbral, cruce de alpha 359°/0°, conflicto entre ejes, pantalla horizontal, valores `null`, beta extremo, calibración; vector vertical, sacudida arriba/abajo con su frenado sin doble conteo, vibración, empujón sin frenado, estimación de gravedad; estabilidad 250 ms, hombre muerto, pulsos, botones táctiles, DETENER, vigilancia, lecturas viejas, fallo de red y respuestas tardías.

Para probar contra una API local: `?api=http://127.0.0.1:8000` (solo se acepta localhost).

## Publicación en GitHub Pages

Settings › Pages › *Deploy from a branch* › rama `main`, carpeta `/ (root)`. La URL queda en `https://margt002.github.io/practica-5-2-sensores-iot/`.

## Integración con CONTROL

Los motores (`orientation-engine.js`, `shake-engine.js`) y el controlador (`command-controller.js`) no usan DOM ni red, así que se copian tal cual. En CONTROL solo se escribe un adaptador con la interfaz `{ send(nombre) → Promise<{status, body}> }` sobre su propio cliente REST, de modo que no se duplican contratos, rutas ni reglas.
