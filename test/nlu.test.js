// Pruebas de la capa de comprensión (src/services/nlu.js). No necesitan base de datos ni IA.
//   npm test
process.env.AZURE_FOUNDRY_API_KEY = '';
process.env.NLU_IA = '1';

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const nlu    = require('../src/services/nlu');
const ai     = require('../src/services/aiService');
const corpus = require('./corpus-nlu.json');

// Compara los datos esperados del corpus: true = "debe venir algo", null = "no debe venir"
function verificarEntidades(obtenidas, esperadas = {}) {
  for (const [campo, valor] of Object.entries(esperadas)) {
    if (valor === true) assert.ok(obtenidas[campo], `${campo} debería tener valor`);
    else assert.equal(obtenidas[campo], valor, campo);
  }
}

describe('Corpus de frases (solo reglas)', () => {
  for (const c of corpus.filter(c => !c.soloIA)) {
    const estado = c.estado || 'menu';
    test(`[${estado}] «${c.texto}» → ${c.intencion ?? '(cualquier intención)'}`, () => {
      const r = nlu.interpretarConReglas(c.texto, estado);
      if (c.intencion) assert.equal(r.intencion, c.intencion);
      verificarEntidades(r.entidades, c.entidades);
    });
  }
});

describe('Extracción de datos', () => {
  test('correo dentro de una frase, en minúsculas y sin el punto final', () => {
    assert.equal(nlu.extraerEmail('Mi correo es Ana.Perez@Mail.com.'), 'ana.perez@mail.com');
    assert.equal(nlu.extraerEmail('escríbanme a juan@empresa.com.pe por favor'), 'juan@empresa.com.pe');
    assert.equal(nlu.extraerEmail('ana@correo'), null);
  });

  test('celular: formatos peruanos e internacionales', () => {
    assert.equal(nlu.extraerCelular('mi cel es 987 654 321'), '+51987654321');
    assert.equal(nlu.extraerCelular('llámenme al +51 987-654-321'), '+51987654321');
    assert.equal(nlu.extraerCelular('0051987654321'), '+51987654321');
    assert.equal(nlu.extraerCelular('+1 305 555 0123'), '+13055550123');
  });

  test('celular: en modo estricto no confunde un DNI ni números de caso', () => {
    assert.equal(nlu.extraerCelular('mi DNI es 45678912'), null);
    assert.equal(nlu.extraerCelular('CASO-0001 y mi cel 987654321'), '+51987654321');
    assert.equal(nlu.extraerCelular('juan.987654321@gmail.com'), null);
    // En el paso del celular sí se acepta cualquier número válido
    assert.equal(nlu.extraerCelular('45678912', { estricto: false }), '+45678912');
  });

  test('número de caso o ticket en distintas formas', () => {
    assert.equal(nlu.normalizarNumeroCaso('caso-1'), 'CASO-0001');
    assert.equal(nlu.normalizarNumeroCaso('CASO 0012'), 'CASO-0012');
    assert.equal(nlu.normalizarNumeroCaso('el caso número 7'), 'CASO-0007');
    assert.equal(nlu.normalizarNumeroCaso('caso #15'), 'CASO-0015');
    assert.equal(nlu.normalizarNumeroCaso('rtd-7'), 'RTD-0007');
    assert.equal(nlu.normalizarNumeroCaso('ticket 3'), 'RTD-0003');
    assert.equal(nlu.normalizarNumeroCaso('CASO-00012'), 'CASO-0012');
    assert.equal(nlu.normalizarNumeroCaso('mi caso es que no enciende'), null);
  });

  test('nombre: frases de presentación y dónde termina el nombre', () => {
    assert.equal(nlu.extraerNombre('me llamo ana pérez'), 'Ana Pérez');
    assert.equal(nlu.extraerNombre('Soy Luis Gómez y mi correo es luis@x.pe'), 'Luis Gómez');
    assert.equal(nlu.extraerNombre('mi nombre es maría de los ángeles quispe, gracias'), 'María de los Ángeles Quispe');
    assert.equal(nlu.extraerNombre('soy de Lima'), null);
    assert.equal(nlu.extraerNombre('soy cliente de ustedes'), null);
    assert.equal(nlu.extraerNombre('quiero cotizar'), null);
  });

  test('¿el mensaje es solo un nombre?', () => {
    for (const si of ['Ana Pérez', 'josé luis', "María O'Connor", 'Ana María de la Cruz']) assert.ok(nlu.esNombrePlausible(si), si);
    for (const no of ['hola', 'Buenas tardes', 'quiero cotizar', '¿cuánto cuesta?', 'ok', '12345', 'mi disco no enciende', 'a']) {
      assert.ok(!nlu.esNombrePlausible(no), no);
    }
  });

  test('el síntoma se guarda con las palabras del cliente, sin el saludo', () => {
    assert.equal(nlu.interpretarConReglas('Hola, buenas tardes, se me cayó el disco', 'menu').entidades.sintoma, 'Se me cayó el disco');
    assert.equal(nlu.interpretarConReglas('el disco hace ruido', 'menu').entidades.sintoma, 'El disco hace ruido');
  });

  test('dispositivo y urgencia', () => {
    assert.equal(nlu.detectarDispositivo('mi disco SSD M.2'), 'Unidad SSD / NVMe');
    assert.equal(nlu.detectarDispositivo('el disco de mi laptop'), 'Disco duro');
    assert.equal(nlu.detectarDispositivo('pago con tarjeta de crédito'), null);
    assert.equal(nlu.detectarUrgencia('no es urgente'), 'sin_urgencia');
    assert.equal(nlu.detectarUrgencia('lo necesito para hoy mismo'), 'urgente');
    assert.equal(nlu.detectarUrgencia('en unos días está bien'), 'normal');
  });
});

