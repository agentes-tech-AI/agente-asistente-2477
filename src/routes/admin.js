// src/routes/admin.js — API REST Panel Administración v6
const express = require('express');
const router  = express.Router();
const { query, execute, queryOne, nextCasoNumber, seedFaqsEmpresa } = require('../data/database');
const { FAQ_EMPRESA } = require('../config/empresa');
const { estadoInicial, validarAvanceEstado, ESTADO_ENTREGADO } = require('../services/estados');
const { notificarCaso, destinoWhatsApp } = require('../services/notifier');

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

// ── Ping público ──────────────────────────────────────────
router.get('/ping', function(req, res) {
  res.json({ ok:true, time:new Date().toISOString(), hasKey:!!process.env.ADMIN_API_KEY, db:!!process.env.PGHOST });
});

// ── Auth ──────────────────────────────────────────────────
function auth(req, res, next) {
  const key = req.headers['x-admin-key'] || req.query.key;
  if (!process.env.ADMIN_API_KEY) return res.status(503).json({ error:'ADMIN_API_KEY no configurada' });
  if (key !== process.env.ADMIN_API_KEY) return res.status(401).json({ error:'No autorizado' });
  next();
}
router.use(auth);

const wrap = fn => (req,res,next) => fn(req,res,next).catch(err=>{
  console.error('[ADMIN]',err.message);
  res.status(500).json({error:err.message});
});

