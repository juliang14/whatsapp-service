/**
 * API de WhatsApp para el servidor casero (version 4).
 *
 * - Solo red interna de Docker: no publica puertos.
 * - Todo pide "Authorization: Bearer <NODE_API_KEY>" (32+ caracteres), menos /status.
 * - /send acepta { to, message } y, opcionalmente, "media": el NOMBRE de un
 *   archivo de la carpeta de medios. No recibe rutas ni URLs.
 *
 * Version 4: varios numeros a la vez.
 * - Cada numero vinculado es una "sesion" con su propio navegador. eventos-app
 *   usa una por anfitrion (/sessions/<id>/...), para que cada invitacion salga
 *   del telefono de quien invita.
 * - La sesion general ("whatsapp-service") sigue atendiendo las rutas de
 *   siempre (/qr, /send, /logout...), que son las que usa n8n.
 * - MAX_SESSIONS limita cuantos navegadores hay abiertos (cada uno pide memoria).
 *
 * Desde la 3.1: la vinculacion no se queda pegada (la libreria espera mas a
 * WhatsApp Web, un vigilante revisa la pagina y reinicia lo que no avanza, y un
 * error interno de la libreria ya no tumba el proceso).
 */
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const express = require('express');
const QRCode = require('qrcode');
const qrcodeTerminal = require('qrcode-terminal');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');

const VERSION = '4.1.0';
const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.NODE_API_KEY || '';
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || '.wwebjs_auth');
const CACHE_DIR = path.resolve(process.env.CACHE_DIR || '.wwebjs_cache');
const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || 'media');
const MAX_MEDIA_MB = Number(process.env.MAX_MEDIA_MB || 64);
const EXTENSIONES = new Set(['.mp4', '.jpg', '.jpeg', '.png', '.pdf']);

// Adjuntos que sube la aplicacion (el video o la imagen de cada evento). Van en una
// carpeta aparte de MEDIA_DIR, que es la de los archivos copiados a mano y es de solo lectura.
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || 'media-subidos');
const EXT_SUBIDA = new Set(['.mp4', '.mov', '.m4v', '.jpg', '.jpeg', '.png', '.pdf']);
const EXT_VIDEO = new Set(['.mp4', '.mov', '.m4v']);
const NOMBRE_SUBIDA = /^[a-z0-9][a-z0-9_-]{0,60}\.[a-z0-9]{2,4}$/;
// Un video se deja como lo reproduce WhatsApp dentro del chat: MP4 con H.264 y AAC,
// de 1280 px por el lado largo como mucho y sin pasar de este peso.
const VIDEO_MAX_MB = Number(process.env.VIDEO_MAX_MB || 16);
const VIDEO_LADO = 1280;

// La sesion de siempre: conserva su carpeta y su nombre para no perder lo vinculado.
const GENERAL = 'whatsapp-service';
// auto: la general solo se abre si ya estaba vinculada o cuando alguien pide su QR.
// on: se abre siempre al arrancar (como en la version 3). off: nunca.
const MODO_GENERAL = ['auto', 'on', 'off'].includes(process.env.GENERAL_SESSION) ? process.env.GENERAL_SESSION : 'auto';
const ID_VALIDO = /^[a-z0-9][a-z0-9-]{0,39}$/;

// La libreria espera a WhatsApp Web con waitForFunction de Puppeteer, que por defecto
// revisa en cada cuadro de animacion. Si la pagina no esta dibujando, esa espera no
// termina aunque la pagina ya haya arrancado. Con un intervalo fijo no depende de eso.
function esperasPorIntervalo() {
  for (const ruta of ['puppeteer-core/internal/api/Realm.js', 'puppeteer-core/lib/cjs/puppeteer/api/Realm.js']) {
    try {
      const { Realm } = require(ruta);
      if (!Realm || typeof Realm.prototype.waitForFunction !== 'function') continue;
      const original = Realm.prototype.waitForFunction;
      if (original.porIntervalo) return true;
      const nueva = function waitForFunction(funcion, opciones = {}, ...resto) {
        return original.call(this, funcion, { polling: 250, ...opciones }, ...resto);
      };
      nueva.porIntervalo = true;
      Realm.prototype.waitForFunction = nueva;
      return true;
    } catch (_) {
      // Se prueba la siguiente ruta.
    }
  }
  return false;
}
const ESPERAS_POR_INTERVALO = esperasPorIntervalo();

function entre(valor, minimo, maximo, porDefecto) {
  const n = Number(valor);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.max(n, minimo), maximo) : porDefecto;
}

// Cuantos numeros pueden estar abiertos a la vez (cada uno es un Chromium).
const MAX_SESIONES = Math.round(entre(process.env.MAX_SESSIONS, 1, 12, 4));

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
// Lo que suele durar en pantalla el primer codigo y los siguientes (WhatsApp los va cambiando).
const QR_PRIMERO_MS = 60000;
const QR_SIGUIENTES_MS = 20000;
const QR_VIEJO_MS = 75000 * ESCALA; // un QR sin renovar en este tiempo ya vencio
const GRACIA_FALLO_MS = 90000 * ESCALA; // tras un error interno, plazo para recuperarse solo
const COMPLETAR_TRAS_MS = 20000 * ESCALA; // sincronizado sin "listo" durante este tiempo
const COMPLETAR_CADA_MS = 45000 * ESCALA; // separacion entre intentos de completar
const INACTIVA_MS = 600000 * ESCALA; // un numero sin vincular que nadie mira se cierra
const ESCALONADO_MS = 15000 * ESCALA; // separacion entre navegadores al arrancar
const ESPERAS_REINICIO = [3000, 3000, 10000, 30000, 60000, 300000];

if (API_KEY.length < 32) {
  console.error('NODE_API_KEY debe tener al menos 32 caracteres. Todas las peticiones seran rechazadas.');
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

const MENSAJES = {
  apagado: 'Este numero no esta conectado.',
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

const sesiones = new Map();
let apagando = false;

function texto(e) {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e);
  } catch (_) {
    return String(e);
  }
}

function conLimite(promesa, ms) {
  let reloj;
  const limite = new Promise((_, rechazar) => {
    reloj = setTimeout(() => rechazar(new Error(`sin respuesta en ${Math.round(ms)} ms`)), ms);
  });
  return Promise.race([Promise.resolve(promesa), limite]).finally(() => clearTimeout(reloj));
}

function ocultar(numero) {
  return numero.length > 4 ? `${'*'.repeat(numero.length - 4)}${numero.slice(-4)}` : '****';
}

const carpetaDe = (id) => path.join(AUTH_DIR, `session-${id}`);
// Se escribe la primera vez que la sesion queda lista: distingue un numero que
// ya funciono de una vinculacion que se quedo a medias.
const marcaDe = (id) => path.join(AUTH_DIR, id === GENERAL ? 'vinculada.json' : `vinculada-${id}.json`);

/* ---------- Una sesion = un numero de WhatsApp ---------- */