describe('Cuándo se consulta a la IA', () => {
  const inequivoco = (texto, estado = 'menu') => nlu.esInequivoco(nlu.interpretarConReglas(texto, estado), texto, estado);

  test('lo inequívoco se resuelve solo con reglas', () => {
    for (const t of ['1', 'menú', 'hola', 'muchas gracias', 'ana@correo.pe', '987654321', 'CASO-0001']) assert.ok(inequivoco(t), t);
    assert.ok(inequivoco('sí', 'welcome_confirm'));
    assert.ok(inequivoco('Ana Pérez', 'welcome'));
  });

  test('el texto libre pasa por la IA', () => {
    for (const t of ['mi compu ya no prende y ahí tengo mi tesis', '¿atienden los sábados?', 'quiero hablar con alguien']) assert.ok(!inequivoco(t), t);
    // "sí" fuera de la confirmación de datos depende de lo que se ofreció antes
    assert.ok(!inequivoco('sí', 'menu'));
  });
});

// Cliente de Azure simulado: `responder` recibe lo que se le pasó a la IA y devuelve su contenido
function iaSimulada(responder) {
  const llamadas = [];
  const cliente = { chat: { completions: { create: async (params, opciones) => {
    llamadas.push({ params, opciones });
    const content = await responder(params);
    return { choices: [{ message: { content } }] };
  } } } };
  ai.__setClientParaPruebas(cliente);
  return llamadas;
}
const mensajeEnviado = params => JSON.parse(params.messages[params.messages.length - 1].content);

