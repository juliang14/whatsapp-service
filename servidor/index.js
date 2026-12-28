/**
 * API de WhatsApp para el servidor casero (version 3.1).
 *
 * - Solo red interna de Docker: no publica puertos.
 * - Todo pide "Authorization: Bearer <NODE_API_KEY>" (32+ caracteres), menos /status.
 * - /send acepta { to, message } (igual que la version 2 que usa n8n) y,
 *   opcionalmente, "media": el NOMBRE de un archivo de la carpeta de medios.
 *   No recibe rutas ni URLs, asi nadie puede hacerle leer otros archivos.
 *
 * Version 3.1: la vinculacion ya no se queda pegada.
 * - La libreria espera a WhatsApp Web mucho mas (AUTH_TIMEOUT_MS): con su valor
 *   de fabrica (30 s) un equipo lento cortaba la vinculacion a medias.
 * - Un vigilante revisa la pagina cada pocos segundos: sabe cuando ya se leyo
 *   el QR, completa el aviso de "listo" si la libreria se lo salto y reinicia
 *   el navegador cuando algo no avanza.
 * - /restart reinicia la conexion (con "wipe" borra la vinculacion a medias).
 * - Un error interno de la libreria ya no tumba el proceso.
 */
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const qrcodeTerminal = require('qrcode-terminal');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.NODE_API_KEY || '';
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || '.wwebjs_auth');
const CACHE_DIR = path.resolve(process.env.CACHE_DIR || '.wwebjs_cache');
const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || 'media');
const MAX_MEDIA_MB = Number(process.env.MAX_MEDIA_MB || 64);
const CLIENT_ID = 'whatsapp-service';
const EXTENSIONES = new Set(['.mp4', '.jpg', '.jpeg', '.png', '.pdf']);
const CARPETA_SESION = path.join(AUTH_DIR, `session-${CLIENT_ID}`);
// Se escribe la primera vez que la sesion queda lista: distingue una sesion
// que ya funciono de una vinculacion que se quedo a medias.
const MARCA_VINCULADA = path.join(AUTH_DIR, 'vinculada.json');

function entre(valor, minimo, maximo, porDefecto) {
  const n = Number(valor);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.max(n, minimo), maximo) : porDefecto;
}

/* ---------- Tiempos (ms) ---------- */

// Lo que la libreria espera a WhatsApp Web al abrir y mientras vincula.
const AUTH_TIMEOUT_MS = entre(process.env.AUTH_TIMEOUT_MS, 30000, 900000, 180000);
// Solo para las pruebas: acorta todos los tiempos del vigilante.
const ESCALA = entre(process.env.ESCALA_TIEMPO, 0.001, 1, 1);

const REVISION_MS = 10000 * ESCALA; // cada cuanto revisa el vigilante
const SONDEO_MAX_MS = 8000 * ESCALA; // limite para preguntarle algo a la pagina
const CIERRE_MAX_MS = 15000 * ESCALA; // limite para cerrar Chromium por las buenas
const INICIO_MAX_MS = (AUTH_TIMEOUT_MS + 30000) * ESCALA; // abrir sin llegar a QR ni a listo
const VINCULO_MAX_MS = (AUTH_TIMEOUT_MS + 60000) * ESCALA; // QR leido sin llegar a listo
const QR_VIEJO_MS = 75000 * ESCALA; // un QR sin renovar en este tiempo ya vencio
const GRACIA_FALLO_MS = 90000 * ESCALA; // tras un error interno, plazo para recuperarse solo
const COMPLETAR_TRAS_MS = 20000 * ESCALA; // sincronizado sin "listo" durante este tiempo
const COMPLETAR_CADA_MS = 45000 * ESCALA; // separacion entre intentos de completar
const ESPERAS_REINICIO = [3000, 3000, 10000, 30000, 60000, 300000];

