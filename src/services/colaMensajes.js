// src/services/colaMensajes.js — Responder después de confirmar (mejora 9 del informe)
//
// Twilio espera la respuesta del webhook hasta ~15 s y no reintenta si se agota el tiempo: con la IA, la
// base de datos y la red en la misma petición, una respuesta lenta se perdía sin rastro. Ahora:
//  1. El webhook guarda el mensaje en mensajes_entrantes y confirma a Twilio al instante. El MessageSid
//     es único: si Twilio entrega dos veces el mismo mensaje, el segundo se descarta.
//  2. Muestra «escribiendo…» al cliente (Twilio, en beta: si falla, se sigue igual).
//  3. Espera AGRUPAR_MS (3 s) por si el cliente sigue escribiendo y responde la ráfaga en un solo turno
//     («hola» «tengo un disco» «no enciende» → una respuesta). Nunca espera más de AGRUPAR_MAX_MS (8 s).
//  4. Un turno a la vez por conversación: lo que llega mientras se responde va en el turno siguiente.
//  5. Envía la respuesta por la API de Twilio y reintenta los errores pasajeros (red, 429, 5xx).
//  6. Si algo falla, se disculpa con el cliente y la conversación aparece en Inicio del panel.
// La cola vive en PostgreSQL (y no en Redis) para no perder mensajes si Redis cae o el servidor se reinicia:
// al arrancar, y cada minuto, se retoman los mensajes pendientes.
const crypto = require('crypto');
const { query, execute, getPool } = require('../data/database');
const { trackEvent, trackException } = require('../config/azure');
const { idCliente } = require('./privacidad');
const { vincularEnvio } = require('./entregas');
const nlu = require('./nlu');

const entero = (valor, porDefecto) => {
  const n = parseInt(valor, 10);
  return Number.isFinite(n) && n >= 0 ? n : porDefecto;
};

const MAX_POR_TURNO   = 10;          // una ráfaga más larga se responde en varios turnos
const TURNO_COLGADO   = '2 minutes'; // un turno que no terminó en ese tiempo se da por interrumpido
const CONSERVAR_DIAS  = 7;           // después se borran (el texto queda en messages, como siempre)
const LARGO_WHATSAPP  = 1600;        // Twilio rechaza mensajes más largos (error 21617)

// La ráfaga se responde como un solo mensaje. Un saludo suelto no aporta si vino con algo más
// («hola» + «2» → «2», para que la opción del menú se entienda).
function unirRafaga(mensajes) {
  const textos = mensajes.map(m => String(m || '').trim()).filter(Boolean);
  const utiles = textos.filter(t => !esSoloSaludo(t));
  return (utiles.length ? utiles : textos.slice(-1)).join('\n');
}
const esSoloSaludo = texto => nlu.interpretarConReglas(texto).intencion === 'saludo';

// Parte un texto largo en mensajes de hasta 1.600 caracteres, cortando entre párrafos o líneas
function dividirMensaje(texto, largo = LARGO_WHATSAPP) {
  const partes = [];
  let resto = String(texto || '');
  while (resto.length > largo) {
    const trozo = resto.slice(0, largo);
    let corte = trozo.lastIndexOf('\n\n');
    if (corte < largo / 2) corte = trozo.lastIndexOf('\n');
    if (corte < largo / 2) corte = trozo.lastIndexOf(' ');
    if (corte < largo / 2) corte = largo;
    partes.push(resto.slice(0, corte).trimEnd());
    resto = resto.slice(corte).trimStart();
  }
  if (resto) partes.push(resto);
  return partes;
}

// Errores en los que conviene volver a intentar el envío: sin respuesta de Twilio, demasiadas
// solicitudes o falla del servidor. Un 4xx (número inválido, fuera de la ventana de 24 h…) no mejora.
function esPasajero(err) {
  const estado = Number(err && err.status);
  return !estado || estado === 429 || estado >= 500;
}

const esperar = ms => new Promise(r => setTimeout(r, ms));

