// Pruebas de las entregas de WhatsApp (mejora 6): cada envío pide a Twilio que informe si llegó
// (statusCallback), el estado se guarda en el mensaje y solo avanza, lo que no llegó aparece en el panel
// y las plantillas de los avisos se revisan desde Configuración → WhatsApp.
// Las que usan PostgreSQL se omiten sin base de pruebas (ver test/apoyo-bd.js).
Object.assign(process.env, {
  NODE_ENV: 'test', TYPING_DELAY_MS: '0', REDIS_URL: '', AZURE_FOUNDRY_API_KEY: '',
  NOTIFICACIONES_DRY_RUN: '1', TWILIO_WHATSAPP_NUMBER: 'whatsapp:+10000000000', ADMIN_API_KEY: 'clave-de-prueba-panel',
});
delete process.env.WEBSITE_HOSTNAME;   // sin Azure no se valida la firma de Twilio
delete process.env.TWILIO_WEBHOOK_URL;
delete process.env.TWILIO_STATUS_CALLBACK_URL;

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const twilio = require('twilio');
const { iniciarBaseDePrueba } = require('./apoyo-bd');
const db = require('../src/data/database');
const entregas = require('../src/services/entregas');
const notifier = require('../src/services/notifier');
const { logMessage } = require('../src/services/sessionManager');
const { crearCola } = require('../src/services/colaMensajes');
const { crearWebhook } = require('../src/routes/webhook');
const { urlsCandidatas, firmaValida } = require('../src/services/firmaTwilio');
const adminRoutes = require('../src/routes/admin');

const sid = () => 'SM' + crypto.randomBytes(16).toString('hex');
const pausa = ms => new Promise(ok => setTimeout(ok, ms));
const A = 'whatsapp:+51911111111';

describe('Dirección a la que Twilio informa las entregas (sin base de datos)', () => {
  test('sale de la URL del webhook, del nombre de Azure o de una variable propia', () => {
    assert.equal(entregas.urlEstado({}), null, 'en desarrollo local no se pide confirmación');
    assert.equal(entregas.urlEstado({ WEBSITE_HOSTNAME: 'app.azurewebsites.net' }), 'https://app.azurewebsites.net/webhook/estado');
    assert.equal(entregas.urlEstado({ TWILIO_WEBHOOK_URL: 'https://bot.ejemplo.pe/webhook', WEBSITE_HOSTNAME: 'app.azurewebsites.net' }),
      'https://bot.ejemplo.pe/webhook/estado');
    assert.equal(entregas.urlEstado({ TWILIO_WEBHOOK_URL: 'no es url', WEBSITE_HOSTNAME: 'app.azurewebsites.net' }),
      'https://app.azurewebsites.net/webhook/estado');
    assert.equal(entregas.urlEstado({ TWILIO_STATUS_CALLBACK_URL: 'https://otra.pe/estado', TWILIO_WEBHOOK_URL: 'https://bot.ejemplo.pe/webhook' }),
      'https://otra.pe/estado');
  });

  test('la firma de Twilio se valida también en /webhook/estado', () => {
    const env = { TWILIO_AUTH_TOKEN: 'token-de-prueba', TWILIO_WEBHOOK_URL: 'https://bot.ejemplo.pe/webhook' };
    const req = { originalUrl: '/webhook/estado', headers: { host: '127.0.0.1:3000' }, body: { MessageSid: sid(), MessageStatus: 'delivered' } };
    assert.ok(urlsCandidatas(req, env).includes('https://bot.ejemplo.pe/webhook/estado'));
    req.headers['x-twilio-signature'] = twilio.getExpectedTwilioSignature(env.TWILIO_AUTH_TOKEN, 'https://bot.ejemplo.pe/webhook/estado', req.body);
    assert.equal(firmaValida(req, env), true);
    req.headers['x-twilio-signature'] = twilio.getExpectedTwilioSignature('otro-token', 'https://bot.ejemplo.pe/webhook/estado', req.body);
    assert.equal(firmaValida(req, env), false);
  });
});