if (API_KEY.length < 32) {
  console.error('NODE_API_KEY debe tener al menos 32 caracteres. Todas las peticiones seran rechazadas.');
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

/* ---------- Estado ---------- */

// iniciando | qr | vinculando | listo | reiniciando | desconectado
let estado = 'iniciando';
let desde = Date.now();
let qrDataUrl = null;
let qrEn = 0;
let client = null;
let generacion = 0; // cambia con cada cliente: los eventos de uno viejo se ignoran
let reinicio = null;
let borrarAlReiniciar = false;
let apagando = false;
let revisando = false;

let fallosSeguidos = 0; // arranques que no llegaron a nada (marca la espera entre reintentos)
let fallosDeSesion = 0; // la pagina abrio pero la sesion no llego a "listo"
let fallosDeAuth = 0; // WhatsApp rechazo la sesion guardada
let ultimoError = null;
let plazoFallo = 0;
let carga = null;
let sondeo = null;
let sincronizadoDesde = 0;
let sinEmparejarDesde = 0;
let completados = 0;
let completadoEn = 0;
let versionWeb = null;

const bitacora = [];
const navegadoresVigilados = new WeakSet();

const MENSAJES = {
  iniciando: 'Abriendo WhatsApp Web...',
  qr: 'Escanea el codigo QR.',
  vinculando: 'Codigo leido. Vinculando con WhatsApp; puede tardar un par de minutos.',
  listo: 'WhatsApp ya esta conectado.',
  reiniciando: 'Reiniciando la conexion...',
  desconectado: 'WhatsApp se desconecto. Reintentando...',
};

// Estados de la pagina que indican que el telefono ya leyo el QR.
const EMPAREJANDO = new Set(['PAIRING', 'OPENING', 'CONNECTED']);
// La pagina esta esperando que alguien lea un QR.
const SIN_EMPAREJAR = new Set(['UNPAIRED', 'UNPAIRED_IDLE']);

function texto(e) {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e);
  } catch (_) {
    return String(e);
  }
}

// Lo que pasa queda en los logs del contenedor y en /diagnostico (sin numeros de telefono).
function anotar(evento) {
  const linea = { t: new Date().toISOString(), e: String(evento).slice(0, 300) };
  bitacora.push(linea);
  if (bitacora.length > 60) bitacora.shift();
  console.log(`[${linea.t}] ${linea.e}`);
}

function cambiar(nuevo, motivo) {
  if (estado === nuevo) return;
  estado = nuevo;
  desde = Date.now();
  anotar(`estado: ${nuevo}${motivo ? ` (${motivo})` : ''}`);
}

function fallo(mensaje) {
  ultimoError = { at: new Date().toISOString(), message: String(mensaje).slice(0, 300) };
  anotar(`error: ${ultimoError.message}`);
}

function conLimite(promesa, ms) {
  let reloj;
  const limite = new Promise((_, rechazar) => {
    reloj = setTimeout(() => rechazar(new Error(`sin respuesta en ${Math.round(ms)} ms`)), ms);
  });
  return Promise.race([Promise.resolve(promesa), limite]).finally(() => clearTimeout(reloj));
}

/* ---------- Sesion en disco ---------- */

function haySesion() {
  return fs.existsSync(CARPETA_SESION);
}

function sesionYaFunciono() {
  return fs.existsSync(MARCA_VINCULADA);
}

function marcarVinculada() {
  try {
    if (!sesionYaFunciono()) fs.writeFileSync(MARCA_VINCULADA, JSON.stringify({ desde: new Date().toISOString() }));
  } catch (_) {
    // Solo es una ayuda para decidir; si no se puede escribir, no pasa nada.
  }
}

function limpiarBloqueos() {
  // Si Chromium se cerro mal, deja archivos Singleton* que impiden volver a abrir el perfil.
  try {
    for (const nombre of fs.readdirSync(CARPETA_SESION)) {
      if (nombre.startsWith('Singleton')) fs.rmSync(path.join(CARPETA_SESION, nombre), { force: true });
    }
  } catch (_) {
    // El perfil todavia no existe: no hay nada que limpiar.
  }
}

// Borra la vinculacion guardada y la copia local de WhatsApp Web. Solo con Chromium cerrado.
function borrarSesion() {
  try {
    fs.rmSync(CARPETA_SESION, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    fs.rmSync(MARCA_VINCULADA, { force: true });
    for (const nombre of fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR) : []) {
      fs.rmSync(path.join(CACHE_DIR, nombre), { recursive: true, force: true });
    }
    anotar('sesion borrada: se pedira un QR nuevo');
  } catch (e) {
    fallo(`no se pudo borrar la sesion: ${texto(e)}`);
  }
}

/* ---------- Cliente de WhatsApp ---------- */

