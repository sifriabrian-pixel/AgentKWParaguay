require('dotenv').config({ quiet: true });
const http = require('http');
const path = require('path');

const db = require('./src/db');
const whatsapp = require('./src/whatsapp');
const webhook = require('./src/webhook');
const agent = require('./src/agent');
const pausaGeneral = require('./src/pausa-general');
const panel = require('./src/panel');

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function checkEnv() {
  const kapso = whatsapp.provider() === 'kapso';
  console.log(`[config] Proveedor de WhatsApp: ${kapso ? 'Kapso' : 'Meta directo'}`);
  const requeridas = ['ANTHROPIC_API_KEY'];
  if (process.env.WHATSAPP_DRY_RUN !== '1') {
    requeridas.push('WHATSAPP_PHONE_NUMBER_ID', ...(kapso ? ['KAPSO_API_KEY'] : ['WHATSAPP_TOKEN', 'WHATSAPP_VERIFY_TOKEN']));
  }
  const faltan = requeridas.filter((k) => !process.env[k]);
  if (faltan.length) console.warn(`[config] Faltan variables de entorno: ${faltan.join(', ')}`);
  const secreto = kapso ? 'KAPSO_WEBHOOK_SECRET' : 'WHATSAPP_APP_SECRET';
  if (!process.env[secreto]) {
    if (process.env.WHATSAPP_DRY_RUN === '1') console.warn(`[config] ${secreto} no configurado: el webhook no verifica la firma (modo prueba)`);
    else console.error(`[config] ${secreto} no configurado: el webhook rechaza todos los mensajes hasta que se configure`);
  }
  if (!process.env.META_SYSTEM_TOKEN) console.warn('[config] META_SYSTEM_TOKEN no configurado: no se resuelven las campañas de los anuncios');
}

function startServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/webhook' && req.method === 'GET') {
      const ok = url.searchParams.get('hub.mode') === 'subscribe'
        && url.searchParams.get('hub.verify_token') === process.env.WHATSAPP_VERIFY_TOKEN;
      res.writeHead(ok ? 200 : 403, { 'Content-Type': 'text/plain' });
      res.end(ok ? url.searchParams.get('hub.challenge') : 'Forbidden');
      return;
    }

    if (url.pathname === '/webhook' && req.method === 'POST') {
      const raw = await readBody(req);
      if (!whatsapp.verifySignature(raw, req.headers)) {
        console.error('[webhook] Firma inválida — rechazado');
        res.writeHead(403);
        res.end();
        return;
      }
      let payload;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch (e) {
        res.writeHead(400);
        res.end();
        return;
      }
      try {
        // Se persiste ANTES de responder 200: si falla, Meta reintenta y
        // el wa_message_id UNIQUE evita duplicados.
        webhook.handlePayload(payload);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK');
      } catch (e) {
        console.error('[webhook] Error guardando el payload:', e);
        res.writeHead(500);
        res.end();
      }
      return;
    }

    // Panel de KW (el mismo del panel Sifer v2: Resumen y Leads), con contraseña.
    // Sin DASHBOARD_PASSWORD ni ADMIN_PASSWORD no existe.
    if (await panel.handle(req, res, url)) return;

    if (await pausaGeneral.manejar(req, res, url)) return;

    if (url.pathname === '/health' || url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const PORT = process.env.PORT || 3000;
  server.listen(PORT, () => console.log(`[server] Escuchando en puerto ${PORT}`));
  return server;
}

if (require.main === module) {
  console.log(`[server] Node ${process.version} · better-sqlite3 ${require('better-sqlite3/package.json').version}`);
  checkEnv();
  pausaGeneral.iniciar({ carpeta: path.dirname(db.open().name) });
  require('./src/inventario').iniciar();
  agent.recover();
  const reintentarAvisos = () => agent.retryNotices().catch((e) => console.error('[derivacion] Error reintentando avisos:', e));
  reintentarAvisos();
  setInterval(reintentarAvisos, 5 * 60 * 1000).unref();
  const server = startServer();
  if (whatsapp.provider() === 'kapso') require('./src/kapso').ensureWebhook();

  // Railway manda SIGTERM en cada redeploy: dejar de aceptar y cerrar la base.
  process.on('SIGTERM', () => {
    console.log('[server] SIGTERM — cerrando');
    server.close();
    agent.idle().finally(() => { db.close(); process.exit(0); });
    setTimeout(() => process.exit(0), 8000).unref();
  });
}

module.exports = { startServer };
