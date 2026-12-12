// Pruebas de la API del panel (/api/admin): búsqueda, filtros, paginación, ficha del caso,
// casos duplicados por solicitud e indicadores de Inicio. Necesitan PostgreSQL (ver test/apoyo-bd.js).
Object.assign(process.env, {
  NODE_ENV: 'test', REDIS_URL: '', AZURE_FOUNDRY_API_KEY: '', NOTIFICACIONES_DRY_RUN: '1',
  TWILIO_WHATSAPP_NUMBER: 'whatsapp:+10000000000', ADMIN_API_KEY: 'clave-de-prueba-panel',
});

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { iniciarBaseDePrueba } = require('./apoyo-bd');
const db = require('../src/data/database');
const adminRoutes = require('../src/routes/admin');

let bd = null, servidor = null, base = '';
before(async () => {
  bd = await iniciarBaseDePrueba();
  if (!bd) return;
  await db.initSchema();
  const app = express();
  app.use(express.json({ limit: '10mb' }));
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

async function llamar(ruta, { metodo = 'GET', datos, clave = process.env.ADMIN_API_KEY } = {}) {
  const r = await fetch(base + ruta, {
    method: metodo, headers: { 'Content-Type': 'application/json', 'x-admin-key': clave },
    body: datos ? JSON.stringify(datos) : undefined,
  });
  return { status: r.status, total: r.headers.get('X-Total-Count'), cuerpo: await r.json() };
}

function prueba(nombre, fn) {
  test(nombre, async t => {
    if (!bd) return t.skip('sin PostgreSQL: ver test/apoyo-bd.js');
    await db.execute('TRUNCATE conversations, tickets, casos, messages RESTART IDENTITY');
    await fn();
  });
}

async function solicitud(num, { phone = 'whatsapp:+51911111111', name = 'Ana Pérez', status = 'abierto', diasAtras = 0 } = {}) {
  await db.execute(`INSERT INTO tickets (ticket_number,phone,name,email,summary,status,contact_phone,created_at)
    VALUES ($1,$2,$3,'ana@correo.pe','Dispositivo: Disco duro externo | Problema: No enciende | Urgencia: 🔴 Urgente',$4,NULL,NOW() - ($5 || ' days')::interval)`,
    [num, phone, name, status, String(diasAtras)]);
}
async function caso(num, { ticket = null, phone = '+51911111111', name = 'Ana Pérez', status = 'en_revision', pago = null,
  technician = 'Carlos', diasAtras = 0, device = 'Disco Seagate' } = {}) {
  await db.execute(`INSERT INTO casos (caso_number,ticket_number,phone,name,technician,status,pago,device,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW() - ($9 || ' days')::interval,NOW() - ($9 || ' days')::interval)`,
    [num, ticket, phone, name, technician, status, pago, device, String(diasAtras)]);
}

describe('Acceso', () => {
  prueba('sin la clave correcta responde 401', async () => {
    const r = await llamar('/casos', { clave: 'otra' });
    assert.equal(r.status, 401);
  });
});

describe('Casos: filtros, búsqueda y paginación', () => {
  prueba('devuelve el total en X-Total-Count y respeta limit/offset', async () => {
    for (let i = 1; i <= 5; i++) await caso(`CASO-000${i}`, { diasAtras: 10 - i });
    const r = await llamar('/casos?limit=2&offset=2');
    assert.equal(r.status, 200);
    assert.equal(r.total, '5');
    assert.deepEqual(r.cuerpo.map(c => c.caso_number), ['CASO-0003', 'CASO-0002']);
    assert.ok(!('evidencia_pago' in r.cuerpo[0]), 'la lista nunca trae la evidencia en base64');
  });

  prueba('sin parámetros mantiene el formato anterior (lista completa)', async () => {
    await caso('CASO-0001');
    const r = await llamar('/casos');
    assert.ok(Array.isArray(r.cuerpo));
    assert.equal(r.cuerpo.length, 1);
    assert.equal(typeof r.cuerpo[0].dias_abierto, 'number');
  });

  prueba('busca por cliente, equipo o número sin distinguir mayúsculas', async () => {
    await caso('CASO-0001', { name: 'María Torres', device: 'HDD Seagate' });
    await caso('CASO-0002', { name: 'Jorge Vílchez', device: 'SSD Kingston' });
    assert.deepEqual((await llamar('/casos?q=maría')).cuerpo.map(c => c.caso_number), ['CASO-0001']);
    assert.deepEqual((await llamar('/casos?q=kingston')).cuerpo.map(c => c.caso_number), ['CASO-0002']);
    assert.deepEqual((await llamar('/casos?q=caso-0002')).cuerpo.map(c => c.caso_number), ['CASO-0002']);
    assert.equal((await llamar('/casos?q=' + encodeURIComponent('%'))).cuerpo.length, 0, 'el % se busca literal');
  });

  prueba('vistas: activos, fuera de plazo, sin técnico, pago pendiente y listos', async () => {
    await caso('CASO-0001', { status: 'en_revision', pago: 'pagado', diasAtras: 1 });
    await caso('CASO-0002', { status: 'en_revision', pago: 'pendiente', diasAtras: 12 });
    await caso('CASO-0003', { status: 'no_iniciado', technician: 'Sin asignar' });
    await caso('CASO-0004', { status: 'listo_recoger', pago: 'pagado', diasAtras: 20 });
    await caso('CASO-0005', { status: 'en_revision', pago: 'cancelado' });
    const nums = async v => (await llamar('/casos?vista=' + v)).cuerpo.map(c => c.caso_number).sort();
    assert.deepEqual(await nums('activos'), ['CASO-0001', 'CASO-0002', 'CASO-0003']);
    assert.deepEqual(await nums('fuera_de_plazo'), ['CASO-0002']);
    assert.deepEqual(await nums('sin_tecnico'), ['CASO-0003']);
    assert.deepEqual(await nums('pago_pendiente'), ['CASO-0002', 'CASO-0003']);
    assert.deepEqual(await nums('listos'), ['CASO-0004']);
  });

  prueba('filtra por etapa, técnico y pago', async () => {
    await caso('CASO-0001', { status: 'en_revision', technician: 'Carlos', pago: 'pagado' });
    await caso('CASO-0002', { status: 'no_iniciado', technician: 'Lucía' });
    const nums = async q => (await llamar('/casos?' + q)).cuerpo.map(c => c.caso_number);
    assert.deepEqual(await nums('estado=no_iniciado'), ['CASO-0002']);
    assert.deepEqual(await nums('tecnico=Carlos'), ['CASO-0001']);
    assert.deepEqual(await nums('pago=sin'), ['CASO-0002']);
    assert.deepEqual(await nums('pago=pagado'), ['CASO-0001']);
  });
});

describe('Ficha del caso', () => {
  prueba('trae el caso, su solicitud, la conversación del cliente y sus otros casos', async () => {
    await solicitud('RTD-0001');
    await caso('CASO-0001', { ticket: 'RTD-0001' });
    await caso('CASO-0002', { ticket: null, phone: '+51911111111', device: 'USB' });
    await db.execute(`INSERT INTO conversations (phone,name,state) VALUES ('whatsapp:+51911111111','Ana Pérez','menu')`);
    for (let i = 1; i <= 205; i++) {
      await db.execute(`INSERT INTO messages (phone,direction,body,created_at) VALUES ('whatsapp:+51911111111','in',$1,NOW() - ($2 || ' minutes')::interval)`, [`mensaje ${i}`, String(300 - i)]);
    }
    const r = await llamar('/casos/CASO-0001');
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.caso.caso_number, 'CASO-0001');
    assert.equal(r.cuerpo.ticket.ticket_number, 'RTD-0001');
    assert.equal(r.cuerpo.conversacion.state, 'menu');
    assert.equal(r.cuerpo.mensajes.length, 200, 'como máximo los últimos 200');
    assert.equal(r.cuerpo.mensajes.at(-1).body, 'mensaje 205', 'en orden cronológico y con el más reciente al final');
    assert.deepEqual(r.cuerpo.otros_casos.map(c => c.caso_number), ['CASO-0002']);
    assert.equal(r.cuerpo.caso.tiene_evidencia, false);
  });

  prueba('sin solicitud usa el teléfono del caso para la conversación', async () => {
    await caso('CASO-0001', { ticket: null, phone: '+51922222222' });
    await db.execute(`INSERT INTO messages (phone,direction,body) VALUES ('whatsapp:+51922222222','in','hola')`);
    const r = await llamar('/casos/CASO-0001');
    assert.equal(r.cuerpo.telefono_chat, 'whatsapp:+51922222222');
    assert.equal(r.cuerpo.mensajes.length, 1);
  });

  prueba('caso inexistente responde 404', async () => {
    assert.equal((await llamar('/casos/CASO-9999')).status, 404);
  });

  prueba('los mensajes de una conversación larga son los más recientes', async () => {
    for (let i = 1; i <= 210; i++) {
      await db.execute(`INSERT INTO messages (phone,direction,body,created_at) VALUES ('whatsapp:+51933333333','in',$1,NOW() - ($2 || ' minutes')::interval)`, [`m${i}`, String(300 - i)]);
    }
    const r = await llamar('/messages/' + encodeURIComponent('whatsapp:+51933333333'));
    assert.equal(r.cuerpo.length, 200);
    assert.equal(r.cuerpo[0].body, 'm11');
    assert.equal(r.cuerpo.at(-1).body, 'm210');
  });
});

describe('Crear caso desde una solicitud', () => {
  prueba('una solicitud que ya tiene caso responde 409, salvo confirmar_duplicado', async () => {
    await solicitud('RTD-0001');
    const primero = await llamar('/casos', { metodo: 'POST', datos: { ticket_number: 'RTD-0001', name: 'Ana Pérez', phone: '+51911111111', device: 'Disco' } });
    assert.equal(primero.status, 200);
    assert.equal(primero.cuerpo.caso_number, 'CASO-0001');

    const repetido = await llamar('/casos', { metodo: 'POST', datos: { ticket_number: 'RTD-0001', name: 'Ana Pérez', phone: '+51911111111' } });
    assert.equal(repetido.status, 409);
    assert.equal(repetido.cuerpo.caso_existente, 'CASO-0001');
    assert.match(repetido.cuerpo.error, /ya tiene el caso CASO-0001/);

    const confirmado = await llamar('/casos', { metodo: 'POST', datos: { ticket_number: 'RTD-0001', name: 'Ana Pérez', phone: '+51911111111', confirmar_duplicado: true } });
    assert.equal(confirmado.status, 200);
    assert.equal(confirmado.cuerpo.caso_number, 'CASO-0002');
  });

  prueba('las solicitudes traen su caso para no ofrecer "Crear caso" de nuevo', async () => {
    await solicitud('RTD-0001');
    await solicitud('RTD-0002', { phone: 'whatsapp:+51944444444', name: 'Luis' });
    await caso('CASO-0001', { ticket: 'RTD-0001' });
    const r = await llamar('/tickets');
    const porNum = Object.fromEntries(r.cuerpo.map(t => [t.ticket_number, t]));
    assert.equal(porNum['RTD-0001'].caso_number, 'CASO-0001');
    assert.equal(porNum['RTD-0001'].casos_count, 1);
    assert.equal(porNum['RTD-0002'].caso_number, null);
    const sinCaso = await llamar('/tickets?sin_caso=1&estado=abierto');
    assert.deepEqual(sinCaso.cuerpo.map(t => t.ticket_number), ['RTD-0002']);
    assert.equal(sinCaso.total, '1');
  });

  prueba('editar un caso actualiza el celular solo si se envía', async () => {
    await caso('CASO-0001', { phone: '+51911111111', status: 'no_iniciado' });
    const datos = { technician: 'Carlos', status: 'no_iniciado', description: '', device: 'Disco', resumen: '', pago: null, name: 'Ana Pérez', ticket_number: null };
    await llamar('/casos/CASO-0001', { metodo: 'PUT', datos });
    assert.equal((await db.queryOne(`SELECT phone FROM casos WHERE caso_number='CASO-0001'`)).phone, '+51911111111');
    await llamar('/casos/CASO-0001', { metodo: 'PUT', datos: { ...datos, phone: '+51955555555' } });
    assert.equal((await db.queryOne(`SELECT phone FROM casos WHERE caso_number='CASO-0001'`)).phone, '+51955555555');
  });

  prueba('la regla de pago sigue vigente: no se avanza de etapa sin pago', async () => {
    await caso('CASO-0001', { status: 'no_iniciado', pago: 'pendiente' });
    const datos = { technician: 'Carlos', status: 'en_revision', description: '', device: 'Disco', resumen: '', pago: 'pendiente', name: 'Ana', ticket_number: null };
    const r = await llamar('/casos/CASO-0001', { metodo: 'PUT', datos });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.error, /Pagado/);
  });
});

