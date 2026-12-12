// Pruebas de conversaciones completas: cada prueba envía mensajes como si llegaran por
// WhatsApp y revisa las respuestas y lo que queda guardado en la base de datos.
// Necesitan PostgreSQL (ver test/apoyo-bd.js); si no hay, se omiten.
Object.assign(process.env, {
  NODE_ENV: 'test', TYPING_DELAY_MS: '0', REDIS_URL: '', MAX_MSGS_PER_MINUTE: '1000', MAX_MSGS_PER_DAY: '1000',
  AZURE_FOUNDRY_API_KEY: '', NLU_IA: '1', NOTIFICACIONES_DRY_RUN: '1',
});

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { iniciarBaseDePrueba } = require('./apoyo-bd');
const db = require('../src/data/database');
const ai = require('../src/services/aiService');
const { handleMessage } = require('../src/handlers/messageHandler');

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

// Cada prueba parte de tablas vacías (los servicios y FAQ de ejemplo se mantienen) y sin IA
function prueba(nombre, fn) {
  test(nombre, async t => {
    if (!bd) return t.skip('sin PostgreSQL: ver test/apoyo-bd.js');
    await db.execute('TRUNCATE conversations, tickets, casos, messages RESTART IDENTITY');
    ai.__setClientParaPruebas(null);
    try { await fn(); } finally { ai.__setClientParaPruebas(null); }
  });
}

const A = 'whatsapp:+51911111111';   // cliente con número visible
const B = 'whatsapp:PE.ABC123';      // cliente con número oculto (nombre de usuario / BSUID)
const X = 'whatsapp:+51999999999';   // otro cliente

const chat         = (phone, profileName) => texto => handleMessage(phone, texto, { profileName });
const conversacion = phone => db.queryOne('SELECT * FROM conversations WHERE phone=$1', [phone]);
const ticket       = numero => db.queryOne('SELECT * FROM tickets WHERE ticket_number=$1', [numero]);

// Cliente ya registrado, en el menú
async function registrar(phone, { name = 'Ana Pérez', email = 'ana@correo.pe', num = 'RTD-0001', contact = undefined } = {}) {
  const cel = contact !== undefined ? contact : (/^whatsapp:(\+\d+)$/.exec(phone) || [])[1] || null;
  await db.execute(
    `INSERT INTO conversations (phone,name,email,state,context,ticket_number,contact_phone) VALUES ($1,$2,$3,'menu',$4,$5,$6)`,
    [phone, name, email, JSON.stringify({ ticket: num, email }), num, cel]);
  await db.execute(`INSERT INTO tickets (ticket_number,phone,name,email,contact_phone) VALUES ($1,$2,$3,$4,$5)`, [num, phone, name, email, cel]);
}

async function crearCaso(numero, { num = null, phone = '', device = 'Disco de Ana', status = 'en_revision', diasAtras = 0,
  symptom = null, description = null, resumen = null, pago = null } = {}) {
  await db.execute(
    `INSERT INTO casos (caso_number,ticket_number,phone,name,device,status,created_at,symptom,description,resumen,pago)
     VALUES ($1,$2,$3,'Cliente',$4,$5, NOW() - ($6 || ' days')::interval, $7, $8, $9, $10)`,
    [numero, num, phone, device, status, String(diasAtras), symptom, description, resumen, pago]);
}

// IA simulada: `clasificar(mensaje)` responde a la comprensión, `responder(mensaje)` a las consultas.
// `llamadas.instrucciones` guarda lo que recibió la IA para responder (incluye los datos de casos).
function iaSimulada({ clasificar = () => ({ intencion: 'otro' }), responder = () => 'RESPUESTA DE LA IA' } = {}) {
  const llamadas = { clasificar: 0, responder: 0, tiempos: [], instrucciones: [], temperaturas: [] };
  ai.__setClientParaPruebas({ chat: { completions: { create: async (params, opciones = {}) => {
    const ultimo = params.messages[params.messages.length - 1].content;
    if (params.response_format) {
      llamadas.clasificar++;
      return { choices: [{ message: { content: JSON.stringify(await clasificar(JSON.parse(ultimo).mensaje)) } }] };
    }
    llamadas.responder++;
    llamadas.tiempos.push(opciones.timeout);
    llamadas.instrucciones.push(params.messages[0].content);
    llamadas.temperaturas.push(params.temperature);
    return { choices: [{ message: { content: await responder(ultimo) } }] };
  } } } });
  return llamadas;
}

