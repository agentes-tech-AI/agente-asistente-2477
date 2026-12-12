// Pruebas de la cola de mensajes (mejora 9): el webhook confirma al instante, descarta lo que Twilio
// entrega dos veces, agrupa las ráfagas en un solo turno, responde un turno a la vez por conversación,
// reintenta los envíos que fallan por un problema pasajero y, si no puede responder, avisa.
// Las que usan PostgreSQL se omiten sin base de pruebas (ver test/apoyo-bd.js).
Object.assign(process.env, {
  NODE_ENV: 'test', TYPING_DELAY_MS: '0', REDIS_URL: '', AZURE_FOUNDRY_API_KEY: '',
  NOTIFICACIONES_DRY_RUN: '1', TWILIO_WHATSAPP_NUMBER: 'whatsapp:+10000000000', PROCESAMIENTO_ASINCRONO: '1',
});
delete process.env.WEBSITE_HOSTNAME;   // sin Azure no se valida la firma de Twilio

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const { iniciarBaseDePrueba } = require('./apoyo-bd');
const db = require('../src/data/database');
const ai = require('../src/services/aiService');
const { handleMessage } = require('../src/handlers/messageHandler');
const { crearCola, avisoDeFalla, unirRafaga, dividirMensaje, esPasajero } = require('../src/services/colaMensajes');
const { crearWebhook } = require('../src/routes/webhook');
const { indicarEscribiendo } = require('../src/services/notifier');

describe('Ráfagas y mensajes largos (sin base de datos)', () => {
  test('un saludo suelto no se suma a lo que el cliente pide', () => {
    assert.equal(unirRafaga(['hola', 'quiero cotizar un disco']), 'quiero cotizar un disco');
    assert.equal(unirRafaga(['Buenas tardes', '2']), '2');
    assert.equal(unirRafaga(['tengo un disco', 'no enciende']), 'tengo un disco\nno enciende');
    assert.equal(unirRafaga(['hola', 'buenas tardes']), 'buenas tardes');
    assert.equal(unirRafaga(['', 'mi caso']), 'mi caso');
    assert.equal(unirRafaga(['']), '');
  });

  test('un texto de más de 1.600 caracteres se envía en partes, cortando entre párrafos', () => {
    assert.deepEqual(dividirMensaje('corto'), ['corto']);
    const parrafos = Array.from({ length: 12 }, (_, i) => `Párrafo ${i}: ` + 'x'.repeat(280));
    const partes = dividirMensaje(parrafos.join('\n\n'));
    assert.ok(partes.length >= 2);
    assert.ok(partes.every(p => p.length <= 1600));
    assert.ok(partes.every(p => p.startsWith('Párrafo')), 'cada parte empieza en un párrafo');
    assert.equal(partes.join('\n\n'), parrafos.join('\n\n'));
    assert.ok(dividirMensaje('y'.repeat(4000)).every(p => p.length <= 1600));
  });

  test('solo se reintentan los errores pasajeros de Twilio', () => {
    assert.equal(esPasajero(Object.assign(new Error('caído'), { status: 503 })), true);
    assert.equal(esPasajero(Object.assign(new Error('muchas'), { status: 429 })), true);
    assert.equal(esPasajero(new Error('ECONNRESET')), true);
    assert.equal(esPasajero(Object.assign(new Error('fuera de la ventana de 24 h'), { status: 400 })), false);
  });
});

let bd = null;
before(async () => {
  bd = await iniciarBaseDePrueba();
  if (bd) await db.initSchema();
});
after(async () => {
  if (!bd) return;
  await db.getPool().end();
  await bd.detener();
});

const A = 'whatsapp:+51911111111';
const B = 'whatsapp:+51922222222';
const sid = () => 'SM' + crypto.randomBytes(16).toString('hex');
const pausa = ms => new Promise(ok => setTimeout(ok, ms));

