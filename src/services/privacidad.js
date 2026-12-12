// src/services/privacidad.js — Registros sin datos personales del cliente.
// La consola y Application Insights no guardan el número ni el texto de los mensajes: usan un código
// estable derivado del número (el mismo cliente siempre da el mismo código), que permite contar y
// seguir conversaciones sin exponer a la persona. El número real solo está en la base de datos.
const crypto = require('crypto');

function idCliente(phone) {
  if (!phone) return 'c-anon';
  const sal = process.env.SESSION_SECRET || process.env.ADMIN_API_KEY || 'recupero';
  return 'c-' + crypto.createHmac('sha256', sal).update(String(phone)).digest('hex').slice(0, 10);
}

module.exports = { idCliente };
