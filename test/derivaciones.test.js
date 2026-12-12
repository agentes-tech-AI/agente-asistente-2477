// Pruebas de lo que pasa cuando el cliente necesita a una persona o escribe de más:
// el límite de mensajes no pierde mensajes, la derivación avisa al equipo, el asistente no repite
// el aviso a cada línea y el panel muestra y cierra los pendientes. Necesitan PostgreSQL (ver test/apoyo-bd.js).
Object.assign(process.env, {
  NODE_ENV: 'test', TYPING_DELAY_MS: '0', REDIS_URL: '', AZURE_FOUNDRY_API_KEY: '', NLU_IA: '1',
  NOTIFICACIONES_DRY_RUN: '1', TWILIO_WHATSAPP_NUMBER: 'whatsapp:+10000000000',
  ADMIN_API_KEY: 'clave-de-prueba-panel', AVISO_EQUIPO_WHATSAPP: '+51900000001', ESPERA_AVISO_MINUTOS: '30',
});

// Límite de mensajes simulado (sin Redis): cada prueba decide si el mensaje pasa o no
const limite = { respuesta: { allowed: true }, avisos: new Set() };
const rutaLimitador = require.resolve('../src/services/rateLimiter');
require.cache[rutaLimitador] = { id: rutaLimitador, filename: rutaLimitador, loaded: true, exports: {
  checkLimit: async () => limite.respuesta,
  typingDelay: async () => {},
  primerAvisoDeLimite: async (phone, motivo) => {
    const k = motivo + phone;
    if (limite.avisos.has(k)) return false;
    limite.avisos.add(k);
    return true;
  },
} };

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { iniciarBaseDePrueba } = require('./apoyo-bd');
const db = require('../src/data/database');
const ai = require('../src/services/aiService');
const { handleMessage } = require('../src/handlers/messageHandler');
const adminRoutes = require('../src/routes/admin');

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

// Avisos al equipo enviados durante la prueba (en simulación, notifier los escribe en la consola)
let avisosEquipo = [];
function prueba(nombre, fn) {
  test(nombre, async t => {
    if (!bd) return t.skip('sin PostgreSQL: ver test/apoyo-bd.js');
    await db.execute('TRUNCATE conversations, tickets, casos, messages RESTART IDENTITY');
    ai.__setClientParaPruebas(null);
    limite.respuesta = { allowed: true };
    limite.avisos.clear();
    avisosEquipo = [];
    const log = console.log;
    console.log = (...a) => { if (String(a[0]).startsWith('[AVISO-EQUIPO]')) avisosEquipo.push(a.join(' ')); else log(...a); };
    try { await fn(); } finally { console.log = log; }
  });
}

const A = 'whatsapp:+51911111111';
const chat = phone => texto => handleMessage(phone, texto, {});
const conversacion = phone => db.queryOne('SELECT * FROM conversations WHERE phone=$1', [phone]);
const entrantes = async phone => (await db.query("SELECT body FROM messages WHERE phone=$1 AND direction='in' ORDER BY id", [phone])).map(m => m.body);
const esperar = () => new Promise(ok => setImmediate(ok));   // el aviso al equipo no detiene la respuesta

async function registrar(phone, { name = 'Ana Pérez', email = 'ana@correo.pe', num = 'RTD-0001' } = {}) {
  await db.execute(
    `INSERT INTO conversations (phone,name,email,state,context,ticket_number,contact_phone) VALUES ($1,$2,$3,'menu',$4,$5,'+51911111111')`,
    [phone, name, email, JSON.stringify({ ticket: num, email }), num]);
  await db.execute(`INSERT INTO tickets (ticket_number,phone,name,email) VALUES ($1,$2,$3,$4)`, [num, phone, name, email]);
}

async function llamar(ruta, { metodo = 'GET', datos } = {}) {
  const r = await fetch(base + ruta, {
    method: metodo, headers: { 'Content-Type': 'application/json', 'x-admin-key': process.env.ADMIN_API_KEY },
    body: datos ? JSON.stringify(datos) : undefined,
  });
  return { status: r.status, cuerpo: await r.json() };
}

// ─────────────────────────────────────────────────────────────
describe('Límite de mensajes', () => {
  prueba('un mensaje sobre el límite por minuto se guarda y el aviso sale una sola vez', async () => {
    await registrar(A);
    limite.respuesta = { allowed: false, reason: 'min' };
    const r = await chat(A)('hola, sigo esperando');
    assert.match(r, /un solo mensaje/);
    assert.equal(await chat(A)('¿me escuchan?'), null);
    assert.deepEqual(await entrantes(A), ['hola, sigo esperando', '¿me escuchan?']);
    assert.equal((await conversacion(A)).espera_motivo, null, 'el límite por minuto no deriva a una persona');
  });

  prueba('al superar el límite del día queda pendiente para el equipo y se ofrece el correo', async () => {
    await registrar(A);
    limite.respuesta = { allowed: false, reason: 'day' };
    const r = await chat(A)('necesito ayuda con mi disco');
    assert.match(r, /Recibimos todos sus mensajes/);
    assert.match(r, /contacto@recuperotusdatos\.com/);
    assert.deepEqual(await entrantes(A), ['necesito ayuda con mi disco']);
    assert.equal((await conversacion(A)).espera_motivo, 'limite');
    await esperar();
    assert.equal(avisosEquipo.length, 1);
  });
});