// Cliente de Twilio simulado: anota lo que se envía y responde las consultas de plantillas
function twilioFalso() {
  const enviados = [];
  const plantillas = {
    HXaprobada: { info: { friendlyName: 'aviso_avance_caso', language: 'es', types: { 'twilio/text': { body: 'Hola {{1}}, su caso {{2}} pasó a {{4}}.' } } },
      aprobacion: { whatsapp: { status: 'approved', category: 'UTILITY', name: 'aviso_avance_caso', rejection_reason: '' } } },
    HXmarketing: { info: { friendlyName: 'caso_creado', language: 'es', types: { 'twilio/text': { body: 'Caso {{2}} creado. ¡20% de descuento!' } } },
      aprobacion: { whatsapp: { status: 'approved', category: 'MARKETING' } } },
  };
  return {
    enviados,
    messages: { create: async p => { enviados.push(p); return { sid: sid() }; } },
    content: { v1: { contents: s => ({
      fetch: async () => { if (!plantillas[s]) throw Object.assign(new Error('not found'), { status: 404 }); return plantillas[s].info; },
      approvalFetch: () => ({ fetch: async () => {
        if (!plantillas[s]) throw Object.assign(new Error('not found'), { status: 404 });
        return plantillas[s].aprobacion;
      } }),
    }) } },
  };
}

let bd = null;
before(async () => {
  bd = await iniciarBaseDePrueba();
  if (bd) await db.initSchema();
});
after(async () => {
  notifier.usarClienteTwilio(null);
  if (!bd) return;
  await db.getPool().end();
  await bd.detener();
});

function prueba(nombre, fn) {
  test(nombre, async t => {
    if (!bd) return t.skip('sin PostgreSQL: ver test/apoyo-bd.js');
    await db.execute('TRUNCATE conversations, tickets, casos, messages, mensajes_entrantes RESTART IDENTITY');
    try { await fn(); }
    finally {
      notifier.usarClienteTwilio(null);
      process.env.NOTIFICACIONES_DRY_RUN = '1';
      delete process.env.TWILIO_STATUS_CALLBACK_URL;
      for (const p of entregas.PLANTILLAS) delete process.env[p.variable];
    }
  });
}

const mensaje = sidTwilio => db.queryOne('SELECT * FROM messages WHERE sid=$1', [sidTwilio]);
async function saliente({ phone = A, tipo = 'respuesta', caso = null, body = 'hola' } = {}) {
  const s = sid();
  await logMessage(phone, 'out', body, { sid: s, tipo, caso });
  return s;
}
const caso = (num, { phone = A, name = 'Ana Pérez' } = {}) => db.execute(
  `INSERT INTO casos (caso_number, phone, name, device, status) VALUES ($1,$2,$3,'Disco externo','en_diagnostico')`, [num, phone, name]);

describe('Envíos con confirmación de entrega', () => {
  prueba('el aviso de un caso pide confirmación a Twilio y queda unido al caso', async () => {
    process.env.NOTIFICACIONES_DRY_RUN = '0';
    process.env.TWILIO_STATUS_CALLBACK_URL = 'https://bot.ejemplo.pe/webhook/estado';
    const falso = twilioFalso();
    notifier.usarClienteTwilio(falso);
    await caso('C-0001');
    const r = await notifier.notificarCaso('C-0001', 'avance');
    assert.equal(r.ok, true);
    assert.equal(falso.enviados.length, 1);
    assert.equal(falso.enviados[0].statusCallback, 'https://bot.ejemplo.pe/webhook/estado');
    const m = await mensaje(r.sid);
    assert.equal(m.tipo, 'aviso');
    assert.equal(m.caso_number, 'C-0001');
    assert.equal(m.direction, 'out');
  });

  prueba('sin URL pública no se pide confirmación, y la respuesta del asistente también la pide', async () => {
    process.env.NOTIFICACIONES_DRY_RUN = '0';
    const falso = twilioFalso();
    notifier.usarClienteTwilio(falso);
    await notifier.responderWhatsApp(A, 'respuesta');
    assert.equal('statusCallback' in falso.enviados[0], false);
    process.env.TWILIO_STATUS_CALLBACK_URL = 'https://bot.ejemplo.pe/webhook/estado';
    await notifier.responderWhatsApp(A, 'respuesta');
    assert.equal(falso.enviados[1].statusCallback, 'https://bot.ejemplo.pe/webhook/estado');
  });

  prueba('la cola une el SID de Twilio con la respuesta que guardó el asistente', async () => {
    const s = sid();
    const cola = crearCola({
      agruparMs: 30, esperaMaxMs: 200, esperasReintento: [10],
      procesar: async (phone, texto) => { const t = `respuesta a: ${texto}`; await logMessage(phone, 'out', t); return t; },
      enviar: async () => ({ sid: s }),
      escribiendo: async () => {}, alFallar: async () => {},
    });
    try {
      await cola.recibir({ sid: sid(), phone: A, para: null, texto: 'tengo un disco' });
      const fin = Date.now() + 3000;
      while (!(await mensaje(s)) && Date.now() < fin) await pausa(30);
      const m = await mensaje(s);
      assert.ok(m, 'la respuesta guardada quedó con el SID');
      assert.equal(m.tipo, 'respuesta');
      assert.equal(m.body, 'respuesta a: tengo un disco');
    } finally { cola.detener(); }
  });
});

