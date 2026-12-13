// src/services/entregas.js — ¿Llegó cada mensaje de WhatsApp? (mejora 6 del informe)
//
// Cada mensaje que se envía por la API de Twilio lleva un statusCallback: Twilio avisa a /webhook/estado
// cuando el mensaje se envió, se entregó, se leyó o no llegó (con el código de error de WhatsApp).
// El estado queda en la fila del mensaje (messages.entrega) y se ve en el panel:
//  · en el chat y en el historial del caso (enviado, entregado, leído, no llegó);
//  · en Inicio, los avisos de caso que no llegaron en los últimos 7 días (hasta que uno posterior llegue);
//  · en Configuración → WhatsApp, el resumen del mes y si las plantillas están aprobadas.
// Si una respuesta del asistente no llega, la conversación aparece en Inicio («falla técnica»).
const { query, queryOne } = require('../data/database');
const { trackEvent } = require('../config/azure');
const { idCliente } = require('./privacidad');

// Los estados llegan en cualquier orden: solo se avanza (un «sent» tardío no tapa un «read»)
const RANGO = { accepted: 0, scheduled: 0, queued: 0, sending: 0, sent: 1, delivered: 2, read: 3, undelivered: 4, failed: 4 };
const NO_LLEGO = ['undelivered', 'failed'];
const RANGO_SQL = `CASE WHEN entrega IS NULL THEN -1 WHEN entrega='sent' THEN 1 WHEN entrega='delivered' THEN 2
  WHEN entrega='read' THEN 3 WHEN entrega IN ('undelivered','failed') THEN 4 ELSE 0 END`;

// URL pública a la que Twilio informa el estado. Sin ella (desarrollo local) no se pide confirmación.
function urlEstado(env = process.env) {
  if (env.TWILIO_STATUS_CALLBACK_URL) return env.TWILIO_STATUS_CALLBACK_URL;
  if (env.TWILIO_WEBHOOK_URL) {
    try { return `${new URL(env.TWILIO_WEBHOOK_URL).origin}/webhook/estado`; } catch (_) { /* URL inválida */ }
  }
  return env.WEBSITE_HOSTNAME ? `https://${env.WEBSITE_HOSTNAME}/webhook/estado` : null;
}

const SID_VALIDO = /^(SM|MM)[0-9a-f]{32}$/i;
const esperar = ms => new Promise(ok => setTimeout(ok, ms));

// Une el SID de Twilio con el mensaje ya guardado en Conversaciones (el asistente guarda su respuesta
// antes de que la cola la envíe). Se busca el último mensaje saliente sin SID con el mismo texto.
async function vincularEnvio(phone, texto, sid, tipo = 'respuesta') {
  if (!SID_VALIDO.test(sid || '')) return false;
  const fila = await queryOne(
    `UPDATE messages SET sid=$3, tipo=$4 WHERE id = (
       SELECT id FROM messages WHERE phone=$1 AND direction='out' AND sid IS NULL AND body=$2
          AND created_at > NOW() - INTERVAL '15 minutes' ORDER BY id DESC LIMIT 1)
     RETURNING id`, [phone, String(texto || '').substring(0, 4000), sid, tipo]);
  return !!fila;
}

// Lo que envía Twilio a /webhook/estado: MessageSid, MessageStatus y, si falló, ErrorCode.
// resultado: 'actualizado' | 'sin_cambio' (repetido o atrasado) | 'desconocido' (SID sin registrar) | 'ignorado'
async function registrarEstado({ MessageSid, MessageStatus, ErrorCode } = {}) {
  const estado = String(MessageStatus || '').toLowerCase();
  if (!SID_VALIDO.test(MessageSid || '') || !(estado in RANGO)) return { resultado: 'ignorado' };
  const error = ErrorCode ? String(ErrorCode).substring(0, 20) : null;
  const fila = await queryOne(
    `UPDATE messages SET entrega=$2, entrega_error=$3, entrega_en=NOW()
      WHERE sid=$1 AND ${RANGO_SQL} < $4
      RETURNING id, phone, tipo, caso_number, entrega, entrega_error`,
    [MessageSid, estado, error, RANGO[estado]]);
  if (!fila) {
    const existe = await queryOne('SELECT 1 AS si FROM messages WHERE sid=$1 LIMIT 1', [MessageSid]);
    return { resultado: existe ? 'sin_cambio' : 'desconocido' };
  }
  if (NO_LLEGO.includes(estado)) await alNoLlegar(fila, estado, error);
  return { resultado: 'actualizado', fila };
}

