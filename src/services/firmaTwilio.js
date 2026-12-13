// src/services/firmaTwilio.js — Solo se aceptan mensajes firmados por Twilio (X-Twilio-Signature).
// En Azure (WEBSITE_HOSTNAME) o con NODE_ENV=production la firma se valida siempre, aunque falte
// alguna variable: sin TWILIO_AUTH_TOKEN se rechaza todo en lugar de aceptar mensajes sin verificar.
// Solo se omite en desarrollo y en las pruebas locales.
const twilio = require('twilio');

const debeValidar = (env = process.env) => !!env.WEBSITE_HOSTNAME || env.NODE_ENV === 'production';

// Twilio firma la URL pública exacta. Detrás del proxy de Azure se prueban las formas posibles
// (URL configurada, nombre de Azure y el host que llegó); todas exigen el token, así que es igual de seguro.
function urlsCandidatas(req, env = process.env) {
  const ruta = req.originalUrl || req.url || '/';
  const urls = new Set();
  if (env.TWILIO_WEBHOOK_URL) {
    urls.add(env.TWILIO_WEBHOOK_URL);
    try { urls.add(new URL(ruta, env.TWILIO_WEBHOOK_URL).href); } catch (_) { /* URL inválida */ }
  }
  if (env.TWILIO_STATUS_CALLBACK_URL) urls.add(env.TWILIO_STATUS_CALLBACK_URL);
  const hosts = [env.WEBSITE_HOSTNAME, String(req.headers['x-forwarded-host'] || '').split(',')[0].trim(), req.headers.host];
  for (const h of hosts) if (h) urls.add(`https://${h}${ruta}`);
  return [...urls];
}

function firmaValida(req, env = process.env) {
  const token = env.TWILIO_AUTH_TOKEN;
  const firma = req.headers['x-twilio-signature'] || '';
  if (!token || !firma) return false;
  return urlsCandidatas(req, env).some(url => twilio.validateRequest(token, firma, url, req.body || {}));
}

function validarFirmaTwilio(req, res, next) {
  if (!debeValidar()) return next();
  if (firmaValida(req)) return next();
  console.warn(process.env.TWILIO_AUTH_TOKEN
    ? '[Security] Firma Twilio inválida: mensaje rechazado'
    : '[Security] Falta TWILIO_AUTH_TOKEN: no se puede validar la firma de Twilio, mensaje rechazado');
  return res.status(403).send('Forbidden');
}

module.exports = { validarFirmaTwilio, firmaValida, urlsCandidatas, debeValidar };