describe('Estado de entrega', () => {
  prueba('solo avanza: un «enviado» que llega tarde no tapa un «leído»', async () => {
    const s = await saliente();
    assert.equal((await entregas.registrarEstado({ MessageSid: s, MessageStatus: 'sent' })).resultado, 'actualizado');
    assert.equal((await entregas.registrarEstado({ MessageSid: s, MessageStatus: 'read' })).resultado, 'actualizado');
    assert.equal((await entregas.registrarEstado({ MessageSid: s, MessageStatus: 'delivered' })).resultado, 'sin_cambio');
    assert.equal((await entregas.registrarEstado({ MessageSid: s, MessageStatus: 'read' })).resultado, 'sin_cambio', 'repetido');
    assert.equal((await mensaje(s)).entrega, 'read');
    assert.equal((await entregas.registrarEstado({ MessageSid: sid(), MessageStatus: 'delivered' })).resultado, 'desconocido');
    assert.equal((await entregas.registrarEstado({ MessageSid: 'x', MessageStatus: 'delivered' })).resultado, 'ignorado');
    assert.equal((await entregas.registrarEstado({ MessageSid: s, MessageStatus: 'inventado' })).resultado, 'ignorado');
  });

  prueba('una respuesta que no llegó deja la conversación en Inicio; un aviso no la marca', async () => {
    await db.execute(`INSERT INTO conversations (phone, name, state) VALUES ($1,'Ana Pérez','menu')`, [A]);
    const aviso = await saliente({ tipo: 'aviso', caso: 'C-0001' });
    await entregas.registrarEstado({ MessageSid: aviso, MessageStatus: 'undelivered', ErrorCode: '63016' });
    assert.equal((await db.queryOne('SELECT espera_motivo FROM conversations WHERE phone=$1', [A])).espera_motivo, null);
    const resp = await saliente();
    const r = await entregas.registrarEstado({ MessageSid: resp, MessageStatus: 'failed', ErrorCode: '63024' });
    assert.equal(r.fila.entrega_error, '63024');
    assert.equal((await db.queryOne('SELECT espera_motivo FROM conversations WHERE phone=$1', [A])).espera_motivo, 'falla');
  });

  prueba('si Twilio avisa antes de que el envío quede guardado, se reintenta una vez', async () => {
    const s = sid();
    const espera = entregas.procesarEstado({ MessageSid: s, MessageStatus: 'delivered' }, { esperaMs: 150 });
    await pausa(30);
    await logMessage(A, 'out', 'hola', { sid: s, tipo: 'respuesta' });
    assert.equal((await espera).resultado, 'actualizado');
    assert.equal((await mensaje(s)).entrega, 'delivered');
  });

  prueba('el webhook de estado responde 200 al instante y guarda el estado', async () => {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(crearWebhook({ handleMessage: async () => null, esperaEstadoMs: 0 }));
    const servidor = await new Promise(ok => { const x = app.listen(0, () => ok(x)); });
    try {
      const s = await saliente();
      const r = await fetch(`http://127.0.0.1:${servidor.address().port}/webhook/estado`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ MessageSid: s, MessageStatus: 'undelivered', ErrorCode: '63049' }),
      });
      assert.equal(r.status, 200);
      const fin = Date.now() + 2000;
      while ((await mensaje(s)).entrega !== 'undelivered' && Date.now() < fin) await pausa(20);
      const m = await mensaje(s);
      assert.equal(m.entrega, 'undelivered');
      assert.equal(m.entrega_error, '63049');
    } finally { await new Promise(ok => servidor.close(ok)); }
  });
});

