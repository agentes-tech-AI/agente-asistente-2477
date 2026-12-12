// src/services/rateLimiter.js — Límite de mensajes por cliente (protege contra abusos y el costo de la IA)
// Los clientes suelen escribir en ráfagas cortas («hola» «tengo un disco» «no prende»), por eso el
// límite por minuto es holgado. Un mensaje que lo supera NO se pierde: queda guardado y el cliente
// recibe un aviso (ver responderLimite en messageHandler.js).
const { getRedis } = require('./redisClient');

const MAX_MIN = parseInt(process.env.MAX_MSGS_PER_MINUTE || '12');
const MAX_DAY = parseInt(process.env.MAX_MSGS_PER_DAY   || '150');
const DELAY   = parseInt(process.env.TYPING_DELAY_MS    || '0');

async function checkLimit(phone) {
  try {
    const redis  = getRedis();
    const now    = new Date();
    const keyMin = `rl:m:${phone}:${now.toISOString().substring(0,16)}`;
    const keyDay = `rl:d:${phone}:${now.toISOString().substring(0,10)}`;

    const [cMin, cDay] = await Promise.all([redis.incr(keyMin), redis.incr(keyDay)]);
    if (cMin === 1) await redis.expire(keyMin, 60);
    if (cDay === 1) await redis.expire(keyDay, 86400);

    if (cMin > MAX_MIN) return { allowed: false, reason: 'min' };
    if (cDay > MAX_DAY) return { allowed: false, reason: 'day' };
    return { allowed: true };
  } catch (_) {
    return { allowed: true }; // si Redis falla, no bloqueamos
  }
}

// Pausa opcional "escribiendo…" antes de cada respuesta. Viene desactivada: con la API oficial de
// WhatsApp (Twilio) no hace falta y solo hace esperar al cliente. TYPING_DELAY_MS=800 la vuelve a activar.
function typingDelay(extra = 0) {
  if (DELAY <= 0) return Promise.resolve();
  const ms = DELAY + Math.floor(Math.random() * 400) + extra;
  return new Promise(r => setTimeout(r, ms));
}

// Avisar del límite una sola vez por ventana (minuto o día), no a cada mensaje.
// Sin Redis el límite no se aplica, así que tampoco hay nada que avisar dos veces.
async function primerAvisoDeLimite(phone, motivo) {
  try {
    const r = await getRedis().set(`rl:aviso:${motivo}:${phone}`, '1', 'EX', motivo === 'day' ? 86400 : 60, 'NX');
    return r === 'OK';
  } catch (_) {
    return true;
  }
}

module.exports = { checkLimit, typingDelay, primerAvisoDeLimite };