describe('Entrega del equipo (etapa final «Entregado»)', () => {
  const datos = (status, pago = 'pagado', ticket_number = 'RTD-0001') =>
    ({ technician: 'Carlos', status, description: '', device: 'Disco Seagate', resumen: '', pago, name: 'Ana Pérez', ticket_number });

  prueba('la etapa «Entregado» existe y es la última', async () => {
    const r = await llamar('/estados');
    const entregado = r.cuerpo.find(e => e.nombre === 'entregado');
    assert.equal(entregado.label, 'Entregado');
    assert.equal(Math.max(...r.cuerpo.map(e => e.orden)), entregado.orden);
  });

  prueba('no se entrega sin el pago registrado como «Pagado»', async () => {
    await solicitud('RTD-0001', { status: 'en_proceso' });
    await caso('CASO-0001', { ticket: 'RTD-0001', status: 'listo_recoger', pago: 'pendiente' });
    const r = await llamar('/casos/CASO-0001', { metodo: 'PUT', datos: datos('entregado', 'pendiente') });
    assert.equal(r.status, 400);
    assert.match(r.cuerpo.error, /Pagado/);
    assert.equal((await db.queryOne(`SELECT entregado_at FROM casos WHERE caso_number='CASO-0001'`)).entregado_at, null);
  });

  prueba('entregar guarda la fecha, cierra la solicitud y envía la constancia al cliente', async () => {
    await solicitud('RTD-0001', { status: 'en_proceso' });
    await caso('CASO-0001', { ticket: 'RTD-0001', status: 'listo_recoger', pago: 'pagado', diasAtras: 10 });
    const r = await llamar('/casos/CASO-0001', { metodo: 'PUT', datos: datos('entregado') });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo.estado_cambiado, true);
    assert.equal(r.cuerpo.notificacion.ok, true);
    const c = await db.queryOne(`SELECT status, entregado_at FROM casos WHERE caso_number='CASO-0001'`);
    assert.equal(c.status, 'entregado');
    assert.ok(c.entregado_at, 'se guarda la fecha de entrega');
    assert.equal((await db.queryOne(`SELECT status FROM tickets WHERE ticket_number='RTD-0001'`)).status, 'cerrado');
    const aviso = await db.queryOne(`SELECT body FROM messages WHERE direction='out' ORDER BY id DESC LIMIT 1`);
    assert.match(aviso.body, /Equipo entregado/);
    assert.match(aviso.body, /CASO-0001/);
    // Los días del caso se cuentan hasta la entrega, no hasta hoy
    await db.execute(`UPDATE casos SET entregado_at = created_at + INTERVAL '3 days' WHERE caso_number='CASO-0001'`);
    const ficha = await llamar('/casos/CASO-0001');
    assert.equal(ficha.cuerpo.caso.dias_abierto, 3);
    assert.ok(ficha.cuerpo.caso.entregado_at);
  });

  prueba('la solicitud sigue en proceso mientras tenga otro caso sin entregar', async () => {
    await solicitud('RTD-0001', { status: 'en_proceso' });
    await caso('CASO-0001', { ticket: 'RTD-0001', status: 'listo_recoger', pago: 'pagado' });
    await caso('CASO-0002', { ticket: 'RTD-0001', status: 'en_revision', pago: 'pendiente' });
    await llamar('/casos/CASO-0001', { metodo: 'PUT', datos: datos('entregado') });
    assert.equal((await db.queryOne(`SELECT status FROM tickets WHERE ticket_number='RTD-0001'`)).status, 'en_proceso');
  });

  prueba('sacar un caso de «Entregado» borra la fecha y reabre la solicitud', async () => {
    await solicitud('RTD-0001', { status: 'cerrado' });
    await caso('CASO-0001', { ticket: 'RTD-0001', status: 'entregado', pago: 'pagado' });
    await db.execute(`UPDATE casos SET entregado_at = NOW() WHERE caso_number='CASO-0001'`);
    const r = await llamar('/casos/CASO-0001', { metodo: 'PUT', datos: datos('listo_recoger') });
    assert.equal(r.status, 200);
    assert.equal((await db.queryOne(`SELECT entregado_at FROM casos WHERE caso_number='CASO-0001'`)).entregado_at, null);
    assert.equal((await db.queryOne(`SELECT status FROM tickets WHERE ticket_number='RTD-0001'`)).status, 'en_proceso');
  });

  prueba('un caso entregado no cuenta como activo ni fuera de plazo y tiene su vista', async () => {
    await caso('CASO-0001', { status: 'entregado', pago: 'pagado', diasAtras: 20 });
    await db.execute(`UPDATE casos SET entregado_at = NOW() - INTERVAL '2 days' WHERE caso_number='CASO-0001'`);
    await caso('CASO-0002', { status: 'en_revision', pago: 'pagado', diasAtras: 9 });
    await caso('CASO-0003', { status: 'entregado', pago: 'pagado', diasAtras: 60 });
    await db.execute(`UPDATE casos SET entregado_at = NOW() - INTERVAL '40 days' WHERE caso_number='CASO-0003'`);
    const ids = r => r.cuerpo.map(c => c.caso_number);
    assert.deepEqual(ids(await llamar('/casos?vista=activos')), ['CASO-0002']);
    assert.deepEqual(ids(await llamar('/casos?vista=fuera_de_plazo')), ['CASO-0002']);
    assert.deepEqual(ids(await llamar('/casos?vista=entregados')), ['CASO-0001', 'CASO-0003'], 'del más reciente al más antiguo');
    const s = (await llamar('/stats')).cuerpo;
    assert.equal(s.indicadores.casos_activos, 1);
    assert.equal(s.indicadores.casos_fuera_de_plazo, 1);
    assert.equal(s.indicadores.casos_entregados_30d, 1, 'solo los entregados en los últimos 30 días');
    assert.equal(s.casos_pendientes, 1);
    assert.ok(!s.por_etapa.some(x => x.status === 'entregado'), 'el gráfico de etapas es del trabajo en curso');
  });
});