function crearCliente(gen) {
  const opciones = {
    authStrategy: new LocalAuth({ clientId: CLIENT_ID, dataPath: AUTH_DIR }),
    authTimeoutMs: AUTH_TIMEOUT_MS,
    puppeteer: {
      headless: true,
      executablePath: process.env.CHROME_PATH || undefined,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    },
  };

  // Opcional: fijar la version de WhatsApp Web si una actualizacion rompe la libreria.
  if (process.env.WEB_VERSION_REMOTE) {
    opciones.webVersionCache = { type: 'remote', remotePath: process.env.WEB_VERSION_REMOTE };
  }

  const c = new Client(opciones);
  const vigente = () => gen === generacion && !apagando;

  c.on('qr', async (qr) => {
    if (!vigente()) return;
    let imagen = null;
    try {
      imagen = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
    } catch (_) {
      imagen = null;
    }
    if (!vigente() || estado === 'listo') return;
    qrDataUrl = imagen;
    qrEn = Date.now();
    plazoFallo = 0;
    sinEmparejarDesde = 0;
    fallosSeguidos = 0;
    fallosDeSesion = 0;
    if (estado !== 'qr') {
      cambiar('qr', 'codigo listo para escanear');
      qrcodeTerminal.generate(qr, { small: true });
    }
  });

  c.on('loading_screen', (porcentaje) => {
    if (!vigente() || estado === 'listo') return;
    carga = Number(porcentaje) || 0;
    if (estado === 'qr') {
      qrDataUrl = null;
      cambiar('vinculando', 'cargando chats');
    }
  });

  c.on('change_state', (nuevo) => {
    if (!vigente() || estado !== 'qr' || !EMPAREJANDO.has(nuevo)) return;
    qrDataUrl = null;
    cambiar('vinculando', `WhatsApp: ${nuevo}`);
  });

  c.on('authenticated', () => {
    if (!vigente() || estado === 'listo') return;
    qrDataUrl = null;
    cambiar('vinculando', 'sesion aceptada');
  });

  c.on('ready', () => {
    if (!vigente()) return;
    qrDataUrl = null;
    carga = null;
    plazoFallo = 0;
    fallosSeguidos = 0;
    fallosDeSesion = 0;
    fallosDeAuth = 0;
    sincronizadoDesde = 0;
    ultimoError = null;
    marcarVinculada();
    cambiar('listo');
    Promise.resolve()
      .then(() => conLimite(c.getWWebVersion(), SONDEO_MAX_MS))
      .then((v) => {
        versionWeb = v || null;
      })
      .catch(() => {});
  });

  c.on('auth_failure', (motivo) => {
    if (!vigente()) return;
    fallosDeAuth += 1;
    fallo(`WhatsApp rechazo la sesion guardada: ${texto(motivo)}`);
    // A la segunda vez seguida la sesion ya no sirve: se borra para pedir un QR nuevo.
    programarReinicio({ motivo: 'fallo de autenticacion', borrar: fallosDeAuth >= 2 });
  });

  c.on('disconnected', (motivo) => {
    if (!vigente()) return;
    anotar(`desconectado: ${texto(motivo)}`);
    if (motivo === 'LOGOUT' || motivo === 'UNPAIRED') fs.rmSync(MARCA_VINCULADA, { force: true });
    cambiar('desconectado', texto(motivo));
    programarReinicio({ motivo: 'se desconecto' });
  });

  return c;
}

// Si Chromium se muere (memoria, cierre inesperado) la libreria no siempre avisa.
function vigilarNavegador(c, gen) {
  const navegador = c && c.pupBrowser;
  if (!navegador || typeof navegador.once !== 'function' || navegadoresVigilados.has(navegador)) return;
  navegadoresVigilados.add(navegador);
  navegador.once('disconnected', () => {
    if (gen !== generacion || apagando || reinicio) return;
    fallosSeguidos += 1;
    fallo('Chromium se cerro solo');
    programarReinicio({ motivo: 'Chromium se cerro' });
  });
}

