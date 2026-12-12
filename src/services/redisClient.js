// src/services/redisClient.js — Upstash Redis con TLS (puerto 6379)
const Redis = require('ioredis');

let client = null;
let ultimoError = null;   // código del último error de conexión (para /api/admin/ping)

// Solo el código (ENOTFOUND, WRONGPASS, CERT_HAS_EXPIRED…): nunca el mensaje, que puede llevar el host
function codigoError(e) {
  const c = (e && (e.code || (e.errors && e.errors[0] && e.errors[0].code))) || (/^([A-Z][A-Z_]+)\b/.exec((e && e.message) || '') || [])[1];
  return /^[A-Z0-9_]+$/.test(c || '') ? c : 'ERROR';
}

// Sin REDIS_URL (desarrollo y pruebas) toda operación falla al instante y quien llama usa
// su alternativa: la sesión se lee de PostgreSQL y el límite de mensajes no se aplica.
// Así no se intenta conectar a un Redis local inexistente en cada mensaje.
const SIN_REDIS = new Proxy({}, {
  get: (_, prop) => (prop === 'then' ? undefined : () => Promise.reject(new Error('Redis no configurado'))),
});

function getRedis() {
  if (!process.env.REDIS_URL) return SIN_REDIS;
  if (!client) {
    const host = (process.env.REDIS_URL || '')
      .replace('rediss://default:', '')
      .replace(/:.+@/, '@')
      .split('@')[1]?.split(':')[0]
      || 'localhost';

    client = new Redis({
      host,
      port:     parseInt(process.env.REDIS_PORT || '6379'),
      password: process.env.REDIS_PASSWORD,
      // Upstash usa TLS en el puerto 6379 y su certificado se verifica.
      // REDIS_TLS_INSEGURO=1 desactiva la verificación, solo para diagnosticar un problema puntual.
      tls:      process.env.REDIS_TLS_INSEGURO === '1' ? { rejectUnauthorized: false } : { servername: host },
      retryStrategy: (t) => t > 4 ? null : t * 300,
      enableReadyCheck: true,
      lazyConnect: true,
    });

    client.on('connect', () => console.log('[Redis] Conectado a Upstash ✓'));
    client.on('ready',   () => { ultimoError = null; });
    // AggregateError (varios intentos IPv4/IPv6) llega sin message: usar el primer error interno
    client.on('error',   (e) => {
      ultimoError = codigoError(e);
      console.warn('[Redis] Error:', e.message || e.errors?.[0]?.message || e.code || String(e));
    });
  }
  return client;
}

module.exports = { getRedis, ultimoErrorRedis: () => ultimoError, codigoError };
