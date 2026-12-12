// src/services/aiService.js — Azure AI Foundry (GPT-4o-mini)
const { AzureOpenAI } = require('openai');
const { query } = require('../data/database');
const { trackEvent, trackException } = require('../config/azure');
const { norm } = require('./texto');
const { datosNoRespaldados } = require('./verificador');

let client = null;
let clientePruebas = null;

// ¿Hay IA configurada? Sin ella el asistente sigue funcionando con reglas y preguntas frecuentes.
function iaDisponible() {
  return !!clientePruebas || !!(process.env.AZURE_FOUNDRY_API_KEY && process.env.AZURE_FOUNDRY_ENDPOINT);
}

function getClient() {
  if (clientePruebas) return clientePruebas;
  if (!client) {
    client = new AzureOpenAI({
      endpoint:   process.env.AZURE_FOUNDRY_ENDPOINT,
      apiKey:     process.env.AZURE_FOUNDRY_API_KEY,
      apiVersion: process.env.AZURE_FOUNDRY_API_VERSION || '2024-12-01-preview',
    });
  }
  return client;
}

// Solo para pruebas automatizadas: reemplaza el cliente de Azure por uno simulado (null lo quita)
function __setClientParaPruebas(c) { clientePruebas = c || null; }

// Datos oficiales de la empresa: son los únicos que el asistente puede dar (además de las preguntas
// frecuentes y el catálogo que se administran desde el panel). Ubicación y horario: Preguntas frecuentes.
const { EMPRESA } = require('../config/empresa');

// Ubicación y horario vigentes: las respuestas de las preguntas frecuentes fijas (clave «ubicacion» y
// «horario»), que se editan en el panel. Si faltan o la base no responde, los textos iniciales.
async function datosEmpresa() {
  const datos = { ubicacion: EMPRESA.ubicacion, horario: EMPRESA.horario };
  try {
    const filas = await query("SELECT clave, answer FROM faq WHERE clave IN ('ubicacion','horario')");
    for (const f of filas) if ((f.answer || '').trim()) datos[f.clave] = f.answer.trim();
  } catch (_) {}
  return datos;
}

const promptSistema = ({ ubicacion, horario }) => `Eres el Asistente Virtual de Recupero 24/7 (recuperotusdatos.com), empresa peruana especializada en recuperación de información digital.

INSTRUCCIONES DE COMUNICACIÓN:
- Utiliza siempre un lenguaje formal y profesional
- Dirige al cliente de "usted"
- Sé conciso: máximo 3 párrafos por respuesta
- Usa máximo 2 emojis por mensaje
- Si no puedes responder, ofrece conectar al cliente con un especialista
- Menciona recuperotusdatos.com cuando sea relevante
- El cliente escribe con sus propias palabras: nunca le pidas que elija números de un menú
- Si ofreces una acción, que sea una de estas: registrar una cotización, comunicarle con un especialista o consultar el estado de su caso. El cliente puede pedirlas aquí mismo (por ejemplo: «quiero cotizar», «quiero hablar con un especialista», «¿cómo va mi caso?»)

REGLA ESTRICTA — NO INVENTAR:
- Responde ÚNICAMENTE con la información de estas instrucciones (datos de la empresa, catálogo, preguntas frecuentes y datos de casos que se te den)
- Nunca inventes ni supongas direcciones, calles, números de oficina, distritos, referencias, teléfonos, correos, páginas web, cuentas bancarias, nombres de personas, horarios, precios, plazos, promociones ni procedimientos que no figuren aquí
- Si te piden un dato que no figura aquí, dilo con honestidad (por ejemplo: «no tengo ese dato a la mano») y ofrece comunicarle con un especialista: puede escribir *especialista*
- Si un mensaje anterior de esta conversación contradice estos datos, valen estos datos: corrígelo con amabilidad
- Los precios del catálogo son referenciales («desde»): el precio final se confirma con el diagnóstico, antes de que el cliente apruebe
- Nunca garantices que la información se podrá recuperar ni prometas porcentajes de éxito: depende del diagnóstico del equipo

INFORMACIÓN DE LA EMPRESA:
- Nombre: Recupero 24/7
- Web: ${EMPRESA.web}
- Correo: ${EMPRESA.correo}
- WhatsApp: ${EMPRESA.whatsapp}
- Ubicación: ${ubicacion}
- Si el cliente necesita una dirección exacta (calle y número) que no figure en estos datos, dile que un especialista se la confirma al coordinar la entrega de su equipo, en persona o por courier
- Servicios: recuperación de datos de discos duros, SSD, USB, RAID y celulares
- Política: diagnóstico gratuito; el cliente paga solo si se recuperan sus datos, y lo hace al recoger su equipo (no hay adelanto)
- Horario de atención y emergencias: ${horario}`;