// ─────────────────────────────────────────────────────────────
describe('Registro en lenguaje natural', () => {
  prueba('saludo → nombre en una frase → correo en una frase → "sí, todo bien"', async () => {
    const enviar = chat(A, 'Ana');
    let r = await enviar('Hola');
    assert.match(r, /nombre completo/);
    r = await enviar('me llamo ana pérez');
    assert.match(r, /Muchas gracias, \*Ana Pérez\*/);
    assert.match(r, /correo electrónico/);
    r = await enviar('mi correo es Ana.Perez@Mail.com');
    assert.match(r, /Confirmación de datos/);
    assert.match(r, /ana\.perez@mail\.com/);
    assert.match(r, /\+51911111111/);
    r = await enviar('sí, todo bien');
    assert.match(r, /Registro completado/);
    assert.match(r, /RTD-0001/);
    assert.match(r, /propias palabras/);
    const c = await conversacion(A);
    assert.equal(c.email, 'ana.perez@mail.com');
    assert.equal(c.state, 'menu');
    assert.equal((await ticket('RTD-0001')).name, 'Ana Pérez');
  });

  prueba('nombre y correo en un solo mensaje van directo a la confirmación', async () => {
    const r = await chat(A)('Buenas tardes, soy Luis Gómez y mi correo es luis@correo.pe');
    assert.match(r, /Confirmación de datos/);
    assert.match(r, /Luis Gómez/);
    assert.match(r, /luis@correo\.pe/);
  });

  prueba('una pregunta de precio como primer mensaje se responde y luego se pide el nombre', async () => {
    const r = await chat(A)('¿Cuánto cuesta recuperar una USB?');
    assert.match(r, /Gracias por escribir a \*Recupero 24\/7\*/);
    assert.match(r, /USB \/ MicroSD[\s\S]*S\/ 80/);
    assert.match(r, /nombre completo/);
    const c = await conversacion(A);
    assert.equal(c.name, null);
    assert.equal(c.state, 'welcome');
  });

  prueba('un nombre suelto se acepta cuando se pidió, no como primer mensaje', async () => {
    let r = await chat(A)('Rosa Quispe');
    assert.match(r, /nombre completo/);
    assert.equal((await conversacion(A)).name, null);
    r = await chat(A)('Rosa Quispe');
    assert.match(r, /Muchas gracias, \*Rosa Quispe\*/);
  });

  prueba('si pidió cotizar antes de registrarse, al terminar el registro continúa la cotización', async () => {
    const enviar = chat(A);
    let r = await enviar('se me borraron las fotos del celular');
    assert.match(r, /recuperar la información de su \*celular\*/);
    assert.match(r, /nombre completo/);
    await enviar('Carla Ruiz');
    await enviar('carla@correo.pe');
    r = await enviar('ok');
    assert.match(r, /Registro completado/);
    assert.match(r, /Solicitud de cotización/);
    assert.match(r, /nivel de urgencia/);
    assert.equal((await conversacion(A)).state, 'contact');
    r = await enviar('lo necesito urgente');
    assert.match(r, /Solicitud registrada/);
    assert.match(r, /Urgente/);
    const c = await conversacion(A);
    assert.equal(c.state, 'waiting');
    assert.equal(c.context.device, 'Celular / Tablet');
    assert.match((await ticket('RTD-0001')).summary, /Celular \/ Tablet.*borraron las fotos.*Urgente/);
  });

  prueba('corrige el correo dentro de la confirmación ("no, mi correo es otro: …")', async () => {
    const enviar = chat(A);
    await enviar('hola'); await enviar('Ana Pérez'); await enviar('ana@correo.pe');
    const r = await enviar('no, mi correo es otro: ana@nuevo.pe');
    assert.match(r, /actualicé su correo/);
    assert.match(r, /ana@nuevo\.pe/);
    assert.equal((await conversacion(A)).state, 'welcome_confirm');
  });

  prueba('indica qué dato corregir y lo vuelve a confirmar', async () => {
    const enviar = chat(A);
    await enviar('hola'); await enviar('Ana Pérez'); await enviar('ana@correo.pe');
    let r = await enviar('el nombre está mal');
    assert.match(r, /nombre completo/);
    r = await enviar('Ana María Pérez');
    assert.match(r, /Confirmación de datos/);
    assert.match(r, /Ana María Pérez/);
    assert.match(r, /ana@correo\.pe/);
  });

  prueba('un correo mal escrito se vuelve a pedir', async () => {
    const enviar = chat(A);
    await enviar('hola'); await enviar('Ana Pérez');
    const r = await enviar('ana@correo');
    assert.match(r, /correo electrónico válido/);
    assert.equal((await conversacion(A)).state, 'welcome_email');
  });

  prueba('número oculto: pide el celular y lo entiende dentro de una frase', async () => {
    const enviar = chat(B);
    await enviar('hola'); await enviar('Beto Díaz');
    let r = await enviar('beto@correo.pe');
    assert.match(r, /número de celular/);
    r = await enviar('mi celular es 987 654 321');
    assert.match(r, /Confirmación de datos/);
    assert.match(r, /\+51987654321/);
    await enviar('sí');
    assert.equal((await conversacion(B)).contact_phone, '+51987654321');
  });

  prueba('"hola" a mitad del registro recuerda el dato que falta', async () => {
    const enviar = chat(A);
    await enviar('hola'); await enviar('Ana Pérez');
    const r = await enviar('hola');
    assert.match(r, /Hola de nuevo, \*Ana Pérez\*/);
    assert.match(r, /correo electrónico/);
  });

  prueba('una pregunta durante el registro se responde (IA) y se retoma el dato pedido', async () => {
    iaSimulada({ clasificar: () => ({ intencion: 'consulta' }), responder: () => 'Sí, atendemos los sábados de 9am a 2pm.' });
    const enviar = chat(A);
    await enviar('hola'); await enviar('Ana Pérez');
    const r = await enviar('¿atienden los sábados?');
    assert.match(r, /atendemos los sábados/);
    assert.match(r, /correo electrónico/);
    assert.equal((await conversacion(A)).state, 'welcome_email');
  });
});

