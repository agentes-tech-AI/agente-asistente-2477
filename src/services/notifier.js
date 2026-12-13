// src/services/notifier.js — Notificaciones salientes por WhatsApp (Twilio REST API)
//
// WhatsApp solo permite texto libre dentro de las 24 h posteriores al último
// mensaje del cliente; fuera de esa ventana exige una plantilla aprobada
// (Twilio Content Template). Si se define TWILIO_CONTENT_SID_CASO_CREADO /
// TWILIO_CONTENT_SID_CASO_AVANCE se envía la plantilla con variables
// {{1}} nombre, {{2}} n° caso, {{3}} ticket, {{4}} estado; si no, texto libre.
const twilio = require('twilio');
const { queryOne } = require('../data/database');
const { logMessage } = require('./sessionManager');
const { labelEstadoCaso, ESTADO_ENTREGADO } = require('./estados');
const { trackEvent, trackException } = require('../config/azure');
const { idCliente } = require('./privacidad');
const { urlEstado, revisarPlantillas } = require('./entregas');

const SITE_URL = 'https://recuperotusdatos.com';

let client = null;
function getClient() {
  if (!client) client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
  return client;
}
// Solo pruebas: reemplaza el cliente de Twilio por uno simulado (null vuelve al real)
function usarClienteTwilio(c) { client = c; }

// Cada envío pide a Twilio que informe si llegó (services/entregas.js). Sin URL pública, no se pide.
function conConfirmacion(params) {
  const url = urlEstado();
  return url ? { ...params, statusCallback: url } : params;
}

// Convierte lo guardado en un caso/ticket a una dirección de WhatsApp válida:
// "whatsapp:+51…" y "whatsapp:PE.123…" (BSUID) se respetan; "+51987654321" y
// "987654321" se completan. Devuelve null si no es utilizable.
function destinoWhatsApp(valor) {
  const raw = String(valor || '').trim();
  if (/^whatsapp:[A-Z]{2}\.[A-Za-z0-9]+$/.test(raw)) return raw;   // BSUID: conservar el punto
  const v = raw.replace(/[\s\-().]/g, '');
  if (/^whatsapp:\+\d{8,15}$/.test(v)) return v;
  if (/^\+\d{8,15}$/.test(v)) return `whatsapp:${v}`;
  if (/^9\d{8}$/.test(v)) return `whatsapp:+51${v}`;
  return null;
}

// El destino es la conversación de WhatsApp del ticket (siempre es el remitente
// real, aunque el número esté oculto); si el caso no tiene ticket, su teléfono.
async function resolverDestino(caso) {
  if (caso.ticket_number) {
    const t = await queryOne('SELECT phone FROM tickets WHERE ticket_number = $1', [caso.ticket_number]);
    const d = destinoWhatsApp(t?.phone);
    if (d) return d;
  }
  return destinoWhatsApp(caso.phone);
}

function mensajeCasoCreado(caso, estado) {
  const name = caso.name || 'cliente';
  return (
    `🔧 *Recupero 24/7 — Caso registrado*\n\n` +
    `Estimado/a *${name}*, hemos registrado su caso de recuperación de datos.\n\n` +
    (caso.ticket_number ? `🎫 Ticket: ${caso.ticket_number}\n` : '') +
    `🔢 N° caso: *${caso.caso_number}*\n` +
    (caso.device ? `📱 Dispositivo: ${caso.device}\n` : '') +
    `📊 Estado: *${estado}*\n\n` +
    `Le notificaremos por este medio cada avance. Escriba *${caso.caso_number}* en cualquier momento para consultar el estado.\n_${SITE_URL}_`
  );
}

function mensajeAvance(caso, estado) {
  const name = caso.name || 'cliente';
  return (
    `📊 *Recupero 24/7 — Avance de su caso*\n\n` +
    `Estimado/a *${name}*, su caso *${caso.caso_number}*` +
    (caso.ticket_number ? ` (ticket ${caso.ticket_number})` : '') + ` ha pasado a:\n\n` +
    `*${estado}*\n` +
    (caso.technician && caso.technician !== 'Sin asignar' ? `🔧 Técnico: ${caso.technician}\n` : '') +
    `\n_Escriba *${caso.caso_number}* para ver el detalle completo._\n_${SITE_URL}_`
  );
}

