// Abre WhatsApp Web en un Chromium aparte, sin el servicio ni la libreria, y cuenta
// hasta donde llega. Sirve para saber si el problema es del servidor (red, recursos,
// Chromium) o del servicio.
//
// Se ejecuta dentro del contenedor:
//   docker exec -i whatsapp node - libreria < diagnostico/pagina.js   (con el navegador como lo deja la libreria)
//   docker exec -i whatsapp node - chromium < diagnostico/pagina.js   (Chromium tal cual)
//
// Solo mira la pagina de entrada, antes de vincular: no hay chats ni numeros que mostrar.
const puppeteer = require('puppeteer');

const modo = process.argv[2] === 'chromium' ? 'chromium' : 'libreria';
const inicio = Date.now();
const seg = () => `${((Date.now() - inicio) / 1000).toFixed(1)}s`;
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  let agente = null;
  try {
    agente = require('whatsapp-web.js/src/util/Constants').DefaultOptions.userAgent;
  } catch (_) {
    agente = null;
  }

  const args = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];
  if (modo === 'libreria') {
    if (agente) args.push(`--user-agent=${agente}`);
    args.push('--disable-blink-features=AutomationControlled');
  }
  console.log(`modo: ${modo}${modo === 'libreria' ? ` | navegador que anuncia la libreria: ${agente}` : ''}`);

  const navegador = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH || undefined, args });
  console.log(seg(), 'Chromium abierto:', await navegador.version());
  const pagina = (await navegador.pages())[0];

  const fallidas = [];
  const errores = [];
  const codigos = {};
  let respuestas = 0;
  pagina.on('requestfailed', (r) => {
    if (fallidas.length < 8) fallidas.push(`${r.url().split('?')[0].slice(0, 90)} -> ${r.failure() ? r.failure().errorText : '?'}`);
  });
  pagina.on('response', (r) => {
    respuestas += 1;
    if (r.status() >= 400) codigos[r.status()] = (codigos[r.status()] || 0) + 1;
  });
  pagina.on('pageerror', (e) => {
    if (errores.length < 6) errores.push(String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 200));
  });
  pagina.on('console', (m) => {
    if (m.type() === 'error' && errores.length < 6) errores.push(`consola: ${m.text().replace(/\s+/g, ' ').slice(0, 200)}`);
  });

  try {
    if (modo === 'libreria' && agente) await pagina.setUserAgent(agente);
    await pagina.goto('https://web.whatsapp.com/', { waitUntil: 'load', timeout: 60000, referer: 'https://whatsapp.com/' });
    console.log(seg(), 'la pagina termino de cargar');
  } catch (e) {
    console.log(seg(), 'la pagina no termino de cargar:', String(e.message).split('\n')[0]);
  }

  // WhatsApp Web "arranco" cuando existe window.Debug.VERSION: es lo que espera la libreria.
  let arranco = false;
  for (let i = 0; i < 12 && !arranco; i += 1) {
    await espera(5000);
    const vista = await pagina
      .evaluate(() => ({
        version: (window.Debug && window.Debug.VERSION) || null,
        carga: document.readyState,
        titulo: document.title,
        texto: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 200),
        hayQr: !!document.querySelector('canvas'),
      }))
      .catch((e) => ({ error: String(e.message).split('\n')[0] }));
    console.log(seg(), JSON.stringify(vista));
    arranco = !!(vista && vista.version);
  }

  console.log(`respuestas recibidas: ${respuestas} | con error: ${JSON.stringify(codigos)}`);
  console.log(`peticiones que fallaron: ${fallidas.length ? `\n  ${fallidas.join('\n  ')}` : 'ninguna'}`);
  console.log(`errores de la pagina: ${errores.length ? `\n  ${errores.join('\n  ')}` : 'ninguno'}`);
  console.log(arranco ? `RESULTADO (${modo}): WhatsApp Web arranco` : `RESULTADO (${modo}): WhatsApp Web NO arranco en 60 s`);
  await Promise.race([navegador.close(), espera(8000)]);
  process.exit(0);
})().catch((e) => {
  console.log('LA PRUEBA FALLO:', String((e && e.stack) || e).split('\n').slice(0, 4).join(' | '));
  process.exit(0);
});