// ─────────────────────────────────────────────────────────────
describe('Cliente registrado: atención en lenguaje natural', () => {
  prueba('precios → servicio por su nombre → "sí, quiero cotizar" → síntoma → urgencia en palabras', async () => {
    await registrar(A);
    const enviar = chat(A);
    let r = await enviar('quiero ver los precios');
    assert.match(r, /Servicios de recuperación/);
    assert.equal((await conversacion(A)).state, 'services');
    r = await enviar('el de SSD');
    assert.match(r, /Recuperación SSD \/ NVMe/);
    assert.match(r, /S\/ 250/);
    r = await enviar('sí, quiero cotizar');
    assert.match(r, /Unidad SSD \/ NVMe/);
    assert.match(r, /Referencia/);
    assert.match(r, /síntoma o problema/);
    r = await enviar('la laptop ya no la reconoce');
    assert.match(r, /nivel de urgencia/);
    r = await enviar('no hay apuro');
    assert.match(r, /Solicitud registrada/);
    assert.match(r, /Sin urgencia/);
  });

  prueba('cotización completa en un solo mensaje', async () => {
    await registrar(A);
    const r = await chat(A)('mi disco duro externo se cayó y ya no lo reconoce, lo necesito urgente');
    assert.match(r, /Solicitud registrada/);
    assert.match(r, /Dispositivo: Disco duro/);
    assert.match(r, /Urgente/);
    assert.equal((await conversacion(A)).state, 'waiting');
    assert.match((await ticket('RTD-0001')).summary, /Disco duro.*se cayó.*Urgente/);
  });

  prueba('el menú numerado sigue funcionando', async () => {
    await registrar(A);
    const enviar = chat(A);
    assert.match(await enviar('1'), /Servicios de recuperación/);
    assert.match(await enviar('menú'), /en qué le podemos ayudar/);
    assert.match(await enviar('4'), /tipo de dispositivo/);
    let r = await enviar('una memoria micro sd');
    assert.match(r, /USB \/ MicroSD/);
    assert.match(r, /síntoma o problema/);
    assert.match(await enviar('se formateó sola'), /nivel de urgencia/);
    r = await enviar('2');
    assert.match(r, /Solicitud registrada/);
    assert.match(r, /Normal/);
  });

  prueba('pide un especialista con sus palabras', async () => {
    await registrar(A);
    const r = await chat(A)('quiero hablar con una persona');
    assert.match(r, /Atención por especialista/);
    assert.equal((await conversacion(A)).state, 'waiting');
  });

  prueba('"¿cómo va mi caso?" sin número muestra su caso', async () => {
    await registrar(A);
    await crearCaso('CASO-0001', { num: 'RTD-0001', device: 'Disco de Ana' });
    const r = await chat(A)('¿cómo va mi caso?');
    assert.match(r, /Estado de su caso/);
    assert.match(r, /CASO-0001/);
    assert.match(r, /Disco de Ana/);
  });

  prueba('con varios casos los lista y acepta el número', async () => {
    await registrar(A);
    await crearCaso('CASO-0001', { num: 'RTD-0001', device: 'Disco de Ana', diasAtras: 3 });
    await crearCaso('CASO-0002', { phone: '+51911111111', device: 'USB de Ana' });
    let r = await chat(A)('¿cómo va mi caso?');
    assert.match(r, /Sus casos registrados/);
    assert.match(r, /CASO-0001[\s\S]*CASO-0002|CASO-0002[\s\S]*CASO-0001/);
    assert.equal((await conversacion(A)).state, 'query_caso');
    r = await chat(A)('2');
    assert.match(r, /USB de Ana/);
  });

  prueba('sin casos lo dice y ofrece consultar con el número', async () => {
    await registrar(A);
    const r = await chat(A)('¿Ya está listo mi equipo?');
    assert.match(r, /no encontramos casos registrados/);
  });

  prueba('número de caso dentro de una frase', async () => {
    await registrar(A);
    await crearCaso('CASO-0001', { num: 'RTD-0001', device: 'Disco de Ana' });
    const r = await chat(A)('quiero saber el estado del caso 1');
    assert.match(r, /CASO-0001/);
    assert.match(r, /Disco de Ana/);
  });

  prueba('no muestra casos de otro cliente', async () => {
    await registrar(A);
    await registrar(X, { name: 'Xavier', email: 'x@correo.pe', num: 'RTD-0002' });
    await crearCaso('CASO-0001', { num: 'RTD-0001', device: 'Disco de Ana' });
    let r = await chat(X)('¿cómo va mi caso?');
    assert.match(r, /no encontramos casos registrados/);
    r = await chat(X)('estado del caso 1');
    assert.match(r, /no encontramos un caso/);
    assert.doesNotMatch(r, /Disco de Ana/);
  });

  prueba('agradecimiento y despedida', async () => {
    await registrar(A);
    assert.match(await chat(A)('muchas gracias'), /Con mucho gusto/);
    assert.match(await chat(A)('chau'), /Hasta pronto/);
  });

  prueba('un mensaje que no entiende (sin IA) ofrece ejemplos en vez de exigir un número', async () => {
    await registrar(A);
    const r = await chat(A)('xyz qwerty');
    assert.match(r, /no logré entender/);
    assert.match(r, /Quiero cotizar/);
    assert.doesNotMatch(r, /opción del 1 al 6/);
  });

  prueba('sin IA, una consulta se responde con las preguntas frecuentes', async () => {
    await registrar(A);
    assert.match(await chat(A)('¿Qué formas de pago aceptan?'), /Yape/);
  });

  prueba('una pregunta en medio de la cotización se responde y se repite el dato pedido', async () => {
    await registrar(A);
    await chat(A)('4');
    const r = await chat(A)('¿cuánto demora el proceso?');
    assert.match(r, /depende del tipo de daño/);
    assert.match(r, /tipo de dispositivo/);
    assert.equal((await conversacion(A)).state, 'contact');
  });

  prueba('puede cancelar en medio de la cotización', async () => {
    await registrar(A);
    await chat(A)('4');
    const r = await chat(A)('mejor no');
    assert.match(r, /Entendido, no hay problema/);
    assert.equal((await conversacion(A)).state, 'menu');
  });

  prueba('número oculto ya registrado: pide el celular una vez y acepta omitirlo', async () => {
    await registrar(B, { name: 'Beto Díaz', email: 'beto@correo.pe', contact: null });
    let r = await chat(B)('hola');
    assert.match(r, /número de celular/);
    r = await chat(B)('prefiero no');
    assert.match(r, /en qué le podemos ayudar/);
    r = await chat(B)('hola');
    assert.match(r, /en qué le podemos ayudar/);
  });

  prueba('una cotización a medias de la versión anterior se completa', async () => {
    await registrar(A);
    // Formato de contexto que guardaba el asistente antes de este cambio
    await db.execute(`UPDATE conversations SET state='contact', context=$1 WHERE phone=$2`,
      [JSON.stringify({ ticket: 'RTD-0001', email: 'ana@correo.pe', device: 'Disco duro', symptom: 'no enciende', step: 'urgency' }), A]);
    const r = await chat(A)('1');
    assert.match(r, /Solicitud registrada/);
    assert.match(r, /Dispositivo: Disco duro/);
    assert.match(r, /Urgente/);
  });

  prueba('en espera, un detalle adicional no abre otra cotización', async () => {
    await registrar(A);
    await chat(A)('quiero hablar con un especialista');
    // Recién derivado: el detalle se guarda para el especialista sin repetir el aviso
    assert.equal(await chat(A)('también hace un ruido raro cuando lo conecto'), null);
    // Pasado el tiempo entre recordatorios, responde y confirma que lo registró
    await db.execute("UPDATE conversations SET espera_aviso_en = NOW() - INTERVAL '31 minutes' WHERE phone=$1", [A]);
    const r = await chat(A)('además se calienta mucho cuando lo uso');
    assert.match(r, /Hemos registrado su comentario/);
    assert.equal((await conversacion(A)).state, 'waiting');
    assert.equal(await db.queryOne("SELECT COUNT(*)::int AS n FROM tickets").then(x => x.n), 1);
  });
});

