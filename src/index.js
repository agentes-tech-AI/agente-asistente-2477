// src/index.js — Recupero 24/7 · Azure App Service
// dotenv primero (en local) y luego Application Insights, antes de cualquier otro import
require('dotenv').config();
const { initApplicationInsights, trackEvent, trackException } = require('./config/azure');
initApplicationInsights();

const express     = require('express');
const twilio      = require('twilio');
const path        = require('path');
const { initSchema }    = require('./data/database');
const { handleMessage } = require('./handlers/messageHandler');
const adminRoutes       = require('./routes/admin');
const { crearEstaticos, comprimirJson } = require('./routes/estaticos');
const { cabecerasSeguridad, cspPanel } = require('./routes/seguridad');
const { validarFirmaTwilio } = require('./services/firmaTwilio');
const { idCliente } = require('./services/privacidad');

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

// ── Validar firma Twilio ───────────────────────────────────
// En services/firmaTwilio.js: en Azure se valida siempre, aunque falte NODE_ENV=production

// ── WEBHOOK PRINCIPAL ─────────────────────────────────────
app.post('/webhook', validarFirmaTwilio, async (req, res) => {
  const twiml = new twilio.twiml.MessagingResponse();
  const phone = req.body.From || '';
  const text  = req.body.Body || '';
  const externalUserId   = req.body.ExternalUserId || null;
  const profileName      = req.body.ProfileName || null;

  const cliente = idCliente(phone);   // en los registros no va el número ni el texto del cliente
  try {
    console.log(`[IN]  ${cliente} (${text.length} caracteres)`);
    const reply = await handleMessage(phone, text, { profileName, externalUserId });
    if (reply) {
      twiml.message(reply);
      console.log(`[OUT] ${cliente}`);
      trackEvent('MensajeEnviado', { cliente });
    }
  } catch (err) {
    trackException(err, { cliente });
    console.error('[ERROR] webhook:', err.message);
    twiml.message('😅 Problema técnico. Escribe *menú* para continuar.');
  }

  res.writeHead(200, { 'Content-Type': 'text/xml' });
  res.end(twiml.toString());
});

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
