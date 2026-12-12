// Pruebas de seguridad: firma de Twilio, cabeceras y política de contenido del panel, clave del
// panel solo en cabecera, errores sin detalles internos y registros sin el número del cliente.
// Las que tocan la API del panel necesitan PostgreSQL (ver test/apoyo-bd.js).
Object.assign(process.env, {
  NODE_ENV: 'test', REDIS_URL: '', AZURE_FOUNDRY_API_KEY: '', NOTIFICACIONES_DRY_RUN: '1',
  TWILIO_WHATSAPP_NUMBER: 'whatsapp:+10000000000', ADMIN_API_KEY: 'clave-de-prueba-panel',
});

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const express = require('express');
const twilio = require('twilio');
const { firmaValida, urlsCandidatas, debeValidar, validarFirmaTwilio } = require('../src/services/firmaTwilio');
const { cabecerasSeguridad, cspPanel } = require('../src/routes/seguridad');
const { crearEstaticos } = require('../src/routes/estaticos');
const { idCliente } = require('../src/services/privacidad');
const { iniciarBaseDePrueba } = require('./apoyo-bd');
const db = require('../src/data/database');
const adminRoutes = require('../src/routes/admin');

const TOKEN = 'token-de-prueba-twilio';
const CUERPO = { From: 'whatsapp:+51911111111', Body: 'hola', MessageSid: 'SM123' };
const firmar = (url, cuerpo = CUERPO, token = TOKEN) => twilio.getExpectedTwilioSignature(token, url, cuerpo);
const peticion = (firma, { host = 'miapp.azurewebsites.net', cuerpo = CUERPO, extra = {} } = {}) =>
  ({ originalUrl: '/webhook', headers: { host, 'x-twilio-signature': firma, ...extra }, body: cuerpo });

// ─────────────────────────────────────────────────────────────
describe('Firma de Twilio', () => {
  const ENV = { TWILIO_AUTH_TOKEN: TOKEN, WEBSITE_HOSTNAME: 'miapp.azurewebsites.net' };

  test('acepta un mensaje firmado para la URL pública de Azure', () => {
    assert.equal(firmaValida(peticion(firmar('https://miapp.azurewebsites.net/webhook')), ENV), true);
  });

  test('rechaza una firma falsa, un cuerpo alterado o una firma vacía', () => {
    const firma = firmar('https://miapp.azurewebsites.net/webhook');
    assert.equal(firmaValida(peticion('firma-falsa'), ENV), false);
    assert.equal(firmaValida(peticion(firma, { cuerpo: { ...CUERPO, Body: 'otro texto' } }), ENV), false);
    assert.equal(firmaValida(peticion(''), ENV), false);
  });

  test('sin TWILIO_AUTH_TOKEN rechaza todo (no acepta mensajes sin verificar)', () => {
    const firma = firmar('https://miapp.azurewebsites.net/webhook');
    assert.equal(firmaValida(peticion(firma), { WEBSITE_HOSTNAME: 'miapp.azurewebsites.net' }), false);
  });

  test('acepta la URL configurada en TWILIO_WEBHOOK_URL o el host reenviado por el proxy', () => {
    const propia = 'https://bot.midominio.pe/webhook';
    assert.equal(firmaValida(peticion(firmar(propia)), { ...ENV, TWILIO_WEBHOOK_URL: propia }), true);
    const reenviada = peticion(firmar('https://otro.dominio.pe/webhook'), { host: 'interno:8080', extra: { 'x-forwarded-host': 'otro.dominio.pe' } });
    assert.equal(firmaValida(reenviada, { TWILIO_AUTH_TOKEN: TOKEN }), true);
    assert.deepEqual(urlsCandidatas(peticion('x'), { WEBSITE_HOSTNAME: 'a.net' }), ['https://a.net/webhook', 'https://miapp.azurewebsites.net/webhook']);
  });

  test('en Azure valida aunque falte NODE_ENV=production; en local no', () => {
    assert.equal(debeValidar({ WEBSITE_HOSTNAME: 'miapp.azurewebsites.net' }), true);
    assert.equal(debeValidar({ NODE_ENV: 'production' }), true);
    assert.equal(debeValidar({ NODE_ENV: 'test' }), false);
  });

  test('el webhook responde 403 a un mensaje sin firma cuando se valida', async () => {
    const previo = { WEBSITE_HOSTNAME: process.env.WEBSITE_HOSTNAME, TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN };
    Object.assign(process.env, { WEBSITE_HOSTNAME: '127.0.0.1', TWILIO_AUTH_TOKEN: TOKEN });
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.post('/webhook', validarFirmaTwilio, (req, res) => res.send('ok'));
    const servidor = await new Promise(ok => { const s = app.listen(0, () => ok(s)); });
    const aviso = console.warn; console.warn = () => {};
    try {
      const url = `http://127.0.0.1:${servidor.address().port}/webhook`;
      const sinFirma = await fetch(url, { method: 'POST', body: new URLSearchParams(CUERPO) });
      assert.equal(sinFirma.status, 403);
      const firma = firmar(`https://127.0.0.1:${servidor.address().port}/webhook`);
      const firmado = await fetch(url, { method: 'POST', body: new URLSearchParams(CUERPO), headers: { 'X-Twilio-Signature': firma } });
      assert.equal(firmado.status, 200);
    } finally {
      console.warn = aviso;
      for (const [k, v] of Object.entries(previo)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await new Promise(ok => servidor.close(ok));
    }
  });
});

// ─────────────────────────────────────────────────────────────
describe('Cabeceras de seguridad', () => {
  let servidor, base;
  before(async () => {
    const est = crearEstaticos(path.join(__dirname, '..', 'src', 'public'));
    const app = express();
    app.disable('x-powered-by');
    app.use(cabecerasSeguridad);
    app.get('/admin', cspPanel, est.paginaAdmin);
    app.get('/', (req, res) => res.json({ ok: true }));
    await new Promise(ok => { servidor = app.listen(0, ok); });
    base = `http://127.0.0.1:${servidor.address().port}`;
  });
  after(() => new Promise(ok => servidor.close(ok)));

  test('toda respuesta lleva nosniff, sin marcos, sin referer y sin X-Powered-By', async () => {
    const r = await fetch(base + '/');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.match(r.headers.get('permissions-policy'), /camera=\(\)/);
    assert.equal(r.headers.get('x-powered-by'), null);
    assert.equal(r.headers.get('strict-transport-security'), null, 'HSTS solo por HTTPS');
    const https = await fetch(base + '/', { headers: { 'x-forwarded-proto': 'https' } });
    assert.match(https.headers.get('strict-transport-security'), /max-age=31536000/);
  });

  test('el panel solo ejecuta scripts propios y no tiene código en atributos del HTML', async () => {
    const r = await fetch(base + '/admin');
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /frame-ancestors 'none'/);
    const pagina = await r.text();
    assert.ok(!/\son[a-z]+="/i.test(pagina), 'sin onerror/onclick en línea: la CSP los bloquearía');
    assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(pagina), 'sin scripts en línea');
  });
});