// ── STATS ─────────────────────────────────────────────────
router.get('/stats', wrap(async (req, res) => {
  const [convs]  = await query('SELECT COUNT(*)::int AS n FROM conversations');
  const [msgs]   = await query('SELECT COUNT(*)::int AS n FROM messages');
  const [today]  = await query("SELECT COUNT(*)::int AS n FROM messages WHERE created_at > NOW() - INTERVAL '24h' AND direction='in'");
  const [tkts]   = await query("SELECT COUNT(*)::int AS n FROM tickets WHERE status='abierto'");
  const [casosP] = await query(`SELECT COUNT(*)::int AS n FROM casos c WHERE ${CASO_ACTIVO}`);
  const [svcs]   = await query('SELECT COUNT(*)::int AS n FROM services WHERE available=true');
  const [faqs]   = await query('SELECT COUNT(*)::int AS n FROM faq');
  const leads    = await query(`SELECT c.phone,c.contact_phone,c.context,c.name,c.updated_at,c.ticket_number,
      (SELECT k.caso_number FROM casos k WHERE k.ticket_number=c.ticket_number ORDER BY k.created_at LIMIT 1) AS caso_number
    FROM conversations c WHERE c.state='waiting' ORDER BY c.updated_at DESC LIMIT 20`);

  // Indicadores de trabajo para la pantalla de Inicio
  const [activos]   = await query(`SELECT COUNT(*)::int AS n FROM casos c WHERE ${CASO_ACTIVO}`);
  const [atrasados] = await query(`SELECT COUNT(*)::int AS n FROM casos c WHERE ${CASO_ACTIVO} AND c.created_at < NOW() - make_interval(days => $1)`, [DIAS_FUERA_DE_PLAZO]);
  const [sinTec]    = await query(`SELECT COUNT(*)::int AS n FROM casos c WHERE ${CASO_ACTIVO} AND ${SIN_TECNICO}`);
  const [pagoPend]  = await query(`SELECT COUNT(*)::int AS n FROM casos c WHERE ${CASO_ACTIVO} AND COALESCE(c.pago,'') <> 'pagado'`);
  const [listos]    = await query(`SELECT COUNT(*)::int AS n FROM casos c WHERE c.status='listo_recoger' AND COALESCE(c.pago,'') <> 'cancelado'`);
  const [sinAtender] = await query(`SELECT COUNT(*)::int AS n FROM tickets t WHERE t.status='abierto'
    AND NOT EXISTS (SELECT 1 FROM casos k WHERE k.ticket_number=t.ticket_number)`);
  const [entregados] = await query("SELECT COUNT(*)::int AS n FROM casos c WHERE c.status='entregado' AND c.entregado_at > NOW() - INTERVAL '30 days'");
  const [conversion] = await query(`SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM casos k WHERE k.ticket_number=t.ticket_number))::int AS con_caso
    FROM tickets t WHERE t.created_at > NOW() - INTERVAL '30 days'`);
  const porEtapa = await query(`SELECT c.status, COUNT(*)::int AS n FROM casos c
    WHERE c.status NOT IN ('cancelado','entregado') AND COALESCE(c.pago,'') <> 'cancelado' GROUP BY c.status`);

  // Lo que requiere atención hoy (máx. 10 por tipo)
  const casosAtrasados = await query(`SELECT ${COLS_CASO} FROM casos c WHERE ${CASO_ACTIVO}
    AND c.created_at < NOW() - make_interval(days => $1) ORDER BY c.created_at LIMIT 10`, [DIAS_FUERA_DE_PLAZO]);
  const casosSinTecnico = await query(`SELECT ${COLS_CASO} FROM casos c WHERE ${CASO_ACTIVO} AND ${SIN_TECNICO} ORDER BY c.created_at LIMIT 10`);
  const casosListos = await query(`SELECT ${COLS_CASO}, EXTRACT(DAY FROM NOW() - c.updated_at)::int AS dias_listo FROM casos c
    WHERE c.status='listo_recoger' AND COALESCE(c.pago,'') <> 'cancelado' ORDER BY c.updated_at LIMIT 10`);
  const solicitudesSinAtender = await query(`SELECT t.ticket_number,t.phone,t.contact_phone,t.name,t.email,t.summary,t.status,t.created_at
    FROM tickets t WHERE t.status='abierto' AND NOT EXISTS (SELECT 1 FROM casos k WHERE k.ticket_number=t.ticket_number)
    ORDER BY t.created_at DESC LIMIT 10`);

  res.json({
    total_conversations: convs?.n||0, total_messages:msgs?.n||0, messages_today:today?.n||0,
    open_tickets:tkts?.n||0, casos_pendientes:casosP?.n||0, active_services:svcs?.n||0,
    total_faqs:faqs?.n||0, recent_leads:leads||[],
    dias_fuera_de_plazo: DIAS_FUERA_DE_PLAZO,
    indicadores: {
      casos_activos: activos?.n||0, casos_fuera_de_plazo: atrasados?.n||0, casos_sin_tecnico: sinTec?.n||0,
      casos_pago_pendiente: pagoPend?.n||0, casos_listos: listos?.n||0, solicitudes_sin_atender: sinAtender?.n||0,
      casos_entregados_30d: entregados?.n||0, solicitudes_30d: conversion?.total||0, solicitudes_con_caso_30d: conversion?.con_caso||0,
    },
    por_etapa: porEtapa,
    atencion: { casos_fuera_de_plazo: casosAtrasados, casos_sin_tecnico: casosSinTecnico, casos_listos: casosListos, solicitudes_sin_atender: solicitudesSinAtender },
  });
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
    ? await query(`SELECT * FROM (SELECT id,direction,body,created_at FROM messages WHERE phone=$1 ORDER BY created_at DESC, id DESC LIMIT 200) m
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
// Si faltan (por ejemplo, porque el arranque no pudo crearlas), se crean al abrir la lista; si
// tampoco se puede, el motivo viaja en la cabecera X-Aviso para que el panel lo muestre.
router.get('/faq', wrap(async (req, res) => {
  const listar = () => query('SELECT * FROM faq ORDER BY (clave IS NULL), id');
  let lista = await listar();
  if (FAQ_EMPRESA.some(e => !lista.some(f => f.clave === e.clave))) {
    const errores = await seedFaqsEmpresa();
    lista = await listar();
    if (errores.length) res.set('X-Aviso', encodeURIComponent(`No se pudo crear la dirección o el horario. ${errores.join(' · ')}`));
  }
  res.json(lista);
}));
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