// Twilio puede avisar antes de que el envío quede guardado: si el SID aún no figura, se reintenta una vez.
// Lo que sigue sin figurar son los avisos al equipo (no se guardan en Conversaciones).
async function procesarEstado(datos, { esperaMs = 3000 } = {}) {
  let r = await registrarEstado(datos);
  if (r.resultado === 'desconocido' && esperaMs > 0) { await esperar(esperaMs); r = await registrarEstado(datos); }
  const estado = String(datos.MessageStatus || '').toLowerCase();
  if (r.resultado === 'desconocido' && NO_LLEGO.includes(estado)) {
    const error = datos.ErrorCode ? String(datos.ErrorCode).substring(0, 20) : '';
    console.warn(`[ENTREGA] No llegó un mensaje sin registro en Conversaciones (aviso al equipo)${error ? ` (error ${error})` : ''}`);
    trackEvent('MensajeNoEntregado', { tipo: 'sin_registro', estado, error });
  }
  return r;
}

async function alNoLlegar(fila, estado, error) {
  const cliente = idCliente(fila.phone);
  console.warn(`[ENTREGA] No llegó a ${cliente}: ${fila.tipo || 'mensaje'}${error ? ` (error ${error})` : ''}`);
  trackEvent('MensajeNoEntregado', { cliente, tipo: fila.tipo || '', estado, error: error || '' });
  // Una respuesta del asistente que no llegó: el equipo la ve en Inicio. Los avisos de caso salen de
  // avisosNoEntregados (el cliente puede no tener conversación con el asistente).
  if (fila.tipo === 'respuesta') {
    const { registrarDerivacion } = require('./derivaciones');
    const conv = await queryOne('SELECT name, ticket_number FROM conversations WHERE phone=$1', [fila.phone]).catch(() => null);
    await registrarDerivacion(fila.phone, 'falla', { nombre: conv && conv.name, ticket: conv && conv.ticket_number })
      .catch(e => console.error('[ENTREGA] No se pudo marcar la conversación:', e.message));
  }
}

// Avisos de caso que no llegaron en los últimos 7 días y que ningún aviso posterior del mismo caso arregló
function avisosNoEntregados(limite = 10) {
  return query(
    `SELECT * FROM (
       SELECT DISTINCT ON (m.caso_number) m.caso_number, m.entrega, m.entrega_error, m.entrega_en, m.phone,
              c.name, c.device, c.status
         FROM messages m JOIN casos c ON c.caso_number = m.caso_number
        WHERE m.tipo='aviso' AND m.entrega IN ('undelivered','failed') AND m.entrega_en > NOW() - INTERVAL '7 days'
          AND NOT EXISTS (SELECT 1 FROM messages m2 WHERE m2.caso_number = m.caso_number AND m2.tipo='aviso'
                            AND m2.id > m.id AND m2.entrega IN ('delivered','read'))
        ORDER BY m.caso_number, m.id DESC) x
     ORDER BY entrega_en DESC LIMIT $1`, [limite]);
}