describe('Comprensión con IA (simulada)', () => {
  afterEach(() => ai.__setClientParaPruebas(null));

  test('usa la intención y los datos que devuelve la IA', async () => {
    const llamadas = iaSimulada(() => JSON.stringify({
      intencion: 'cotizacion', dispositivo: 'Computadora / Laptop', sintoma: 'ya no prende', urgencia: 'urgente',
    }));
    const r = await nlu.interpretar('oigan mi compu ya no quiere prender y tengo la tesis ahí, es para hoy', { estado: 'menu' });
    assert.equal(r.fuente, 'ia');
    assert.equal(r.intencion, 'cotizacion');
    assert.equal(r.entidades.dispositivo, 'Computadora / Laptop');
    assert.equal(r.entidades.sintoma, 'ya no prende');
    assert.equal(r.entidades.urgencia, 'urgente');
    // Se pide JSON, sin creatividad, con tiempo límite y sin reintentos
    const { params, opciones } = llamadas[0];
    assert.deepEqual(params.response_format, { type: 'json_object' });
    assert.equal(params.temperature, 0);
    assert.equal(opciones.maxRetries, 0);
    assert.ok(opciones.timeout > 0);
  });

  test('envía el contexto del paso y la conversación reciente', async () => {
    const llamadas = iaSimulada(() => JSON.stringify({ intencion: 'cotizacion' }));
    await nlu.interpretar('sí, por favor', {
      estado: 'service_detail',
      obtenerHistorial: async () => [{ direction: 'out', body: '¿Desea cotizar?' }],
    });
    const enviado = mensajeEnviado(llamadas[0].params);
    assert.equal(enviado.mensaje, 'sí, por favor');
    assert.match(enviado.contexto, /ofreció cotizar/);
    assert.deepEqual(enviado.conversacion, ['Asistente: ¿Desea cotizar?']);
  });

  test('descarta datos que no aparecen en el mensaje (no inventa)', async () => {
    iaSimulada(() => JSON.stringify({
      intencion: 'datos', nombre: 'Carlos Inventado', email: 'inventado@x.pe', celular: '999888777', numero_caso: 'CASO-0099',
    }));
    const r = await nlu.interpretar('es el mismo correo de siempre, el que ya les di', { estado: 'welcome_email' });
    assert.equal(r.entidades.nombre, null);
    assert.equal(r.entidades.email, null);
    assert.equal(r.entidades.celular, null);
    assert.equal(r.entidades.numero_caso, null);
  });

  test('acepta datos que sí están en el mensaje', async () => {
    iaSimulada(() => JSON.stringify({ intencion: 'datos', nombre: 'rosa quispe', celular: '987 654 321' }));
    const r = await nlu.interpretar('bueno, rosa quispe, y el número 987 654 321 por si acaso', { estado: 'welcome' });
    assert.equal(r.entidades.nombre, 'Rosa Quispe');
    assert.equal(r.entidades.celular, '+51987654321');
  });

  test('intención desconocida → "otro"; valores fuera de lista → null', async () => {
    iaSimulada(() => JSON.stringify({ intencion: 'comprar_pizza', dispositivo: 'Cámara', urgencia: 'mañana' }));
    const r = await nlu.interpretar('tengo una cámara con fotos que quiero salvar', { estado: 'menu' });
    assert.equal(r.intencion, 'otro');
    assert.equal(r.entidades.dispositivo, null);
    assert.equal(r.entidades.urgencia, null);
  });

  test('si la IA responde algo que no es JSON, se usan las reglas', async () => {
    iaSimulada(() => 'Claro, el cliente quiere hablar con un especialista');
    const r = await nlu.interpretar('quiero hablar con alguien de soporte', { estado: 'menu' });
    assert.equal(r.fuente, 'reglas');
    assert.equal(r.intencion, 'especialista');
  });

  test('si la IA falla o tarda, se usan las reglas', async () => {
    iaSimulada(() => { throw new Error('timeout'); });
    const r = await nlu.interpretar('se me borraron las fotos del celular', { estado: 'menu' });
    assert.equal(r.fuente, 'reglas');
    assert.equal(r.intencion, 'cotizacion');
  });

  test('no llama a la IA para mensajes inequívocos ni con NLU_IA=0', async () => {
    const llamadas = iaSimulada(() => JSON.stringify({ intencion: 'otro' }));
    await nlu.interpretar('1', { estado: 'menu' });
    await nlu.interpretar('hola', { estado: 'menu' });
    await nlu.interpretar('ana@correo.pe', { estado: 'welcome_email' });
    process.env.NLU_IA = '0';
    try { await nlu.interpretar('mi compu ya no prende', { estado: 'menu' }); }
    finally { process.env.NLU_IA = '1'; }
    assert.equal(llamadas.length, 0);
  });
});