class Sesion {
  constructor(id) {
    this.id = id;
    this.carpeta = carpetaDe(id);
    this.marca = marcaDe(id);

    // iniciando | qr | vinculando | listo | reiniciando | desconectado
    this.estado = 'iniciando';
    this.desde = Date.now();
    this.qrDataUrl = null;
    this.qrEn = 0;
    this.client = null;
    this.generacion = 0; // cambia con cada cliente: los eventos de uno viejo se ignoran
    this.reinicio = null;
    this.borrarAlReiniciar = false;
    this.detenida = false;
    this.revisando = false;
    this.vistaEn = Date.now(); // ultima vez que alguien pidio su QR

    this.fallosSeguidos = 0; // arranques que no llegaron a nada (marca la espera entre reintentos)
    this.fallosDeSesion = 0; // la pagina abrio pero la sesion no llego a "listo"
    this.fallosDeAuth = 0; // WhatsApp rechazo la sesion guardada
    this.ultimoError = null;
    this.plazoFallo = 0;
    // Hay una vinculacion a medio hacer (codigo leido): su perfil se conserva al reiniciar.
    this.vinculoEnCurso = false;
    // Solo para el diagnostico: el proximo arranque conserva el perfil aunque no este vinculado.
    this.conservarUnaVez = false;
    this.carga = null;
    this.sondeo = null;
    this.sincronizadoDesde = 0;
    this.sinEmparejarDesde = 0;
    this.completados = 0;
    this.completadoEn = 0;
    this.versionWeb = null;
    this.numero = null; // el numero vinculado (para comprobar que es el del anfitrion)
    this.nombre = null;

    this.bitacora = [];
    this.navegadoresVigilados = new WeakSet();
    this.paginasVigiladas = new WeakSet();
    // Un envio a la vez por numero: WhatsApp Web no tolera bien envios en paralelo.
    this.cola = Promise.resolve();
    this.vigilante = setInterval(() => this.revisar(), REVISION_MS);
  }

  get inactiva() {
    return this.detenida || apagando;
  }

  // Lo que pasa queda en los logs del contenedor y en el diagnostico (sin numeros de telefono).
  anotar(evento) {
    const linea = { t: new Date().toISOString(), e: String(evento).slice(0, 300) };
    this.bitacora.push(linea);
    if (this.bitacora.length > 60) this.bitacora.shift();
    console.log(`[${linea.t}] [${this.id}] ${linea.e}`);
  }

  cambiar(nuevo, motivo) {
    if (this.estado === nuevo) return;
    this.estado = nuevo;
    this.desde = Date.now();
    if (nuevo === 'vinculando') this.vinculoEnCurso = true;
    if (nuevo === 'qr') this.vinculoEnCurso = false;
    this.anotar(`estado: ${nuevo}${motivo ? ` (${motivo})` : ''}`);
  }

  fallo(mensaje) {
    this.ultimoError = { at: new Date().toISOString(), message: String(mensaje).slice(0, 300) };
    this.anotar(`error: ${this.ultimoError.message}`);
  }

  /* ----- Sesion en disco ----- */

  haySesion() {
    return fs.existsSync(this.carpeta);
  }

  sesionYaFunciono() {
    return fs.existsSync(this.marca);
  }

  marcarVinculada() {
    try {
      if (!this.sesionYaFunciono()) fs.writeFileSync(this.marca, JSON.stringify({ desde: new Date().toISOString() }));
    } catch (_) {
      // Solo es una ayuda para decidir; si no se puede escribir, no pasa nada.
    }
  }

  limpiarBloqueos() {
    // Si Chromium se cerro mal, deja archivos Singleton* que impiden volver a abrir el perfil.
    try {
      for (const nombre of fs.readdirSync(this.carpeta)) {
        if (nombre.startsWith('Singleton')) fs.rmSync(path.join(this.carpeta, nombre), { force: true });
      }
    } catch (_) {
      // El perfil todavia no existe: no hay nada que limpiar.
    }
  }

  // Cierra cualquier Chromium que siga usando el perfil de este numero (no deberia quedar ninguno).
  cerrarNavegadoresSueltos() {
    let cerrados = 0;
    try {
      for (const pid of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
        let orden = '';
        try {
          orden = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        } catch (_) {
          continue;
        }
        if (orden.split('\0').includes(`--user-data-dir=${this.carpeta}`)) {
          try {
            process.kill(Number(pid), 'SIGKILL');
            cerrados += 1;
          } catch (_) {
            // Ya habia terminado.
          }
        }
      }
    } catch (_) {
      // Sin /proc (fuera de Linux) no hay nada que revisar.
    }
    if (cerrados) this.anotar(`quedaban ${cerrados} procesos de Chromium con el perfil de este numero: cerrados`);
    return cerrados;
  }

