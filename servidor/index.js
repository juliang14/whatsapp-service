/**
 * API de WhatsApp para el servidor casero (version 3).
 *
 * - Solo red interna de Docker: no publica puertos.
 * - Todo pide "Authorization: Bearer <NODE_API_KEY>" (32+ caracteres), menos /status.
 * - /send acepta { to, message } (igual que la version 2 que usa n8n) y,
 *   opcionalmente, "media": el NOMBRE de un archivo de la carpeta de medios.
 *   No recibe rutas ni URLs, asi nadie puede hacerle leer otros archivos.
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
const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || 'media');
const MAX_MEDIA_MB = Number(process.env.MAX_MEDIA_MB || 64);
const CLIENT_ID = 'whatsapp-service';
const EXTENSIONES = new Set(['.mp4', '.jpg', '.jpeg', '.png', '.pdf']);

if (API_KEY.length < 32) {
  console.error('NODE_API_KEY debe tener al menos 32 caracteres. Todas las peticiones seran rechazadas.');
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

// iniciando | qr | listo | desconectado
let estado = 'iniciando';
let qrDataUrl = null;
let client = null;
let reinicio = null;

/* ---------- Cliente de WhatsApp ---------- */

function limpiarBloqueos() {
  // Si Chromium se cerro mal, deja archivos Singleton* que impiden volver a abrir el perfil.
  const perfil = path.join(AUTH_DIR, `session-${CLIENT_ID}`);
  try {
    for (const nombre of fs.readdirSync(perfil)) {
      if (nombre.startsWith('Singleton')) fs.rmSync(path.join(perfil, nombre), { force: true });
    }
  } catch (_) {
    // El perfil todavia no existe: no hay nada que limpiar.
  }
}

function crearCliente() {
  const opciones = {
    authStrategy: new LocalAuth({ clientId: CLIENT_ID, dataPath: AUTH_DIR }),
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

  c.on('qr', async (qr) => {
    estado = 'qr';
    try {
      qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
    } catch (_) {
      qrDataUrl = null;
    }
    qrcodeTerminal.generate(qr, { small: true });
    console.log('QR generado: escanealo en WhatsApp > Dispositivos vinculados.');
  });

  c.on('ready', () => {
    estado = 'listo';
    qrDataUrl = null;
    console.log('WhatsApp listo');
  });

  c.on('auth_failure', (motivo) => {
    estado = 'desconectado';
    qrDataUrl = null;
    console.error('Fallo de autenticacion:', motivo);
    programarReinicio();
  });

  c.on('disconnected', (motivo) => {
    estado = 'desconectado';
    qrDataUrl = null;
    console.log('Desconectado:', motivo, '- reintentando...');
    programarReinicio();
  });

  return c;
}

function arrancar() {
  estado = 'iniciando';
  qrDataUrl = null;
  limpiarBloqueos();
  client = crearCliente();
  client.initialize().catch((e) => {
    estado = 'desconectado';
    console.error('No se pudo iniciar WhatsApp:', e.message);
    programarReinicio(30000);
  });
}

function programarReinicio(ms = 10000) {
  if (reinicio) return;
  reinicio = setTimeout(async () => {
    reinicio = null;
    try {
      if (client) await client.destroy();
    } catch (_) {
      // Ya estaba cerrado.
    }
    arrancar();
  }, ms);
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

/* ---------- Endpoints ---------- */

app.get('/status', (req, res) => {
  res.json({ ready: estado === 'listo', state: estado });
});

app.get('/qr', autorizado, (req, res) => {
  if (estado === 'listo') return res.json({ connected: true, message: 'WhatsApp ya esta conectado.' });
  if (qrDataUrl) return res.json({ connected: false, qr: qrDataUrl });
  res.json({ connected: false, message: 'Esperando el codigo QR...' });
});

app.get('/media', autorizado, (req, res) => {
  res.json({ files: listarMedios() });
});

app.post('/logout', autorizado, async (req, res) => {
  if (estado !== 'listo') return res.json({ success: false, message: 'No hay sesion activa.' });
  try {
    await client.logout();
  } catch (e) {
    console.error('Error cerrando sesion:', e.message);
  }
  estado = 'desconectado';
  qrDataUrl = null;
  programarReinicio(1500);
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

  if (estado !== 'listo') {
    return res.status(503).json({ error: 'WhatsApp no esta listo (escanea el QR).' });
  }

  try {
    const tipo = await enSerie(async () => {
      const registrado = await client.getNumberId(numero);
      if (!registrado) {
        const sinCuenta = new Error('El numero no tiene WhatsApp.');
        sinCuenta.codigo = 422;
        throw sinCuenta;
      }
      const chat = registrado._serialized;

      if (!medio) {
        await client.sendMessage(chat, mensaje, { sendSeen: false });
        return 'text';
      }

      const archivo = cargarMedio(medio.ruta, medio.firma);
      const base = { caption: mensaje || undefined, sendSeen: false };

      if (modo !== 'document') {
        try {
          await client.sendMessage(chat, archivo, base);
          return 'media';
        } catch (e) {
          if (modo === 'video') throw e;
          console.warn('El envio como video fallo; se envia como documento:', e.message);
        }
      }

      await client.sendMessage(chat, archivo, { ...base, sendMediaAsDocument: true });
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

app.listen(PORT, '0.0.0.0', () => console.log(`WhatsApp service en puerto ${PORT}`));
arrancar();

// Cierre ordenado: asi Chromium guarda la sesion y no deja el perfil bloqueado.
async function apagar() {
  clearTimeout(reinicio);
  try {
    if (client) await client.destroy();
  } catch (_) {
    // Ya estaba cerrado.
  }
  process.exit(0);
}
process.on('SIGTERM', apagar);
process.on('SIGINT', apagar);