function arrancar() {
  generacion += 1;
  const gen = generacion;
  qrDataUrl = null;
  qrEn = 0;
  carga = null;
  sondeo = null;
  plazoFallo = 0;
  sincronizadoDesde = 0;
  sinEmparejarDesde = 0;
  completados = 0;
  completadoEn = 0;
  estado = 'iniciando';
  desde = Date.now();
  anotar(`estado: iniciando (cliente ${gen}${haySesion() ? ', con sesion guardada' : ', sin sesion'})`);
  limpiarBloqueos();

  try {
    client = crearCliente(gen);
  } catch (e) {
    client = null;
    fallosSeguidos += 1;
    fallo(`no se pudo crear el cliente: ${texto(e)}`);
    programarReinicio({ motivo: 'no se pudo crear el cliente' });
    return;
  }

  Promise.resolve()
    .then(() => client.initialize())
    .then(() => {
      if (gen === generacion) vigilarNavegador(client, gen);
    })
    .catch((e) => {
      if (gen !== generacion || apagando) return;
      fallo(`la libreria no termino de iniciar: ${texto(e)}`);
      // No se reinicia de inmediato: puede haber una vinculacion en curso. El
      // vigilante mira la pagina y decide (completar, esperar o reiniciar).
      if (!plazoFallo) plazoFallo = Date.now() + GRACIA_FALLO_MS;
    });
}

async function cerrarCliente(c) {
  if (!c) return;
  const navegador = c.pupBrowser;
  try {
    await conLimite(c.destroy(), CIERRE_MAX_MS);
  } catch (e) {
    anotar(`cierre forzado de Chromium (${texto(e)})`);
    try {
      const proceso = navegador && typeof navegador.process === 'function' ? navegador.process() : null;
      if (proceso && !proceso.killed) proceso.kill('SIGKILL');
    } catch (_) {
      // Ya no existia.
    }
  }
}

function esperaDeReinicio() {
  const indice = Math.min(fallosSeguidos, ESPERAS_REINICIO.length - 1);
  return ESPERAS_REINICIO[indice] * ESCALA;
}

function programarReinicio(opciones = {}) {
  if (opciones.borrar) borrarAlReiniciar = true;
  if (reinicio || apagando) return false;

  const ms = opciones.ms != null ? opciones.ms : esperaDeReinicio();
  qrDataUrl = null;
  cambiar('reiniciando', opciones.motivo);

  reinicio = setTimeout(async () => {
    const anterior = client;
    client = null;
    generacion += 1; // desde aqui los eventos del cliente anterior ya no cuentan
    await cerrarCliente(anterior);
    if (borrarAlReiniciar) {
      borrarAlReiniciar = false;
      fallosDeSesion = 0;
      fallosDeAuth = 0;
      borrarSesion();
    }
    reinicio = null;
    if (!apagando) arrancar();
  }, ms);
  return true;
}

/* ---------- Vigilante ---------- */

// Le pregunta a la pagina de WhatsApp Web como va, sin depender de los eventos de la libreria.
async function sondear() {
  const pagina = client && client.pupPage;
  if (!pagina || (typeof pagina.isClosed === 'function' && pagina.isClosed())) return null;
  try {
    return await conLimite(
      pagina.evaluate(() => {
        let socket = null;
        try {
          socket = window.require('WAWebSocketModel').Socket;
        } catch (_) {
          socket = null;
        }
        return {
          estado: socket && typeof socket.state === 'string' ? socket.state : null,
          sincronizado: !!socket && socket.hasSynced === true,
          utilidades: typeof window.WWebJS !== 'undefined',
          puente: typeof window.onAppStateHasSyncedEvent === 'function',
        };
      }),
      SONDEO_MAX_MS
    );
  } catch (_) {
    return null;
  }
}

// WhatsApp ya sincronizo pero la libreria se perdio el aviso (fallo conocido de
// whatsapp-web.js 1.34.x): se llama su propio paso final, el que da "ready".
async function completarVinculacion() {
  completados += 1;
  completadoEn = Date.now();
  anotar(`WhatsApp ya sincronizo y la libreria no aviso: se completa a mano (intento ${completados})`);
  try {
    const hecho = await conLimite(
      client.pupPage.evaluate(() => {
        let socket = null;
        try {
          socket = window.require('WAWebSocketModel').Socket;
        } catch (_) {
          socket = null;
        }
        const falta = typeof window.WWebJS === 'undefined';
        if (socket && socket.hasSynced === true && falta && typeof window.onAppStateHasSyncedEvent === 'function') {
          Promise.resolve(window.onAppStateHasSyncedEvent()).catch(() => {});
          return true;
        }
        return false;
      }),
      SONDEO_MAX_MS
    );
    if (!hecho) anotar('la pagina ya no lo necesitaba');
  } catch (e) {
    anotar(`no se pudo completar: ${texto(e)}`);
  }
}