  // Quita la carpeta del perfil. Si no se deja borrar, se aparta con otro nombre para
  // que el siguiente arranque empiece limpio de todos modos.
  quitarPerfil() {
    if (!this.haySesion()) return true;
    try {
      fs.rmSync(this.carpeta, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (_) {
      // Se intenta apartarla.
    }
    if (!this.haySesion()) return true;
    try {
      fs.renameSync(this.carpeta, path.join(AUTH_DIR, `descartada-${this.id}-${Date.now()}`));
      this.anotar('el perfil no se dejo borrar: se aparto para empezar con uno limpio');
      return true;
    } catch (e) {
      this.fallo(`no se pudo quitar el perfil: ${texto(e)}`);
      return false;
    }
  }

  // Borra la vinculacion guardada. Solo con su Chromium cerrado.
  borrarSesion() {
    try {
      this.cerrarNavegadoresSueltos();
      this.quitarPerfil();
      this.vinculoEnCurso = false;
      fs.rmSync(this.marca, { force: true });
      // La copia local de WhatsApp Web se comparte: solo se limpia si nadie mas la esta usando.
      const otras = [...sesiones.values()].some((s) => s !== this && !s.detenida);
      if (!otras) {
        for (const nombre of fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR) : []) {
          fs.rmSync(path.join(CACHE_DIR, nombre), { recursive: true, force: true });
        }
      }
      this.anotar('sesion borrada: se pedira un QR nuevo');
    } catch (e) {
      this.fallo(`no se pudo borrar la sesion: ${texto(e)}`);
    }
  }

  /* ----- Cliente de WhatsApp ----- */

  crearCliente(gen) {
    const opciones = {
      authStrategy: new LocalAuth({ clientId: this.id, dataPath: AUTH_DIR }),
      authTimeoutMs: AUTH_TIMEOUT_MS,
      puppeteer: {
        headless: true,
        executablePath: process.env.CHROME_PATH || undefined,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          // Ventana siempre igual, sin depender de como quedo guardada en el perfil.
          '--window-size=1280,900',
          '--window-position=0,0',
        ],
      },
    };

    // Opcional: fijar la version de WhatsApp Web si una actualizacion rompe la libreria.
    if (process.env.WEB_VERSION_REMOTE) {
      opciones.webVersionCache = { type: 'remote', remotePath: process.env.WEB_VERSION_REMOTE };
    }

    const c = new Client(opciones);
    const vigente = () => gen === this.generacion && !this.inactiva;

    c.on('qr', async (qr) => {
      if (!vigente()) return;
      let imagen = null;
      try {
        imagen = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
      } catch (_) {
        imagen = null;
      }
      if (!vigente() || this.estado === 'listo') return;
      // Cuanto dura cada codigo: WhatsApp deja el primero mas tiempo y los siguientes
      // menos. Con el primer cambio ya se sabe cuanto duran los de esta tanda.
      const ahora = Date.now();
      this.qrNumero += 1;
      if (this.qrNumero > 1 && this.qrEn) this.qrIntervalo = Math.min(Math.max(ahora - this.qrEn, 5000), 120000);
      this.qrDataUrl = imagen;
      this.qrEn = ahora;
      this.plazoFallo = 0;
      this.sinEmparejarDesde = 0;
      this.fallosSeguidos = 0;
      this.fallosDeSesion = 0;
      if (this.estado !== 'qr') {
        this.cambiar('qr', 'codigo listo para escanear');
        // En los logs solo se dibuja el de la sesion general (el resto se ve en el panel).
        if (this.id === GENERAL) qrcodeTerminal.generate(qr, { small: true });
      }
    });

    c.on('loading_screen', (porcentaje) => {
      if (!vigente() || this.estado === 'listo') return;
      this.carga = Number(porcentaje) || 0;
      if (this.estado === 'qr') {
        this.qrDataUrl = null;
        this.cambiar('vinculando', 'cargando chats');
      }
    });

    c.on('change_state', (nuevo) => {
      if (!vigente() || this.estado !== 'qr' || !EMPAREJANDO.has(nuevo)) return;
      this.qrDataUrl = null;
      this.cambiar('vinculando', `WhatsApp: ${nuevo}`);
    });

    c.on('authenticated', () => {
      if (!vigente() || this.estado === 'listo') return;
      this.qrDataUrl = null;
      this.cambiar('vinculando', 'sesion aceptada');
    });

    c.on('ready', () => {
      if (!vigente()) return;
      this.qrDataUrl = null;
      this.carga = null;
      this.plazoFallo = 0;
      this.fallosSeguidos = 0;
      this.fallosDeSesion = 0;
      this.fallosDeAuth = 0;
      this.sincronizadoDesde = 0;
      this.ultimoError = null;
      try {
        this.numero = (c.info && c.info.wid && c.info.wid.user) || null;
        this.nombre = (c.info && c.info.pushname) || null;
      } catch (_) {
        this.numero = null;
      }
      this.marcarVinculada();
      this.cambiar('listo');
      Promise.resolve()
        .then(() => conLimite(c.getWWebVersion(), SONDEO_MAX_MS))
        .then((v) => {
          this.versionWeb = v || null;
        })
        .catch(() => {});
    });

    c.on('auth_failure', (motivo) => {
      if (!vigente()) return;
      this.fallosDeAuth += 1;
      this.fallo(`WhatsApp rechazo la sesion guardada: ${texto(motivo)}`);
      // A la segunda vez seguida la sesion ya no sirve: se borra para pedir un QR nuevo.
      this.programarReinicio({ motivo: 'fallo de autenticacion', borrar: this.fallosDeAuth >= 2 });
    });

    c.on('disconnected', (motivo) => {
      if (!vigente()) return;
      this.anotar(`desconectado: ${texto(motivo)}`);
      if (motivo === 'LOGOUT' || motivo === 'UNPAIRED') fs.rmSync(this.marca, { force: true });
      this.numero = null;
      this.cambiar('desconectado', texto(motivo));
      this.programarReinicio({ motivo: 'se desconecto' });
    });

    return c;
  }

  // Si Chromium se muere (memoria, cierre inesperado) la libreria no siempre avisa.
  vigilarNavegador(c, gen) {
    const navegador = c && c.pupBrowser;
    if (!navegador || typeof navegador.once !== 'function' || this.navegadoresVigilados.has(navegador)) return;
    this.navegadoresVigilados.add(navegador);
    navegador.once('disconnected', () => {
      if (gen !== this.generacion || this.inactiva || this.reinicio) return;
      this.fallosSeguidos += 1;
      this.fallo('Chromium se cerro solo');
      this.programarReinicio({ motivo: 'Chromium se cerro' });
    });
  }

  // Los errores de la propia pagina de WhatsApp Web quedan en la bitacora: si no
  // llega al QR, ahi se ve por que (pocos por cliente, para no llenar los logs).
  vigilarPagina(c, gen) {
    const pagina = c && c.pupPage;
    if (!pagina || typeof pagina.on !== 'function' || this.paginasVigiladas.has(pagina)) return;
    this.paginasVigiladas.add(pagina);
    let avisos = 0;
    pagina.on('pageerror', (e) => {
      if (gen !== this.generacion || avisos >= 5) return;
      avisos += 1;
      this.anotar(`error en la pagina de WhatsApp Web: ${texto(e)}`);
    });
  }

  arrancar() {
    if (this.inactiva) return;
    this.generacion += 1;
    const gen = this.generacion;
    this.qrDataUrl = null;
    this.qrEn = 0;
    this.qrNumero = 0;
    this.qrIntervalo = 0;
    this.carga = null;
    this.sondeo = null;
    this.plazoFallo = 0;
    this.sincronizadoDesde = 0;
    this.sinEmparejarDesde = 0;
    this.completados = 0;
    this.completadoEn = 0;
    this.numero = null;
    this.estado = 'iniciando';
    this.desde = Date.now();
    this.cerrarNavegadoresSueltos();
    // Un numero que nunca se ha vinculado no tiene nada que conservar, y en la practica
    // WhatsApp Web no vuelve a mostrar el QR sobre un perfil ya usado: cada intento
    // empieza con el perfil limpio. Con una vinculacion a medio hacer si se conserva.
    const conservar = this.sesionYaFunciono() || this.vinculoEnCurso || this.conservarUnaVez;
    this.conservarUnaVez = false;
    if (!conservar && this.haySesion()) this.quitarPerfil();
    this.anotar(`estado: iniciando (cliente ${gen}${this.haySesion() ? ', con sesion guardada' : ', sin sesion'})`);
    this.limpiarBloqueos();

    try {
      this.client = this.crearCliente(gen);
    } catch (e) {
      this.client = null;
      this.fallosSeguidos += 1;
      this.fallo(`no se pudo crear el cliente: ${texto(e)}`);
      this.programarReinicio({ motivo: 'no se pudo crear el cliente' });
      return;
    }

    const cliente = this.client;
    Promise.resolve()
      .then(() => cliente.initialize())
      .then(() => {
        if (gen === this.generacion) this.vigilarNavegador(cliente, gen);
      })
      .catch((e) => {
        if (gen !== this.generacion || this.inactiva) return;
        this.fallo(`la libreria no termino de iniciar: ${texto(e)}`);
        // No se reinicia de inmediato: puede haber una vinculacion en curso. El
        // vigilante mira la pagina y decide (completar, esperar o reiniciar).
        if (!this.plazoFallo) this.plazoFallo = Date.now() + GRACIA_FALLO_MS;
      });
  }

  async cerrarCliente(c) {
    if (!c) return;
    const navegador = c.pupBrowser;
    try {
      await conLimite(c.destroy(), CIERRE_MAX_MS);
    } catch (e) {
      this.anotar(`cierre forzado de Chromium (${texto(e)})`);
      try {
        const proceso = navegador && typeof navegador.process === 'function' ? navegador.process() : null;
        if (proceso && !proceso.killed) proceso.kill('SIGKILL');
      } catch (_) {
        // Ya no existia.
      }
    }
  }

