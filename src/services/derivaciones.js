// src/services/derivaciones.js — Cuando el cliente necesita a una persona.
// · Se marca la conversación (espera_motivo y espera_desde): aparece en Inicio del panel y en el
//   contador del menú hasta que alguien del equipo la marque como atendida.
// · Se avisa al equipo por WhatsApp si AVISO_EQUIPO_WHATSAPP tiene números (ver notifier.avisarEquipo).
// · Mientras espera, el asistente no repite el mismo mensaje a cada línea: responde como mucho una
//   vez cada ESPERA_AVISO_MINUTOS (30 por defecto). Todo lo que escribe queda guardado.
const { execute, queryOne } = require('../data/database');
const { updateSession } = require('./sessionManager');
const { avisarEquipo } = require('./notifier');
const { trackEvent } = require('../config/azure');
const { idCliente } = require('./privacidad');

const MOTIVOS = {
  especialista: 'pidió hablar con un especialista',
  limite:       'escribió muchos mensajes hoy y espera respuesta',
  falla:        'no recibió respuesta por una falla técnica',
};

const minutosEntreAvisos = () => Math.max(1, parseInt(process.env.ESPERA_AVISO_MINUTOS || '30', 10) || 30);

// Devuelve true si es una derivación nueva (y entonces se avisó al equipo)
async function registrarDerivacion(phone, motivo, { nombre, ticket } = {}) {
  const previa = await queryOne('SELECT espera_motivo FROM conversations WHERE phone=$1', [phone]);
  await execute(
    `UPDATE conversations SET espera_motivo=$2, espera_desde=COALESCE(espera_desde, NOW()), espera_aviso_en=NOW()
      WHERE phone=$1`, [phone, motivo]);
  if (previa && previa.espera_motivo) return false;
  trackEvent('DerivacionAPersona', { cliente: idCliente(phone), motivo });
  const texto = `Recupero 24/7: ${nombre || 'Un cliente'}${ticket ? ` (ticket ${ticket})` : ''} ${MOTIVOS[motivo] || 'necesita atención'}. Revise Inicio en el panel.`;
  avisarEquipo(texto).catch(() => {});
  return true;
}

// El equipo ya atendió al cliente: deja de figurar como pendiente y el asistente vuelve a responder
async function cerrarDerivacion(phone) {
  const fila = await queryOne(
    `UPDATE conversations SET espera_motivo=NULL, espera_desde=NULL, espera_aviso_en=NULL,
        state=CASE WHEN state='waiting' THEN 'menu' ELSE state END, updated_at=NOW()
      WHERE phone=$1 RETURNING phone`, [phone]);
  await updateSession(phone, {});   // borra la sesión guardada en Redis
  return !!fila;
}

// ¿Se puede volver a responder "le atenderá un especialista"? Como mucho una vez cada N minutos.
async function puedeAvisarEspera(phone) {
  const fila = await queryOne(
    `UPDATE conversations SET espera_aviso_en=NOW()
      WHERE phone=$1 AND (espera_aviso_en IS NULL OR espera_aviso_en < NOW() - make_interval(mins => $2))
      RETURNING phone`, [phone, minutosEntreAvisos()]);
  return !!fila;
}

// ¿Ya está esperando a una persona y se le avisó hace poco? Entonces pedirlo otra vez no repite el mensaje
async function derivadoHacePoco(phone) {
  const fila = await queryOne(
    `SELECT 1 AS si FROM conversations WHERE phone=$1 AND espera_motivo IS NOT NULL
        AND espera_aviso_en > NOW() - make_interval(mins => $2)`, [phone, minutosEntreAvisos()]);
  return !!fila;
}

module.exports = { registrarDerivacion, cerrarDerivacion, puedeAvisarEspera, derivadoHacePoco, MOTIVOS };