// Respuestas fijas sobre ubicación y horario: se usan cuando la IA no está disponible, no alcanza
// el tiempo o su respuesta se descarta. Devuelve null si el mensaje no pregunta por eso.
// `datos`: los de datosEmpresa() (por defecto, los textos iniciales).
const RE_PREGUNTA_UBICACION = /\b(direccion|ubicad[oa]s?|ubicacion|donde (estan|quedan|queda|se encuentran|los encuentro|atienden|es la oficina|esta la oficina)|en que distrito|como llego|sede)\b/;
const RE_PREGUNTA_HORARIO   = /\b(horarios?|a que hora|que dias (atienden|trabajan|abren|estan)|abren|cierran|sabados?|domingos?|feriados?|fines? de semana|24 ?(7|horas)|emergencias?)\b/;

function respuestaInstitucional(mensaje, datos = EMPRESA) {
  const n = norm(mensaje);
  const partes = [];
  if (RE_PREGUNTA_UBICACION.test(n)) partes.push(`📍 ${datos.ubicacion}`);
  if (RE_PREGUNTA_HORARIO.test(n))   partes.push(`🕘 ${datos.horario}`);
  if (!partes.length) return null;
  return `${partes.join('\n\n')}\n\nSi desea coordinar, escriba *especialista* y le comunico.`;
}

// Temperatura baja: respuestas fieles a los datos, sin "creatividad" (AI_TEMPERATURE entre 0 y 1)
function temperatura() {
  const t = parseFloat(process.env.AI_TEMPERATURE);
  return Number.isFinite(t) && t >= 0 && t <= 1 ? t : 0.2;
}

// Lista de precios de respaldo si la BD no responde
const PRECIOS_FALLBACK = `PRECIOS BASE:
- USB / MicroSD: desde S/ 80 (12-24h)
- HDD lógico:  desde S/ 150 (24-48h)
- SSD / NVMe:  desde S/ 250 (2-4 días)
- HDD físico:  desde S/ 380 (3-5 días)
- RAID/Servidor: desde S/ 650 (5-10 días)
- Diagnóstico: Sin costo (mismo día)`;

// El catálogo se administra desde el panel: la IA debe citar siempre los precios vigentes
async function buildPrecios() {
  try {
    const svcs = await query('SELECT name, price_soles, turnaround FROM services WHERE available=true ORDER BY price_soles');
    if (!svcs.length) return PRECIOS_FALLBACK;
    const lines = svcs.map(s => {
      const precio = Number(s.price_soles) === 0 ? 'Sin costo' : `desde S/ ${Number(s.price_soles)}`;
      return `- ${s.name}: ${precio}${s.turnaround ? ` (${s.turnaround})` : ''}`;
    });
    return `PRECIOS BASE (catálogo vigente):\n${lines.join('\n')}`;
  } catch (_) {
    return PRECIOS_FALLBACK;
  }
}

// Cómo usar los datos de los casos del cliente (solo los suyos: los filtra quien llama)
const INSTRUCCIONES_CASOS = `El cliente tiene casos registrados en el laboratorio. Si pregunta por su caso, su equipo, ` +
  `el problema, el diagnóstico, el estado, el pago o la entrega, respóndale directamente con los DATOS DE SUS CASOS: ` +
  `mencione el número de caso y conteste exactamente lo que preguntó (no repita la ficha completa). ` +
  `Si lo que pregunta no figura en los datos o dice "aún no registrado", dígale con amabilidad que todavía no está ` +
  `registrado y que puede escribir *especialista* para que un técnico se lo confirme. ` +
  `No invente diagnósticos, montos, fechas ni plazos que no estén en los datos. ` +
  `Si tiene varios casos y no queda claro a cuál se refiere, pregúntele cuál. Máximo 6 líneas.`;