  esperaDeReinicio() {
    const indice = Math.min(this.fallosSeguidos, ESPERAS_REINICIO.length - 1);
    return ESPERAS_REINICIO[indice] * ESCALA;
  }

  programarReinicio(opciones = {}) {
    if (opciones.borrar) this.borrarAlReiniciar = true;
    if (this.reinicio || this.inactiva) return false;

    const ms = opciones.ms != null ? opciones.ms : this.esperaDeReinicio();
    this.qrDataUrl = null;
    this.cambiar('reiniciando', opciones.motivo);

    this.reinicio = setTimeout(async () => {
      const anterior = this.client;
      this.client = null;
      this.generacion += 1; // desde aqui los eventos del cliente anterior ya no cuentan
      await this.cerrarCliente(anterior);
      if (this.borrarAlReiniciar) {
        this.borrarAlReiniciar = false;
        this.fallosDeSesion = 0;
        this.fallosDeAuth = 0;
        this.borrarSesion();
      }
      this.reinicio = null;
      this.arrancar();
    }, ms);
    return true;
  }

  // Cierra el navegador y saca la sesion de la lista. Con "borrar" olvida la vinculacion.
  async detener(borrar) {
    if (this.detenida) return;
    this.detenida = true;
    clearInterval(this.vigilante);
    clearTimeout(this.reinicio);
    this.reinicio = null;
    const anterior = this.client;
    this.client = null;
    this.generacion += 1;
    this.estado = 'apagado';
    this.qrDataUrl = null;
    await this.cerrarCliente(anterior);
    if (borrar) this.borrarSesion();
    if (sesiones.get(this.id) === this) sesiones.delete(this.id);
    console.log(`[${new Date().toISOString()}] [${this.id}] sesion cerrada${borrar ? ' y borrada' : ''}`);
  }

  /* ----- Vigilante ----- */