// ─────────────────────────────────────────────────────────────
describe('Con IA (simulada)', () => {
  prueba('la intención y los datos que entiende la IA guían la cotización', async () => {
    await registrar(A);
    const llamadas = iaSimulada({ clasificar: () => ({ intencion: 'cotizacion', dispositivo: 'Computadora / Laptop', sintoma: 'ya no prende' }) });
    const r = await chat(A)('oigan mi compu ya no quiere prender y ahí está mi tesis');
    assert.equal(llamadas.clasificar, 1);
    assert.match(r, /Computadora \/ Laptop/);
    assert.match(r, /nivel de urgencia/);
    assert.equal((await conversacion(A)).state, 'contact');
  });

  prueba('una consulta la responde la IA', async () => {
    await registrar(A);
    iaSimulada({ clasificar: () => ({ intencion: 'consulta' }) });
    assert.equal(await chat(A)('oigan, ¿y eso de la garantía cómo es?'), 'RESPUESTA DE LA IA');
  });

  prueba('"sí" después de un ofrecimiento de la IA inicia la cotización', async () => {
    await registrar(A);
    iaSimulada({
      clasificar: m => ({ intencion: /^s[ií]/i.test(m) ? 'cotizacion' : 'consulta' }),
      responder:  () => 'Sí es posible recuperar fotos de un celular mojado. ¿Desea que registre una cotización?',
    });
    assert.match(await chat(A)('¿pueden recuperar fotos de un celular mojado?'), /Desea que registre una cotización/);
    const r = await chat(A)('sí');
    assert.match(r, /Solicitud de cotización/);
    assert.equal((await conversacion(A)).state, 'contact');
  });

  prueba('si la IA falla, se entiende con las reglas', async () => {
    await registrar(A);
    iaSimulada({ clasificar: () => { throw new Error('timeout'); }, responder: () => { throw new Error('timeout'); } });
    assert.match(await chat(A)('quiero hablar con un especialista'), /Atención por especialista/);
  });

  prueba('la IA de respuesta solo usa el tiempo que queda del mensaje', async () => {
    await registrar(A);
    const llamadas = iaSimulada({ clasificar: () => ({ intencion: 'consulta' }) });
    process.env.RESPUESTA_MAX_MS = '5000';
    try { assert.equal(await chat(A)('oigan, ¿y eso de la garantía cómo es?'), 'RESPUESTA DE LA IA'); }
    finally { delete process.env.RESPUESTA_MAX_MS; }
    assert.ok(llamadas.tiempos[0] <= 5000 && llamadas.tiempos[0] >= 1500, `tiempo límite: ${llamadas.tiempos[0]}`);
  });

  prueba('sin tiempo para la IA, responde con las preguntas frecuentes', async () => {
    await registrar(A);
    const llamadas = iaSimulada({ clasificar: () => ({ intencion: 'consulta' }) });
    process.env.RESPUESTA_MAX_MS = '1000';
    try { assert.match(await chat(A)('¿Qué formas de pago aceptan?'), /Yape/); }
    finally { delete process.env.RESPUESTA_MAX_MS; }
    assert.equal(llamadas.responder, 0);
  });

  prueba('un correo que la IA inventa no se guarda', async () => {
    iaSimulada({ clasificar: () => ({ intencion: 'datos', email: 'inventado@x.pe' }) });
    const enviar = chat(A);
    await enviar('hola'); await enviar('Ana Pérez');
    const r = await enviar('es el mismo de siempre');
    assert.match(r, /correo electrónico válido/);
    assert.equal((await conversacion(A)).context.pending_email, undefined);
  });
});