// Responde una consulta en lenguaje natural. Devuelve null si la IA no está
// configurada, falla o no alcanza el tiempo: quien llama decide la alternativa (FAQ, mensaje de ayuda).
// `tiempoMaxMs`: lo que queda del tiempo de respuesta del mensaje (Twilio espera ~15 s).
// `casos`: datos de los casos del propio cliente (texto) para responder preguntas sobre ellos.
async function askAI(userMessage, history = [], { nombre, tiempoMaxMs = Infinity, casos = null } = {}) {
  if (!iaDisponible()) return null;
  const timeout = Math.min(parseInt(process.env.AI_TIMEOUT_MS || '9000', 10), tiempoMaxMs);
  if (timeout < 1500) return null;
  try {
    const [todas, precios, datos] = await Promise.all([buscarFAQ(userMessage), buildPrecios(), datosEmpresa()]);
    let system = `${promptSistema(datos)}\n\n${precios}`;
    // Ubicación y horario ya van en los datos de la empresa
    const faqs = todas.filter(f => !f.clave);
    if (faqs.length) {
      system += `\n\nINFORMACIÓN RELEVANTE PARA ESTA CONSULTA:\n` +
        faqs.slice(0, 2).map(f => `P: ${f.question}\nR: ${f.answer}`).join('\n\n');
    }
    if (nombre) system += `\n\nEl cliente se llama ${nombre}.`;
    if (casos)  system += `\n\n${INSTRUCCIONES_CASOS}\n\nDATOS DE SUS CASOS (del sistema, ya verificados):\n${casos}`;

    const messages = [
      { role: 'system', content: system },
      ...history.map(h => ({ role: h.direction === 'in' ? 'user' : 'assistant', content: h.body || '' })),
      { role: 'user', content: userMessage },
    ];

    // Twilio espera la respuesta del webhook en ~15 s: sin reintentos y con tiempo límite
    const res = await getClient().chat.completions.create({
      model:       process.env.AZURE_FOUNDRY_DEPLOYMENT || 'gpt-4o-mini',
      messages,
      max_tokens:  400,
      temperature: temperatura(),
    }, { timeout, maxRetries: 0 });

    const respuesta = res?.choices?.[0]?.message?.content?.trim();
    if (!respuesta) return null;

    // Si la respuesta trae una dirección, distrito, teléfono, correo o web que no está en sus fuentes,
    // se descarta: quien llama responde con los datos oficiales o las preguntas frecuentes
    const fuentes = [system, userMessage, ...history.filter(h => h.direction === 'in').map(h => h.body)];
    const inventados = datosNoRespaldados(respuesta, fuentes);
    if (inventados.length) {
      trackEvent('RespuestaIADescartada', { motivo: inventados.join(' | ').slice(0, 200) });
      console.warn('[AI] Respuesta descartada por datos no respaldados:', inventados.join(', '));
      return null;
    }
    return respuesta;
  } catch (err) {
    trackException(err, { service: 'azure-foundry' });
    console.error('[AI] Error Foundry:', err.message);
    return null;
  }
}

// Preguntas frecuentes relacionadas con el mensaje, de la más a la menos relevante.
// Puntaje: palabras clave encontradas + palabras compartidas con la pregunta.
async function buscarFAQ(message) {
  try {
    const faqs = await query('SELECT * FROM faq');
    const texto    = norm(message);
    const palabras = new Set(texto.split(' ').filter(w => w.length >= 4));
    return faqs
      .map(f => {
        const claves = (f.keywords || '').split(',').map(k => norm(k)).filter(Boolean);
        const hits   = claves.filter(k => new RegExp(`\\b${k}`).test(texto)).length;
        const comun  = norm(f.question).split(' ').filter(w => palabras.has(w)).length;
        return { f, hits, puntaje: hits + 0.5 * comun };
      })
      .filter(x => x.hits > 0)
      .sort((a, b) => b.puntaje - a.puntaje)
      .map(x => x.f);
  } catch (_) { return []; }
}

module.exports = { askAI, buscarFAQ, iaDisponible, respuestaInstitucional, datosEmpresa, EMPRESA, getClient, __setClientParaPruebas };