// Cola con tiempos cortos y dependencias simuladas que anotan lo que pasa
function colaDePrueba(opciones = {}) {
  const reg = { procesados: [], enviados: [], fallas: [], escribiendo: [], enCurso: 0, maxEnCurso: 0 };
  const cola = crearCola({
    agruparMs: 80, esperaMaxMs: 400, esperasReintento: [10, 10],
    procesar: async (phone, texto, meta) => {
      reg.enCurso++; reg.maxEnCurso = Math.max(reg.maxEnCurso, reg.enCurso);
      try {
        reg.procesados.push({ phone, texto, mensajes: meta.mensajes });
        return opciones.procesar ? await opciones.procesar(phone, texto, meta) : `respuesta a: ${texto}`;
      } finally { reg.enCurso--; }
    },
    enviar: opciones.enviar || (async (to, texto, from) => { reg.enviados.push({ to, texto, from }); }),
    escribiendo: async (phone, s) => { reg.escribiendo.push(s); },
    alFallar: async (phone, err) => { reg.fallas.push({ phone, error: err.message }); },
  });
  return { cola, reg };
}

// Espera a que la cola termine todos sus turnos
async function hastaQueTermine(cola, maxMs = 3000) {
  const fin = Date.now() + maxMs;
  await pausa(20);
  while (cola.ocupada()) {
    if (Date.now() > fin) throw new Error('la cola no terminó a tiempo');
    await pausa(20);
  }
}

// Servidor con el webhook, como en src/index.js
async function servidorWebhook(cola, handler = handleMessage) {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(crearWebhook({ handleMessage: handler, cola }));
  const servidor = await new Promise(ok => { const s = app.listen(0, () => ok(s)); });
  const url = `http://127.0.0.1:${servidor.address().port}/webhook`;
  const enviarWebhook = async (campos) => {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: 'whatsapp:+14155550000', ...campos }) });
    return { estado: r.status, cuerpo: await r.text() };
  };
  return { enviarWebhook, cerrar: () => new Promise(ok => servidor.close(ok)) };
}

const filas = phone => db.query('SELECT * FROM mensajes_entrantes WHERE phone=$1 ORDER BY id', [phone]);

function prueba(nombre, fn) {
  test(nombre, async t => {
    if (!bd) return t.skip('sin PostgreSQL: ver test/apoyo-bd.js');
    await db.execute('TRUNCATE conversations, tickets, casos, messages, mensajes_entrantes RESTART IDENTITY');
    ai.__setClientParaPruebas(null);
    await fn();
  });
}