// ─────────────────────────────────────────────────────────────
describe('Preguntas sobre el caso', () => {
  const CASO_ANA = { num: 'RTD-0001', device: 'HD-SEAGATE', status: 'listo_recoger', pago: 'pagado',
    symptom: 'No enciende después de una caída', description: 'Se reemplazó el cabezal', resumen: 'Daño físico en cabezales' };

  prueba('sin IA, la ficha muestra el problema reportado y el diagnóstico', async () => {
    await registrar(A);
    await crearCaso('CASO-0001', CASO_ANA);
    const r = await chat(A)('me puedes confirmar cuál es el estado, cuál fue el problema');
    assert.match(r, /Estado de su caso/);
    assert.match(r, /Problema reportado: No enciende después de una caída/);
    assert.match(r, /Diagnóstico: Daño físico en cabezales/);
  });

  prueba('si el caso no tiene el problema, se toma el de la solicitud del cliente', async () => {
    await registrar(A);
    await db.execute(`UPDATE tickets SET summary=$1 WHERE ticket_number='RTD-0001'`, ['Dispositivo: Disco duro | Problema: Hace ruido | Urgencia: Normal']);
    await crearCaso('CASO-0001', { num: 'RTD-0001' });
    assert.match(await chat(A)('¿cómo va mi caso?'), /Problema reportado: Hace ruido/);
  });

  prueba('una pregunta concreta la responde la IA con los datos de su caso', async () => {
    await registrar(A);
    await crearCaso('CASO-0001', CASO_ANA);
    const llamadas = iaSimulada({
      clasificar: () => ({ intencion: 'estado_caso' }),
      responder:  () => 'Su caso CASO-0001 está listo para recoger. El problema fue un daño físico en los cabezales.',
    });
    const r = await chat(A)('me puedes confirmar cuál es el estado, cuál fue el problema');
    assert.match(r, /daño físico en los cabezales/);
    assert.doesNotMatch(r, /Estado de su caso/);
    const datos = llamadas.instrucciones[0];
    for (const dato of ['CASO-0001', 'HD-SEAGATE', 'No enciende después de una caída', 'Daño físico en cabezales', 'Se reemplazó el cabezal', 'Listo para recoger']) {
      assert.ok(datos.includes(dato), `la IA debería recibir «${dato}»`);
    }
  });

  prueba('"¿cómo va mi caso?" sigue mostrando la ficha aunque haya IA', async () => {
    await registrar(A);
    await crearCaso('CASO-0001', CASO_ANA);
    const llamadas = iaSimulada({ clasificar: () => ({ intencion: 'estado_caso' }) });
    assert.match(await chat(A)('¿cómo va mi caso?'), /Estado de su caso/);
    assert.match(await chat(A)('CASO-0001'), /Estado de su caso/);
    assert.equal(llamadas.responder, 0);
  });

  prueba('una pregunta de seguimiento después de la ficha se responde sobre ese caso', async () => {
    await registrar(A);
    await crearCaso('CASO-0001', CASO_ANA);
    await crearCaso('CASO-0002', { phone: '+51911111111', device: 'USB de Ana', diasAtras: 5 });
    const llamadas = iaSimulada({
      clasificar: m => ({ intencion: /caso/i.test(m) ? 'estado_caso' : 'consulta' }),
      responder:  () => 'Se trató de un daño físico en los cabezales.',
    });
    assert.match(await chat(A)('estado del caso 1'), /Estado de su caso/);
    const r = await chat(A)('¿y qué fue lo que pasó?');
    assert.equal(r, 'Se trató de un daño físico en los cabezales.');
    assert.ok(llamadas.instrucciones[0].includes('CASO-0001'));
    assert.ok(!llamadas.instrucciones[0].includes('USB de Ana'), 'solo el caso que se estaba viendo');
  });

  prueba('la IA solo recibe los casos del propio cliente', async () => {
    await registrar(A);
    await registrar(X, { name: 'Xavier', email: 'x@correo.pe', num: 'RTD-0002' });
    await crearCaso('CASO-0001', CASO_ANA);
    await crearCaso('CASO-0002', { num: 'RTD-0002', device: 'Laptop de Xavier', symptom: 'Pantalla azul' });
    const llamadas = iaSimulada({ clasificar: () => ({ intencion: 'estado_caso' }) });
    await chat(X)('¿cuál fue el problema de mi equipo?');
    assert.ok(llamadas.instrucciones[0].includes('Laptop de Xavier'));
    assert.ok(!/CASO-0001|HD-SEAGATE|cabezal/.test(llamadas.instrucciones[0]), 'no debe incluir el caso de otro cliente');
    // Preguntar por el caso de otro cliente: mismo mensaje que si no existiera y sin llamar a la IA
    const r = await chat(X)('¿qué pasó con el caso 1? ¿cuál fue el problema?');
    assert.match(r, /no encontramos un caso/);
    assert.equal(llamadas.responder, 1);
  });

  prueba('con varios casos, la IA recibe todos los suyos para responder', async () => {
    await registrar(A);
    await crearCaso('CASO-0001', CASO_ANA);
    await crearCaso('CASO-0002', { phone: '+51911111111', device: 'USB de Ana', diasAtras: 5 });
    const llamadas = iaSimulada({ clasificar: () => ({ intencion: 'estado_caso' }), responder: () => 'El CASO-0001 ya está listo.' });
    assert.equal(await chat(A)('¿cuál de mis equipos ya está listo para recoger?'), 'El CASO-0001 ya está listo.');
    assert.ok(llamadas.instrucciones[0].includes('CASO-0001') && llamadas.instrucciones[0].includes('CASO-0002'));
  });

  prueba('un caso entregado muestra la fecha de entrega en la ficha y a la IA', async () => {
    await registrar(A);
    await crearCaso('CASO-0001', { ...CASO_ANA, status: 'entregado' });
    await db.execute(`UPDATE casos SET entregado_at = NOW() WHERE caso_number='CASO-0001'`);
    const ficha = await chat(A)('¿cómo va mi caso?');
    assert.match(ficha, /Estado: \*🤝 Entregado\*/);
    assert.match(ficha, /Entregado el \d+ de \w+ de \d{4}/);
    const llamadas = iaSimulada({ clasificar: () => ({ intencion: 'estado_caso' }), responder: () => 'Su equipo ya le fue entregado.' });
    await chat(A)('¿ya puedo recoger mi disco?');
    assert.match(llamadas.instrucciones[0], /Equipo entregado al cliente el .* \(proceso terminado\)/);
  });

  prueba('si la IA falla, muestra la ficha', async () => {
    await registrar(A);
    await crearCaso('CASO-0001', CASO_ANA);
    iaSimulada({ clasificar: () => ({ intencion: 'estado_caso' }), responder: () => { throw new Error('timeout'); } });
    const r = await chat(A)('¿cuál fue el problema de mi disco?');
    assert.match(r, /Estado de su caso/);
    assert.match(r, /Problema reportado/);
  });
});

