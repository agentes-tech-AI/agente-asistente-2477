// src/index.js — Recupero 24/7 · Azure App Service
// dotenv primero (en local) y luego Application Insights, antes de cualquier otro import
require('dotenv').config();
const { initApplicationInsights, trackException } = require('./config/azure');
initApplicationInsights();

const express     = require('express');
const path        = require('path');
const { initSchema }    = require('./data/database');
const { handleMessage } = require('./handlers/messageHandler');
const adminRoutes       = require('./routes/admin');
const { crearEstaticos, comprimirJson } = require('./routes/estaticos');
const { cabecerasSeguridad, cspPanel } = require('./routes/seguridad');
const { crearWebhook } = require('./routes/webhook');
const { crearCola, avisoDeFalla } = require('./services/colaMensajes');
const { responderWhatsApp, indicarEscribiendo } = require('./services/notifier');

const app  = express();
const PORT = process.env.PORT || process.env.WEBSITES_PORT || 8080;
app.disable('x-powered-by');
app.use(cabecerasSeguridad);   // nosniff, sin marcos, sin referer y HTTPS estricto (routes/seguridad.js)

// Archivos estáticos - PRIMERO antes de cualquier otro middleware.
// En memoria, comprimidos y con versión (ver routes/estaticos.js); express.static queda de respaldo.
const estaticos = crearEstaticos(path.join(__dirname, 'public'));
app.use('/static/v', estaticos.conVersion);
app.use('/static', estaticos.sinVersion);
app.use('/static', express.static(path.join(__dirname, 'public')));

app.use(express.urlencoded({ extended: false }));
app.use(express.json({ limit: '10mb' })); // evidencias de pago en base64 (máx 5MB de archivo)

// ── Panel Admin ($0 extra — incluido en el App Service) ────
app.use('/api/admin', comprimirJson, adminRoutes);
// Acepta /admin y /ADMIN (case insensitive)
app.get(['/admin', '/ADMIN', '/Admin'], cspPanel, estaticos.paginaAdmin);

// ── Estado interno ────────────────────────────────────────
const appState = { dbReady: false };

// ── WEBHOOK PRINCIPAL ─────────────────────────────────────
// Firma de Twilio validada en services/firmaTwilio.js (en Azure siempre). El mensaje se confirma a Twilio
// al instante y se responde después desde la cola (services/colaMensajes.js, routes/webhook.js).
const cola = crearCola({
  procesar:    handleMessage,
  enviar:      responderWhatsApp,
  escribiendo: indicarEscribiendo,
  alFallar:    avisoDeFalla(responderWhatsApp),
});
app.use(crearWebhook({ handleMessage, cola }));

// ── Health check ──────────────────────────────────────────
app.get('/', (_, res) => res.json({ status: 'ok', agent: 'Recupero 24/7' }));
app.get('/health', (_, res) => res.json({
  status:  'ok',
  db:      !!process.env.PGHOST && appState.dbReady,
  dbReady: appState.dbReady,
  redis:   !!process.env.REDIS_PASSWORD,
  ai:      !!process.env.AZURE_FOUNDRY_API_KEY,
  twilio:  !!process.env.TWILIO_ACCOUNT_SID,
}));

// ── ARRANQUE: servidor primero, BD después ────────────────
async function start() {
  app.listen(PORT, '0.0.0.0', () => {
    const host = process.env.WEBSITE_HOSTNAME;
    console.log(`\n🤖 Recupero 24/7 · Asistente WhatsApp en puerto ${PORT}`);
    console.log(`📡 Webhook: POST /webhook`);
    console.log(`🏥 Health:  GET  /health`);
    console.log(`⚙️  Admin:   GET  /admin`);
    if (host) console.log(`🌐 https://${host}/webhook\n`);
  });

  const connectDB = async () => {
    try {
      console.log('[DB] Conectando a PostgreSQL...');
      await initSchema();
      appState.dbReady = true;
      console.log('[DB] ✓ Base de datos lista');
      cola.iniciar();   // retoma los mensajes que quedaron sin responder (reinicio, despliegue)
    } catch (err) {
      trackException(err, { phase: 'db-init' });
      console.error('[DB] ✗ Error:', err.message);
      console.error('[DB] Reintentando en 30s...');
      setTimeout(connectDB, 30000);
    }
  };

  connectDB();
}

start();