describe('Webhook con cola', () => {
  prueba('confirma a Twilio con una respuesta vacía y agrupa la ráfaga en un solo turno', async () => {
    const { cola, reg } = colaDePrueba();
    const w = await servidorWebhook(cola);
    try {
      const s1 = sid(), s2 = sid();
      const r1 = await w.enviarWebhook({ From: A, Body: 'tengo un disco', MessageSid: s1 });
      const r2 = await w.enviarWebhook({ From: A, Body: 'no enciende', MessageSid: s2 });
      assert.equal(r1.estado, 200);
      assert.match(r1.cuerpo, /<Response\s*\/>/);
      assert.match(r2.cuerpo, /<Response\s*\/>/);
      assert.equal(reg.procesados.length, 0, 'todavía no se respondió: espera por si sigue escribiendo');

      await hastaQueTermine(cola);
      assert.equal(reg.procesados.length, 1);
      assert.equal(reg.procesados[0].texto, 'tengo un disco\nno enciende');
      assert.deepEqual(reg.procesados[0].mensajes, ['tengo un disco', 'no enciende']);
      assert.deepEqual(reg.enviados, [{ to: A, texto: 'respuesta a: tengo un disco\nno enciende', from: 'whatsapp:+14155550000' }]);
      assert.deepEqual(reg.escribiendo, [s1, s2]);

      const guardados = await filas(A);
      assert.deepEqual(guardados.map(f => f.estado), ['listo', 'listo']);
      assert.ok(guardados.every(f => f.body === null), 'el texto no se conserva en la cola');
    } finally { cola.detener(); await w.cerrar(); }
  });

  prueba('un mensaje que Twilio entrega dos veces se responde una sola vez', async () => {
    const { cola, reg } = colaDePrueba();
    const w = await servidorWebhook(cola);
    try {
      const s = sid();
      await w.enviarWebhook({ From: A, Body: 'hola', MessageSid: s });
      const repetido = await w.enviarWebhook({ From: A, Body: 'hola', MessageSid: s });
      assert.match(repetido.cuerpo, /<Response\s*\/>/);
      await hastaQueTermine(cola);
      assert.equal(reg.procesados.length, 1);
      assert.equal(reg.enviados.length, 1);
      assert.equal((await filas(A)).length, 1);
    } finally { cola.detener(); await w.cerrar(); }
  });

  prueba('cada conversación se responde por separado', async () => {
    const { cola, reg } = colaDePrueba();
    try {
      await cola.recibir({ sid: sid(), phone: A, texto: 'mensaje de A' });
      await cola.recibir({ sid: sid(), phone: B, texto: 'mensaje de B' });
      await hastaQueTermine(cola);
      assert.deepEqual(reg.enviados.map(e => e.to).sort(), [A, B]);
      assert.equal(reg.enviados.find(e => e.to === B).texto, 'respuesta a: mensaje de B');
    } finally { cola.detener(); }
  });

  prueba('lo que llega mientras se responde va en el turno siguiente, nunca en paralelo', async () => {
    let soltar;
    const compuerta = new Promise(ok => { soltar = ok; });
    let primero = true;
    const { cola, reg } = colaDePrueba({
      procesar: async (phone, texto) => { if (primero) { primero = false; await compuerta; } return `ok: ${texto}`; },
    });
    try {
      await cola.recibir({ sid: sid(), phone: A, texto: 'primero' });
      const fin = Date.now() + 2000;
      while (!reg.procesados.length && Date.now() < fin) await pausa(10);
      assert.equal(reg.procesados.length, 1, 'el primer turno empezó');

      await cola.recibir({ sid: sid(), phone: A, texto: 'segundo' });
      await pausa(150);
      assert.equal(reg.procesados.length, 1, 'el segundo espera a que termine el primero');
      soltar();
      await hastaQueTermine(cola);

      assert.deepEqual(reg.procesados.map(p => p.texto), ['primero', 'segundo']);
      assert.deepEqual(reg.enviados.map(e => e.texto), ['ok: primero', 'ok: segundo']);
      assert.equal(reg.maxEnCurso, 1);
    } finally { soltar(); cola.detener(); }
  });

  prueba('un envío que falla por un problema pasajero se reintenta', async () => {
    let fallos = 0;
    const enviados = [];
    const { cola, reg } = colaDePrueba({
      enviar: async (to, texto) => {
        if (fallos++ < 2) throw Object.assign(new Error('Twilio no responde'), { status: 503 });
        enviados.push(texto);
      },
    });
    try {
      await cola.recibir({ sid: sid(), phone: A, texto: 'hola' });
      await hastaQueTermine(cola);
      assert.equal(fallos, 3);
      assert.deepEqual(enviados, ['respuesta a: hola']);
      assert.equal(reg.fallas.length, 0);
      assert.equal((await filas(A))[0].estado, 'listo');
    } finally { cola.detener(); }
  });

  prueba('si Twilio rechaza la respuesta, no se insiste y se avisa de la falla', async () => {
    let intentos = 0;
    const { cola, reg } = colaDePrueba({
      enviar: async () => { intentos++; throw Object.assign(new Error('fuera de la ventana de 24 h'), { status: 400 }); },
    });
    try {
      await cola.recibir({ sid: sid(), phone: A, texto: 'hola' });
      await hastaQueTermine(cola);
      assert.equal(intentos, 1);
      assert.deepEqual(reg.fallas, [{ phone: A, error: 'fuera de la ventana de 24 h' }]);
      const [fila] = await filas(A);
      assert.equal(fila.estado, 'error');
      assert.match(fila.error, /ventana/);
    } finally { cola.detener(); }
  });

  prueba('si el asistente falla, no se reintenta el turno y se avisa de la falla', async () => {
    const { cola, reg } = colaDePrueba({ procesar: async () => { throw new Error('la base no responde'); } });
    try {
      await cola.recibir({ sid: sid(), phone: A, texto: 'hola' });
      await hastaQueTermine(cola);
      assert.equal(reg.procesados.length, 1);
      assert.equal(reg.enviados.length, 0);
      assert.deepEqual(reg.fallas, [{ phone: A, error: 'la base no responde' }]);
      assert.equal((await filas(A))[0].estado, 'error');
    } finally { cola.detener(); }
  });

  prueba('al arrancar retoma los mensajes que quedaron sin responder', async () => {
    await db.execute(`INSERT INTO mensajes_entrantes (message_sid, phone, body) VALUES ($1,$2,'pendiente 1'), ($3,$2,'pendiente 2')`, [sid(), A, sid()]);
    // Turno interrumpido por un reinicio hace 5 minutos: se vuelve a intentar
    await db.execute(`INSERT INTO mensajes_entrantes (message_sid, phone, body, estado, intentos, tomado_en)
                      VALUES ($1,$2,'a medias','procesando',1, NOW() - INTERVAL '5 minutes')`, [sid(), B]);
    const { cola, reg } = colaDePrueba();
    try {
      await cola.iniciar(60000);
      await hastaQueTermine(cola);
      assert.deepEqual(reg.enviados.map(e => e.texto).sort(), ['respuesta a: a medias', 'respuesta a: pendiente 1\npendiente 2']);
      assert.ok((await db.query('SELECT estado FROM mensajes_entrantes')).every(f => f.estado === 'listo'));
    } finally { cola.detener(); }
  });

  prueba('un turno interrumpido dos veces no se repite: se avisa de la falla', async () => {
    await db.execute(`INSERT INTO mensajes_entrantes (message_sid, phone, body, estado, intentos, tomado_en)
                      VALUES ($1,$2,'otra vez','procesando',2, NOW() - INTERVAL '5 minutes')`, [sid(), A]);
    const { cola, reg } = colaDePrueba();
    try {
      await cola.iniciar(60000);
      await hastaQueTermine(cola);
      assert.equal(reg.procesados.length, 0);
      assert.equal(reg.fallas.length, 1);
      assert.equal((await filas(A))[0].estado, 'error');
    } finally { cola.detener(); }
  });

  prueba('con PROCESAMIENTO_ASINCRONO=0 responde en la misma petición, como antes', async () => {
    const { cola, reg } = colaDePrueba();
    const w = await servidorWebhook(cola, async (phone, texto) => `directo: ${texto}`);
    process.env.PROCESAMIENTO_ASINCRONO = '0';
    try {
      const r = await w.enviarWebhook({ From: A, Body: 'hola', MessageSid: sid() });
      assert.match(r.cuerpo, /<Message>directo: hola<\/Message>/);
      assert.equal((await filas(A)).length, 0);
      assert.equal(reg.procesados.length, 0);
    } finally { process.env.PROCESAMIENTO_ASINCRONO = '1'; cola.detener(); await w.cerrar(); }
  });

  prueba('si la cola no puede guardar el mensaje, responde en la misma petición', async () => {
    const colaRota = { recibir: async () => { throw new Error('la base todavía arranca'); } };
    const w = await servidorWebhook(colaRota, async (phone, texto) => `directo: ${texto}`);
    const error = console.error;
    console.error = () => {};
    try {
      const r = await w.enviarWebhook({ From: A, Body: 'hola', MessageSid: sid() });
      assert.match(r.cuerpo, /<Message>directo: hola<\/Message>/);
    } finally { console.error = error; await w.cerrar(); }
  });
});

