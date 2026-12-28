# whatsapp-service: version del servidor

API de WhatsApp que corre en el servidor casero (CT 100, contenedor `whatsapp`). La usan
**n8n** (recordatorios) y **eventos-app** (invitaciones). No publica puertos: solo se alcanza
por las redes internas de Docker `n8n_default` y `whatsapp_red`, como `http://whatsapp:3000`.

Los archivos de la raiz del repo (`server.js`, `serverW.js`) son la version del PC y **no** deben
subirse al servidor: no piden clave.

## Endpoints

Todos, menos `/status`, piden `Authorization: Bearer <NODE_API_KEY>`.

| Metodo y ruta | Para que | Respuesta |
|---|---|---|
| `GET /status` | Saber si esta vinculado | `{ "ready": true, "state": "listo" }` |
| `GET /qr` | QR para vincular (imagen en base64) | `{ "connected": false, "qr": "data:image/png;base64,..." }` |
| `GET /media` | Archivos disponibles para adjuntar | `{ "files": [{ "name": "video.mp4", "sizeMB": 29.6 }] }` |
| `POST /send` | Enviar texto o texto con adjunto | `{ "success": true, "type": "text" }` |
| `POST /logout` | Cerrar la sesion de WhatsApp | `{ "success": true }` |

Cuerpo de `POST /send`:

```json
{ "to": "573001234567", "message": "Hola", "media": "video.mp4" }
```

- `to`: numero con indicativo de pais. Si no tiene WhatsApp responde `422`.
- `media` (opcional): **nombre** de un archivo de la carpeta de medios (`.mp4`, `.jpg`, `.jpeg`, `.png`, `.pdf`).
  No acepta rutas ni URLs.
- `mediaMode` (opcional): `auto` (intenta como video y, si falla, como documento), `video` o `document`.

## Carpeta de medios

En el servidor es `/opt/whatsapp/media` y se monta en solo lectura. Para subir un video desde el PC:

```bash
scp video.mp4 root@192.168.0.186:/root/          # en el PC
pct push 100 /root/video.mp4 /opt/whatsapp/media/video.mp4   # en pve
```

## Despliegue

`.github/workflows/deploy.yml` despliega al hacer push a `main` (o con **Run workflow**) en un runner
propio con etiqueta `whatsapp`. En el Environment `produccion` va el secreto `NODE_API_KEY`
(el mismo valor que usa la credencial de n8n).

El proyecto de Compose se llama `whatsapp`, igual que el montaje anterior en `/opt/whatsapp`, para
conservar los volumenes `whatsapp_wa_auth` y `whatsapp_wa_cache`: la sesion vinculada se mantiene.

Para vincular o revisar:

```bash
docker logs -f whatsapp        # muestra el QR en texto y "WhatsApp listo"
```

Tambien se puede vincular desde eventos-app: **Envio de invitaciones > Conectar WhatsApp**.

## Correrlo en el PC

```bash
cd servidor
npm install
# .env con NODE_API_KEY (32+ caracteres) y, si hace falta, CHROME_PATH
node index.js
```

Para enviar video como video (no como documento) hace falta Chrome o un Chromium con codecs H.264;
el Chromium que descarga Puppeteer no los trae.