describe('Lo que ve el equipo', () => {
  prueba('un aviso que no llegó aparece en Inicio hasta que un aviso posterior del caso llegue', async () => {
    await caso('C-0001'); await caso('C-0002', { phone: 'whatsapp:+51922222222', name: 'Luis' });
    const a1 = await saliente({ tipo: 'aviso', caso: 'C-0001' });
    await entregas.registrarEstado({ MessageSid: a1, MessageStatus: 'undelivered', ErrorCode: '63016' });
    const viejo = await saliente({ phone: 'whatsapp:+51922222222', tipo: 'aviso', caso: 'C-0002' });
    await entregas.registrarEstado({ MessageSid: viejo, MessageStatus: 'failed', ErrorCode: '63003' });
    await db.execute(`UPDATE messages SET entrega_en = NOW() - INTERVAL '8 days' WHERE sid=$1`, [viejo]);

    let lista = await entregas.avisosNoEntregados();
    assert.deepEqual(lista.map(x => x.caso_number), ['C-0001'], 'el de hace 8 días ya no se muestra');
    assert.equal(lista[0].entrega_error, '63016');
    assert.equal(lista[0].name, 'Ana Pérez');

    const a2 = await saliente({ tipo: 'aviso', caso: 'C-0001' });
    await entregas.registrarEstado({ MessageSid: a2, MessageStatus: 'delivered' });
    lista = await entregas.avisosNoEntregados();
    assert.equal(lista.length, 0, 'un aviso posterior que llegó lo resuelve');
  });

  prueba('Configuración → WhatsApp resume las entregas, lista lo que no llegó y revisa las plantillas', async () => {
    const estados = ['read', 'delivered', 'undelivered', 'sent'];
    for (const e of estados) await entregas.registrarEstado({ MessageSid: await saliente({ tipo: 'aviso', caso: 'C-1' }), MessageStatus: e, ErrorCode: e === 'undelivered' ? '63016' : undefined });
    await entregas.registrarEstado({ MessageSid: await saliente(), MessageStatus: 'delivered' });
    await logMessage(A, 'out', 'sin sid');   // mensajes de antes (o simulados): no cuentan

    process.env.TWILIO_CONTENT_SID_CASO_CREADO = 'HXmarketing';
    process.env.TWILIO_CONTENT_SID_CASO_AVANCE = 'HXaprobada';
    process.env.AVISO_EQUIPO_CONTENT_SID = 'HXnoexiste';
    notifier.usarClienteTwilio(twilioFalso());

    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRoutes);
    const servidor = await new Promise(ok => { const x = app.listen(0, () => ok(x)); });
    try {
      const r = await fetch(`http://127.0.0.1:${servidor.address().port}/api/admin/whatsapp`, { headers: { 'x-admin-key': process.env.ADMIN_API_KEY } });
      assert.equal(r.status, 200);
      const d = await r.json();
      assert.deepEqual(d.resumen.aviso, { tipo: 'aviso', enviados: 4, entregados: 2, leidos: 1, no_llegaron: 1, sin_confirmar: 1 });
      assert.equal(d.resumen.respuesta.enviados, 1);
      assert.equal(d.resumen.respuesta.entregados, 1);
      assert.equal(d.fallas.length, 1);
      assert.equal(d.fallas[0].entrega_error, '63016');
      const p = Object.fromEntries(d.plantillas.map(x => [x.clave, x]));
      assert.equal(p.caso_avance.estado, 'approved');
      assert.equal(p.caso_avance.categoria, 'UTILITY');
      assert.match(p.caso_avance.texto, /su caso \{\{2\}\}/);
      assert.equal(p.caso_creado.categoria, 'MARKETING');
      assert.equal(p.aviso_equipo.estado, 'error');
      assert.equal(p.aviso_equipo.error, 'Twilio no encuentra esta plantilla');
      assert.ok(!JSON.stringify(d).includes(process.env.ADMIN_API_KEY));
    } finally { await new Promise(ok => servidor.close(ok)); }
  });

  prueba('sin plantillas configuradas lo dice, sin consultar a Twilio', async () => {
    const p = await notifier.plantillasWhatsApp();
    assert.deepEqual(p.map(x => x.estado), ['sin_configurar', 'sin_configurar', 'sin_configurar']);
  });

  prueba('el aviso al equipo figura desactivado mientras no haya números del equipo', async () => {
    const antes = process.env.AVISO_EQUIPO_WHATSAPP;
    try {
      delete process.env.AVISO_EQUIPO_WHATSAPP;
      let equipo = (await notifier.plantillasWhatsApp()).find(x => x.clave === 'aviso_equipo');
      assert.equal(equipo.activo, false);
      assert.deepEqual(await notifier.avisarEquipo('prueba'), { ok: false, skipped: true }, 'no envía nada');

      process.env.AVISO_EQUIPO_WHATSAPP = 'no-es-numero';
      equipo = (await notifier.plantillasWhatsApp()).find(x => x.clave === 'aviso_equipo');
      assert.equal(equipo.activo, false, 'un valor que no es número no lo activa');

      process.env.AVISO_EQUIPO_WHATSAPP = '+51 987 654 321';
      const lista = await notifier.plantillasWhatsApp();
      assert.equal(lista.find(x => x.clave === 'aviso_equipo').activo, true);
      assert.ok(lista.filter(x => x.clave !== 'aviso_equipo').every(x => !('activo' in x)), 'solo el aviso al equipo lo lleva');
    } finally {
      if (antes === undefined) delete process.env.AVISO_EQUIPO_WHATSAPP; else process.env.AVISO_EQUIPO_WHATSAPP = antes;
    }
  });
});