// opciones:
//  procesar(phone, texto, meta) → texto de la respuesta o null (handleMessage)
//  enviar(to, texto, from)      → envía un mensaje por la API de Twilio; lanza si falla
//  escribiendo(phone, sid)      → muestra «escribiendo…» (opcional)
//  alFallar(phone, err)         → disculpa y aviso al equipo cuando no se pudo responder
//  agruparMs, esperaMaxMs, esperasReintento: tiempos (las pruebas usan valores cortos)
function crearCola(opciones) {
  const {
    procesar, enviar, escribiendo = async () => {}, alFallar = async () => {},
    agruparMs   = entero(process.env.AGRUPAR_MS, 3000),
    esperaMaxMs = entero(process.env.AGRUPAR_MAX_MS, 8000),
    esperasReintento = [1000, 4000],
  } = opciones;

  // Estado en memoria por conversación: temporizador de la ráfaga y si hay un turno en curso
  const conversaciones = new Map();
  const estado = phone => {
    if (!conversaciones.has(phone)) conversaciones.set(phone, { timer: null, primeraEn: 0, corriendo: false, otraVez: false });
    return conversaciones.get(phone);
  };
  let barrido = null;
  let detenida = false;

  // Guarda el mensaje. Devuelve { nuevo: false } si Twilio ya lo había entregado (mismo MessageSid).
  async function recibir({ sid, phone, para = null, texto = '', profileName = null, externalUserId = null }) {
    const id = sid || `local-${crypto.randomUUID()}`;
    const filas = await query(
      `INSERT INTO mensajes_entrantes (message_sid, phone, para, body, profile_name, external_user_id)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (message_sid) DO NOTHING RETURNING id`,
      [id, phone, para, String(texto).substring(0, 4000), profileName, externalUserId]);
    if (!filas.length) return { nuevo: false };
    Promise.resolve().then(() => escribiendo(phone, sid)).catch(() => {});
    programar(phone);
    return { nuevo: true };
  }

  // Espera a que el cliente termine de escribir (se reinicia con cada mensaje, con un máximo)
  function programar(phone) {
    if (detenida) return;
    const c = estado(phone);
    if (c.corriendo) { c.otraVez = true; return; }
    const ahora = Date.now();
    if (!c.primeraEn) c.primeraEn = ahora;
    const espera = Math.max(0, Math.min(agruparMs, c.primeraEn + esperaMaxMs - ahora));
    clearTimeout(c.timer);
    c.timer = setTimeout(() => turno(phone), espera);
  }

  async function turno(phone) {
    const c = estado(phone);
    c.timer = null; c.primeraEn = 0; c.corriendo = true;
    let quedan = false;
    try {
      const filas = await tomar(phone);
      quedan = filas.length === MAX_POR_TURNO;
      if (filas.length) await atender(phone, filas);
    } catch (err) {
      trackException(err, { cliente: idCliente(phone), etapa: 'cola' });
      console.error('[COLA] Error en el turno:', err.message);
    } finally {
      c.corriendo = false;
      if (c.otraVez || quedan) { c.otraVez = false; programar(phone); }
      else if (!c.timer) conversaciones.delete(phone);
    }
  }

  // Toma los mensajes pendientes de la conversación. El candado de la transacción y la revisión de turnos
  // en curso evitan que dos servidores respondan a la vez a la misma conversación.
  async function tomar(phone) {
    const cliente = await getPool().connect();
    try {
      await cliente.query('BEGIN');
      await cliente.query("SELECT pg_advisory_xact_lock(hashtext('turno:' || $1))", [phone]);
      const enCurso = await cliente.query(
        `SELECT 1 FROM mensajes_entrantes WHERE phone=$1 AND estado='procesando'
           AND tomado_en > NOW() - INTERVAL '${TURNO_COLGADO}' LIMIT 1`, [phone]);
      let filas = [];
      if (!enCurso.rowCount) {
        ({ rows: filas } = await cliente.query(
          `UPDATE mensajes_entrantes SET estado='procesando', tomado_en=NOW(), intentos=intentos+1
            WHERE id IN (SELECT id FROM mensajes_entrantes WHERE phone=$1 AND estado='pendiente' ORDER BY id LIMIT $2)
            RETURNING *`, [phone, MAX_POR_TURNO]));
      }
      await cliente.query('COMMIT');
      return filas.sort((a, b) => Number(a.id) - Number(b.id));
    } catch (err) {
      await cliente.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      cliente.release();
    }
  }

  async function atender(phone, filas) {
    const ids      = filas.map(f => f.id);
    const ultimo   = filas[filas.length - 1];
    const mensajes = filas.map(f => (f.body || '').trim());
    const desde    = Math.min(...filas.map(f => new Date(f.recibido_en).getTime()));
    const cliente  = idCliente(phone);

    let respuesta;
    try {
      respuesta = await procesar(phone, unirRafaga(mensajes), {
        mensajes, profileName: ultimo.profile_name, externalUserId: ultimo.external_user_id,
      });
    } catch (err) {
      // No se reintenta: el turno pudo haber cambiado la conversación (registro, cotización…)
      return fallar(phone, ids, err);
    }

    if (respuesta) {
      const partes = dividirMensaje(respuesta);
      let sidEnviado = null;
      try {
        for (const parte of partes) {
          const r = await enviarConReintentos(phone, parte, ultimo.para);
          if (r && r.sid) sidEnviado = r.sid;
        }
      } catch (err) {
        return fallar(phone, ids, err);
      }
      // Para saber si llegó (services/entregas.js): el SID del último mensaje enviado queda en la respuesta guardada
      await vincularEnvio(phone, respuesta, sidEnviado).catch(e => console.warn('[COLA] No se pudo guardar el SID:', e.message));
      const latencia = Date.now() - desde;
      console.log(`[OUT] ${cliente} (${filas.length} mensaje${filas.length > 1 ? 's' : ''}, ${latencia} ms)`);
      // mensajes: cuántos del cliente respondió este turno; partes: cuántos mensajes de WhatsApp se enviaron
      trackEvent('MensajeEnviado', { cliente, mensajes: String(filas.length), partes: String(partes.length), latencia_ms: String(latencia) });
    }
    // El texto ya quedó en messages (Conversaciones del panel): aquí solo se conserva el MessageSid
    await execute(`UPDATE mensajes_entrantes SET estado='listo', body=NULL, respondido_en=NOW() WHERE id = ANY($1)`, [ids]);
  }

  async function enviarConReintentos(phone, texto, from) {
    for (let intento = 0; ; intento++) {
      try {
        return await enviar(phone, texto, from);
      } catch (err) {
        if (intento >= esperasReintento.length || !esPasajero(err)) throw err;
        console.warn(`[COLA] Reintento de envío ${intento + 1} a ${idCliente(phone)}: ${err.message}`);
        await esperar(esperasReintento[intento]);
      }
    }
  }

  async function fallar(phone, ids, err) {
    trackException(err, { cliente: idCliente(phone), etapa: 'respuesta' });
    console.error(`[COLA] No se pudo responder a ${idCliente(phone)}:`, err.message);
    await execute(`UPDATE mensajes_entrantes SET estado='error', error=$2 WHERE id = ANY($1)`,
      [ids, String(err.message || err).substring(0, 300)]).catch(() => {});
    await Promise.resolve().then(() => alFallar(phone, err)).catch(e => console.error('[COLA] Aviso de falla:', e.message));
  }

  // Retoma lo que quedó a medias (reinicio del servidor, despliegue) y borra lo antiguo
  async function retomar() {
    if (detenida) return;
    try {
      await execute(
        `UPDATE mensajes_entrantes SET estado='pendiente' WHERE estado='procesando'
           AND tomado_en < NOW() - INTERVAL '${TURNO_COLGADO}' AND intentos < 2`);
      const colgados = await query(
        `UPDATE mensajes_entrantes SET estado='error', error='turno interrumpido dos veces'
          WHERE estado='procesando' AND tomado_en < NOW() - INTERVAL '${TURNO_COLGADO}' RETURNING phone`);
      for (const phone of new Set(colgados.map(f => f.phone))) {
        await Promise.resolve().then(() => alFallar(phone, new Error('turno interrumpido'))).catch(() => {});
      }
      const pendientes = await query(`SELECT DISTINCT phone FROM mensajes_entrantes WHERE estado='pendiente'`);
      for (const { phone } of pendientes) {
        const c = conversaciones.get(phone);
        if (!c || (!c.timer && !c.corriendo)) programar(phone);
      }
      await execute(`DELETE FROM mensajes_entrantes WHERE recibido_en < NOW() - make_interval(days => $1)`, [CONSERVAR_DIAS]);
    } catch (err) {
      console.error('[COLA] No se pudieron retomar los pendientes:', err.message);
    }
  }

  // Al arrancar (con la base lista) y luego cada minuto
  function iniciar(cadaMs = 60000) {
    detenida = false;
    clearInterval(barrido);
    barrido = setInterval(retomar, cadaMs);
    if (barrido.unref) barrido.unref();
    return retomar();
  }

  function detener() {
    detenida = true;
    clearInterval(barrido);
    for (const c of conversaciones.values()) clearTimeout(c.timer);
    conversaciones.clear();
  }

  // Para las pruebas: ¿queda algún turno esperando o en curso?
  const ocupada = () => [...conversaciones.values()].some(c => c.timer || c.corriendo);

  return { recibir, iniciar, detener, retomar, ocupada };
}