// ─────────────────────────────────────────────────────────────
describe('Derivación a una persona', () => {
  prueba('pedir un especialista avisa al equipo una vez y ofrece el correo', async () => {
    await registrar(A);
    const r = await chat(A)('quiero hablar con un especialista');
    assert.match(r, /Atención por especialista/);
    assert.match(r, /ya avisamos a nuestro equipo/);
    assert.match(r, /contacto@recuperotusdatos\.com/);
    const c = await conversacion(A);
    assert.equal(c.state, 'waiting');
    assert.equal(c.espera_motivo, 'especialista');
    assert.ok(c.espera_desde);
    await esperar();
    assert.equal(avisosEquipo.length, 1);
    assert.ok(!avisosEquipo[0].includes('911111111'), 'el registro no muestra el número del equipo ni del cliente');

    // Pedirlo de nuevo no vuelve a avisar ni reinicia el tiempo de espera
    await chat(A)('menú');
    await chat(A)('quiero hablar con una persona');
    await esperar();
    assert.equal(avisosEquipo.length, 1);
    assert.equal(String((await conversacion(A)).espera_desde), String(c.espera_desde));
  });

  prueba('en espera, los mensajes se guardan sin repetir el aviso y «menú» vuelve al asistente', async () => {
    await registrar(A);
    await chat(A)('quiero hablar con un especialista');
    assert.equal(await chat(A)('hola'), null);
    assert.equal(await chat(A)('sigo esperando'), null);
    assert.equal(await chat(A)('quiero hablar con un especialista'), null, 'pedirlo otra vez no repite el mensaje');
    assert.deepEqual((await entrantes(A)).slice(-3), ['hola', 'sigo esperando', 'quiero hablar con un especialista']);
    await esperar();
    assert.equal(avisosEquipo.length, 1, 'un solo aviso al equipo');
    const r = await chat(A)('menú');
    assert.ok(r, 'el cliente puede volver al menú');
    assert.equal((await conversacion(A)).state, 'menu');
    assert.equal((await conversacion(A)).espera_motivo, 'especialista', 'sigue pendiente hasta que el equipo lo atienda');
  });

  prueba('en espera, una pregunta concreta se sigue respondiendo', async () => {
    await registrar(A);
    await chat(A)('quiero hablar con un especialista');
    const r = await chat(A)('¿qué servicios tienen?');
    assert.ok(r && r.length > 20);
  });
});

// ─────────────────────────────────────────────────────────────
describe('Panel: clientes que esperan a una persona', () => {
  prueba('Inicio y el contador los muestran; «Marcar atendida» los saca y el asistente vuelve a responder', async () => {
    await registrar(A);
    await chat(A)('quiero hablar con un especialista');
    await chat(A)('es por mi disco externo');

    let r = await llamar('/contadores');
    assert.equal(r.cuerpo.derivaciones_pendientes, 1);
    r = await llamar('/stats');
    assert.equal(r.status, 200);
    const [d] = r.cuerpo.atencion.derivaciones;
    assert.equal(d.phone, A);
    assert.equal(d.name, 'Ana Pérez');
    assert.equal(d.espera_motivo, 'especialista');
    assert.equal(d.ultimo_mensaje, 'es por mi disco externo');

    r = await llamar('/conversations/' + encodeURIComponent(A) + '/atendida', { metodo: 'POST', datos: {} });
    assert.equal(r.status, 200);
    const c = await conversacion(A);
    assert.equal(c.state, 'menu');
    assert.equal(c.espera_motivo, null);
    assert.equal((await llamar('/contadores')).cuerpo.derivaciones_pendientes, 0);
    assert.equal((await llamar('/stats')).cuerpo.atencion.derivaciones.length, 0);
    assert.ok(await chat(A)('hola'), 'el asistente responde de nuevo');
  });

  prueba('«Marcar atendida» de una conversación que no existe responde 404', async () => {
    const r = await llamar('/conversations/' + encodeURIComponent('whatsapp:+51900000099') + '/atendida', { metodo: 'POST', datos: {} });
    assert.equal(r.status, 404);
  });

  prueba('al actualizar, quien ya esperaba a un especialista pasa a pendientes una sola vez', async () => {
    await registrar(A);
    await db.execute("UPDATE conversations SET state='waiting' WHERE phone=$1", [A]);
    await db.execute("INSERT INTO messages (phone,direction,body) VALUES ($1,'out','👨‍💻 *Atención por especialista*\\n\\nEstimado/a')", [A]);
    await db.execute("DELETE FROM migraciones_datos WHERE nombre='derivaciones-pendientes-2026-12'");
    await db.initSchema();
    assert.equal((await conversacion(A)).espera_motivo, 'especialista');
    // Ya atendido y otra vez en espera (por ejemplo, por una cotización): un nuevo arranque no lo vuelve a marcar
    await llamar('/conversations/' + encodeURIComponent(A) + '/atendida', { metodo: 'POST', datos: {} });
    await db.execute("UPDATE conversations SET state='waiting' WHERE phone=$1", [A]);
    await db.initSchema();
    assert.equal((await conversacion(A)).espera_motivo, null);
  });

  prueba('la lista de Conversaciones indica quién espera a una persona', async () => {
    await registrar(A);
    await chat(A)('quiero hablar con un especialista');
    const r = await llamar('/conversations?q=' + encodeURIComponent('+51911111111'));
    assert.equal(r.cuerpo[0].espera_motivo, 'especialista');
  });
});