describe('Cola con el asistente real', () => {
  async function registrar(phone) {
    await db.execute(
      `INSERT INTO conversations (phone,name,email,state,context,ticket_number,contact_phone) VALUES ($1,'Ana Pérez','ana@correo.pe','menu',$2,'RTD-0001','+51911111111')`,
      [phone, JSON.stringify({ ticket: 'RTD-0001', email: 'ana@correo.pe' })]);
    await db.execute(`INSERT INTO tickets (ticket_number,phone,name,email) VALUES ('RTD-0001',$1,'Ana Pérez','ana@correo.pe')`, [phone]);
  }

  prueba('«hola» + «2» responde la opción 2 una sola vez y guarda los dos mensajes', async () => {
    await registrar(A);
    const enviados = [];
    const cola = crearCola({ agruparMs: 80, esperaMaxMs: 400, procesar: handleMessage, enviar: async (to, t) => { enviados.push(t); } });
    try {
      await cola.recibir({ sid: sid(), phone: A, texto: 'hola' });
      await cola.recibir({ sid: sid(), phone: A, texto: '2' });
      await hastaQueTermine(cola);
      assert.equal(enviados.length, 1);
      assert.match(enviados[0], /disponib/i);
      const msgs = await db.query('SELECT direction, body FROM messages WHERE phone=$1 ORDER BY id', [A]);
      assert.deepEqual(msgs.map(m => `${m.direction}:${m.direction === 'in' ? m.body : ''}`), ['in:hola', 'in:2', 'out:']);
      assert.equal(msgs[2].body, enviados[0]);
    } finally { cola.detener(); }
  });

  prueba('el nombre y el correo en líneas separadas completan el registro', async () => {
    const chat = t => handleMessage(A, t, {});
    await chat('hola');   // bienvenida: pide el nombre
    const r = await handleMessage(A, 'Ana Pérez\nana@correo.pe', { mensajes: ['Ana Pérez', 'ana@correo.pe'] });
    assert.match(r, /Ana Pérez/);
    assert.match(r, /ana@correo\.pe/);
    const c = await db.queryOne('SELECT name, state FROM conversations WHERE phone=$1', [A]);
    assert.equal(c.name, 'Ana Pérez');
    assert.equal(c.state, 'welcome_confirm');
  });

  prueba('la IA no recibe en el historial los mensajes que está respondiendo', async () => {
    await registrar(A);
    await db.execute(`INSERT INTO messages (phone,direction,body) VALUES ($1,'in','mensaje viejo'),($1,'out','respuesta vieja')`, [A]);
    process.env.AZURE_FOUNDRY_API_KEY = 'clave-falsa';
    process.env.AZURE_FOUNDRY_ENDPOINT = 'https://ejemplo.invalid';
    process.env.NLU_IA = '0';
    const vistos = [];
    ai.__setClientParaPruebas({ chat: { completions: { create: async ({ messages }) => {
      vistos.push(messages.filter(m => m.role !== 'system').map(m => m.content));
      return { choices: [{ message: { content: 'Le ayudo con eso.' } }] };
    } } } });
    try {
      const r = await handleMessage(A, '¿atienden sábados?\n¿y domingos?', { mensajes: ['¿atienden sábados?', '¿y domingos?'] });
      assert.ok(r);
      assert.ok(vistos.length >= 1, 'se consultó a la IA');
      const contenido = vistos[vistos.length - 1];
      assert.ok(contenido.includes('mensaje viejo'), 'el historial anterior sí va');
      assert.equal(contenido.filter(c => c === '¿atienden sábados?' || c === '¿y domingos?').length, 0,
        'los mensajes del turno no se repiten como historial');
    } finally {
      process.env.AZURE_FOUNDRY_API_KEY = '';
      delete process.env.AZURE_FOUNDRY_ENDPOINT;
      delete process.env.NLU_IA;
      ai.__setClientParaPruebas(null);
    }
  });

  prueba('si no se pudo responder, la conversación aparece en Inicio y el cliente recibe una disculpa', async () => {
    await registrar(A);
    const enviados = [];
    await avisoDeFalla(async (to, t) => { enviados.push({ to, t }); })(A, new Error('falla'));
    const c = await db.queryOne('SELECT espera_motivo FROM conversations WHERE phone=$1', [A]);
    assert.equal(c.espera_motivo, 'falla');
    assert.equal(enviados.length, 1);
    assert.match(enviados[0].t, /problema técnico/);
    const [ultimo] = await db.query(`SELECT body FROM messages WHERE phone=$1 AND direction='out' ORDER BY id DESC LIMIT 1`, [A]);
    assert.equal(ultimo.body, enviados[0].t);
  });

  prueba('«escribiendo…» solo con un MessageSid válido y si el asistente va a responder', async () => {
    await registrar(A);
    const log = console.log;
    console.log = () => {};
    try {
      assert.equal(await indicarEscribiendo(A, 'no-es-un-sid'), false);
      assert.equal(await indicarEscribiendo(A, sid()), true);
      await db.execute(`UPDATE conversations SET state='waiting' WHERE phone=$1`, [A]);
      assert.equal(await indicarEscribiendo(A, sid()), false, 'esperando a una persona: el asistente no responde');
    } finally { console.log = log; }
  });
});
