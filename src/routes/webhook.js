// src/routes/webhook.js — Mensajes de WhatsApp que entrega Twilio
//
// Con la cola (services/colaMensajes.js) el webhook solo guarda el mensaje y confirma a Twilio con una
// respuesta vacía en milisegundos; la respuesta al cliente sale después por la API de Twilio.
// PROCESAMIENTO_ASINCRONO=0 vuelve a responder dentro de la misma petición (como antes), y también se
// responde así si la cola no puede guardar el mensaje (por ejemplo, mientras la base de datos arranca).
const express = require('express');
const twilio  = require('twilio');
const { validarFirmaTwilio } = require('../services/firmaTwilio');
const { idCliente } = require('../services/privacidad');
const { trackEvent, trackException } = require('../config/azure');
const { procesarEstado } = require('../services/entregas');

const asincronoActivo = () => process.env.PROCESAMIENTO_ASINCRONO !== '0';

function responderTwiml(res, twiml) {
  res.writeHead(200, { 'Content-Type': 'text/xml' });
  res.end(twiml.toString());
}

function crearWebhook({ handleMessage, cola = null, esperaEstadoMs = 3000 }) {
  const router = express.Router();

  // Estado de entrega de lo que se envió (statusCallback, ver services/entregas.js): enviado, entregado,
  // leído o no llegó. Twilio solo necesita el 200; el estado se guarda después.
  router.post('/webhook/estado', validarFirmaTwilio, (req, res) => {
    res.status(200).end();
    procesarEstado(req.body || {}, { esperaMs: esperaEstadoMs })
      .catch(err => console.error('[ENTREGA] No se pudo registrar el estado:', err.message));
  });

  router.post('/webhook', validarFirmaTwilio, async (req, res) => {
    const inicio = Date.now();
    const b      = req.body || {};
    const phone  = b.From || '';
    const text   = b.Body || '';
    const meta   = { profileName: b.ProfileName || null, externalUserId: b.ExternalUserId || null };
    const cliente = idCliente(phone);   // en los registros no va el número ni el texto del cliente
    console.log(`[IN]  ${cliente} (${text.length} caracteres)`);

    if (cola && phone && asincronoActivo()) {
      try {
        const { nuevo } = await cola.recibir({
          sid: b.MessageSid || b.SmsMessageSid || null, phone, para: b.To || null, texto: text, ...meta,
        });
        if (!nuevo) {
          console.log(`[DUP] ${cliente}: Twilio entregó dos veces el mismo mensaje; se descarta`);
          trackEvent('MensajeDuplicado', { cliente });
        }
        return responderTwiml(res, new twilio.twiml.MessagingResponse());
      } catch (err) {
        trackException(err, { cliente, etapa: 'cola' });
        console.error('[COLA] No se pudo guardar el mensaje; se responde en el momento:', err.message);
      }
    }

    // Respuesta dentro de la misma petición (Twilio espera hasta ~15 s)
    const twiml = new twilio.twiml.MessagingResponse();
    try {
      const reply = await handleMessage(phone, text, meta);
      if (reply) {
        twiml.message(reply);
        console.log(`[OUT] ${cliente}`);
        trackEvent('MensajeEnviado', { cliente, mensajes: '1', latencia_ms: String(Date.now() - inicio) });
      }
    } catch (err) {
      trackException(err, { cliente });
      console.error('[ERROR] webhook:', err.message);
      twiml.message('😅 Problema técnico. Escribe *menú* para continuar.');
    }
    responderTwiml(res, twiml);
  });

  return router;
}

module.exports = { crearWebhook, asincronoActivo };