// En producción, cuando no se pudo responder: la conversación aparece en Inicio del panel (y se avisa al
// equipo por WhatsApp si está configurado) y, si Twilio lo permite, el cliente recibe una disculpa.
function avisoDeFalla(enviar) {
  return async phone => {
    const { queryOne } = require('../data/database');
    const { registrarDerivacion } = require('./derivaciones');
    const { logMessage } = require('./sessionManager');
    const { EMPRESA } = require('../config/empresa');
    const conv = await queryOne('SELECT name, ticket_number FROM conversations WHERE phone=$1', [phone]).catch(() => null);
    await registrarDerivacion(phone, 'falla', { nombre: conv && conv.name, ticket: conv && conv.ticket_number })
      .catch(e => console.error('[COLA] No se pudo marcar la conversación:', e.message));
    const texto = `😅 Tuvimos un problema técnico y no pudimos responder su último mensaje. Ya avisamos a nuestro equipo para que le responda. Si es urgente, escríbanos a ${EMPRESA.correo}.`;
    try {
      const r = await enviar(phone, texto);
      const sid = r && /^(SM|MM)[0-9a-f]{32}$/i.test(r.sid || '') ? r.sid : null;
      await logMessage(phone, 'out', texto, { sid, tipo: 'respuesta' });
    } catch (_) { /* si Twilio no responde, la conversación igual quedó en Inicio */ }
  };
}

module.exports = { crearCola, avisoDeFalla, unirRafaga, dividirMensaje, esPasajero };
