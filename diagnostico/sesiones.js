// Pregunta al servicio como va cada numero. Con "probar" abre ademas un numero de
// prueba, lo sigue hasta que muestra el QR (o hasta que el servicio se rinde) y lo borra.
//
// Se ejecuta dentro del contenedor:
//   docker exec -i whatsapp node - < diagnostico/sesiones.js
//   docker exec -i whatsapp node - probar < diagnostico/sesiones.js
//
// No muestra la clave, ni el QR, ni numeros de telefono.
const BASE = 'http://127.0.0.1:3000';
const CLAVE = { Authorization: `Bearer ${process.env.NODE_API_KEY}` };
const PRUEBA = 'diagnostico';
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

async function pedir(metodo, ruta) {
  const r = await fetch(BASE + ruta, { method: metodo, headers: CLAVE });
  let cuerpo = null;
  try {
    cuerpo = await r.json();
  } catch (_) {
    cuerpo = null;
  }
  return { estado: r.status, cuerpo };
}

async function resumen(id, eventos) {
  const { cuerpo: d } = await pedir('GET', `/sessions/${id}/diagnostico`);
  if (!d || !d.id) {
    console.log(`# ${id}: sin diagnostico`);
    return;
  }
  console.log(`# ${d.id} | ${d.state} hace ${d.seconds}s | fallos ${JSON.stringify(d.failures)} | sesion ${JSON.stringify(d.session)}`);
  console.log(`  ultimo error: ${d.lastError ? `${d.lastError.at.slice(11, 19)} ${d.lastError.message}` : 'ninguno'}`);
  console.log(`  pagina: ${JSON.stringify(d.page)}`);
  console.log(`  versiones: ${JSON.stringify(d.versions)} | espera ${d.authTimeoutMs} ms`);
  for (const linea of (d.log || []).slice(-eventos)) console.log(`  ${linea.t.slice(11, 19)} ${linea.e}`);
}

(async () => {
  const lista = (await pedir('GET', '/sessions')).cuerpo || { sessions: [] };
  console.log(`numeros abiertos: ${lista.sessions.length} de ${lista.max}`);

  if (process.argv[2] !== 'probar') {
    for (const s of lista.sessions) {
      if (s.id !== PRUEBA) await resumen(s.id, 18);
    }
    return;
  }

  // Numero de prueba: el mismo camino que sigue un anfitrion al pulsar "Conectar".
  const inicio = Date.now();
  const seg = () => `${Math.round((Date.now() - inicio) / 1000)}s`;
  let anterior = '';
  let llego = false;
  for (let i = 0; i < 50; i += 1) {
    const r = await pedir('GET', `/sessions/${PRUEBA}/qr`);
    const d = r.cuerpo || {};
    if (r.estado !== 200) {
      console.log(seg(), `el servicio respondio ${r.estado}: ${JSON.stringify(d).slice(0, 200)}`);
      break;
    }
    const ahora = `${d.state}${d.error ? ` (error: ${d.error})` : ''}`;
    if (ahora !== anterior) {
      console.log(seg(), ahora);
      anterior = ahora;
    }
    if (d.state === 'qr' || d.connected) {
      llego = true;
      break;
    }
    if (d.error) break; // el servicio ya se rindio una vez: no hace falta esperar otra vuelta
    await espera(5000);
  }
  console.log(llego ? `RESULTADO: el numero de prueba llego al QR en ${seg()}` : `RESULTADO: el numero de prueba NO llego al QR (${seg()})`);
  await resumen(PRUEBA, 30);
  const borrado = await pedir('DELETE', `/sessions/${PRUEBA}`);
  console.log(`numero de prueba borrado: ${borrado.estado}`);
})().catch((e) => {
  console.log('LA PRUEBA FALLO:', String((e && e.stack) || e).split('\n').slice(0, 3).join(' | '));
});