// Cierre del proceso: constancia de entrega y agradecimiento
function mensajeEntregado(caso, estado) {
  const name = caso.name || 'cliente';
  return (
    `🤝 *Recupero 24/7 — Equipo entregado*\n\n` +
    `Estimado/a *${name}*, registramos la entrega de su equipo` + (caso.device ? ` (${caso.device})` : '') +
    ` del caso *${caso.caso_number}*` + (caso.ticket_number ? ` (ticket ${caso.ticket_number})` : '') + `.\n\n` +
    `📊 Estado: *${estado}*\n\n` +
    `Gracias por confiar en nosotros. Si tiene alguna consulta sobre sus datos, escríbanos por este medio.\n_${SITE_URL}_`
  );
}

// registro: { tipo, caso } para seguir la entrega en el panel (por ejemplo, tipo 'aviso' del caso X)
async function enviarWhatsApp(to, body, contentSid, variables, { tipo = null, caso = null } = {}) {
  const from = process.env.TWILIO_WHATSAPP_NUMBER;
  if (!from) return { ok: false, error: 'TWILIO_WHATSAPP_NUMBER no configurado' };

  // Modo simulación (desarrollo/pruebas): registra el mensaje sin llamar a Twilio
  if (process.env.NOTIFICACIONES_DRY_RUN === '1') {
    console.log(`[NOTIF] (simulado) → ${idCliente(to)}`);
    await logMessage(to, 'out', body, { tipo, caso });
    return { ok: true, sid: 'dry-run', to };
  }

  const params = { from, to };
  if (contentSid) { params.contentSid = contentSid; params.contentVariables = JSON.stringify(variables || {}); }
  else params.body = body;

  const msg = await getClient().messages.create(conConfirmacion(params));
  await logMessage(to, 'out', body, { sid: msg.sid, tipo, caso });
  console.log(`[NOTIF] → ${idCliente(to)} (${msg.sid})`);
  return { ok: true, sid: msg.sid, to };
}

// tipo: 'creado' | 'avance'. Devuelve { ok, to, sid?, error? }; nunca lanza.
async function notificarCaso(casoNumber, tipo) {
  if (process.env.NOTIFICAR_AVANCES === '0') return { ok: false, skipped: true, error: 'Notificaciones desactivadas (NOTIFICAR_AVANCES=0)' };
  try {
    const caso = await queryOne('SELECT * FROM casos WHERE caso_number = $1', [casoNumber]);
    if (!caso) return { ok: false, error: 'Caso no encontrado' };

    const to = await resolverDestino(caso);
    if (!to) return { ok: false, error: 'El caso no tiene un WhatsApp de contacto válido (ticket o teléfono)' };

    const estado     = await labelEstadoCaso(caso.status) || caso.status || '—';
    const body       = tipo === 'creado' ? mensajeCasoCreado(caso, estado)
                     : caso.status === ESTADO_ENTREGADO ? mensajeEntregado(caso, estado) : mensajeAvance(caso, estado);
    const contentSid = tipo === 'creado' ? process.env.TWILIO_CONTENT_SID_CASO_CREADO : process.env.TWILIO_CONTENT_SID_CASO_AVANCE;
    const variables  = { 1: caso.name || 'cliente', 2: caso.caso_number, 3: caso.ticket_number || '—', 4: estado };

    const r = await enviarWhatsApp(to, body, contentSid || null, variables, { tipo: 'aviso', caso: casoNumber });
    trackEvent('NotificacionCaso', { caso: casoNumber, tipo, cliente: idCliente(to), ok: String(r.ok) });
    return r;
  } catch (err) {
    trackException(err, { service: 'notifier', caso: casoNumber, tipo });
    console.error('[NOTIF] Error:', err.message);
    return { ok: false, error: err.message };
  }
}

// Aviso al equipo (por ejemplo, un cliente pidió un especialista) a los WhatsApp de AVISO_EQUIPO_WHATSAPP,
// separados por coma. Fuera de las 24 h desde el último mensaje de ese número, WhatsApp exige una plantilla
// aprobada: AVISO_EQUIPO_CONTENT_SID con la variable {{1}} = texto del aviso. No se guarda en Conversaciones.
// Sin números en AVISO_EQUIPO_WHATSAPP no se envía nada (sin costo): el equipo ve las derivaciones en el panel.
function destinosEquipo() {
  return String(process.env.AVISO_EQUIPO_WHATSAPP || '').split(',').map(destinoWhatsApp).filter(Boolean);
}

