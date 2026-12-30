# whatsapp-service: version del servidor

API de WhatsApp que corre en el servidor casero (CT 100, contenedor `whatsapp`). La usan
**n8n** (recordatorios) y **eventos-app** (invitaciones). No publica puertos: solo se alcanza
por las redes internas de Docker `n8n_default` y `whatsapp_red`, como `http://whatsapp:3000`.

Los archivos de la raiz del repo (`server.js`, `serverW.js`) son la version del PC y **no** deben
subirse al servidor: no piden clave.

## Varios numeros a la vez (version 4)

Cada numero vinculado es una **sesion** con su propio navegador:

- **Numero general** (`whatsapp-service`): el de siempre. Atiende las rutas `/qr`, `/send`,
  `/logout`... que usa n8n.
- **Un numero por anfitrion**: eventos-app abre una sesion por cada anfitrion de un evento
  (`host-<id>`) con las rutas `/sessions/<id>/...`, para que cada invitacion salga del telefono
  de quien invita. Si ese numero no esta conectado, el envio responde `503`: nunca sale por otro.

El id de una sesion solo admite minusculas, numeros y guiones (hasta 40 caracteres).

Cada numero abierto es un Chromium y ocupa unos cientos de MB de memoria. `MAX_SESSIONS` (4 por
defecto) limita cuantos hay a la vez; al pasarse, pedir un QR nuevo responde `409` con
`"full": true`. Un numero que nadie termina de vincular se cierra solo a los 10 minutos.

Al arrancar se vuelven a abrir, de a uno cada 15 segundos, los numeros que ya estaban vinculados.

## Endpoints

Todos, menos `/status`, piden `Authorization: Bearer <NODE_API_KEY>`.

### Numero general (n8n)

| Metodo y ruta | Para que | Respuesta |
|---|---|---|
| `GET /status` | Saber si esta vinculado | `{ "ready": true, "state": "listo", "sessions": 1 }` |
| `GET /qr` | Estado y QR para vincular (imagen en base64) | `{ "connected": false, "state": "qr", "qr": "data:image/png;base64,..." }` |
| `GET /media` | Archivos disponibles para adjuntar | `{ "files": [{ "name": "video.mp4", "sizeMB": 29.6, "state": "listo" }] }` |
| `PUT /media/<nombre>` | Subir un adjunto (el cuerpo es el archivo). Lo usa la aplicacion | `{ "success": true, "name": "evento-3.mp4", "state": "convirtiendo" }` |
| `DELETE /media/<nombre>` | Borrar un adjunto subido | `{ "success": true }` |
| `POST /send` | Enviar texto o texto con adjunto | `{ "success": true, "type": "text" }` |
| `POST /restart` | Reiniciar la conexion. Con `{ "wipe": true }` borra la vinculacion y pide un QR nuevo | `{ "success": true }` |
| `POST /logout` | Cerrar la sesion de WhatsApp | `{ "success": true }` |
| `GET /diagnostico` | Que esta pasando: estado, ultimo error, versiones y ultimos eventos | JSON |

### Un numero por sesion (eventos-app)

| Metodo y ruta | Para que |
|---|---|
| `GET /sessions` | Lista de numeros abiertos y su estado (sin QR): `{ "max": 4, "sessions": [...] }` |
| `GET /sessions/:id/qr` | Estado y QR de ese numero. Si no estaba abierto, lo abre |
| `POST /sessions/:id/send` | Enviar por ese numero (mismo cuerpo que `/send`) |
| `POST /sessions/:id/restart` | Reiniciar ese numero (`{ "wipe": true }` para pedir un QR nuevo) |
| `POST /sessions/:id/logout` o `DELETE /sessions/:id` | Desconectar: cierra la sesion en WhatsApp, el navegador y borra lo guardado |
| `GET /sessions/:id/diagnostico` | Diagnostico de ese numero |

`/qr` y `/sessions/:id/qr` devuelven siempre en que va la conexion:

| `state` | Significa |
|---|---|
| `apagado` | El numero no esta abierto |
| `iniciando` | Abriendo WhatsApp Web |
| `qr` | Hay un codigo para escanear (campo `qr`) |
| `vinculando` | Codigo leido; cargando los chats (campo `progress`, en %) |
| `listo` | Conectado (campo `number` con el numero vinculado) |

Tambien traen `seconds` (cuanto lleva en ese estado) y, si algo fallo, `error`.

Cuerpo de `POST /send` y `POST /sessions/:id/send`:

```json
{ "to": "573001234567", "message": "Hola", "media": "video.mp4" }
```

- `to`: numero con indicativo de pais. Si no tiene WhatsApp responde `422`.
- `media` (opcional): **nombre** de un archivo de la carpeta de medios (`.mp4`, `.jpg`, `.jpeg`, `.png`, `.pdf`).
  No acepta rutas ni URLs.
- `mediaMode` (opcional): `auto` (intenta como video y, si falla, como documento), `video` o `document`.

## Si la vinculacion se queda pegada

Desde la 3.1 el servicio se recupera solo:

- La libreria espera a WhatsApp Web hasta `AUTH_TIMEOUT_MS` (3 minutos) en vez de 30 segundos.
- Un vigilante revisa la pagina cada 10 segundos: si el codigo ya se leyo y la libreria no
  termino de conectar, lo completa; si nada avanza, reinicia ese numero.
