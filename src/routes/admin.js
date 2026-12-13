// src/routes/admin.js — API REST Panel Administración v6
const express = require('express');
const router  = express.Router();
const { query, execute, queryOne, nextCasoNumber } = require('../data/database');
const { estadoInicial, validarAvanceEstado, ESTADO_ENTREGADO } = require('../services/estados');
const { notificarCaso, destinoWhatsApp, plantillasWhatsApp } = require('../services/notifier');
const entregas = require('../services/entregas');
const ses = require('../services/sesiones');
const { cerrarDerivacion } = require('../services/derivaciones');
const { getRedis, ultimoErrorRedis } = require('../services/redisClient');

// Un caso abierto hace más de estos días se considera fuera de plazo (mismo umbral que la insignia roja del panel)
const DIAS_FUERA_DE_PLAZO = parseInt(process.env.PLAZO_CASO_DIAS || '7', 10) || 7;

// Caso "activo": todavía en trabajo (ni listo para recoger ni cancelado)
// Activo = en el laboratorio: ni listo para recoger, ni entregado, ni cancelado
const CASO_ACTIVO = "c.status NOT IN ('cancelado','listo_recoger','por_cancelar','entregado') AND COALESCE(c.pago,'') <> 'cancelado'";
const SIN_TECNICO = "COALESCE(NULLIF(c.technician,''),'Sin asignar') = 'Sin asignar'";

// Columnas de un caso para listas y ficha (nunca la evidencia en base64)
const COLS_CASO = `c.caso_number,c.ticket_number,c.phone,c.name,c.technician,c.status,c.description,c.device,c.resumen,c.symptom,c.pago,
  c.created_at,c.updated_at,c.entregado_at,c.evidencia_nombre,c.evidencia_tipo,
  EXTRACT(DAY FROM COALESCE(c.entregado_at, NOW()) - c.created_at)::int AS dias_abierto`;

// Paginación: ?limit=&offset= (con tope); sin limit se conserva el máximo histórico de cada lista
function paginacion(req, porDefecto, maximo) {
  const limit  = Math.min(Math.max(parseInt(req.query.limit, 10) || porDefecto, 1), maximo);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  return { limit, offset };
}

// Texto de búsqueda para ILIKE, con % y _ escapados
function patron(q) {
  const t = String(q || '').trim().slice(0, 80);
  return t ? `%${t.replace(/[\\%_]/g, '\\$&')}%` : null;
}

// Arma un WHERE con parámetros numerados a partir de pares [condición con ?, valor]
function construirWhere(condiciones) {
  const params = [];
  const partes = condiciones.map(([sql, ...valores]) => {
    let s = sql;
    for (const v of valores) { params.push(v); s = s.replace('?', `$${params.length}`); }
    return `(${s})`;
  });
  return { where: partes.length ? `WHERE ${partes.join(' AND ')}` : '', params };
}

// Un error inesperado no muestra detalles internos (SQL, rutas): el detalle queda en el registro del servidor
const ERROR_INTERNO = 'Ocurrió un error en el servidor. Intente de nuevo.';
const wrap = fn => (req,res,next) => fn(req,res,next).catch(err=>{
  console.error('[ADMIN]',err.message);
  res.status(500).json({error:ERROR_INTERNO});
});

// ── Ping público ──────────────────────────────────────────
// `arranque` cambia cada vez que el servidor se reinicia: confirma que un despliegue ya está en marcha.
const ARRANQUE = new Date().toISOString();
// redis: true si responde (con el certificado verificado), false si no, null si no está configurado.
// Si no responde, redis_error trae solo el código del error (ENOTFOUND, WRONGPASS, CERT_HAS_EXPIRED…)
router.get('/ping', async function(req, res) {
  const redis = process.env.REDIS_URL
    ? await Promise.race([getRedis().ping().then(r => r === 'PONG').catch(() => false), new Promise(ok => setTimeout(() => ok(false), 1500))])
    : null;
  const extra = redis === false ? { redis_error: ultimoErrorRedis() || 'SIN_RESPUESTA' } : {};
  res.json({ ok:true, time:new Date().toISOString(), arranque:ARRANQUE, hasKey:!!process.env.ADMIN_API_KEY, db:!!process.env.PGHOST, redis,
    asincrono: process.env.PROCESAMIENTO_ASINCRONO !== '0', ...extra });
});

// ── Usuarios y sesiones ───────────────────────────────────
// Si la tabla de usuarios aún no existe o la base no responde, la clave compartida sigue dando acceso.
const PRINCIPAL_DE_RESPALDO = { id: 0, usuario: 'admin', nombres: 'Administrador', apellidos: '', ubicacion: '', rol: 'admin', principal: true };
const ROLES = ['admin', 'usuario'];
const publico = u => ({ id: u.id, usuario: u.usuario, nombres: u.nombres, apellidos: u.apellidos || '', ubicacion: u.ubicacion || '', rol: u.rol, principal: !!u.principal });

async function usuarioPrincipal() {
  const u = await queryOne('SELECT * FROM usuarios WHERE principal LIMIT 1').catch(() => null);
  return u || PRINCIPAL_DE_RESPALDO;
}

// Cada petición del panel necesita a su usuario: se guarda unos segundos en memoria y se olvida
// en cuanto se edita cualquier usuario.
const cacheUsuarios = new Map();
const TTL_CACHE_USUARIO_MS = 30000;
const olvidarUsuarios = () => cacheUsuarios.clear();
async function usuarioPorId(id) {
  const k = String(id);
  const c = cacheUsuarios.get(k);
  if (c && c.hasta > Date.now()) return c.u;
  const u = (k === '0' || k === 'principal') ? await usuarioPrincipal() : await queryOne('SELECT * FROM usuarios WHERE id=$1', [id]);
  if (u) cacheUsuarios.set(k, { u, hasta: Date.now() + TTL_CACHE_USUARIO_MS });
  return u;
}