function reintentar(motivo, deSesion) {
  fallosSeguidos += 1;
  if (deSesion) fallosDeSesion += 1;
  fallo(motivo);
  // Una vinculacion que nunca llego a funcionar y vuelve a fallar se borra para
  // empezar con un QR limpio. Una sesion que ya funciono no se borra sola: una
  // caida de internet no debe obligar a vincular otra vez.
  const borrar = deSesion && fallosDeSesion >= 2 && haySesion() && !sesionYaFunciono();
  programarReinicio({ motivo, borrar });
}

async function revisar() {
  if (revisando || apagando || reinicio || !client) return;
  revisando = true;
  const gen = generacion;
  try {
    vigilarNavegador(client, gen);
    if (estado === 'listo') return;

    const pagina = await sondear();
    if (gen !== generacion || reinicio || apagando || estado === 'listo') return;
    sondeo = pagina ? { ...pagina, at: new Date().toISOString() } : null;
    const ahora = Date.now();

    if (pagina) {
      if (pagina.sincronizado && !pagina.utilidades) {
        if (!sincronizadoDesde) sincronizadoDesde = ahora;
        if (estado !== 'vinculando') {
          qrDataUrl = null;
          cambiar('vinculando', 'WhatsApp ya sincronizo');
        }
        const maduro = ahora - sincronizadoDesde >= COMPLETAR_TRAS_MS;
        const libre = ahora - completadoEn >= COMPLETAR_CADA_MS;
        if (pagina.puente && maduro && libre && completados < 3) {
          await completarVinculacion();
          if (gen !== generacion || reinicio || apagando) return;
        }
      } else {
        sincronizadoDesde = 0;
      }

      if (estado === 'qr' && EMPAREJANDO.has(pagina.estado)) {
        qrDataUrl = null;
        cambiar('vinculando', 'codigo leido');
      }

      // Se creia vinculando pero la pagina volvio a pedir QR y la libreria no
      // mando uno nuevo: no vale la pena esperar todo el plazo.
      if (estado === 'vinculando' && SIN_EMPAREJAR.has(pagina.estado)) {
        if (!sinEmparejarDesde) sinEmparejarDesde = ahora;
        if (ahora - sinEmparejarDesde > REVISION_MS * 2) {
          return reintentar('el telefono no completo la vinculacion', false);
        }
      } else {
        sinEmparejarDesde = 0;
      }
    }

    const abrio = !!(pagina && pagina.estado);
    const enEstado = Date.now() - desde;
    if (estado === 'iniciando' && enEstado > INICIO_MAX_MS) {
      return reintentar('WhatsApp Web no termino de abrir', abrio);
    }
    if (estado === 'vinculando' && enEstado > VINCULO_MAX_MS) {
      return reintentar('la vinculacion no termino', true);
    }
    if (estado === 'desconectado' && enEstado > REVISION_MS * 3) {
      return reintentar('seguia desconectado', false);
    }
    // Tras un error interno, si sigue abriendo no se espera el plazo completo.
    if (plazoFallo && Date.now() > plazoFallo && estado === 'iniciando') {
      return reintentar('la libreria fallo y no se recupero sola', abrio);
    }
  } catch (e) {
    anotar(`el vigilante fallo: ${texto(e)}`);
  } finally {
    revisando = false;
  }
}

/* ---------- Utilidades ---------- */

