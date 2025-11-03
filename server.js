// server.js (versión unificada y robusta)
import express from 'express';
import pkg from 'whatsapp-web.js';
import qrcode from 'qrcode';
import cors from 'cors';

const { Client, LocalAuth } = pkg;
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(cors());

// Estado interno
let qrCodeData = null;
let isReady = false;
let clientInitializing = false;

// Inicializa el cliente con opciones seguras para entornos como XAMPP
function createClient() {
  if (clientInitializing) return;
  clientInitializing = true;

  const client = new Client({
    authStrategy: new LocalAuth(),
    puppeteer: {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--single-process',
      ],
    },
  });

  client.on('qr', async qr => {
    console.log('📱 Nuevo QR generado');
    try {
      qrCodeData = await qrcode.toDataURL(qr);
    } catch (err) {
      console.error('Error generando dataURL QR:', err);
      qrCodeData = null;
    }
    isReady = false;
    clientInitializing = false;
  });

  client.on('ready', () => {
    console.log('🟢 Cliente de WhatsApp listo.');
    isReady = true;
    qrCodeData = null;
    clientInitializing = false;
  });

  client.on('authenticated', () => {
    console.log('🔐 Autenticado correctamente.');
    isReady = true;
    qrCodeData = null;
  });

  client.on('disconnected', (reason) => {
    console.log('❌ Desconectado:', reason);
    isReady = false;
    qrCodeData = null;
    // esperamos 1s y re-inicializamos (evita loops rápidos)
    setTimeout(() => {
      try {
        client.destroy().catch(()=>{});
      } catch(e) {}
      createClient();
    }, 1000);
  });

  client.on('auth_failure', (msg) => {
    console.error('Autenticación fallida:', msg);
    // resetear estado para forzar nuevo QR
    isReady = false;
    qrCodeData = null;
  });

  client.initialize().catch(err => {
    console.error('Error inicializando cliente:', err);
    clientInitializing = false;
  });

  return client;
}

// crea/inicia cliente
const client = createClient();

// === ENDPOINTS ===

// 1) Obtener QR o estado (retorna base64 dataURL si hay QR)
app.get('/qr', (req, res) => {
  if (isReady) {
    return res.json({ connected: true, message: 'WhatsApp ya está conectado' });
  }
  if (!qrCodeData) {
    return res.json({ connected: false, message: 'Generando código QR...' });
  }
  res.json({ connected: false, qr: qrCodeData });
});

// 2) Estado simple
app.get('/status', (req, res) => {
  res.json({ connected: !!isReady });
});

// 3) Enviar mensaje (body: { phone, message })
app.post('/send', async (req, res) => {
  const { phone, message } = req.body;

  if (!phone || !message) {
    return res.status(400).json({ success: false, error: 'phone y message son requeridos.' });
  }

  // Validación mínima del teléfono
  const cleanPhone = String(phone).replace(/\D/g, '');
  if (cleanPhone.length < 8) {
    return res.status(400).json({ success: false, error: 'Número de teléfono inválido.' });
  }

  if (!isReady) {
    return res.status(400).json({ success: false, error: 'Cliente de WhatsApp no conectado.' });
  }

  try {
    // Construye JID de WhatsApp
    const jid = `${cleanPhone}@c.us`;
    // client puede no estar disponible si createClient re-creó; buscamos la instancia del LocalAuth
    // Usamos la instancia global 'client' retornada por createClient (capturada arriba).
    await client.sendMessage(jid, message);
    console.log(`✅ Mensaje enviado a ${phone}`);
    return res.json({ success: true });
  } catch (err) {
    console.error('Error enviando mensaje:', err?.message || err);
    return res.status(500).json({ success: false, error: err?.message || 'Error desconocido' });
  }
});

// 4) Healthcheck simple
app.get('/health', (req, res) => res.json({ ok: true, connected: !!isReady }));

// Levanta servidor
app.listen(PORT, () => {
  console.log(`🚀 Servidor WhatsApp corriendo en http://localhost:${PORT}`);
});