// IP del cliente. Azure la agrega al final de X-Forwarded-For (a veces con puerto); lo anterior lo puede
// escribir el propio cliente, así que no sirve para el freno de intentos fallidos.
const ipDe = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
  .split(',').pop().trim().replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1').replace(/^\[(.+)\]:\d+$/, '$1');

// Ingreso con usuario y contraseña. El administrador principal usa como contraseña la clave compartida.
const CIFRADO_FICTICIO = 'scrypt$' + Buffer.alloc(16).toString('base64') + '$' + Buffer.alloc(64).toString('base64');
router.post('/sesion', wrap(async (req, res) => {
  if (!process.env.ADMIN_API_KEY) return res.status(503).json({ error:'ADMIN_API_KEY no configurada' });
  const usuario = String((req.body || {}).usuario || '').trim().toLowerCase();
  const clave = String((req.body || {}).clave || '');
  if (!usuario || !clave) return res.status(400).json({ error: 'Escriba su usuario y su contraseña.' });
  const llave = `${ipDe(req)}|${usuario}`;
  if (ses.ingresoBloqueado(llave)) return res.status(429).json({ error: 'Demasiados intentos fallidos. Espere unos minutos y vuelva a intentarlo.' });

  let u = await queryOne('SELECT * FROM usuarios WHERE lower(usuario)=$1', [usuario]).catch(() => null);
  if (!u && usuario === 'admin') { const p = await usuarioPrincipal(); if (p.id === 0) u = p; }
  let correcta;
  if (!u) { await ses.claveCorrecta(clave, CIFRADO_FICTICIO); correcta = false; }   // mismo tiempo exista o no
  else if (u.principal) correcta = ses.igualSeguro(clave, process.env.ADMIN_API_KEY);
  else correcta = await ses.claveCorrecta(clave, u.clave_hash);
  if (!correcta) { ses.registrarFallo(llave); return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' }); }

  ses.registrarExito(llave);
  res.json({ token: ses.crearSesion(u), usuario: publico(u) });
}));

// ── Auth ──────────────────────────────────────────────────
// Sesión del panel (Authorization: Bearer …) o, por compatibilidad, la clave compartida
// (cabecera x-admin-key), que entra como el administrador principal. La clave ya no se acepta en la URL
// (?key=): quedaba en el historial del navegador y en los registros.
async function auth(req, res, next) {
  if (!process.env.ADMIN_API_KEY) return res.status(503).json({ error:'ADMIN_API_KEY no configurada' });
  try {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    if (bearer) {
      const s = ses.leerSesion(bearer[1]);
      const u = s && await usuarioPorId(s.u);
      if (!u || ses.versionCredencial(u) !== s.v) return res.status(401).json({ error: 'La sesión venció. Ingrese de nuevo.' });
      req.usuario = u;
      return next();
    }
    const key = req.headers['x-admin-key'];
    if (key && ses.igualSeguro(key, process.env.ADMIN_API_KEY)) { req.usuario = await usuarioPorId('principal'); return next(); }
    return res.status(401).json({ error:'No autorizado' });
  } catch (err) {
    console.error('[ADMIN] auth:', err.message);
    return res.status(500).json({ error: ERROR_INTERNO });
  }
}
router.use(auth);

const soloAdmin = (req, res, next) => (req.usuario && req.usuario.rol === 'admin')
  ? next() : res.status(403).json({ error: 'Solo un administrador puede administrar usuarios.' });

router.get('/yo', (req, res) => res.json(publico(req.usuario)));

// Contador del menú (solicitudes abiertas sin caso): una sola consulta liviana
router.get('/contadores', wrap(async (req, res) => {
  const fila = await queryOne(`SELECT
      (SELECT COUNT(*)::int FROM tickets t WHERE t.status='abierto'
        AND NOT EXISTS (SELECT 1 FROM casos k WHERE k.ticket_number=t.ticket_number)) AS n,
      (SELECT COUNT(*)::int FROM conversations WHERE espera_motivo IS NOT NULL) AS d`);
  res.json({ solicitudes_sin_atender: fila?.n || 0, derivaciones_pendientes: fila?.d || 0 });
}));

// Valida los datos de un usuario; devuelve el mensaje de error o null
function errorDeUsuario(d, { nuevo, principal }) {
  if (!/^[a-z0-9._-]{3,40}$/.test(d.usuario)) return 'El usuario debe tener de 3 a 40 caracteres: letras sin tildes, números, punto, guion o guion bajo.';
  if (!d.nombres) return 'Escriba los nombres.';
  if (d.nombres.length > 80 || d.apellidos.length > 80) return 'Los nombres y apellidos pueden tener hasta 80 caracteres.';
  if (d.ubicacion.length > 120) return 'La ubicación puede tener hasta 120 caracteres.';
  if (!ROLES.includes(d.rol)) return 'Elija un rol válido.';
  if (principal && d.clave) return 'La contraseña del administrador principal es la clave de acceso del servidor (ADMIN_API_KEY).';
  if (nuevo && !d.clave) return 'Escriba una contraseña.';
  if (d.clave && d.clave.length < ses.LARGO_MINIMO_CLAVE) return `La contraseña debe tener al menos ${ses.LARGO_MINIMO_CLAVE} caracteres.`;
  return null;
}
const leerUsuario = b => ({
  usuario: String(b.usuario || '').trim().toLowerCase(),
  nombres: String(b.nombres || '').trim(),
  apellidos: String(b.apellidos || '').trim(),
  ubicacion: String(b.ubicacion || '').trim(),
  rol: String(b.rol || 'usuario'),
  clave: String(b.clave || ''),
});
const usuarioRepetido = err => (err && err.code === '23505' ? 'Ya existe un usuario con ese nombre de usuario.' : null);

router.get('/usuarios', soloAdmin, wrap(async (req, res) => {
  res.json(await query(`SELECT id,usuario,nombres,apellidos,ubicacion,rol,principal,created_at
    FROM usuarios ORDER BY principal DESC, lower(nombres), lower(apellidos)`));
}));
router.post('/usuarios', soloAdmin, wrap(async (req, res) => {
  const d = leerUsuario(req.body || {});
  const error = errorDeUsuario(d, { nuevo: true, principal: false });
  if (error) return res.status(400).json({ error });
  try {
    const fila = await queryOne(`INSERT INTO usuarios (usuario,nombres,apellidos,ubicacion,rol,clave_hash)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [d.usuario, d.nombres, d.apellidos, d.ubicacion, d.rol, await ses.cifrarClave(d.clave)]);
    olvidarUsuarios();
    res.json({ ok: true, id: fila.id });
  } catch (err) {
    const repetido = usuarioRepetido(err);
    if (repetido) return res.status(400).json({ error: repetido });
    throw err;
  }
}));
router.put('/usuarios/:id', soloAdmin, wrap(async (req, res) => {
  const actual = await queryOne('SELECT * FROM usuarios WHERE id=$1', [req.params.id]);
  if (!actual) return res.status(404).json({ error: 'Usuario no encontrado' });
  const d = leerUsuario(req.body || {});
  if (actual.principal) d.rol = 'admin';   // el principal siempre es administrador
  const error = errorDeUsuario(d, { nuevo: false, principal: actual.principal });
  if (error) return res.status(400).json({ error });
  try {
    await execute(`UPDATE usuarios SET usuario=$1,nombres=$2,apellidos=$3,ubicacion=$4,rol=$5,
        clave_hash=COALESCE($6,clave_hash),updated_at=NOW() WHERE id=$7`,
      [d.usuario, d.nombres, d.apellidos, d.ubicacion, d.rol, d.clave ? await ses.cifrarClave(d.clave) : null, actual.id]);
  } catch (err) {
    const repetido = usuarioRepetido(err);
    if (repetido) return res.status(400).json({ error: repetido });
    throw err;
  }
  olvidarUsuarios();
  res.json({ ok: true });
}));
router.delete('/usuarios/:id', soloAdmin, wrap(async (req, res) => {
  const actual = await queryOne('SELECT id, principal FROM usuarios WHERE id=$1', [req.params.id]);
  if (!actual) return res.status(404).json({ error: 'Usuario no encontrado' });
  if (actual.principal) return res.status(400).json({ error: 'El administrador principal no se puede eliminar.' });
  if (Number(actual.id) === Number(req.usuario.id)) return res.status(400).json({ error: 'No puede eliminar su propio usuario.' });
  await execute('DELETE FROM usuarios WHERE id=$1', [actual.id]);
  olvidarUsuarios();
  res.json({ ok: true });
}));

// ── STATS ─────────────────────────────────────────────────
// Las consultas van en paralelo y los conteos de casos salen de una sola pasada por la tabla
// (antes eran unas 20 consultas, una tras otra).
router.get('/stats', wrap(async (req, res) => {
  const [[totales], [casos], porEtapa, leads, casosAtrasados, casosSinTecnico, casosListos, solicitudesSinAtender, derivaciones, avisosNoEntregados] = await Promise.all([
    query(`SELECT
        (SELECT COUNT(*) FROM conversations)::int AS convs,
        (SELECT COUNT(*) FROM messages)::int AS msgs,
        (SELECT COUNT(*) FROM messages WHERE created_at > NOW() - INTERVAL '24h' AND direction='in')::int AS hoy,
        (SELECT COUNT(*) FROM tickets WHERE status='abierto')::int AS tickets_abiertos,
        (SELECT COUNT(*) FROM services WHERE available=true)::int AS servicios,
        (SELECT COUNT(*) FROM faq)::int AS faqs,
        (SELECT COUNT(*) FROM tickets t WHERE t.status='abierto'
          AND NOT EXISTS (SELECT 1 FROM casos k WHERE k.ticket_number=t.ticket_number))::int AS sin_atender,
        (SELECT COUNT(*) FROM tickets t WHERE t.created_at > NOW() - INTERVAL '30 days')::int AS solicitudes_30d,
        (SELECT COUNT(*) FROM tickets t WHERE t.created_at > NOW() - INTERVAL '30 days'
          AND EXISTS (SELECT 1 FROM casos k WHERE k.ticket_number=t.ticket_number))::int AS con_caso_30d`),
    query(`SELECT
        COUNT(*) FILTER (WHERE ${CASO_ACTIVO})::int AS activos,
        COUNT(*) FILTER (WHERE ${CASO_ACTIVO} AND c.created_at < NOW() - make_interval(days => $1))::int AS atrasados,
        COUNT(*) FILTER (WHERE ${CASO_ACTIVO} AND ${SIN_TECNICO})::int AS sin_tecnico,
        COUNT(*) FILTER (WHERE ${CASO_ACTIVO} AND COALESCE(c.pago,'') <> 'pagado')::int AS pago_pendiente,
        COUNT(*) FILTER (WHERE c.status='listo_recoger' AND COALESCE(c.pago,'') <> 'cancelado')::int AS listos,
        COUNT(*) FILTER (WHERE c.status='entregado' AND c.entregado_at > NOW() - INTERVAL '30 days')::int AS entregados_30d
      FROM casos c`, [DIAS_FUERA_DE_PLAZO]),
    query(`SELECT c.status, COUNT(*)::int AS n FROM casos c
      WHERE c.status NOT IN ('cancelado','entregado') AND COALESCE(c.pago,'') <> 'cancelado' GROUP BY c.status`),
    query(`SELECT c.phone,c.contact_phone,c.context,c.name,c.updated_at,c.ticket_number,
        (SELECT k.caso_number FROM casos k WHERE k.ticket_number=c.ticket_number ORDER BY k.created_at LIMIT 1) AS caso_number
      FROM conversations c WHERE c.state='waiting' ORDER BY c.updated_at DESC LIMIT 20`),
    // Lo que requiere atención hoy (máx. 10 por tipo)
    query(`SELECT ${COLS_CASO} FROM casos c WHERE ${CASO_ACTIVO}
      AND c.created_at < NOW() - make_interval(days => $1) ORDER BY c.created_at LIMIT 10`, [DIAS_FUERA_DE_PLAZO]),
    query(`SELECT ${COLS_CASO} FROM casos c WHERE ${CASO_ACTIVO} AND ${SIN_TECNICO} ORDER BY c.created_at LIMIT 10`),
    query(`SELECT ${COLS_CASO}, EXTRACT(DAY FROM NOW() - c.updated_at)::int AS dias_listo FROM casos c
      WHERE c.status='listo_recoger' AND COALESCE(c.pago,'') <> 'cancelado' ORDER BY c.updated_at LIMIT 10`),
    query(`SELECT t.ticket_number,t.phone,t.contact_phone,t.name,t.email,t.summary,t.status,t.created_at
      FROM tickets t WHERE t.status='abierto' AND NOT EXISTS (SELECT 1 FROM casos k WHERE k.ticket_number=t.ticket_number)
      ORDER BY t.created_at DESC LIMIT 10`),
    // Clientes que esperan a una persona (pidieron un especialista o escribieron demasiado), los más antiguos primero
    query(`SELECT c.phone,c.contact_phone,c.name,c.ticket_number,c.espera_motivo,c.espera_desde,
        (SELECT m.body FROM messages m WHERE m.phone=c.phone AND m.direction='in' ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS ultimo_mensaje
      FROM conversations c WHERE c.espera_motivo IS NOT NULL ORDER BY c.espera_desde LIMIT 20`),
    // Avisos de caso que WhatsApp no entregó (el cliente no se enteró del avance)
    entregas.avisosNoEntregados(),
  ]);

  res.json({
    total_conversations: totales.convs, total_messages: totales.msgs, messages_today: totales.hoy,
    open_tickets: totales.tickets_abiertos, casos_pendientes: casos.activos, active_services: totales.servicios,
    total_faqs: totales.faqs, recent_leads: leads || [],
    dias_fuera_de_plazo: DIAS_FUERA_DE_PLAZO,
    indicadores: {
      casos_activos: casos.activos, casos_fuera_de_plazo: casos.atrasados, casos_sin_tecnico: casos.sin_tecnico,
      casos_pago_pendiente: casos.pago_pendiente, casos_listos: casos.listos, solicitudes_sin_atender: totales.sin_atender,
      casos_entregados_30d: casos.entregados_30d, solicitudes_30d: totales.solicitudes_30d, solicitudes_con_caso_30d: totales.con_caso_30d,
    },
    por_etapa: porEtapa,
    atencion: { derivaciones, avisos_no_entregados: avisosNoEntregados, casos_fuera_de_plazo: casosAtrasados, casos_sin_tecnico: casosSinTecnico, casos_listos: casosListos, solicitudes_sin_atender: solicitudesSinAtender },
  });
}));

// ── WHATSAPP: ENTREGAS Y PLANTILLAS ───────────────────────
// ¿Llegan los mensajes? Resumen de 30 días, últimos que no llegaron y estado de las plantillas en Meta
// (se consulta a Twilio con las credenciales del servidor; no devuelve ninguna clave).
router.get('/whatsapp', wrap(async (req, res) => {
  const [resumen, fallas, plantillas] = await Promise.all([
    entregas.resumenEntregas(), entregas.fallasRecientes(), plantillasWhatsApp(),
  ]);
  res.json({ confirmacion_activa: !!entregas.urlEstado(), resumen, fallas, plantillas });
}));

// ── BÚSQUEDA GLOBAL (Ctrl K) ──────────────────────────────
router.get('/buscar', wrap(async (req, res) => {
  const p = patron(req.query.q);
  if (!p || String(req.query.q).trim().length < 2) return res.json({ casos: [], solicitudes: [], conversaciones: [] });
  const casos = await query(`SELECT c.caso_number,c.ticket_number,c.name,c.device,c.status,c.pago FROM casos c
    WHERE c.caso_number ILIKE $1 OR c.ticket_number ILIKE $1 OR c.name ILIKE $1 OR c.device ILIKE $1 OR c.phone ILIKE $1
    ORDER BY c.created_at DESC LIMIT 6`, [p]);
  const solicitudes = await query(`SELECT t.ticket_number,t.name,t.summary,t.status,t.phone,t.contact_phone FROM tickets t
    WHERE t.ticket_number ILIKE $1 OR t.name ILIKE $1 OR t.email ILIKE $1 OR t.phone ILIKE $1 OR t.contact_phone ILIKE $1
    ORDER BY t.created_at DESC LIMIT 6`, [p]);
  const conversaciones = await query(`SELECT v.phone,v.name,v.ticket_number,v.contact_phone,v.updated_at FROM conversations v
    WHERE v.name ILIKE $1 OR v.phone ILIKE $1 OR v.contact_phone ILIKE $1 OR v.email ILIKE $1 OR v.ticket_number ILIKE $1
    ORDER BY v.updated_at DESC LIMIT 6`, [p]);
  res.json({ casos, solicitudes, conversaciones });
}));

// ── CASOS con DÍAS ────────────────────────────────────────
// Filtros: ?q= &estado= &tecnico= &pago= (o "sin") &vista=activos|fuera_de_plazo|sin_tecnico|pago_pendiente|listos|entregados
//          &desde=AAAA-MM-DD &hasta=AAAA-MM-DD &limit= &offset=   · Total en la cabecera X-Total-Count
router.get('/casos', wrap(async (req, res) => {
  const { q, estado, tecnico, pago, vista, desde, hasta } = req.query;
  const cond = [];
  const p = patron(q);
  if (p) cond.push(['c.caso_number ILIKE ? OR c.ticket_number ILIKE ? OR c.name ILIKE ? OR c.device ILIKE ? OR c.phone ILIKE ? OR c.resumen ILIKE ?', p, p, p, p, p, p]);
  if (estado)  cond.push(['c.status = ?', String(estado)]);
  if (tecnico) cond.push(tecnico === 'Sin asignar' ? [SIN_TECNICO] : ['c.technician = ?', String(tecnico)]);
  if (pago)    cond.push(pago === 'sin' ? ["COALESCE(c.pago,'') = ''"] : ['c.pago = ?', String(pago)]);
  if (vista === 'activos')        cond.push([CASO_ACTIVO]);
  if (vista === 'fuera_de_plazo') cond.push([CASO_ACTIVO], ['c.created_at < NOW() - make_interval(days => ?)', DIAS_FUERA_DE_PLAZO]);
  if (vista === 'sin_tecnico')    cond.push([CASO_ACTIVO], [SIN_TECNICO]);
  if (vista === 'pago_pendiente') cond.push([CASO_ACTIVO], ["COALESCE(c.pago,'') <> 'pagado'"]);
  if (vista === 'listos')         cond.push(["c.status = 'listo_recoger' AND COALESCE(c.pago,'') <> 'cancelado'"]);
  if (vista === 'entregados')     cond.push(["c.status = 'entregado'"]);
  if (/^\d{4}-\d{2}-\d{2}$/.test(desde || '')) cond.push(['c.created_at >= ?::date', desde]);
  if (/^\d{4}-\d{2}-\d{2}$/.test(hasta || '')) cond.push(["c.created_at < ?::date + INTERVAL '1 day'", hasta]);

  const { where, params } = construirWhere(cond);
  const { limit, offset } = paginacion(req, 500, 500);
  const [total] = await query(`SELECT COUNT(*)::int AS n FROM casos c ${where}`, params);
  const orden = vista === 'entregados' ? 'c.entregado_at DESC NULLS LAST, c.created_at DESC' : 'c.created_at DESC';
  const rows = await query(`SELECT ${COLS_CASO} FROM casos c ${where} ORDER BY ${orden}
    LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
  res.set('X-Total-Count', String(total?.n || 0));
  res.json(rows);
}));

// Ficha del caso: el caso, su solicitud de origen, la conversación de WhatsApp del cliente y sus otros casos
router.get('/casos/:num', wrap(async (req, res) => {
  const caso = await queryOne(`SELECT ${COLS_CASO}, (c.evidencia_pago IS NOT NULL) AS tiene_evidencia FROM casos c WHERE c.caso_number=$1`, [req.params.num]);
  if (!caso) return res.status(404).json({ error: 'Caso no encontrado' });

  const ticket = caso.ticket_number
    ? await queryOne('SELECT ticket_number,phone,contact_phone,name,email,summary,acuerdo,status,created_at,updated_at FROM tickets WHERE ticket_number=$1', [caso.ticket_number])
    : null;
  // La conversación es la del remitente de WhatsApp del ticket; si no hay ticket, la del teléfono del caso
  const telefonoChat = ticket?.phone || destinoWhatsApp(caso.phone) || caso.phone || null;
  const conversacion = telefonoChat
    ? await queryOne('SELECT phone,name,email,state,contact_phone,ticket_number,updated_at FROM conversations WHERE phone=$1', [telefonoChat])
    : null;
  const mensajes = telefonoChat
    ? await query(`SELECT * FROM (SELECT id,direction,body,created_at,tipo,caso_number,entrega,entrega_error,entrega_en FROM messages WHERE phone=$1 ORDER BY created_at DESC, id DESC LIMIT 200) m
        ORDER BY created_at ASC, id ASC`, [telefonoChat])
    : [];
  const otros_casos = await query(`SELECT c.caso_number,c.device,c.status,c.pago,c.created_at FROM casos c
    WHERE c.caso_number <> $1 AND ((c.ticket_number IS NOT NULL AND c.ticket_number = $2) OR (COALESCE(c.phone,'') <> '' AND c.phone = $3))
    ORDER BY c.created_at DESC LIMIT 10`, [caso.caso_number, caso.ticket_number, caso.phone]);
  res.json({ caso, ticket, conversacion, telefono_chat: telefonoChat, mensajes, otros_casos });
}));

// Una solicitud queda «cerrada» cuando todos sus casos se entregaron (o se cancelaron);
// si un caso vuelve atrás desde «Entregado», la solicitud vuelve a «en proceso».
async function sincronizarSolicitud(ticketNumber) {
  const [r] = await query(`SELECT COUNT(*) FILTER (WHERE status=$2)::int AS entregados,
      COUNT(*) FILTER (WHERE status NOT IN ($2,'cancelado') AND COALESCE(pago,'') <> 'cancelado')::int AS pendientes
    FROM casos WHERE ticket_number=$1`, [ticketNumber, ESTADO_ENTREGADO]);
  if (r?.entregados > 0 && r.pendientes === 0) {
    await execute("UPDATE tickets SET status='cerrado',updated_at=NOW() WHERE ticket_number=$1 AND status<>'cerrado'", [ticketNumber]);
  } else if (r?.pendientes > 0) {
    await execute("UPDATE tickets SET status='en_proceso',updated_at=NOW() WHERE ticket_number=$1 AND status='cerrado'", [ticketNumber]);
  }
}

// Un caso nace en el estado inicial; solo puede crearse en un estado más avanzado si ya está pagado.
// Una solicitud (ticket) normalmente tiene un solo caso: si ya tiene uno se responde 409, salvo confirmar_duplicado.
router.post('/casos', wrap(async (req, res) => {
  const {ticket_number,phone,name,technician,status,description,device,resumen,pago,confirmar_duplicado} = req.body;
  const inicial = await estadoInicial();
  const estado  = status || inicial;
  const errRegla = await validarAvanceEstado(inicial, estado, pago || null);
  if (errRegla) return res.status(400).json({error: errRegla});

  if (ticket_number && !confirmar_duplicado) {
    const existente = await queryOne('SELECT caso_number FROM casos WHERE ticket_number=$1 ORDER BY created_at LIMIT 1', [ticket_number]);
    if (existente) {
      return res.status(409).json({ error: `La solicitud ${ticket_number} ya tiene el caso ${existente.caso_number}.`, caso_existente: existente.caso_number });
    }
  }

  const caso_number = await nextCasoNumber();
  await execute(
    `INSERT INTO casos (caso_number,ticket_number,phone,name,technician,status,description,device,resumen,pago,entregado_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [caso_number,ticket_number||null,phone||'',name||'',technician||'Sin asignar',estado,description||'',device||'',resumen||'',pago||null,
     estado === ESTADO_ENTREGADO ? new Date() : null]
  );
  if (ticket_number) await execute("UPDATE tickets SET status='en_proceso',updated_at=NOW() WHERE ticket_number=$1",[ticket_number]);
  if (ticket_number && estado === ESTADO_ENTREGADO) await sincronizarSolicitud(ticket_number);

  // Notificar al cliente por WhatsApp que su caso fue registrado
  const notificacion = await notificarCaso(caso_number, 'creado');
  res.json({ok:true,caso_number,notificacion});
}));

// Regla: avanzar de estado exige pago registrado como "pagado"; cada avance se notifica al cliente.
router.put('/casos/:num', wrap(async (req, res) => {
  const {technician,status,description,device,resumen,pago,name,ticket_number,phone} = req.body;
  const actual = await queryOne('SELECT status, pago, ticket_number FROM casos WHERE caso_number=$1',[req.params.num]);
  if (!actual) return res.status(404).json({error:'Caso no encontrado'});

  const pagoEfectivo = pago !== undefined ? (pago || null) : actual.pago;
  const errRegla = await validarAvanceEstado(actual.status, status, pagoEfectivo);
  if (errRegla) return res.status(400).json({error: errRegla});

  await execute(
    `UPDATE casos SET technician=$1,status=$2,description=$3,device=$4,resumen=$5,pago=$6,name=$7,ticket_number=$8,
       phone=COALESCE(NULLIF($10,''),phone),updated_at=NOW(),
       entregado_at=CASE WHEN $2=$11 THEN COALESCE(entregado_at,NOW()) END WHERE caso_number=$9`,
    [technician,status,description,device,resumen||'',pagoEfectivo,name,ticket_number,req.params.num,phone||null,ESTADO_ENTREGADO]
  );

  const estado_cambiado = !!status && status !== actual.status;
  // Entregar cierra la solicitud; sacar un caso de «Entregado» la reabre
  if (estado_cambiado && (status === ESTADO_ENTREGADO || actual.status === ESTADO_ENTREGADO)) {
    for (const t of new Set([ticket_number, actual.ticket_number].filter(Boolean))) await sincronizarSolicitud(t);
  }
  const notificacion = estado_cambiado ? await notificarCaso(req.params.num, 'avance') : null;
  res.json({ok:true,estado_cambiado,notificacion});
}));

// Reenvío manual de la notificación del estado actual (p. ej. si el envío anterior falló)
router.post('/casos/:num/notificar', wrap(async (req, res) => {
  const notificacion = await notificarCaso(req.params.num, req.body?.tipo === 'creado' ? 'creado' : 'avance');
  res.json({ok: notificacion.ok, notificacion});
}));

router.delete('/casos/:num', wrap(async (req, res) => {
  await execute('DELETE FROM casos WHERE caso_number=$1',[req.params.num]);
  res.json({ok:true});
}));

// ── TICKETS ───────────────────────────────────────────────
// Filtros: ?q= &estado=abierto|en_proceso|cerrado &sin_caso=1 &limit= &offset=   · Total en X-Total-Count
// Cada solicitud trae caso_number (su primer caso) para no ofrecer "Crear caso" si ya lo tiene.
router.get('/tickets', wrap(async (req, res) => {
  const { q, estado, sin_caso } = req.query;
  const cond = [];
  const p = patron(q);
  if (p) cond.push(['t.ticket_number ILIKE ? OR t.name ILIKE ? OR t.email ILIKE ? OR t.phone ILIKE ? OR t.contact_phone ILIKE ? OR t.summary ILIKE ?', p, p, p, p, p, p]);
  if (estado) cond.push(['t.status = ?', String(estado)]);
  if (sin_caso === '1') cond.push(['NOT EXISTS (SELECT 1 FROM casos k WHERE k.ticket_number=t.ticket_number)']);
  const { where, params } = construirWhere(cond);
  const { limit, offset } = paginacion(req, 200, 500);
  const [total] = await query(`SELECT COUNT(*)::int AS n FROM tickets t ${where}`, params);
  const rows = await query(`SELECT t.id,t.ticket_number,t.phone,t.contact_phone,t.name,t.email,t.summary,t.acuerdo,t.status,t.created_at,t.updated_at,
      (SELECT k.caso_number FROM casos k WHERE k.ticket_number=t.ticket_number ORDER BY k.created_at LIMIT 1) AS caso_number,
      (SELECT COUNT(*) FROM casos k WHERE k.ticket_number=t.ticket_number)::int AS casos_count
    FROM tickets t ${where} ORDER BY t.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
  res.set('X-Total-Count', String(total?.n || 0));
  res.json(rows);
}));
router.put('/tickets/:num', wrap(async (req, res) => {
  const {status,summary,email,acuerdo,name:tname,contact_phone} = req.body;
  // Solo se sobreescriben los campos enviados; el resumen del bot se conserva si no viene
  await execute('UPDATE tickets SET status=COALESCE($1,status),summary=COALESCE($2,summary),email=COALESCE($3,email),acuerdo=COALESCE($4,acuerdo),name=COALESCE($5,name),contact_phone=COALESCE($6,contact_phone),updated_at=NOW() WHERE ticket_number=$7',
    [status||null,summary||null,email||null,acuerdo||null,tname||null,contact_phone||null,req.params.num]);
  // El celular de contacto también se refleja en la conversación del cliente
  if (contact_phone) await execute('UPDATE conversations SET contact_phone=$1 WHERE phone=(SELECT phone FROM tickets WHERE ticket_number=$2)',[contact_phone,req.params.num]).catch(()=>{});
  res.json({ok:true});
}));

// ── SERVICIOS ─────────────────────────────────────────────
router.get('/services', wrap(async (req, res) => res.json(await query('SELECT * FROM services ORDER BY price_soles'))));
router.post('/services', wrap(async (req, res) => {
  const {code,name,description,price_soles,turnaround,category} = req.body;
  if (!code||!name) return res.status(400).json({error:'code y name requeridos'});
  await execute('INSERT INTO services (code,name,description,price_soles,turnaround,category) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (code) DO NOTHING',[code,name,description,price_soles||0,turnaround,category]);
  res.json({ok:true});
}));
router.put('/services/:code', wrap(async (req, res) => {
  const {name,description,price_soles,turnaround,category,available} = req.body;
  await execute('UPDATE services SET name=$1,description=$2,price_soles=$3,turnaround=$4,category=$5,available=$6 WHERE code=$7',[name,description,price_soles,turnaround,category,available,req.params.code]);
  res.json({ok:true});
}));
router.delete('/services/:code', wrap(async (req, res) => {
  await execute('DELETE FROM services WHERE code=$1',[req.params.code]);
  res.json({ok:true});
}));

// ── FAQs ──────────────────────────────────────────────────
// Las preguntas con `clave` (dirección y horario) son datos de la empresa que usa el asistente:
// van primero y se pueden editar, pero no eliminar ni dejar sin respuesta.
router.get('/faq', wrap(async (req, res) => res.json(await query('SELECT * FROM faq ORDER BY (clave IS NULL), id'))));
router.post('/faq', wrap(async (req, res) => {
  const {question,answer,keywords} = req.body;
  const row = await queryOne('INSERT INTO faq (question,answer,keywords) VALUES ($1,$2,$3) RETURNING id',[question,answer,keywords||'']);
  res.json({ok:true,id:row.id});
}));
router.put('/faq/:id', wrap(async (req, res) => {
  const {question,answer,keywords} = req.body;
  if (!String(question || '').trim() || !String(answer || '').trim()) return res.status(400).json({error:'La pregunta y la respuesta son obligatorias.'});
  await execute('UPDATE faq SET question=$1,answer=$2,keywords=$3 WHERE id=$4',[question,answer,keywords,req.params.id]);
  res.json({ok:true});
}));
router.delete('/faq/:id', wrap(async (req, res) => {
  const fija = await queryOne('SELECT clave FROM faq WHERE id=$1 AND clave IS NOT NULL',[req.params.id]);
  if (fija) return res.status(400).json({error:'Esta pregunta guarda un dato de la empresa que usa el asistente (dirección u horario): puede editarla, pero no eliminarla.'});
  await execute('DELETE FROM faq WHERE id=$1',[req.params.id]);
  res.json({ok:true});
}));

// ── CONVERSACIONES ────────────────────────────────────────
// Filtros: ?q= &limit= &offset=   · Total en X-Total-Count
router.get('/conversations', wrap(async (req, res) => {
  const cond = [];
  const p = patron(req.query.q);
  if (p) cond.push(['c.name ILIKE ? OR c.phone ILIKE ? OR c.contact_phone ILIKE ? OR c.email ILIKE ? OR c.ticket_number ILIKE ?', p, p, p, p, p]);
  const { where, params } = construirWhere(cond);
  const { limit, offset } = paginacion(req, 100, 200);
  const [total] = await query(`SELECT COUNT(*)::int AS n FROM conversations c ${where}`, params);
  const rows = await query(`SELECT c.*,(SELECT COUNT(*) FROM messages m WHERE m.phone=c.phone)::int AS msg_count,
      (SELECT body FROM messages m WHERE m.phone=c.phone ORDER BY created_at DESC LIMIT 1) AS last_msg,
      (SELECT direction FROM messages m WHERE m.phone=c.phone ORDER BY created_at DESC LIMIT 1) AS last_direction,
      (SELECT k.caso_number FROM casos k WHERE k.ticket_number=c.ticket_number ORDER BY k.created_at LIMIT 1) AS caso_number
    FROM conversations c ${where} ORDER BY c.updated_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
  res.set('X-Total-Count', String(total?.n || 0));
  res.json(rows);
}));
// El equipo ya atendió al cliente que esperaba a una persona: sale de pendientes y el asistente vuelve a responder
router.post('/conversations/:phone/atendida', wrap(async (req, res) => {
  const ok = await cerrarDerivacion(decodeURIComponent(req.params.phone));
  if (!ok) return res.status(404).json({ error: 'No se encontró la conversación.' });
  res.json({ ok: true });
}));

// Los últimos 200 mensajes en orden cronológico (antes devolvía los 100 más antiguos)
router.get('/messages/:phone', wrap(async (req, res) => {
  const rows = await query(`SELECT * FROM (SELECT * FROM messages WHERE phone=$1 ORDER BY created_at DESC, id DESC LIMIT 200) m
    ORDER BY created_at ASC, id ASC`,[decodeURIComponent(req.params.phone)]);
  res.json(rows);
}));

// ── TÉCNICOS ──────────────────────────────────────────────
router.get('/tecnicos', wrap(async (req, res) => res.json(await query('SELECT * FROM tecnicos ORDER BY nombre'))));
router.post('/tecnicos', wrap(async (req, res) => {
  const {nombre,email} = req.body;
  if (!nombre) return res.status(400).json({error:'nombre requerido'});
  const row = await queryOne('INSERT INTO tecnicos (nombre,email) VALUES ($1,$2) ON CONFLICT (nombre) DO UPDATE SET email=$2 RETURNING id',[nombre,email||'']);
  res.json({ok:true,id:row.id});
}));
router.put('/tecnicos/:id', wrap(async (req, res) => {
  const {nombre,email,activo} = req.body;
  await execute('UPDATE tecnicos SET nombre=$1,email=$2,activo=$3 WHERE id=$4',[nombre,email||'',activo,req.params.id]);
  res.json({ok:true});
}));
router.delete('/tecnicos/:id', wrap(async (req, res) => {
  await execute('DELETE FROM tecnicos WHERE id=$1',[req.params.id]);
  res.json({ok:true});
}));

// ── SÍNTOMAS / RESÚMENES ──────────────────────────────────
router.get('/sintomas', wrap(async (req, res) => res.json(await query('SELECT * FROM sintomas ORDER BY nombre'))));
router.post('/sintomas', wrap(async (req, res) => {
  const {nombre} = req.body;
  const row = await queryOne('INSERT INTO sintomas (nombre) VALUES ($1) ON CONFLICT (nombre) DO NOTHING RETURNING id',[nombre]);
  res.json({ok:true,id:row?.id});
}));
router.put('/sintomas/:id', wrap(async (req, res) => {
  const {nombre,activo} = req.body;
  await execute('UPDATE sintomas SET nombre=$1,activo=$2 WHERE id=$3',[nombre,activo,req.params.id]);
  res.json({ok:true});
}));
router.delete('/sintomas/:id', wrap(async (req, res) => {
  await execute('DELETE FROM sintomas WHERE id=$1',[req.params.id]);
  res.json({ok:true});
}));


// ── ESTADOS DE CASO (administrables) ─────────────────────
router.get('/estados', wrap(async (req, res) => res.json(await query('SELECT * FROM estados_caso ORDER BY orden'))));
router.post('/estados', wrap(async (req, res) => {
  const {nombre,label,orden} = req.body;
  if (!nombre||!label) return res.status(400).json({error:'nombre y label requeridos'});
  await execute('INSERT INTO estados_caso (nombre,label,orden) VALUES ($1,$2,$3) ON CONFLICT (nombre) DO UPDATE SET label=$2,orden=$3',[nombre,label,parseInt(orden)||0]);
  res.json({ok:true});
}));
router.put('/estados/:id', wrap(async (req, res) => {
  const {nombre,label,activo,orden} = req.body;
  await execute('UPDATE estados_caso SET nombre=$1,label=$2,activo=$3,orden=$4 WHERE id=$5',[nombre,label,activo,parseInt(orden)||0,req.params.id]);
  res.json({ok:true});
}));
router.delete('/estados/:id', wrap(async (req, res) => {
  await execute('DELETE FROM estados_caso WHERE id=$1',[req.params.id]);
  res.json({ok:true});
}));

// ── EVIDENCIA DE PAGO ─────────────────────────────────────
router.post('/casos/:num/evidencia', wrap(async (req, res) => {
  const {base64,nombre,tipo} = req.body;
  if (!base64) return res.status(400).json({error:'base64 requerido'});
  await execute('UPDATE casos SET evidencia_pago=$1,evidencia_nombre=$2,evidencia_tipo=$3,updated_at=NOW() WHERE caso_number=$4',[base64,nombre||'evidencia',tipo||'',req.params.num]);
  res.json({ok:true});
}));

router.get('/casos/:num/evidencia', wrap(async (req, res) => {
  const row = await queryOne('SELECT evidencia_pago,evidencia_nombre,evidencia_tipo FROM casos WHERE caso_number=$1',[req.params.num]);
  if (!row||!row.evidencia_pago) return res.status(404).json({error:'Sin evidencia'});
  res.json({base64:row.evidencia_pago,nombre:row.evidencia_nombre,tipo:row.evidencia_tipo});
}));


// ── ESTADOS DE PAGO ───────────────────────────────────────
router.get('/pagos', wrap(async (req, res) => res.json(await query('SELECT * FROM estados_pago ORDER BY orden'))));
router.post('/pagos', wrap(async (req, res) => {
  const {nombre,label,color,orden,activo} = req.body;
  if (!nombre||!label) return res.status(400).json({error:'nombre y label requeridos'});
  await execute('INSERT INTO estados_pago (nombre,label,color,orden,activo) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (nombre) DO UPDATE SET label=$2,color=$3,orden=$4,activo=$5',
    [nombre,label,color||'bn',parseInt(orden)||0,activo!==false]);
  res.json({ok:true});
}));
router.put('/pagos/:id', wrap(async (req, res) => {
  const {nombre,label,color,orden,activo} = req.body;
  await execute('UPDATE estados_pago SET nombre=$1,label=$2,color=$3,orden=$4,activo=$5 WHERE id=$6',
    [nombre,label,color||'bn',parseInt(orden)||0,activo,req.params.id]);
  res.json({ok:true});
}));
router.delete('/pagos/:id', wrap(async (req, res) => {
  await execute('DELETE FROM estados_pago WHERE id=$1',[req.params.id]);
  res.json({ok:true});
}));

module.exports = router;