async function avisarEquipo(texto) {
  const destinos = destinosEquipo();
  const from = process.env.TWILIO_WHATSAPP_NUMBER;
  if (!destinos.length || !from) return { ok: false, skipped: true };
  const contentSid = process.env.AVISO_EQUIPO_CONTENT_SID;
  let enviados = 0;
  for (const to of destinos) {
    try {
      if (process.env.NOTIFICACIONES_DRY_RUN === '1') console.log(`[AVISO-EQUIPO] (simulado) → ${idCliente(to)}`);
      else await getClient().messages.create(conConfirmacion(contentSid
        ? { from, to, contentSid, contentVariables: JSON.stringify({ 1: texto }) }
        : { from, to, body: texto }));
      enviados++;
    } catch (err) {
      console.warn('[AVISO-EQUIPO] No se pudo enviar:', err.message);
    }
  }
  return { ok: enviados > 0, enviados };
}

// Respuesta del asistente a un mensaje del cliente (texto libre: es dentro de la ventana de 24 h).
// `from` es el número que recibió el mensaje (To del webhook). No se guarda en Conversaciones: el asistente
// ya la guardó al escribirla. Lanza el error de Twilio para que la cola decida si reintenta.
async function responderWhatsApp(to, body, from) {
  const origen = from || process.env.TWILIO_WHATSAPP_NUMBER;
  if (!origen) throw new Error('TWILIO_WHATSAPP_NUMBER no configurado');
  if (process.env.NOTIFICACIONES_DRY_RUN === '1') {
    console.log(`[RESPUESTA] (simulada) → ${idCliente(to)}`);
    return { sid: 'dry-run' };
  }
  return getClient().messages.create(conConfirmacion({ from: origen, to, body }));
}

// «Escribiendo…» mientras se prepara la respuesta: Twilio (beta pública) lo muestra hasta que llega la
// respuesta o por 25 s, y marca el mensaje como leído. No se muestra si la conversación espera a una
// persona (el asistente no va a responder). Si Twilio lo rechaza, se deja de pedir por 10 minutos;
// nunca bloquea la respuesta. INDICADOR_ESCRIBIENDO=0 lo desactiva.
let escribiendoPausadoHasta = 0;
async function indicarEscribiendo(phone, messageSid) {
  if (process.env.INDICADOR_ESCRIBIENDO === '0' || !/^(SM|MM)[0-9a-f]{32}$/i.test(messageSid || '')) return false;
  if (Date.now() < escribiendoPausadoHasta) return false;
  const conv = await queryOne('SELECT state FROM conversations WHERE phone=$1', [phone]).catch(() => null);
  if (conv && conv.state === 'waiting') return false;
  if (process.env.NOTIFICACIONES_DRY_RUN === '1') {
    console.log(`[ESCRIBIENDO] (simulado) → ${idCliente(phone)}`);
    return true;
  }
  try {
    const indicador = getClient().messaging.v2.typingIndicator;
    if (!indicador) return false;
    await indicador.create({ channel: 'whatsapp', messageId: messageSid });
    return true;
  } catch (err) {
    escribiendoPausadoHasta = Date.now() + 10 * 60000;
    console.warn('[ESCRIBIENDO] Twilio no lo aceptó; se pausa 10 minutos:', err.message);
    return false;
  }
}

// Plantillas de los avisos: ¿Meta las aprobó y en qué categoría? Sin credenciales de Twilio no se consulta.
// El aviso al equipo lleva "activo": si hay números del equipo a los que enviarlo.
async function plantillasWhatsApp() {
  const conCredenciales = process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN;
  const lista = await revisarPlantillas(client || (conCredenciales ? getClient() : null));
  const activo = destinosEquipo().length > 0;
  return lista.map(p => (p.clave === 'aviso_equipo' ? { ...p, activo } : p));
}

module.exports = {
  notificarCaso, enviarWhatsApp, destinoWhatsApp, avisarEquipo, responderWhatsApp, indicarEscribiendo,
  plantillasWhatsApp, usarClienteTwilio,
};