- Una vinculacion que quedo a medias y falla dos veces se borra y se pide un QR nuevo. Una
  sesion que alguna vez funciono nunca se borra sola.
- Un error interno de la libreria ya no tumba el proceso.

El vigilante no le pide nada a la pagina mientras WhatsApp Web arranca (hasta que existe
`window.Debug.VERSION`, la misma senal que espera la libreria): pedirle un modulo antes de tiempo
puede dejarla danada y entonces nunca muestra el QR.

Para forzarlo a mano: el boton **Generar un codigo nuevo** de eventos-app, o

```bash
docker restart whatsapp
docker logs --tail 100 whatsapp
```

Para ver que esta pasando con cada numero abierto (estado, ultimo error, como va la pagina y los
ultimos eventos; no muestra la clave ni numeros de telefono):

```bash
docker exec whatsapp node -e "const h={headers:{Authorization:'Bearer '+process.env.NODE_API_KEY}},u='http://127.0.0.1:3000/sessions';fetch(u,h).then(r=>r.json()).then(async d=>{for(const s of d.sessions)console.log(JSON.stringify(await (await fetch(u+'/'+s.id+'/diagnostico',h)).json(),null,1))})"
```

## Variables

| Variable | Por defecto | Para que |
|---|---|---|
| `NODE_API_KEY` | (obligatoria) | Clave del API, 32 caracteres o mas |
| `MEDIA_HOST_DIR` | `/opt/whatsapp/media` | Carpeta del servidor con los adjuntos |
| `MAX_MEDIA_MB` | `64` | Tamano maximo de un adjunto |
| `VIDEO_MAX_MB` | `16` | Peso al que se deja un video subido para que se reproduzca en el chat |
| `AUTH_TIMEOUT_MS` | `180000` | Espera a WhatsApp Web al abrir y al vincular |
| `MAX_SESSIONS` | `4` | Numeros abiertos a la vez (1 a 12) |
| `GENERAL_SESSION` | `auto` | Numero general: `auto` (abre si ya estaba vinculado o cuando piden su QR), `on` (siempre) u `off` |

## Dependencias

El contenedor se construye con `npm ci`: instala exactamente lo que dice `package-lock.json` y
falla si no coincide con `package.json`. Las versiones solo cambian cuando se cambia ese archivo.

Para actualizar (por ejemplo, una version nueva de `whatsapp-web.js`):

```bash
cd servidor
npm install whatsapp-web.js@latest --package-lock-only   # o: npm update --package-lock-only
npm audit --omit=optional
git diff package-lock.json        # revisar que cambio antes de subirlo
```

No usar `npm audit fix --force`: baja `whatsapp-web.js` a una version vieja que ya no funciona.
Los avisos de `npm audit` que quedan vienen de `puppeteer` (descarga y descompresion de Chromium,
proxys por FTP y el protocolo BiDi), codigo que este servicio no ejecuta: usa el Chromium de Debian,
no descarga nada y habla con el navegador por CDP.

## Carpeta de medios

En el servidor es `/opt/whatsapp/media` y se monta en solo lectura. Para subir un video desde el PC:

```bash
scp video.mp4 root@192.168.0.186:/root/          # en el PC
pct push 100 /root/video.mp4 /opt/whatsapp/media/video.mp4   # en pve
```

### Adjuntos que sube la aplicacion

`PUT /media/<nombre>` guarda el archivo en un volumen aparte (`wa_media`, en `/app/media-subidos`);
la carpeta de arriba sigue siendo de solo lectura. El nombre lo decide la aplicacion (`evento-<id>.<ext>`):
solo minusculas, numeros, guion y guion bajo, con extension `.mp4`, `.mov`, `.m4v`, `.jpg`, `.jpeg`,
`.png` o `.pdf`.

Un video se revisa con `ffprobe`. Si ya es MP4 con H.264 y AAC, de 1280 px o menos por el lado largo y no
pasa de `VIDEO_MAX_MB`, queda listo de una vez. Si no (HEVC de iPhone, `.mov`, muy grande), se convierte con
`ffmpeg` sin hacer esperar la respuesta: mientras tanto aparece en `GET /media` con `state: "convirtiendo"` y
un envio con ese archivo responde 409. Se convierte un video a la vez; si el servicio se reinicia a medias,
lo retoma al volver. El resultado siempre se llama `<nombre>.mp4`.

## Despliegue

`.github/workflows/deploy.yml` despliega al hacer push a `main` (o con **Run workflow**) en un runner
propio con etiqueta `whatsapp`. En el Environment `produccion` va el secreto `NODE_API_KEY`
(el mismo valor que usa la credencial de n8n).

El proyecto de Compose se llama `whatsapp`, igual que el montaje anterior en `/opt/whatsapp`, para
conservar los volumenes `whatsapp_wa_auth` y `whatsapp_wa_cache`: las sesiones vinculadas se mantienen.

Para vincular o revisar:

```bash
docker logs -f whatsapp        # eventos de cada numero; el QR del numero general sale en texto
```

Desde eventos-app se vincula con el boton de WhatsApp de la barra superior: un numero por anfitrion
y, aparte, el numero general.

## Correrlo en el PC

```bash
cd servidor
npm install
# .env con NODE_API_KEY (32+ caracteres) y, si hace falta, CHROME_PATH
node index.js
```

Para enviar video como video (no como documento) hace falta Chrome o un Chromium con codecs H.264;
el Chromium que descarga Puppeteer no los trae.