function autorizado(req, res, next) {
  const recibido = Buffer.from(String(req.headers.authorization || ''));
  const esperado = Buffer.from(`Bearer ${API_KEY}`);
  const valido =
    API_KEY.length >= 32 &&
    recibido.length === esperado.length &&
    crypto.timingSafeEqual(recibido, esperado);

  if (!valido) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

// Un envio a la vez: WhatsApp Web no tolera bien envios en paralelo.
let cola = Promise.resolve();
function enSerie(tarea) {
  const resultado = cola.then(tarea, tarea);
  cola = resultado.catch(() => {});
  return resultado;
}

function ocultar(numero) {
  return numero.length > 4 ? `${'*'.repeat(numero.length - 4)}${numero.slice(-4)}` : '****';
}

function listarMedios() {
  let nombres = [];
  try {
    nombres = fs.readdirSync(MEDIA_DIR);
  } catch (_) {
    return [];
  }
  return nombres
    .filter((n) => EXTENSIONES.has(path.extname(n).toLowerCase()))
    .map((n) => {
      const info = fs.statSync(path.join(MEDIA_DIR, n));
      return info.isFile() ? { name: n, sizeMB: Number((info.size / 1048576).toFixed(2)) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function resolverMedio(nombre) {
  if (typeof nombre !== 'string' || nombre === '' || path.basename(nombre) !== nombre) {
    return { error: 'media debe ser solo el nombre de un archivo de la carpeta de medios.' };
  }
  if (!EXTENSIONES.has(path.extname(nombre).toLowerCase())) {
    return { error: 'Tipo de archivo no permitido.' };
  }
  const ruta = path.join(MEDIA_DIR, nombre);
  let info;
  try {
    info = fs.statSync(ruta);
  } catch (_) {
    return { error: `El archivo no existe en la carpeta de medios: ${nombre}` };
  }
  if (!info.isFile()) return { error: 'media no es un archivo.' };
  if (info.size > MAX_MEDIA_MB * 1048576) {
    return { error: `El archivo supera el limite de ${MAX_MEDIA_MB} MB.` };
  }
  return { ruta, firma: `${nombre}:${info.size}:${info.mtimeMs}` };
}

// Se guarda el ultimo archivo leido para no releerlo en cada destinatario.
let medioEnMemoria = { firma: null, media: null };
function cargarMedio(ruta, firma) {
  if (medioEnMemoria.firma !== firma) {
    medioEnMemoria = { firma, media: MessageMedia.fromFilePath(ruta) };
  }
  return medioEnMemoria.media;
}

function versionLibreria() {
  try {
    return require('whatsapp-web.js/package.json').version;
  } catch (_) {
    return null;
  }
}

/* ---------- Endpoints ---------- */

app.get('/status', (req, res) => {
  res.json({ ready: estado === 'listo', state: estado, seconds: Math.round((Date.now() - desde) / 1000) });
});

app.get('/qr', autorizado, async (req, res) => {
  // Un QR que lleva rato sin renovarse ya vencio. Si alguien lo esta pidiendo
  // (la ventana del panel esta abierta) se genera uno nuevo; sin nadie mirando
  // no se reinicia nada.
  if (estado === 'qr' && qrEn && Date.now() - qrEn > QR_VIEJO_MS && !reinicio) {
    const pagina = await sondear();
    if (estado === 'qr' && !reinicio) {
      if (pagina && EMPAREJANDO.has(pagina.estado)) {
        qrDataUrl = null;
        cambiar('vinculando', 'codigo leido');
      } else {
        programarReinicio({ motivo: 'el QR vencio; se genera uno nuevo', ms: 0 });
      }
    }
  }

  const respuesta = {
    connected: estado === 'listo',
    state: estado,
    seconds: Math.round((Date.now() - desde) / 1000),
    message: MENSAJES[estado] || '',
  };
  if (estado === 'qr' && qrDataUrl) respuesta.qr = qrDataUrl;
  if (estado === 'vinculando' && carga != null) respuesta.progress = carga;
  if (estado !== 'listo' && ultimoError) respuesta.error = ultimoError.message;
  res.json(respuesta);
});

// Para revisar que paso sin entrar a los logs del contenedor.
app.get('/diagnostico', autorizado, (req, res) => {
  res.json({
    state: estado,
    seconds: Math.round((Date.now() - desde) / 1000),
    session: { saved: haySesion(), everReady: sesionYaFunciono() },
    failures: { start: fallosSeguidos, session: fallosDeSesion, auth: fallosDeAuth },
    lastError: ultimoError,
    page: sondeo,
    versions: { service: '3.1.0', library: versionLibreria(), whatsappWeb: versionWeb, node: process.version },
    authTimeoutMs: AUTH_TIMEOUT_MS,
    log: bitacora,
  });
});

app.get('/media', autorizado, (req, res) => {
  res.json({ files: listarMedios() });
});

// Reinicia la conexion. Con { "wipe": true } ademas borra la vinculacion guardada.
app.post('/restart', autorizado, (req, res) => {
  const borrar = !!(req.body && req.body.wipe === true);
  anotar(`reinicio pedido desde el panel${borrar ? ' (borrando la sesion)' : ''}`);
  fallosSeguidos = 0;
  programarReinicio({ motivo: 'pedido desde el panel', borrar, ms: 300 * ESCALA });
  res.json({
    success: true,
    message: borrar ? 'Se borro la vinculacion. En un momento sale un codigo nuevo.' : 'Reiniciando la conexion.',
  });
});

app.post('/logout', autorizado, async (req, res) => {
  if (estado === 'listo' && client) {
    try {
      await conLimite(client.logout(), CIERRE_MAX_MS * 2);
    } catch (e) {
      console.error('Error cerrando sesion:', texto(e));
    }
  }
  anotar('sesion cerrada desde el panel');
  fallosSeguidos = 0;
  programarReinicio({ motivo: 'sesion cerrada', borrar: true, ms: 1500 * ESCALA });
  res.json({ success: true, message: 'Sesion cerrada.' });
});

app.post('/send', autorizado, async (req, res) => {
  const cuerpo = req.body || {};
  const numero = String(cuerpo.to || '').replace(/\D/g, '');
  const mensaje = typeof cuerpo.message === 'string' ? cuerpo.message : '';
  const modo = ['auto', 'document', 'video'].includes(cuerpo.mediaMode) ? cuerpo.mediaMode : 'auto';

  if (numero.length < 8 || numero.length > 15) {
    return res.status(400).json({ error: 'to debe ser un numero con indicativo de pais (solo digitos).' });
  }
  if (mensaje.length > 4096) return res.status(400).json({ error: 'message supera los 4096 caracteres.' });
  if (!mensaje && !cuerpo.media) return res.status(400).json({ error: 'message o media son obligatorios.' });

  let medio = null;
  if (cuerpo.media) {
    medio = resolverMedio(cuerpo.media);
    if (medio.error) return res.status(400).json({ error: medio.error });
  }

  if (estado !== 'listo' || !client) {
    return res.status(503).json({ error: 'WhatsApp no esta listo (escanea el QR).' });
  }

  const cliente = client;
  try {
    const tipo = await enSerie(async () => {
      const registrado = await cliente.getNumberId(numero);
      if (!registrado) {
        const sinCuenta = new Error('El numero no tiene WhatsApp.');
        sinCuenta.codigo = 422;
        throw sinCuenta;
      }
      const chat = registrado._serialized;

      if (!medio) {
        await cliente.sendMessage(chat, mensaje, { sendSeen: false });
        return 'text';
      }

      const archivo = cargarMedio(medio.ruta, medio.firma);
      const base = { caption: mensaje || undefined, sendSeen: false };

      if (modo !== 'document') {
        try {
          await cliente.sendMessage(chat, archivo, base);
          return 'media';
        } catch (e) {
          if (modo === 'video') throw e;
          console.warn('El envio como video fallo; se envia como documento:', e.message);
        }
      }

      await cliente.sendMessage(chat, archivo, { ...base, sendMediaAsDocument: true });
      return 'document';
    });

    console.log(`Enviado (${tipo}) a ${ocultar(numero)}`);
    res.json({ success: true, type: tipo });
  } catch (e) {
    console.error(`Error enviando a ${ocultar(numero)}:`, e.message);
    res.status(e.codigo || 500).json({ error: e.message });
  }
});

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// Errores de Express (por ejemplo, un JSON mal formado) tambien responden en JSON.
app.use((err, req, res, next) => {
  const codigo = err.status >= 400 && err.status < 600 ? err.status : 500;
  res.status(codigo).json({ error: codigo === 500 ? 'Error interno' : 'Peticion invalida' });
});

/* ---------- Arranque y cierre ---------- */

// whatsapp-web.js deja promesas sin atender cuando WhatsApp Web tarda mas de la
// cuenta. Antes eso tumbaba el proceso en plena vinculacion; ahora se anota y el
// vigilante decide si hay que reiniciar el navegador.
process.on('unhandledRejection', (razon) => {
  fallo(`error interno de la libreria: ${texto(razon)}`);
  if (estado !== 'listo' && !plazoFallo) plazoFallo = Date.now() + GRACIA_FALLO_MS;
});

app.listen(PORT, '0.0.0.0', () => console.log(`WhatsApp service en puerto ${PORT}`));
arrancar();
const vigilante = setInterval(revisar, REVISION_MS);

// Cierre ordenado: asi Chromium guarda la sesion y no deja el perfil bloqueado.
async function apagar(codigo) {
  if (apagando) return;
  apagando = true;
  clearInterval(vigilante);
  clearTimeout(reinicio);
  await cerrarCliente(client);
  process.exit(codigo);
}
process.on('SIGTERM', () => apagar(0));
process.on('SIGINT', () => apagar(0));
process.on('uncaughtException', (e) => {
  console.error('Error no controlado:', e);
  apagar(1);
});