// ─────────────────────────────────────────────────────────────
describe('Datos de la empresa: sin inventar', () => {
  prueba('la IA recibe los datos oficiales, la regla de no inventar y una temperatura baja', async () => {
    await registrar(A);
    const llamadas = iaSimulada({ clasificar: () => ({ intencion: 'consulta' }), responder: () => 'Estamos en Santiago de Surco, Lima, Perú.' });
    assert.equal(await chat(A)('¿dónde están ubicados?'), 'Estamos en Santiago de Surco, Lima, Perú.');
    const instrucciones = llamadas.instrucciones[0];
    assert.match(instrucciones, /Santiago de Surco, Lima, Perú/);
    assert.match(instrucciones, /lunes a viernes de 9:00 a\.m\. a 7:00 p\.m\. y sábados de 9:00 a\.m\. a 2:00 p\.m\./);
    assert.match(instrucciones, /emergencias las 24 horas, los 7 días de la semana, previa coordinación/);
    assert.match(instrucciones, /NO INVENTAR/);
    assert.ok(llamadas.temperaturas[0] <= 0.3, `temperatura ${llamadas.temperaturas[0]}`);
  });

  prueba('si la IA inventa una dirección, se descarta y se responde con la ubicación oficial', async () => {
    await registrar(A);
    iaSimulada({ clasificar: () => ({ intencion: 'consulta' }), responder: () => 'Nuestra dirección es: Av. José Larco 812, Of. 601, Miraflores, Lima, Perú.' });
    const r = await chat(A)('cua es la direccion');
    assert.match(r, /Santiago de Surco, Lima, Perú/);
    assert.doesNotMatch(r, /Larco|Miraflores|601/);
    // Lo que queda en el historial es la respuesta oficial, no la inventada
    const guardado = await db.queryOne(`SELECT body FROM messages WHERE phone=$1 AND direction='out' ORDER BY id DESC LIMIT 1`, [A]);
    assert.equal(guardado.body, r);
  });

  prueba('un dato inventado en una respuesta anterior no se repite', async () => {
    await registrar(A);
    await db.execute(`INSERT INTO messages (phone,direction,body) VALUES ($1,'in','como envio mi disco'),
      ($1,'out','Puede enviarlo a nuestra oficina en Lima (Miraflores).')`, [A]);
    const llamadas = iaSimulada({ clasificar: () => ({ intencion: 'consulta' }), responder: () => 'Como le indiqué, estamos en Miraflores.' });
    const r = await chat(A)('¿y en qué distrito están?');
    assert.equal(llamadas.responder, 1);
    assert.doesNotMatch(r, /Miraflores/);
    assert.match(r, /Santiago de Surco/);
  });

  prueba('si la IA inventa un teléfono en una consulta general, responde con las preguntas frecuentes', async () => {
    await registrar(A);
    iaSimulada({ clasificar: () => ({ intencion: 'consulta' }), responder: () => 'Sí, tenemos garantía. Llame al (01) 445-7788 para más detalles.' });
    const r = await chat(A)('¿tienen garantía de recuperación?');
    assert.doesNotMatch(r, /445/);
    assert.match(r, /Solo se cobra si se logra recuperar/);
  });

  prueba('acepta el distrito que menciona el propio cliente', async () => {
    await registrar(A);
    const respuesta = 'Estamos en Santiago de Surco; desde Miraflores puede traer su equipo o enviarlo por courier.';
    iaSimulada({ clasificar: () => ({ intencion: 'consulta' }), responder: () => respuesta });
    assert.equal(await chat(A)('vivo en Miraflores, ¿me queda cerca?'), respuesta);
  });

  prueba('la dirección y el horario que da el asistente son los de Preguntas frecuentes', async () => {
    const original = await db.query(`SELECT clave, answer FROM faq WHERE clave IN ('ubicacion','horario')`);
    assert.equal(original.length, 2, 'se crean al iniciar');
    const nueva = 'Estamos en Av. Primavera 1234, Santiago de Surco, Lima.';
    try {
      await db.execute(`UPDATE faq SET answer=$1 WHERE clave='ubicacion'`, [nueva]);
      await db.execute(`UPDATE faq SET answer='Atendemos de lunes a sábado de 8:00 a.m. a 8:00 p.m.' WHERE clave='horario'`);
      await registrar(A);
      // Con IA: la recibe en sus instrucciones y puede darla (no se descarta como inventada)
      const llamadas = iaSimulada({ clasificar: () => ({ intencion: 'consulta' }), responder: () => 'Nuestra dirección es Av. Primavera 1234, Santiago de Surco.' });
      assert.equal(await chat(A)('¿cuál es la dirección?'), 'Nuestra dirección es Av. Primavera 1234, Santiago de Surco.');
      assert.ok(llamadas.instrucciones[0].includes(nueva));
      assert.match(llamadas.instrucciones[0], /lunes a sábado de 8:00 a\.m\. a 8:00 p\.m\./);
      // Sin IA: la respuesta fija también usa los textos editados
      ai.__setClientParaPruebas(null);
      const r = await chat(A)('¿dónde están ubicados? ¿y su horario?');
      assert.ok(r.includes(nueva), r);
      assert.match(r, /lunes a sábado de 8:00 a\.m\. a 8:00 p\.m\./);
      assert.match(await chat(A)('quiero hablar con un especialista'), /⏰ Atendemos de lunes a sábado/);
    } finally {
      for (const f of original) await db.execute('UPDATE faq SET answer=$1 WHERE clave=$2', [f.answer, f.clave]);
    }
  });

  prueba('sin IA: ubicación, horario y emergencias con los datos oficiales', async () => {
    await registrar(A);
    const enviar = chat(A);
    let r = await enviar('¿cuál es la dirección?');
    assert.match(r, /Santiago de Surco, Lima, Perú/);
    r = await enviar('¿atienden los domingos?');
    assert.match(r, /sábados de 9:00 a\.m\. a 2:00 p\.m\./);
    assert.match(r, /emergencias las 24 horas, los 7 días de la semana, previa coordinación/);
  });
});