describe('Búsqueda global e indicadores', () => {
  prueba('buscar encuentra casos, solicitudes y conversaciones', async () => {
    await solicitud('RTD-0001', { name: 'Rosa Fernández' });
    await caso('CASO-0001', { ticket: 'RTD-0001', name: 'Rosa Fernández' });
    await db.execute(`INSERT INTO conversations (phone,name,state,ticket_number) VALUES ('whatsapp:+51911111111','Rosa Fernández','menu','RTD-0001')`);
    const r = await llamar('/buscar?q=rosa');
    assert.equal(r.cuerpo.casos[0].caso_number, 'CASO-0001');
    assert.equal(r.cuerpo.solicitudes[0].ticket_number, 'RTD-0001');
    assert.equal(r.cuerpo.conversaciones[0].phone, 'whatsapp:+51911111111');
    const corta = await llamar('/buscar?q=r');
    assert.deepEqual(corta.cuerpo, { casos: [], solicitudes: [], conversaciones: [] });
  });

  prueba('stats trae los indicadores y lo que requiere atención', async () => {
    await solicitud('RTD-0001');
    await solicitud('RTD-0002', { phone: 'whatsapp:+51944444444' });
    await solicitud('RTD-0003', { phone: 'whatsapp:+51955555555', status: 'cerrado' });
    await caso('CASO-0001', { ticket: 'RTD-0001', status: 'en_revision', pago: 'pendiente', diasAtras: 9 });
    await caso('CASO-0002', { status: 'no_iniciado', technician: 'Sin asignar', pago: 'pagado' });
    await caso('CASO-0003', { status: 'listo_recoger', pago: 'pagado', diasAtras: 4 });
    const r = await llamar('/stats');
    const i = r.cuerpo.indicadores;
    assert.equal(i.casos_activos, 2);
    assert.equal(i.casos_fuera_de_plazo, 1);
    assert.equal(i.casos_sin_tecnico, 1);
    assert.equal(i.casos_pago_pendiente, 1);
    assert.equal(i.casos_listos, 1);
    assert.equal(i.solicitudes_sin_atender, 1, 'RTD-0002: abierta y sin caso');
    assert.equal(i.solicitudes_30d, 3);
    assert.equal(i.solicitudes_con_caso_30d, 1);
    assert.deepEqual(r.cuerpo.atencion.casos_fuera_de_plazo.map(c => c.caso_number), ['CASO-0001']);
    assert.deepEqual(r.cuerpo.atencion.solicitudes_sin_atender.map(t => t.ticket_number), ['RTD-0002']);
    assert.equal(r.cuerpo.atencion.casos_listos[0].dias_listo, 4);
    const porEtapa = Object.fromEntries(r.cuerpo.por_etapa.map(x => [x.status, x.n]));
    assert.deepEqual(porEtapa, { en_revision: 1, no_iniciado: 1, listo_recoger: 1 });
    assert.ok('total_conversations' in r.cuerpo, 'se conservan los campos anteriores');
  });

  prueba('dirección y horario están en Preguntas frecuentes: van primero, se editan y no se eliminan', async () => {
    const lista = (await llamar('/faq')).cuerpo;
    assert.deepEqual(lista.slice(0, 2).map(f => f.clave), ['ubicacion', 'horario']);
    assert.match(lista[0].answer, /Santiago de Surco, Lima, Perú/);
    assert.match(lista[1].answer, /lunes a viernes .* emergencias las 24 horas/);
    const [ubicacion] = lista;
    assert.equal((await llamar('/faq/' + ubicacion.id, { metodo: 'DELETE' })).status, 400);
    assert.equal((await llamar('/faq/' + ubicacion.id, { metodo: 'PUT', datos: { ...ubicacion, answer: '  ' } })).status, 400);
    const r = await llamar('/faq/' + ubicacion.id, { metodo: 'PUT', datos: { ...ubicacion } });
    assert.equal(r.status, 200);
    assert.ok((await db.queryOne('SELECT 1 AS hay FROM faq WHERE id=$1', [ubicacion.id])).hay, 'sigue existiendo');
  });

  prueba('las preguntas de recuperación de datos se cargan una sola vez y una borrada no vuelve', async () => {
    const { FAQS_RECUPERACION, CARGA_FAQS_RECUPERACION } = require('../src/data/faqs-recuperacion');
    const preguntas = FAQS_RECUPERACION.map(f => f.question);
    const cargadas = async () => (await db.query('SELECT question FROM faq WHERE question = ANY($1)', [preguntas])).length;
    assert.equal(preguntas.length, 17);
    assert.equal(new Set(preguntas).size, 17, 'sin preguntas repetidas');
    assert.equal(await cargadas(), 17, 'se cargaron al arrancar');
    const lista = (await llamar('/faq')).cuerpo;
    assert.ok(preguntas.every(p => lista.some(f => f.question === p && !f.clave)), 'el panel las muestra como preguntas normales');

    await db.initSchema();
    assert.equal(await cargadas(), 17, 'otro arranque no las duplica');
    await db.execute('DELETE FROM faq WHERE question=$1', [preguntas[0]]);
    await db.initSchema();
    assert.equal(await cargadas(), 16, 'una pregunta borrada desde el panel no vuelve');

    // Sin la anotación, la carga se repite pero solo agrega lo que falta
    await db.execute('DELETE FROM migraciones_datos WHERE nombre=$1', [CARGA_FAQS_RECUPERACION]);
    await db.initSchema();
    assert.equal(await cargadas(), 17);
    assert.equal((await db.query('SELECT 1 FROM faq WHERE question = ANY($1)', [preguntas])).length, 17, 'sin duplicados');
  });

  prueba('las palabras clave de las preguntas nuevas no atrapan mensajes ajenos', async () => {
    const { buscarFAQ } = require('../src/services/aiService');
    const primera = async texto => ((await buscarFAQ(texto))[0] || {}).question || null;
    assert.equal(await primera('mi disco externo hace un ruido raro, como clic'), 'Mi disco hace ruido (clic, raspa o pita), ¿qué hago?');
    assert.equal(await primera('se me mojó el celular'), 'Se mojó mi celular o laptop, ¿qué hago?');
    assert.equal(await primera('¿el diagnóstico es gratis?'), '¿El diagnóstico tiene costo?');
    assert.equal(await primera('olvidé el código de mi iphone'), 'Olvidé el código de mi celular, ¿pueden sacar mis fotos?');
    assert.equal(await primera('¿por qué mi caso está en espera de repuestos?'), '¿Por qué mi caso está en espera de repuestos?');
    assert.equal(await primera('¿qué debo llevar?'), '¿Qué debo llevar con mi equipo?');
    assert.notEqual(await primera('olvidé mi número de caso'), 'Olvidé el código de mi celular, ¿pueden sacar mis fotos?');
    assert.notEqual(await primera('quiero programar una cita'), '¿Puedo usar un programa gratuito de recuperación?');
  });

  prueba('las preguntas de pagos y cobro reemplazan a las iniciales una sola vez', async () => {
    const { FAQS_PAGOS, CARGA_FAQS_PAGOS } = require('../src/data/faqs-pagos');
    const [pago, cobro] = FAQS_PAGOS;
    const respuesta = async q => (await db.queryOne('SELECT answer FROM faq WHERE question=$1', [q]))?.answer;
    const cuantas = async q => (await db.query('SELECT 1 FROM faq WHERE lower(question)=lower($1)', [q])).length;
    // Una base que todavía tiene las respuestas iniciales sin confirmar
    await db.execute('DELETE FROM faq WHERE question = ANY($1)', [[pago.question, cobro.question, cobro.anterior]]);
    await db.execute(`INSERT INTO faq (question,answer,keywords) VALUES ($1,'Aceptamos efectivo y tarjeta.','pago'),($2,'Si no recuperamos, no paga nada.','garantia')`,
      [pago.anterior, cobro.anterior]);
    await db.execute('DELETE FROM migraciones_datos WHERE nombre=$1', [CARGA_FAQS_PAGOS]);
    await db.initSchema();
    assert.match(await respuesta(pago.question), /Yape, Plin y transferencia/);
    assert.match(await respuesta(pago.question), /no pedimos adelanto/);
    assert.equal(await cuantas(cobro.anterior), 0, 'la pregunta de garantía cambió de título');
    assert.match(await respuesta(cobro.question), /no paga nada/);
    assert.equal(await cuantas(pago.question), 1, 'sin duplicados');

    // Lo que el equipo edite después en el panel no se vuelve a pisar
    // (se restaura al final: en CI la base se comparte con las pruebas de conversación)
    await db.execute("UPDATE faq SET answer='Texto editado en el panel' WHERE question=$1", [pago.question]);
    try {
      await db.initSchema();
      assert.equal(await respuesta(pago.question), 'Texto editado en el panel');
    } finally {
      await db.execute('UPDATE faq SET answer=$2 WHERE question=$1', [pago.question, pago.answer]);
    }

    // Las palabras clave: pagos sí, una tarjeta de memoria no
    const { buscarFAQ } = require('../src/services/aiService');
    const primera = async texto => ((await buscarFAQ(texto))[0] || {}).question || null;
    assert.equal(await primera('¿puedo pagar con yape?'), pago.question);
    assert.equal(await primera('¿hay que dejar un adelanto?'), pago.question);
    assert.equal(await primera('¿me cobran si no recuperan nada?'), cobro.question);
    assert.notEqual(await primera('recuperan una tarjeta de memoria de cámara?'), pago.question);
  });

  prueba('la etapa «En revisión» se muestra con tilde', async () => {
    const r = await llamar('/estados');
    assert.equal(r.cuerpo.find(e => e.nombre === 'en_revision').label, 'En revisión');
  });
});