  // Le pregunta a la pagina de WhatsApp Web como va, sin depender de los eventos de la libreria.
  async sondear() {
    const pagina = this.client && this.client.pupPage;
    if (!pagina || (typeof pagina.isClosed === 'function' && pagina.isClosed())) return null;
    try {
      return await conLimite(
        pagina.evaluate(() => {
          // Mientras WhatsApp Web arranca no se le pide ningun modulo: pedirlo antes
          // de tiempo puede dejarlo danado y la pagina nunca llega a mostrar el QR.
          // Se usa lo que la libreria ya dejo a la vista (AuthStore) y, solo con la
          // pagina arrancada (la misma senal que espera la libreria), el modulo.
          const arranco = !!(window.Debug && typeof window.Debug.VERSION !== 'undefined');
          let socket = (window.AuthStore && window.AuthStore.AppState) || null;
          if (!socket && arranco) {
            try {
              socket = window.require('WAWebSocketModel').Socket;
            } catch (_) {
              socket = null;
            }
          }
          return {
            carga: typeof document !== 'undefined' ? document.readyState : null,
            arranco,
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
  async completarVinculacion() {
    this.completados += 1;
    this.completadoEn = Date.now();
    this.anotar(`WhatsApp ya sincronizo y la libreria no aviso: se completa a mano (intento ${this.completados})`);
    try {
      const hecho = await conLimite(
        this.client.pupPage.evaluate(() => {
          const arranco = !!(window.Debug && typeof window.Debug.VERSION !== 'undefined');
          let socket = (window.AuthStore && window.AuthStore.AppState) || null;
          if (!socket && arranco) {
            try {
              socket = window.require('WAWebSocketModel').Socket;
            } catch (_) {
              socket = null;
            }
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
      if (!hecho) this.anotar('la pagina ya no lo necesitaba');
    } catch (e) {
      this.anotar(`no se pudo completar: ${texto(e)}`);
    }
  }

  reintentar(motivo, deSesion) {
    this.fallosSeguidos += 1;
    if (deSesion) this.fallosDeSesion += 1;
    this.fallo(motivo);
    // Una vinculacion que nunca llego a funcionar y vuelve a fallar se borra para
    // empezar con un QR limpio. Una sesion que ya funciono no se borra sola: una
    // caida de internet no debe obligar a vincular otra vez.
    const borrar = deSesion && this.fallosDeSesion >= 2 && this.haySesion() && !this.sesionYaFunciono();
    this.programarReinicio({ motivo, borrar });
  }

  async revisar() {
    if (this.revisando || this.inactiva || this.reinicio || !this.client) return;
    this.revisando = true;
    const gen = this.generacion;
    const cambio = () => gen !== this.generacion || this.reinicio || this.inactiva;
    try {
      this.vigilarNavegador(this.client, gen);
      this.vigilarPagina(this.client, gen);
      if (this.estado === 'listo') return;

      const pagina = await this.sondear();
      if (cambio() || this.estado === 'listo') return;
      this.sondeo = pagina ? { ...pagina, at: new Date().toISOString() } : null;
      const ahora = Date.now();

      if (pagina) {
        if (pagina.sincronizado && !pagina.utilidades) {
          if (!this.sincronizadoDesde) this.sincronizadoDesde = ahora;
          if (this.estado !== 'vinculando') {
            this.qrDataUrl = null;
            this.cambiar('vinculando', 'WhatsApp ya sincronizo');
          }
          const maduro = ahora - this.sincronizadoDesde >= COMPLETAR_TRAS_MS;
          const libre = ahora - this.completadoEn >= COMPLETAR_CADA_MS;
          if (pagina.puente && maduro && libre && this.completados < 3) {
            await this.completarVinculacion();
            if (cambio()) return;
          }
        } else {
          this.sincronizadoDesde = 0;
        }

        if (this.estado === 'qr' && EMPAREJANDO.has(pagina.estado)) {
          this.qrDataUrl = null;
          this.cambiar('vinculando', 'codigo leido');
        }

        // Se creia vinculando pero la pagina volvio a pedir QR y la libreria no
        // mando uno nuevo: no vale la pena esperar todo el plazo.
        if (this.estado === 'vinculando' && SIN_EMPAREJAR.has(pagina.estado)) {
          if (!this.sinEmparejarDesde) this.sinEmparejarDesde = ahora;
          if (ahora - this.sinEmparejarDesde > REVISION_MS * 2) {
            return this.reintentar('el telefono no completo la vinculacion', false);
          }
        } else {
          this.sinEmparejarDesde = 0;
        }
      }

      const abrio = !!(pagina && pagina.estado);
      const enEstado = Date.now() - this.desde;
      if (this.estado === 'iniciando' && enEstado > INICIO_MAX_MS) {
        return this.reintentar('WhatsApp Web no termino de abrir', abrio);
      }
      if (this.estado === 'vinculando' && enEstado > VINCULO_MAX_MS) {
        return this.reintentar('la vinculacion no termino', true);
      }
      if (this.estado === 'desconectado' && enEstado > REVISION_MS * 3) {
        return this.reintentar('seguia desconectado', false);
      }
      // Tras un error interno, si sigue abriendo no se espera el plazo completo.
      if (this.plazoFallo && Date.now() > this.plazoFallo && this.estado === 'iniciando') {
        return this.reintentar('la libreria fallo y no se recupero sola', abrio);
      }
    } catch (e) {
      this.anotar(`el vigilante fallo: ${texto(e)}`);
    } finally {
      this.revisando = false;
    }
  }

  /* ----- Lo que responde el API ----- */

  resumen() {
    const r = {
      id: this.id,
      connected: this.estado === 'listo',
      state: this.estado,
      seconds: Math.round((Date.now() - this.desde) / 1000),
      message: MENSAJES[this.estado] || '',
    };
    if (this.estado === 'listo' && this.numero) r.number = this.numero;
    if (this.estado === 'vinculando' && this.carga != null) r.progress = this.carga;
    if (this.estado !== 'listo' && this.ultimoError) r.error = this.ultimoError.message;
    return r;
  }

  async qr() {
    this.vistaEn = Date.now();
    // Un QR que lleva rato sin renovarse ya vencio. Si alguien lo esta pidiendo
    // (la ventana del panel esta abierta) se genera uno nuevo; sin nadie mirando
    // no se reinicia nada.
    if (this.estado === 'qr' && this.qrEn && Date.now() - this.qrEn > QR_VIEJO_MS && !this.reinicio) {
      const pagina = await this.sondear();
      if (this.estado === 'qr' && !this.reinicio) {
        if (pagina && EMPAREJANDO.has(pagina.estado)) {
          this.qrDataUrl = null;
          this.cambiar('vinculando', 'codigo leido');
        } else {
          this.programarReinicio({ motivo: 'el QR vencio; se genera uno nuevo', ms: 0 });
        }
      }
    }

    const r = this.resumen();
    if (this.estado === 'qr' && this.qrDataUrl) {
      r.qr = this.qrDataUrl;
      // Para que el panel avise cuando el codigo esta por cambiar (segundos, aproximado).
      r.qrAge = Math.max(0, Math.round((Date.now() - this.qrEn) / 1000));
      r.qrLifetime = Math.round((this.qrNumero === 1 ? QR_PRIMERO_MS : this.qrIntervalo || QR_SIGUIENTES_MS) / 1000);
    }
    return r;
  }

  diagnostico() {
    return {
      id: this.id,
      state: this.estado,
      seconds: Math.round((Date.now() - this.desde) / 1000),
      session: { saved: this.haySesion(), everReady: this.sesionYaFunciono() },
      failures: { start: this.fallosSeguidos, session: this.fallosDeSesion, auth: this.fallosDeAuth },
      lastError: this.ultimoError,
      page: this.sondeo,
      versions: { service: VERSION, library: versionLibreria(), whatsappWeb: this.versionWeb, node: process.version },
      authTimeoutMs: AUTH_TIMEOUT_MS,
      intervalWaits: ESPERAS_POR_INTERVALO,
      sessions: { open: sesiones.size, max: MAX_SESIONES },
      log: this.bitacora,
    };
  }

  reiniciar(borrar, conservar) {
    this.vistaEn = Date.now();
    this.anotar(`reinicio pedido desde el panel${borrar ? ' (borrando la sesion)' : ''}`);
    this.fallosSeguidos = 0;
    if (conservar && !borrar) this.conservarUnaVez = true;
    // Si habia un reinicio en espera (tras varios fallos puede tardar minutos), no se
    // espera: el pedido a mano actua de inmediato.
    if (this.reinicio) {
      clearTimeout(this.reinicio);
      this.reinicio = null;
    }
    this.programarReinicio({ motivo: 'pedido desde el panel', borrar, ms: 300 * ESCALA });
  }

  // Cierra la sesion en WhatsApp (el telefono deja de mostrar el dispositivo).
  async cerrarEnWhatsApp() {
    if (this.estado !== 'listo' || !this.client) return;
    try {
      await conLimite(this.client.logout(), CIERRE_MAX_MS * 2);
    } catch (e) {
      console.error(`[${this.id}] Error cerrando sesion:`, texto(e));
    }
  }

  enSerie(tarea) {
    const resultado = this.cola.then(tarea, tarea);
    this.cola = resultado.catch(() => {});
    return resultado;
  }

  async enviar(numero, mensaje, medio, modo) {
    const cliente = this.client;
    return this.enSerie(async () => {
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
  }
}

/* ---------- Administracion de sesiones ---------- */

// Devuelve la sesion; si no existe y se pide crear, la abre (si queda cupo).
function sesion(id, crear, conservarPerfil = false) {
  const existente = sesiones.get(id);
  if (existente || !crear) return existente || null;
  if (apagando) return null;

  if (sesiones.size >= MAX_SESIONES) {
    const lleno = new Error(
      `Ya hay ${sesiones.size} numeros de WhatsApp abiertos, que es el limite de este servidor. Desconecta uno o sube MAX_SESSIONS.`
    );
    lleno.codigo = 409;
    throw lleno;
  }

  const nueva = new Sesion(id);
  nueva.conservarUnaVez = conservarPerfil;
  sesiones.set(id, nueva);
  nueva.arrancar();
  return nueva;
}

// Estado de un numero que no tiene navegador abierto.
function apagada(id) {
  return { id, connected: false, state: 'apagado', seconds: 0, message: MENSAJES.apagado };
}

// Un numero sin vincular que ya nadie esta mirando no debe dejar un Chromium abierto.
function cerrarInactivas() {
  const ahora = Date.now();
  for (const s of sesiones.values()) {
    const ocupada = s.estado === 'listo' || s.estado === 'vinculando' || s.sesionYaFunciono();
    const fija = s.id === GENERAL && MODO_GENERAL === 'on';
    if (!ocupada && !fija && ahora - s.vistaEn > INACTIVA_MS) {
      s.anotar('nadie termino de vincular este numero: se cierra para liberar memoria');
      s.detener(true).catch(() => {});
    }
  }
}

// Al arrancar se abren los numeros que ya estaban vinculados, de a uno.
function abrirGuardadas() {
  let nombres = [];
  try {
    nombres = fs.readdirSync(AUTH_DIR);
  } catch (_) {
    nombres = [];
  }

  // Perfiles que no se dejaron borrar en su momento.
  for (const nombre of nombres.filter((n) => n.startsWith('descartada-'))) {
    fs.rmSync(path.join(AUTH_DIR, nombre), { recursive: true, force: true });
  }

  const ids = nombres
    .filter((n) => n.startsWith('session-'))
    .map((n) => n.slice('session-'.length))
    .filter((id) => ID_VALIDO.test(id));

  const pendientes = [];
  if (MODO_GENERAL === 'on') pendientes.push(GENERAL);

  for (const id of ids) {
    if (id === GENERAL && MODO_GENERAL !== 'auto') continue; // "on" ya esta en la lista; "off" no se abre
    if (fs.existsSync(marcaDe(id))) {
      pendientes.push(id);
    } else if (id === GENERAL) {
      // Sesion general guardada por una version anterior (antes no se dejaba marca):
      // puede estar bien vinculada, asi que se abre en vez de borrarla. Si resulta
      // que quedo a medias, el vigilante la limpia y pide un QR nuevo.
      pendientes.push(id);
    } else {
      // Vinculacion que se quedo a medias en un arranque anterior: no sirve para nada.
      fs.rmSync(carpetaDe(id), { recursive: true, force: true });
      console.log(`[${new Date().toISOString()}] [${id}] se borro una vinculacion que habia quedado a medias`);
    }
  }

  [...new Set(pendientes)].slice(0, MAX_SESIONES).forEach((id, indice) => {
    setTimeout(() => {
      try {
        if (!apagando) sesion(id, true, true);
      } catch (e) {
        console.error(`[${id}] no se pudo abrir: ${texto(e)}`);
      }
    }, indice * ESCALONADO_MS);
  });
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

/* === ADJUNTOS === */

// Videos que se estan convirtiendo o que no se pudieron convertir: nombre final -> estado
const preparando = new Map();
const colaVideos = [];
let convirtiendo = null; // { nombre, hijo }

function archivosDe(carpeta, extensiones) {
  let nombres = [];
  try {
    nombres = fs.readdirSync(carpeta);
  } catch (_) {
    return [];
  }
  return nombres
    .filter((n) => !n.startsWith('.') && extensiones.has(path.extname(n).toLowerCase()))
    .map((n) => {
      try {
        const info = fs.statSync(path.join(carpeta, n));
        return info.isFile() ? { name: n, sizeMB: Number((info.size / 1048576).toFixed(2)), state: 'listo' } : null;
      } catch (_) {
        return null;
      }
    })
    .filter(Boolean);
}

function listarMedios() {
  const porNombre = new Map();
  for (const f of archivosDe(MEDIA_DIR, EXTENSIONES)) porNombre.set(f.name, f);
  for (const f of archivosDe(UPLOAD_DIR, EXTENSIONES)) porNombre.set(f.name, { ...f, uploaded: true });
  for (const [nombre, e] of preparando) {
    porNombre.set(nombre, { name: nombre, sizeMB: 0, state: e.estado, uploaded: true, ...(e.error ? { error: e.error } : {}) });
  }
  return [...porNombre.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function resolverMedio(nombre) {
  if (typeof nombre !== 'string' || nombre === '' || path.basename(nombre) !== nombre || nombre.startsWith('.')) {
    return { error: 'media debe ser solo el nombre de un archivo de la carpeta de medios.' };
  }
  if (!EXTENSIONES.has(path.extname(nombre).toLowerCase())) {
    return { error: 'Tipo de archivo no permitido.' };
  }
  const pendiente = preparando.get(nombre);
  if (pendiente) {
    return pendiente.estado === 'convirtiendo'
      ? { error: 'El video todavia se esta preparando. Intenta en un momento.', codigo: 409 }
      : { error: `El video no se pudo preparar: ${pendiente.error}`, codigo: 409 };
  }
  let ruta = null;
  let info = null;
  for (const carpeta of [UPLOAD_DIR, MEDIA_DIR]) {
    try {
      const i = fs.statSync(path.join(carpeta, nombre));
      if (i.isFile()) {
        ruta = path.join(carpeta, nombre);
        info = i;
        break;
      }
    } catch (_) {}
  }
  if (!ruta) return { error: `El archivo no existe en la carpeta de medios: ${nombre}` };
  if (info.size > MAX_MEDIA_MB * 1048576) {
    return { error: `El archivo supera el limite de ${MAX_MEDIA_MB} MB.` };
  }
  return { ruta, firma: `${ruta}:${info.size}:${info.mtimeMs}` };
}

function quitar(ruta) {
  try {
    fs.rmSync(ruta, { force: true });
  } catch (_) {}
}

function ejecutar(programa, argumentos, alCrear) {
  return new Promise((resolve, reject) => {
    const hijo = execFile(programa, argumentos, { maxBuffer: 8 * 1048576 }, (error, salida, errores) => {
      if (error) {
        error.detalle = String(errores || '').trim().split('\n').slice(-2).join(' ');
        return reject(error);
      }
      resolve(salida);
    });
    if (alCrear) alCrear(hijo);
  });
}

// Que trae el archivo: codecs, tamano de imagen y duracion. null si no hay con que revisarlo.
async function revisarVideo(ruta) {
  let salida;
  try {
    salida = await ejecutar('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', ruta]);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    return { valido: false };
  }
  let datos;
  try {
    datos = JSON.parse(salida);
  } catch (_) {
    return { valido: false };
  }
  const pistas = datos.streams || [];
  const video = pistas.find((p) => p.codec_type === 'video' && !(p.disposition && p.disposition.attached_pic));
  const audio = pistas.find((p) => p.codec_type === 'audio');
  if (!video) return { valido: false };
  return {
    valido: true,
    contenedor: String((datos.format && datos.format.format_name) || ''),
    video: video.codec_name,
    pixeles: video.pix_fmt,
    ancho: Number(video.width) || 0,
    alto: Number(video.height) || 0,
    audio: audio ? audio.codec_name : null,
    segundos: Number(datos.format && datos.format.duration) || 0,
  };
}

// Ya esta como lo reproduce WhatsApp dentro del chat?
function reproducible(v, extension, bytes) {
  return extension === '.mp4' && v.contenedor.includes('mp4') && v.video === 'h264' && v.pixeles === 'yuv420p' &&
    (v.audio === null || v.audio === 'aac') && Math.max(v.ancho, v.alto) <= VIDEO_LADO && bytes <= VIDEO_MAX_MB * 1048576;
}

function argumentosVideo(entrada, salida, lado, kbps) {
  const calidad = kbps
    ? ['-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`]
    : ['-crf', '26'];
  return [
    '-y', '-v', 'error', '-i', entrada, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main', '-pix_fmt', 'yuv420p', ...calidad,
    '-vf', `scale=w='min(${lado},iw)':h='min(${lado},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', '-threads', '2', '-f', 'mp4', salida,
  ];
}

async function convertir(trabajo) {
  const { nombre, entrada, segundos } = trabajo;
  const salida = path.join(UPLOAD_DIR, `.salida-${nombre}`);
  const correr = (args) => ejecutar('ffmpeg', args, (hijo) => { if (convirtiendo) convirtiendo.hijo = hijo; });
  const inicio = Date.now();
  try {
    await correr(argumentosVideo(entrada, salida, VIDEO_LADO, 0));
    // Si aun pesa mas de la cuenta, se repite ajustando la calidad a la duracion
    if (fs.statSync(salida).size > VIDEO_MAX_MB * 1048576 && segundos > 0) {
      const kbps = Math.max(250, Math.floor((VIDEO_MAX_MB * 8192 * 0.93) / segundos) - 128);
      await correr(argumentosVideo(entrada, salida, 960, kbps));
    }
    if (trabajo.cancelado) throw new Error('cancelado');
    fs.renameSync(salida, path.join(UPLOAD_DIR, nombre));
    preparando.delete(nombre);
    const mb = (fs.statSync(path.join(UPLOAD_DIR, nombre)).size / 1048576).toFixed(1);
    console.log(`Video ${nombre} listo: ${mb} MB en ${Math.round((Date.now() - inicio) / 1000)} s`);
  } catch (e) {
    quitar(salida);
    if (apagando) return; // el servicio se esta cerrando: el video se retoma al volver
    if (trabajo.cancelado) {
      preparando.delete(nombre);
    } else {
      console.error(`No se pudo convertir ${nombre}:`, e.detalle || e.message);
      preparando.set(nombre, { estado: 'error', error: e.code === 'ENOENT' ? 'el servidor no tiene ffmpeg' : 'el archivo no se pudo convertir' });
    }
  } finally {
    if (!apagando) quitar(entrada);
  }
}

async function atenderVideos() {
  if (convirtiendo) return;
  const trabajo = colaVideos.shift();
  if (!trabajo) return;
  convirtiendo = { nombre: trabajo.nombre, hijo: null, trabajo };
  try {
    if (!trabajo.cancelado) await convertir(trabajo);
    else quitar(trabajo.entrada);
  } finally {
    convirtiendo = null;
    atenderVideos();
  }
}

function encolarVideo(nombre, entrada, segundos) {
  preparando.set(nombre, { estado: 'convirtiendo' });
  colaVideos.push({ nombre, entrada, segundos, cancelado: false });
  atenderVideos();
}

// Deja de convertir un video (porque lo reemplazaron o lo borraron)
function cancelarVideo(nombre) {
  for (const t of colaVideos) if (t.nombre === nombre) t.cancelado = true;
  if (convirtiendo && convirtiendo.nombre === nombre) {
    if (convirtiendo.trabajo) convirtiendo.trabajo.cancelado = true;
    if (convirtiendo.hijo) convirtiendo.hijo.kill('SIGKILL');
  }
  preparando.delete(nombre);
}

// Al arrancar: los videos que quedaron a medio convertir se retoman
function retomarVideos() {
  let nombres = [];
  try {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    nombres = fs.readdirSync(UPLOAD_DIR);
  } catch (e) {
    console.warn('No se puede usar la carpeta de adjuntos subidos:', e.message);
    return;
  }
  for (const n of nombres) {
    if (n.startsWith('.salida-') || n.startsWith('.entrada-')) quitar(path.join(UPLOAD_DIR, n));
    const m = /^\.pendiente-(.+)\.[a-z0-9]+$/.exec(n);
    if (m) encolarVideo(`${m[1]}.mp4`, path.join(UPLOAD_DIR, n), 0);
  }
}

function quitarSubido(base) {
  cancelarVideo(`${base}.mp4`);
  let nombres = [];
  try {
    nombres = fs.readdirSync(UPLOAD_DIR);
  } catch (_) {}
  for (const n of nombres) {
    const sin = n.replace(/^\.pendiente-/, '');
    if (sin.slice(0, sin.length - path.extname(sin).length) === base) quitar(path.join(UPLOAD_DIR, n));
  }
  medioEnMemoria = { firma: null, media: null };
}

// PUT /media/<nombre>: el cuerpo es el archivo tal cual. Un video se revisa y, si no
// esta en el formato que WhatsApp reproduce, se convierte sin hacer esperar la respuesta.
function subirMedio(req, res) {
  const nombre = String(req.params.name || '');
  const extension = path.extname(nombre);
  if (!NOMBRE_SUBIDA.test(nombre) || !EXT_SUBIDA.has(extension)) {
    return res.status(400).json({ error: 'Nombre o tipo de archivo no permitido.' });
  }
  const limite = MAX_MEDIA_MB * 1048576;
  if (Number(req.headers['content-length'] || 0) > limite) {
    return res.status(413).json({ error: `El archivo supera el limite de ${MAX_MEDIA_MB} MB.` });
  }
  try {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  } catch (e) {
    return res.status(500).json({ error: 'El servidor no tiene donde guardar adjuntos.' });
  }

  const base = nombre.slice(0, nombre.length - extension.length);
  const temporal = path.join(UPLOAD_DIR, `.entrada-${crypto.randomBytes(6).toString('hex')}${extension}`);
  const archivo = fs.createWriteStream(temporal);
  let bytes = 0;
  let cerrado = false;
  const fallar = (codigo, mensaje) => {
    if (cerrado) return;
    cerrado = true;
    req.unpipe(archivo);
    archivo.destroy();
    quitar(temporal);
    if (!res.headersSent) res.status(codigo).json({ error: mensaje });
    req.resume();
  };

  req.on('data', (parte) => {
    bytes += parte.length;
    if (bytes > limite) fallar(413, `El archivo supera el limite de ${MAX_MEDIA_MB} MB.`);
  });
  req.on('aborted', () => fallar(400, 'La subida se interrumpio.'));
  req.on('error', () => fallar(400, 'La subida se interrumpio.'));
  archivo.on('error', (e) => {
    console.error('No se pudo guardar el adjunto:', e.message);
    fallar(500, 'No se pudo guardar el archivo.');
  });
  archivo.on('finish', async () => {
    if (cerrado) return;
    cerrado = true;
    try {
      if (bytes === 0) {
        quitar(temporal);
        return res.status(400).json({ error: 'El archivo llego vacio.' });
      }
      if (!EXT_VIDEO.has(extension)) {
        quitarSubido(base);
        fs.renameSync(temporal, path.join(UPLOAD_DIR, nombre));
        console.log(`Adjunto ${nombre} guardado (${(bytes / 1048576).toFixed(1)} MB)`);
        return res.status(201).json({ success: true, name: nombre, state: 'listo' });
      }

      const final = `${base}.mp4`;
      const v = await revisarVideo(temporal);
      if (v && !v.valido) {
        quitar(temporal);
        return res.status(415).json({ error: 'El archivo no es un video que se pueda leer.' });
      }
      if (v === null && extension !== '.mp4') {
        quitar(temporal);
        return res.status(415).json({ error: 'El servidor no puede convertir videos: sube un MP4.' });
      }
      quitarSubido(base);
      if (v === null || reproducible(v, extension, bytes)) {
        fs.renameSync(temporal, path.join(UPLOAD_DIR, final));
        console.log(`Video ${final} guardado tal cual (${(bytes / 1048576).toFixed(1)} MB)`);
        return res.status(201).json({ success: true, name: final, state: 'listo', checked: v !== null });
      }
      const pendiente = path.join(UPLOAD_DIR, `.pendiente-${base}${extension}`);
      fs.renameSync(temporal, pendiente);
      console.log(`Video ${final}: llega en ${v.video}/${v.audio || 'sin audio'} ${v.ancho}x${v.alto}, ${(bytes / 1048576).toFixed(1)} MB; se convierte`);
      encolarVideo(final, pendiente, v.segundos);
      res.status(202).json({ success: true, name: final, state: 'convirtiendo' });
    } catch (e) {
      quitar(temporal);
      console.error('No se pudo guardar el adjunto:', e.message);
      if (!res.headersSent) res.status(500).json({ error: 'No se pudo guardar el archivo.' });
    }
  });
  req.pipe(archivo);
}

// DELETE /media/<nombre>: solo los que subio la aplicacion
function borrarMedio(req, res) {
  const nombre = String(req.params.name || '');
  const extension = path.extname(nombre);
  if (!NOMBRE_SUBIDA.test(nombre) || !EXT_SUBIDA.has(extension)) {
    return res.status(400).json({ error: 'Nombre o tipo de archivo no permitido.' });
  }
  quitarSubido(nombre.slice(0, nombre.length - extension.length));
  res.json({ success: true });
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

// El id de la sesion viene en la ruta: solo letras minusculas, numeros y guiones.
function conId(req, res, next) {
  const id = String(req.params.id || '');
  if (!ID_VALIDO.test(id)) return res.status(400).json({ error: 'Identificador de sesion no valido.' });
  req.sesionId = id;
  next();
}

const general = (req, res, next) => {
  req.sesionId = GENERAL;
  next();
};

/* ---------- Lo que hace cada ruta (igual para la general y para las demas) ---------- */

async function verQr(req, res) {
  if (req.sesionId === GENERAL && MODO_GENERAL === 'off') return res.json(apagada(GENERAL));
  try {
    const s = sesion(req.sesionId, true);
    res.json(s ? await s.qr() : apagada(req.sesionId));
  } catch (e) {
    res.status(e.codigo || 500).json({ ...apagada(req.sesionId), error: e.message, full: e.codigo === 409 });
  }
}

function verDiagnostico(req, res) {
  const s = sesion(req.sesionId, false);
  if (s) return res.json(s.diagnostico());
  res.json({
    id: req.sesionId,
    state: 'apagado',
    session: { saved: fs.existsSync(carpetaDe(req.sesionId)), everReady: fs.existsSync(marcaDe(req.sesionId)) },
    versions: { service: VERSION, library: versionLibreria(), node: process.version },
    sessions: { open: sesiones.size, max: MAX_SESIONES },
    log: [],
  });
}

// Reinicia la conexion. Con { "wipe": true } ademas borra la vinculacion guardada.
function reiniciar(req, res) {
  const borrar = !!(req.body && req.body.wipe === true);
  const conservar = !!(req.body && req.body.keep === true); // solo lo usa el diagnostico
  try {
    const s = sesion(req.sesionId, true);
    if (s) s.reiniciar(borrar, conservar);
    res.json({
      success: true,
      message: borrar ? 'Se borro la vinculacion. En un momento sale un codigo nuevo.' : 'Reiniciando la conexion.',
    });
  } catch (e) {
    res.status(e.codigo || 500).json({ success: false, message: e.message });
  }
}

async function enviar(req, res) {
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
    if (medio.error) return res.status(medio.codigo || 400).json({ error: medio.error });
  }

  const s = sesion(req.sesionId, false);
  if (!s || s.estado !== 'listo' || !s.client) {
    return res.status(503).json({ error: 'WhatsApp no esta listo (escanea el QR).' });
  }

  try {
    const tipo = await s.enviar(numero, mensaje, medio, modo);
    console.log(`[${s.id}] Enviado (${tipo}) a ${ocultar(numero)}`);
    res.json({ success: true, type: tipo });
  } catch (e) {
    console.error(`[${s.id}] Error enviando a ${ocultar(numero)}:`, e.message);
    res.status(e.codigo || 500).json({ error: e.message });
  }
}

/* ---------- Rutas ---------- */

app.get('/status', (req, res) => {
  const s = sesiones.get(GENERAL);
  res.json({
    ready: !!s && s.estado === 'listo',
    state: s ? s.estado : 'apagado',
    seconds: s ? Math.round((Date.now() - s.desde) / 1000) : 0,
    sessions: sesiones.size,
    version: VERSION,
  });
});

app.get('/media', autorizado, (req, res) => {
  res.json({ files: listarMedios() });
});

// Sesion general: las rutas de siempre (las que usa n8n).
app.put('/media/:name', autorizado, subirMedio);
app.delete('/media/:name', autorizado, borrarMedio);

app.get('/qr', autorizado, general, verQr);
app.get('/diagnostico', autorizado, general, verDiagnostico);
app.post('/restart', autorizado, general, reiniciar);
app.post('/send', autorizado, general, enviar);
app.post('/logout', autorizado, async (req, res) => {
  const s = sesion(GENERAL, false);
  if (s) {
    await s.cerrarEnWhatsApp();
    s.anotar('sesion cerrada desde el panel');
    s.fallosSeguidos = 0;
    // La general vuelve a abrir para ofrecer un QR nuevo, como siempre.
    s.programarReinicio({ motivo: 'sesion cerrada', borrar: true, ms: 1500 * ESCALA });
  } else {
    fs.rmSync(carpetaDe(GENERAL), { recursive: true, force: true });
    fs.rmSync(marcaDe(GENERAL), { force: true });
  }
  res.json({ success: true, message: 'Sesion cerrada.' });
});

// Todos los numeros abiertos (sin QR): para pintar el estado de varios a la vez.
app.get('/sessions', autorizado, (req, res) => {
  res.json({ max: MAX_SESIONES, sessions: [...sesiones.values()].map((s) => s.resumen()) });
});

app.get('/sessions/:id/qr', autorizado, conId, verQr);
app.get('/sessions/:id/diagnostico', autorizado, conId, verDiagnostico);
app.post('/sessions/:id/restart', autorizado, conId, reiniciar);
app.post('/sessions/:id/send', autorizado, conId, enviar);

// Desconecta un numero: cierra su sesion en WhatsApp, su navegador y borra lo guardado.
async function desconectar(req, res) {
  const s = sesion(req.sesionId, false);
  if (s) {
    await s.cerrarEnWhatsApp();
    await s.detener(true);
  } else {
    fs.rmSync(carpetaDe(req.sesionId), { recursive: true, force: true });
    fs.rmSync(marcaDe(req.sesionId), { force: true });
  }
  res.json({ success: true, message: 'Numero desconectado.' });
}
app.post('/sessions/:id/logout', autorizado, conId, desconectar);
app.delete('/sessions/:id', autorizado, conId, desconectar);

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// Errores de Express (por ejemplo, un JSON mal formado) tambien responden en JSON.
app.use((err, req, res, next) => {
  const codigo = err.status >= 400 && err.status < 600 ? err.status : 500;
  res.status(codigo).json({ error: codigo === 500 ? 'Error interno' : 'Peticion invalida' });
});

/* ---------- Arranque y cierre ---------- */

// whatsapp-web.js deja promesas sin atender cuando WhatsApp Web tarda mas de la
// cuenta. Antes eso tumbaba el proceso en plena vinculacion; ahora se anota y el
// vigilante de cada sesion decide si hay que reiniciar su navegador.
process.on('unhandledRejection', (razon) => {
  console.error(`[${new Date().toISOString()}] error interno de la libreria: ${texto(razon)}`);
  for (const s of sesiones.values()) {
    if (s.estado === 'listo') continue;
    s.fallo(`error interno de la libreria: ${texto(razon)}`);
    if (!s.plazoFallo) s.plazoFallo = Date.now() + GRACIA_FALLO_MS;
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`WhatsApp service ${VERSION} en puerto ${PORT} (hasta ${MAX_SESIONES} numeros, general: ${MODO_GENERAL}, esperas por intervalo: ${ESPERAS_POR_INTERVALO ? 'si' : 'no'})`);
});
retomarVideos();
abrirGuardadas();
const limpieza = setInterval(cerrarInactivas, REVISION_MS * 3);

// Cierre ordenado: asi cada Chromium guarda su sesion y no deja el perfil bloqueado.
async function apagar(codigo) {
  if (apagando) return;
  apagando = true;
  clearInterval(limpieza);
  if (convirtiendo && convirtiendo.hijo) convirtiendo.hijo.kill('SIGKILL');
  await Promise.all(
    [...sesiones.values()].map((s) => {
      clearInterval(s.vigilante);
      clearTimeout(s.reinicio);
      return s.cerrarCliente(s.client);
    })
  );
  process.exit(codigo);
}
process.on('SIGTERM', () => apagar(0));
process.on('SIGINT', () => apagar(0));
process.on('uncaughtException', (e) => {
  console.error('Error no controlado:', e);
  apagar(1);
});