// ─────────────────────────────────────────────────────────────
describe('Registros sin datos del cliente', () => {
  test('el código del cliente es estable, distinto por número y no contiene el número', () => {
    const a = idCliente('whatsapp:+51911111111');
    assert.equal(a, idCliente('whatsapp:+51911111111'));
    assert.notEqual(a, idCliente('whatsapp:+51922222222'));
    assert.match(a, /^c-[0-9a-f]{10}$/);
    assert.ok(!a.includes('911111111'));
  });

  test('del error de Redis solo se informa el código, nunca el mensaje con el host', () => {
    const { codigoError } = require('../src/services/redisClient');
    assert.equal(codigoError({ code: 'ENOTFOUND' }), 'ENOTFOUND');
    assert.equal(codigoError(new Error('WRONGPASS invalid username-password pair')), 'WRONGPASS');
    assert.equal(codigoError(Object.assign(new Error(''), { errors: [{ code: 'ECONNREFUSED' }] })), 'ECONNREFUSED');
    assert.equal(codigoError(new Error('falló mi-base.upstash.io:6379')), 'ERROR');
  });
});

// ─────────────────────────────────────────────────────────────
describe('API del panel', () => {
  let bd = null, servidor = null, base = '';
  before(async () => {
    bd = await iniciarBaseDePrueba();
    if (!bd) return;
    await db.initSchema();
    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRoutes);
    await new Promise(ok => { servidor = app.listen(0, ok); });
    base = `http://127.0.0.1:${servidor.address().port}/api/admin`;
  });
  after(async () => {
    if (servidor) await new Promise(ok => servidor.close(ok));
    if (!bd) return;
    await db.getPool().end();
    await bd.detener();
  });

  test('la clave del panel ya no se acepta en la URL (?key=)', async t => {
    if (!bd) return t.skip('sin PostgreSQL');
    assert.equal((await fetch(base + '/contadores?key=' + process.env.ADMIN_API_KEY)).status, 401);
    assert.equal((await fetch(base + '/contadores', { headers: { 'x-admin-key': process.env.ADMIN_API_KEY } })).status, 200);
  });

  test('un error inesperado no muestra detalles internos', async t => {
    if (!bd) return t.skip('sin PostgreSQL');
    const error = console.error; console.error = () => {};
    try {
      const r = await fetch(base + '/faq/no-es-un-numero', {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-admin-key': process.env.ADMIN_API_KEY },
        body: JSON.stringify({ question: 'P', answer: 'R', keywords: '' }),
      });
      assert.equal(r.status, 500);
      const cuerpo = await r.json();
      assert.equal(cuerpo.error, 'Ocurrió un error en el servidor. Intente de nuevo.');
      assert.ok(!/syntax|integer|faq/i.test(JSON.stringify(cuerpo)));
    } finally { console.error = error; }
  });

  test('/ping informa si Redis responde (null si no está configurado)', async t => {
    if (!bd) return t.skip('sin PostgreSQL');
    const r = await (await fetch(base + '/ping')).json();
    assert.equal(r.redis, null);
    assert.ok(r.arranque);
  });
});