// Resumen de los últimos 30 días por tipo (avisos de caso y respuestas del asistente)
async function resumenEntregas() {
  const filas = await query(
    `SELECT COALESCE(tipo,'respuesta') AS tipo,
        COUNT(*)::int AS enviados,
        COUNT(*) FILTER (WHERE entrega IN ('delivered','read'))::int AS entregados,
        COUNT(*) FILTER (WHERE entrega = 'read')::int AS leidos,
        COUNT(*) FILTER (WHERE entrega IN ('undelivered','failed'))::int AS no_llegaron,
        COUNT(*) FILTER (WHERE entrega IS NULL OR entrega IN ('accepted','scheduled','queued','sending','sent'))::int AS sin_confirmar
       FROM messages WHERE direction='out' AND sid IS NOT NULL AND created_at > NOW() - INTERVAL '30 days'
      GROUP BY 1`);
  const vacio = { enviados: 0, entregados: 0, leidos: 0, no_llegaron: 0, sin_confirmar: 0 };
  const por = Object.fromEntries(filas.map(f => [f.tipo, f]));
  return { aviso: { ...vacio, ...por.aviso, tipo: 'aviso' }, respuesta: { ...vacio, ...por.respuesta, tipo: 'respuesta' } };
}

// Últimos mensajes que no llegaron (para revisar en el panel)
function fallasRecientes(limite = 20) {
  return query(
    `SELECT m.id, m.created_at, m.phone, m.tipo, m.caso_number, m.entrega, m.entrega_error, m.entrega_en, c.name
       FROM messages m LEFT JOIN conversations c ON c.phone = m.phone
      WHERE m.entrega IN ('undelivered','failed') AND m.created_at > NOW() - INTERVAL '30 days'
      ORDER BY m.id DESC LIMIT $1`, [limite]);
}

// Plantillas de los avisos (Twilio Content): nombre, texto, si Meta las aprobó y en qué categoría.
// Fuera de las 24 h desde el último mensaje del cliente, WhatsApp solo entrega plantillas aprobadas.
const PLANTILLAS = [
  { clave: 'caso_creado', variable: 'TWILIO_CONTENT_SID_CASO_CREADO', aviso: 'Caso registrado' },
  { clave: 'caso_avance', variable: 'TWILIO_CONTENT_SID_CASO_AVANCE', aviso: 'Avance y entrega del caso' },
  { clave: 'aviso_equipo', variable: 'AVISO_EQUIPO_CONTENT_SID', aviso: 'Aviso al equipo (derivaciones)' },
];

const conTiempo = (promesa, ms) => Promise.race([promesa, new Promise((_, no) => setTimeout(() => no(new Error('Twilio no respondió a tiempo')), ms))]);

function textoDePlantilla(types) {
  for (const t of Object.values(types || {})) if (t && typeof t.body === 'string') return t.body;
  return '';
}

async function revisarPlantillas(cliente) {
  return Promise.all(PLANTILLAS.map(async p => {
    const sid = process.env[p.variable] || '';
    const base = { clave: p.clave, aviso: p.aviso, variable: p.variable, sid: sid || null };
    if (!sid) return { ...base, estado: 'sin_configurar' };
    if (!cliente) return { ...base, estado: 'sin_consultar' };
    try {
      const contenido = cliente.content.v1.contents(sid);
      const [info, aprobacion] = await conTiempo(Promise.all([contenido.fetch(), contenido.approvalFetch().fetch()]), 8000);
      const wa = (aprobacion && aprobacion.whatsapp) || {};
      return {
        ...base, nombre: info.friendlyName || wa.name || null, idioma: info.language || null, texto: textoDePlantilla(info.types),
        estado: String(wa.status || 'unsubmitted').toLowerCase(), categoria: wa.category ? String(wa.category).toUpperCase() : null,
        motivo_rechazo: wa.rejection_reason || null,
      };
    } catch (err) {
      return { ...base, estado: 'error', error: err.status === 404 ? 'Twilio no encuentra esta plantilla' : 'No se pudo consultar a Twilio' };
    }
  }));
}

module.exports = {
  urlEstado, vincularEnvio, registrarEstado, procesarEstado, avisosNoEntregados, resumenEntregas, fallasRecientes,
  revisarPlantillas, PLANTILLAS, RANGO,
};
