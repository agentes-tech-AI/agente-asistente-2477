// src/handlers/messageHandler.js — Asistente Recupero 24/7 v7 (lenguaje natural)
//
// Cada mensaje pasa primero por services/nlu.js, que devuelve qué quiere el cliente
// (intención) y los datos que mencionó. El menú numerado sigue funcionando, pero ya no
// es obligatorio: en cualquier paso el cliente puede escribir con sus palabras
// («quiero cotizar un disco», «¿cómo va mi caso?», «mi correo es …», «quiero hablar
// con una persona») y el asistente lo atiende sin perder el paso en que estaba.
const { query, execute, nextTicketNumber } = require('../data/database');
const { getSession, updateSession, logMessage, getHistory } = require('../services/sessionManager');
const { askAI, buscarFAQ, iaDisponible, respuestaInstitucional, datosEmpresa } = require('../services/aiService');
const nlu                  = require('../services/nlu');
const { norm, contarPalabras } = require('../services/texto');
const { checkLimit, typingDelay, primerAvisoDeLimite } = require('../services/rateLimiter');
const { trackEvent }       = require('../config/azure');
const { idCliente }        = require('../services/privacidad');
const { registrarDerivacion, puedeAvisarEspera, derivadoHacePoco } = require('../services/derivaciones');
const { EMPRESA }          = require('../config/empresa');
const { labelEstadoCaso, labelEstadoPago } = require('../services/estados');
const { destinoWhatsApp }  = require('../services/notifier');

const SITE_URL = 'https://recuperotusdatos.com';
// Horario vigente: el de la pregunta frecuente «horario», que se edita en el panel
const lineaHorario = async () => `⏰ ${(await datosEmpresa()).horario}`;

const EJEMPLOS =
  `• _«Quiero cotizar la recuperación de un disco»_\n` +
  `• _«¿Cuánto cuesta recuperar una USB?»_\n` +
  `• _«¿Cómo va mi caso?»_\n` +
  `• _«Quiero hablar con un especialista»_`;

const menuPrincipal = (name, ticket) => {
  const ticketLine = ticket ? `🎫 *Ticket activo: ${ticket}*\n\n` : '';
  return `Estimado/a *${name}*, ¿en qué le podemos ayudar hoy?\n\n${ticketLine}` +
    `Puede escribirme lo que necesita con sus propias palabras o elegir una opción:\n\n` +
    `1️⃣  Ver servicios y precios\n` +
    `2️⃣  Consultar disponibilidad\n` +
    `3️⃣  Realizar una consulta técnica\n` +
    `4️⃣  Solicitar cotización\n` +
    `5️⃣  Hablar con un especialista\n` +
    `6️⃣  Consultar estado de mi caso\n\n` +
    `_${SITE_URL}_`;
};

// ═══ Enrutador principal ════════════════════════════════════
async function handleMessage(phone, incomingText, meta = {}) {
  const { profileName, externalUserId } = meta;
  const recibidoEn = Date.now();
  // El límite de mensajes y la sesión se leen a la vez (el primer mensaje de un número nunca está limitado)
  const [limit, session] = await Promise.all([checkLimit(phone), getSession(phone)]);
  const text    = (incomingText || '').trim();
  // Varios mensajes seguidos llegan como un solo turno (services/colaMensajes.js): `text` los une y
  // `meta.mensajes` trae cada uno, que se guarda por separado
  const entrantes = Array.isArray(meta.mensajes) && meta.mensajes.length
    ? meta.mensajes.map(m => String(m || '').trim()) : [text];

  // Todo mensaje queda guardado, aunque supere el límite: el equipo lo ve en Conversaciones
  for (const m of entrantes) await logMessage(phone, 'in', m);
  if (!limit.allowed) return responderLimite(phone, limit.reason, session);

  session.recibidoEn = recibidoEn;   // solo en memoria: para el tiempo máximo de respuesta
  session.entrantes  = entrantes;    // solo en memoria: para no repetirlos en el historial que ve la IA

  // Con "nombres de usuario" de WhatsApp el remitente llega como BSUID (whatsapp:PE.123…)
  // y no como teléfono; en ese caso el celular de contacto se pide en el registro.
  session.sender_phone = telefonoDeWhatsApp(phone);
  const silent = {};
  if (externalUserId && session.external_user_id !== externalUserId) silent.external_user_id = externalUserId;
  if (!session.contact_phone && session.sender_phone) {
    silent.contact_phone = session.contact_phone = session.sender_phone;
    await execute('UPDATE tickets SET contact_phone=$1 WHERE phone=$2 AND contact_phone IS NULL', [session.sender_phone, phone]).catch(() => {});
  }
  if (Object.keys(silent).length) await updateSession(phone, silent);

  const nl = await nlu.interpretar(text, {
    estado: session.state,
    paso:   session.context?.step,
    obtenerHistorial: () => historialPrevio(phone, session, 6),
  });
  console.log(`[NLU] ${idCliente(phone)}: ${nl.intencion} (${nl.fuente}) en ${session.state || '-'}`);
  trackEvent('IntencionDetectada', { intencion: nl.intencion, fuente: nl.fuente, estado: session.state || '' });

  if (!(session.name && session.email)) return flujoRegistro(phone, text, nl, session, profileName);
  return flujoCliente(phone, text, nl, session);
}

// El cliente superó el límite de mensajes: el mensaje ya quedó guardado. Se le avisa una vez por
// ventana; si es el límite del día, además pasa a la lista de pendientes del equipo.
async function responderLimite(phone, motivo, session) {
  console.log(`[LIMITE] ${idCliente(phone)} (${motivo === 'day' ? 'día' : 'minuto'})`);
  trackEvent('MensajeLimitado', { cliente: idCliente(phone), motivo });
  if (motivo === 'day') {
    await registrarDerivacion(phone, 'limite', { nombre: session.name, ticket: ticketDe(session) })
      .catch(e => console.error('[DERIVACION] Error:', e.message));
  }
  if (!(await primerAvisoDeLimite(phone, motivo))) return null;
  return logAndReturn(phone, motivo === 'day'
    ? `Recibimos todos sus mensajes 🙏. Un especialista de *Recupero 24/7* revisará la conversación y le responderá. Si es urgente, escríbanos a ${EMPRESA.correo}.`
    : 'Recibimos sus mensajes 🙏. Para atenderle bien, espere un momento y envíenos su consulta en un solo mensaje.');
}

// ═══ Registro: nombre → correo → celular (si WhatsApp lo oculta) → confirmación ═══
const ESTADOS_REGISTRO = ['welcome', 'welcome_email', 'welcome_phone', 'welcome_confirm', 'welcome_fix'];

const PEDIR_CELULAR =
  `Su número de WhatsApp está oculto por su configuración de privacidad. ` +
  `Para poder comunicarnos con usted, ¿podría indicarnos su *número de celular* de contacto?\n` +
  `_(Ejemplo: 987 654 321)_`;

const PREGUNTA_REGISTRO = {
  welcome:       'Para registrar su consulta y brindarle una atención personalizada, ¿podría indicarnos su *nombre completo*?',
  welcome_email: 'Para completar su registro, ¿podría indicarnos su *correo electrónico*?\n_(Ejemplo: nombre@correo.com)_',
  welcome_phone: PEDIR_CELULAR,
};
// Cuando el mensaje no trae el dato pedido ni otra cosa que atender
const REINTENTO_REGISTRO = {
  welcome:       'Por favor, indíquenos su *nombre completo* para continuar.',
  welcome_email: 'Por favor, ingrese un correo electrónico válido.\n_(Ejemplo: nombre@correo.com)_',
  welcome_phone: 'Por favor, ingrese un número de celular válido.\n_(Ejemplo: 987 654 321)_',
};

const TEXTO_CORREGIR =
  `Sin problema. ¿Qué dato desea corregir?\n\n1️⃣  Nombre\n2️⃣  Correo electrónico\n3️⃣  Celular\n\n` +
  `_Responda con el número o el nombre del dato, o escriba directamente el dato correcto._`;

async function flujoRegistro(phone, text, nl, session, profileName) {
  const estado = ESTADOS_REGISTRO.includes(session.state) ? session.state : 'welcome';
  const ctx    = { ...(session.context || {}) };

  if (estado === 'welcome_confirm') return registroConfirmar(phone, text, nl, session, ctx);
  if (estado === 'welcome_fix')     return registroCorregir(phone, text, nl, session, ctx);

  const datos    = datosDeRegistro(text, nl, session, estado);
  const hayDatos = !!(datos.nombre || datos.email || datos.celular);

  // Saludo o "menú" sin datos: bienvenida, o recordar el dato que falta
  if (!hayDatos && ['saludo', 'menu'].includes(nl.intencion)) {
    if (!session.name) return iniciarBienvenida(phone, profileName);
    await typingDelay(200);
    return logAndReturn(phone, `¡Hola de nuevo, *${session.name}*! ${PREGUNTA_REGISTRO[estado]}`);
  }
  if (!hayDatos && nl.intencion === 'despedida') {
    return logAndReturn(phone, `¡Hasta pronto! Cuando desee continuar, escríbanos por aquí.\n_${SITE_URL}_`);
  }

  // Número de caso: se responde y se retoma el registro donde estaba
  if (!hayDatos && nl.entidades.numero_caso) {
    const texto = await textoConsultaCaso(phone, nl.entidades.numero_caso, session);
    await typingDelay(300);
    return logAndReturn(phone, `${texto}\n\n${PREGUNTA_REGISTRO[estado]}`);
  }

  if (hayDatos) {
    recordarPendiente(ctx, nl);
    if (datos.email)   ctx.pending_email = datos.email;
    if (datos.celular) ctx.pending_phone = datos.celular;
    const name = datos.nombre || session.name;
    return avanzarRegistro(phone, session, ctx, name, !!datos.nombre && datos.nombre !== session.name);
  }

  // No trajo el dato pedido: se atiende lo que pidió y se vuelve a pedir el dato
  const respuesta = await atenderSinRegistro(phone, text, nl, session, ctx);
  await updateSession(phone, { state: estado, context: ctx });
  await typingDelay(300);
  const partes = session.nueva
    ? [textoBienvenida(profileName), respuesta, PREGUNTA_REGISTRO[estado]]
    : (respuesta ? [respuesta, PREGUNTA_REGISTRO[estado]] : [REINTENTO_REGISTRO[estado]]);
  return logAndReturn(phone, partes.filter(Boolean).join('\n\n'));
}

// Nombre, correo y celular que trae el mensaje
function datosDeRegistro(text, nl, session, estado) {
  const e = nl.entidades;
  let nombre = e.nombre || null;
  // En el paso del nombre, un mensaje que solo contiene un nombre ("ana pérez") se toma como tal.
  // En el primer mensaje de la conversación no: todavía no se le ha pedido. Si el mensaje trae varias
  // líneas (el nombre en una y el correo en otra), se busca el nombre línea por línea.
  if (!nombre && estado === 'welcome' && !session.nueva && ['otro', 'datos'].includes(nl.intencion)) {
    const linea = text.split('\n').map(l => l.trim()).find(l => nlu.esNombrePlausible(l));
    if (linea) nombre = nlu.formatearNombre(linea);
  }
  let celular = e.celular || null;
  if (!celular && estado === 'welcome_phone') celular = nlu.normalizarCelular(text);
  return { nombre, email: e.email || null, celular };
}

// Guarda los datos y pide el siguiente que falte (o muestra la confirmación)
async function avanzarRegistro(phone, session, ctx, name, nombreNuevo) {
  const s    = { ...session, name, context: ctx };
  const paso = !name ? 'welcome' : !ctx.pending_email ? 'welcome_email' : !celularPendiente(s) ? 'welcome_phone' : 'welcome_confirm';
  await updateSession(phone, { name: name || null, state: paso, context: ctx });
  await typingDelay(300);
  if (paso === 'welcome_confirm') return logAndReturn(phone, mensajeConfirmacion(name, ctx.pending_email, celularPendiente(s)));
  const gracias = nombreNuevo ? `Muchas gracias, *${name}*.\n\n` : '';
  return logAndReturn(phone, gracias + PREGUNTA_REGISTRO[paso]);
}

// Si el cliente pidió cotizar o hablar con un especialista antes de registrarse,
// se recuerda para continuar con eso apenas termine el registro.
function recordarPendiente(ctx, nl) {
  const e = nl.entidades;
  if (nl.intencion === 'cotizacion') {
    const prev = ctx.pendiente?.tipo === 'cotizacion' ? ctx.pendiente.cotizacion : {};
    ctx.pendiente = { tipo: 'cotizacion', cotizacion: {
      dispositivo: prev.dispositivo || e.dispositivo || null,
      sintoma:     prev.sintoma || e.sintoma || null,
      urgencia:    prev.urgencia || e.urgencia || null,
    } };
  } else if (nl.intencion === 'especialista') {
    ctx.pendiente = { tipo: 'especialista' };
  }
}

const DISPOSITIVO_EN_FRASE = {
  'Disco duro': 'disco duro', 'Unidad SSD / NVMe': 'unidad SSD', 'USB / MicroSD': 'USB o memoria',
  'Servidor / RAID': 'servidor', 'Celular / Tablet': 'celular', 'Computadora / Laptop': 'computadora',
};

// Lo que el cliente pidió antes de terminar el registro. Devuelve el texto de respuesta o null.
async function atenderSinRegistro(phone, text, nl, session, ctx) {
  const disp = DISPOSITIVO_EN_FRASE[nl.entidades.dispositivo];
  switch (nl.intencion) {
    case 'servicios':      return textoServiciosConsulta(text, nl);
    case 'disponibilidad': return textoDisponibilidad();
    case 'cotizacion':
      recordarPendiente(ctx, nl);
      return `Con gusto le ayudamos a recuperar la información${disp ? ` de su *${disp}*` : ''}. ` +
        `Primero registraremos sus datos para crear su solicitud de cotización.`;
    case 'especialista':
      recordarPendiente(ctx, nl);
      return 'Con gusto le comunicaremos con un especialista. Primero necesitamos algunos datos para registrar su atención.';
    case 'estado_caso':    return (await textoMisCasos(phone, session)).texto;
    case 'consulta':       return (await responderTexto(phone, text, session)) || 'Con gusto resolveremos su consulta.';
    case 'agradecimiento': return '¡Con gusto!';
    default:               return null;
  }
}

function mensajeConfirmacion(name, email, celular) {
  return (
    `📋 *Confirmación de datos*\n\n` +
    `Para confirmar, los datos de usted como nuevo cliente son:\n\n` +
    `👤 Nombre: *${name}*\n` +
    `📧 Correo: ${email}\n` +
    (celular ? `📱 Celular: ${celular}\n` : '') +
    `\n¿Son correctos? Responda *sí* para confirmar o indíqueme qué desea corregir.`
  );
}

// Celular que se mostrará/guardará: el escrito por el cliente, el ya guardado o el del remitente
function celularPendiente(session) {
  return session.context?.pending_phone || session.contact_phone || session.sender_phone || null;
}

// Datos corregidos dentro de la respuesta ("no, mi correo es …"): se aplican y se vuelve a confirmar
async function aplicarCorrecciones(phone, nl, session, ctx) {
  const e = nl.entidades;
  const s = { ...session, context: ctx };
  const cambios = [];
  let name = session.name;
  if (e.nombre && e.nombre !== name)                   { name = e.nombre;            cambios.push('nombre'); }
  if (e.email && e.email !== ctx.pending_email)        { ctx.pending_email = e.email; cambios.push('correo'); }
  if (e.celular && e.celular !== celularPendiente(s))  { ctx.pending_phone = e.celular; cambios.push('celular'); }
  if (!cambios.length) return null;

  await updateSession(phone, { name, state: 'welcome_confirm', context: ctx });
  await typingDelay(200);
  const lista = cambios.length > 1 ? `${cambios.slice(0, -1).join(', ')} y ${cambios[cambios.length - 1]}` : cambios[0];
  return logAndReturn(phone, `Listo, actualicé su ${lista}.\n\n${mensajeConfirmacion(name, ctx.pending_email, celularPendiente({ ...s, name }))}`);
}

function campoMencionado(text) {
  const n = norm(text);
  if (/\b(correo|email|e mail|mail|gmail|hotmail|outlook)\b/.test(n)) return 'correo';
  if (/\b(celular|telefono|numero|cel|movil|whatsapp)\b/.test(n))      return 'celular';
  if (/\b(nombre|nombres|apellido|apellidos)\b/.test(n))               return 'nombre';
  return null;
}

async function registroConfirmar(phone, text, nl, session, ctx) {
  // Sin correo pendiente (contexto perdido) → volver a pedirlo
  if (!ctx.pending_email) return enviar(phone, PREGUNTA_REGISTRO.welcome_email, 'welcome_email');

  const corregido = await aplicarCorrecciones(phone, nl, session, ctx);
  if (corregido) return corregido;

  if (nl.intencion === 'confirmar') return completarRegistro(phone, session, ctx);
  if (nl.intencion === 'negar') {
    const campo = campoMencionado(text);
    if (campo) return pedirCorreccion(phone, ctx, campo);
    await typingDelay(200);
    return enviar(phone, TEXTO_CORREGIR, 'welcome_fix');
  }

  // Otra cosa (una pregunta, por ejemplo): se atiende y se vuelve a pedir la confirmación
  const respuesta = await atenderSinRegistro(phone, text, nl, session, ctx);
  await updateSession(phone, { context: ctx });
  await typingDelay(200);
  const confirmacion = mensajeConfirmacion(session.name, ctx.pending_email, celularPendiente({ ...session, context: ctx }));
  return logAndReturn(phone, respuesta ? `${respuesta}\n\n${confirmacion}` : confirmacion);
}

async function registroCorregir(phone, text, nl, session, ctx) {
  const corregido = await aplicarCorrecciones(phone, nl, session, ctx);
  if (corregido) return corregido;

  const campo = { '1': 'nombre', '2': 'correo', '3': 'celular' }[text.trim()] || campoMencionado(text);
  if (campo) return pedirCorreccion(phone, ctx, campo);
  if (['confirmar', 'cancelar'].includes(nl.intencion)) {
    return enviar(phone, mensajeConfirmacion(session.name, ctx.pending_email, celularPendiente({ ...session, context: ctx })), 'welcome_confirm');
  }
  return logAndReturn(phone, 'Indíqueme qué dato desea corregir: *nombre*, *correo* o *celular*, o escriba directamente el dato correcto.');
}

async function pedirCorreccion(phone, ctx, campo) {
  await typingDelay(200);
  if (campo === 'nombre') {
    await updateSession(phone, { name: null, state: 'welcome', context: ctx });
    return logAndReturn(phone, 'Por favor, indíquenos su *nombre completo*.');
  }
  if (campo === 'correo') return enviar(phone, 'Por favor, indíquenos su *correo electrónico*.\n_(Ejemplo: nombre@correo.com)_', 'welcome_email', ctx);
  return enviar(phone, 'Por favor, indíquenos su *número de celular*.\n_(Ejemplo: 987 654 321)_', 'welcome_phone', ctx);
}

// Registro confirmado → ticket, y luego lo que había pedido (cotización, especialista) o el menú
async function completarRegistro(phone, session, ctx) {
  const name         = session.name;
  const email        = ctx.pending_email;
  const contactPhone = celularPendiente({ ...session, context: ctx });
  const ticketNumber = await nextTicketNumber();

  await execute(
    `INSERT INTO tickets (ticket_number, phone, name, email, contact_phone, summary, status)
     VALUES ($1,$2,$3,$4,$5,$6,'abierto') ON CONFLICT DO NOTHING`,
    [ticketNumber, phone, name, email, contactPhone || null, `Consulta de ${name} — WhatsApp`]
  );

  const context = { ticket: ticketNumber, email };
  await updateSession(phone, {
    name,
    state:         'menu',
    context,
    ticket_number: ticketNumber,
    email,
    contact_phone: contactPhone || null,
  });

  trackEvent('NuevoCliente', { cliente: idCliente(phone), ticketNumber });
  await typingDelay(500);

  const encabezado =
    `✅ *Registro completado exitosamente*\n\n` +
    `👤 Nombre: *${name}*\n` +
    `📧 Correo: ${email}\n` +
    (contactPhone ? `📱 Celular: ${contactPhone}\n` : '') +
    `🎫 *Número de ticket: ${ticketNumber}*\n` +
    `_Conserve este número para futuras referencias._\n\n`;

  const cliente   = { ...session, name, email, ticket_number: ticketNumber, contact_phone: contactPhone, context };
  const pendiente = ctx.pendiente;
  if (pendiente?.tipo === 'cotizacion')   return avanzarCotizacion(phone, cliente, { ...pendiente.cotizacion }, `${encabezado}📝 *Solicitud de cotización*\n\n`);
  if (pendiente?.tipo === 'especialista') return derivarEspecialista(phone, cliente, encabezado);
  return logAndReturn(phone, encabezado + menuPrincipal(name, ticketNumber));
}

// ── Bienvenida ───────────────────────────────────────────────
// El nombre de perfil de WhatsApp puede venir vacío o con basura ("." , emojis):
// solo se usa si tiene al menos 2 letras y un largo razonable.
function nombrePerfil(profileName) {
  const n = (profileName || '').trim();
  return (n.length <= 40 && /\p{L}{2,}/u.test(n)) ? n : null;
}

function textoBienvenida(profileName) {
  const perfil = nombrePerfil(profileName);
  const saludo = perfil ? `¡Hola, *${perfil}*! 👋 ` : '¡Bienvenido/a! 👋 ';
  return `${saludo}Gracias por escribir a *Recupero 24/7*\n${SITE_URL}\n\n` +
    `Somos especialistas en recuperación de información digital en Lima, Perú. Puede escribirme con sus propias palabras.`;
}

async function iniciarBienvenida(phone, profileName) {
  await typingDelay(300);
  return enviar(phone, `${textoBienvenida(profileName)}\n\n${PREGUNTA_REGISTRO.welcome}`, 'welcome');
}

// ═══ Cliente registrado ═════════════════════════════════════
async function flujoCliente(phone, text, nl, session) {
  let estado = session.state;

  if (estado === 'ask_phone') {
    const r = await handleAskPhone(phone, text, nl, session);
    if (r) return r;
    estado = 'menu';   // pidió otra cosa: se le atiende sin insistir con el celular
  }

  // Lo que vale en cualquier paso
  switch (nl.intencion) {
    case 'saludo':
      // En espera de un especialista, «hola» suele ser «¿hay alguien?»: lo atiende handleWaiting
      if (estado === 'waiting') break;
      // falls through
    case 'menu':
      // Número oculto y sin celular de contacto: pedirlo una vez (se puede omitir)
      if (!session.contact_phone && !session.context?.skip_phone) return pedirCelularRegistrado(phone, session);
      await typingDelay(200);
      return enviar(phone, menuPrincipal(session.name, ticketDe(session)), 'menu');
    case 'especialista':
      return derivarEspecialista(phone, session);
    case 'agradecimiento':
    case 'despedida':
      return cortesia(phone, session, nl.intencion, estado);
    case 'cancelar':
      await typingDelay(200);
      return enviar(phone, `Entendido, no hay problema.\n\n${menuPrincipal(session.name, ticketDe(session))}`, 'menu');
  }
  if (nl.entidades.numero_caso) return handleQueryCasoInput(phone, nl.entidades.numero_caso, session, text);
  // En plena cotización, "mi caso es que…" no es una consulta de caso (salvo que la IA lo entienda así)
  if (nl.intencion === 'estado_caso' && (estado !== 'contact' || nl.fuente === 'ia')) return consultarMisCasos(phone, session, text);
  // Pregunta de seguimiento sobre el caso que se acaba de mostrar ("¿y qué fue lo que pasó?")
  if (estado === 'menu' && ['consulta', 'otro'].includes(nl.intencion) && casoVistoReciente(session) && iaDisponible()) {
    const casos = await casosPropiosPorNumero(phone, session.context.caso_visto.numero);
    const respuesta = await responderSobreCasos(phone, text, session, casos);
    if (respuesta) return respuesta;
  }

  switch (estado) {
    case 'services':       return handleServices(phone, text, nl, session);
    case 'service_detail': return handleServiceDetail(phone, text, nl, session);
    case 'contact':        return handleCotizacion(phone, text, nl, session);
    case 'query_caso':     return handleQueryCasoState(phone, text, nl, session);
    case 'qa':             return atenderIntencion(phone, text, nl, session, 'qa');
    case 'waiting':        return handleWaiting(phone, text, nl, session);
    default:               return handleMenu(phone, text, nl, session);
  }
}

const ticketDe = session => session.ticket_number || session.context?.ticket || null;

// Datos del contexto que deben sobrevivir al cambiar de paso
function ctxBase(session) {
  const c = session.context || {};
  const base = {};
  for (const k of ['ticket', 'email', 'skip_phone']) if (c[k] !== undefined) base[k] = c[k];
  if (!base.ticket && session.ticket_number) base.ticket = session.ticket_number;
  return base;
}

// ── Menú ─────────────────────────────────────────────────────
async function handleMenu(phone, text, nl, session) {
  return atenderIntencion(phone, text, nl, session, 'menu');
}

// Atiende la intención del cliente; las consultas se responden y se queda en `estadoConsulta`
async function atenderIntencion(phone, text, nl, session, estadoConsulta) {
  switch (nl.intencion) {
    case 'opcion':         return opcionMenu(phone, text.trim(), session);
    case 'servicios':      return mostrarServicios(phone, text, nl, session);
    case 'disponibilidad': return mostrarDisponibilidad(phone);
    case 'cotizacion':     return iniciarCotizacion(phone, session, nl.entidades);
    case 'estado_caso':    return consultarMisCasos(phone, session, text);
    case 'especialista':   return derivarEspecialista(phone, session);
    default:               return responderConsulta(phone, text, session, estadoConsulta);
  }
}

async function opcionMenu(phone, opcion, session) {
  const name = session.name || 'cliente';
  switch (opcion) {
    case '1': return mostrarServicios(phone, '', { entidades: {} }, session);
    case '2': return mostrarDisponibilidad(phone);
    case '3':
      await typingDelay();
      return enviar(phone,
        `🤖 *Consulta técnica*\n\nPor favor, describa su consulta con el mayor detalle posible.\n\n_Escriba *menú* para volver_`,
        'qa');
    case '4': return iniciarCotizacion(phone, session, {});
    case '5': return derivarEspecialista(phone, session);
    case '6':
      await typingDelay();
      return enviar(phone,
        `🔍 *Consulta de estado de caso*\n\nPor favor, ingrese su *número de caso* (formato CASO-XXXX) o su *número de ticket* (RTD-XXXX).\n` +
        `_Si no lo tiene a la mano, escriba «no lo tengo» y buscaré los casos de este número._`,
        'query_caso');
    default:
      await typingDelay();
      return logAndReturn(phone, `Estimado/a *${name}*, elija una opción del 1 al 6 o escríbame con sus palabras lo que necesita.`);
  }
}

// Respuesta en lenguaje natural: IA → pregunta frecuente → mensaje de ayuda
// Twilio espera la respuesta del webhook ~15 s. Entender el mensaje y responderlo con IA debe
// caber en RESPUESTA_MAX_MS; si no queda tiempo para la IA se responde con las preguntas frecuentes.
const presupuestoMs  = () => parseInt(process.env.RESPUESTA_MAX_MS || '12000', 10);
const tiempoRestante = session => presupuestoMs() - (Date.now() - (session.recibidoEn || Date.now()));

async function responderTexto(phone, text, session) {
  const history = await historialPrevio(phone, session, 9);
  const ia = await askAI(text, history, { nombre: session.name, tiempoMaxMs: tiempoRestante(session) });
  if (ia) return ia;
  // Sin IA (o con una respuesta descartada por datos inventados): ubicación y horario oficiales
  const fija = respuestaInstitucional(text, await datosEmpresa());
  if (fija) return fija;
  const [faq] = await buscarFAQ(text);
  return faq ? faq.answer : null;
}

async function responderConsulta(phone, text, session, nuevoEstado) {
  await typingDelay(500);
  const respuesta = await responderTexto(phone, text, session);
  if (respuesta) {
    trackEvent('QARespondido', { cliente: idCliente(phone) });
    return enviar(phone, respuesta, nuevoEstado);
  }
  trackEvent('MensajeNoEntendido', { cliente: idCliente(phone), estado: session.state || '' });
  return enviar(phone,
    `Disculpe, *${session.name || 'estimado cliente'}*, no logré entender su mensaje 🙏. Puede escribirme, por ejemplo:\n\n${EJEMPLOS}\n\nO escriba *menú* para ver las opciones.`,
    nuevoEstado);
}

async function cortesia(phone, session, intencion, estado) {
  const name = session.name || 'cliente';
  await typingDelay(200);
  const texto = intencion === 'despedida'
    ? `¡Hasta pronto, *${name}*! Gracias por comunicarse con *Recupero 24/7*. Aquí estaremos cuando nos necesite.\n_${SITE_URL}_`
    : `¡Con mucho gusto, *${name}*! 😊 Si necesita algo más, escríbame cuando guste.`;
  return enviar(phone, texto, estado === 'waiting' ? 'waiting' : 'menu');
}

async function derivarEspecialista(phone, session, prefijo = '') {
  // Ya espera a un especialista y se le avisó hace poco: el mensaje queda guardado, sin repetir el aviso
  if (session.state === 'waiting' && await derivadoHacePoco(phone)) return null;
  const name   = session.name || 'cliente';
  const ticket = ticketDe(session);
  await typingDelay();
  trackEvent('SolicitudEspecialista', { cliente: idCliente(phone) });
  // Aviso al equipo: Inicio del panel y, si está configurado, WhatsApp. Si falla, igual se responde.
  await registrarDerivacion(phone, 'especialista', { nombre: session.name, ticket })
    .catch(e => console.error('[DERIVACION] Error:', e.message));
  return enviar(phone,
    `${prefijo}👨‍💻 *Atención por especialista*\n\nEstimado/a *${name}*, ya avisamos a nuestro equipo: un especialista de *Recupero 24/7* se comunicará con usted a la brevedad.\n\n` +
    `🎫 Ticket: *${ticket || '—'}*\n${await lineaHorario()}\n\nSi es urgente, también puede escribirnos a ${EMPRESA.correo}.\n\nMás información en:\n${SITE_URL}`,
    'waiting', ctxBase(session));
}

// ── Celular de contacto (cliente registrado con número oculto) ──
async function pedirCelularRegistrado(phone, session) {
  await typingDelay(200);
  return enviar(phone,
    `Estimado/a *${session.name}*, ${PEDIR_CELULAR}\n\n_Escriba *omitir* para continuar sin indicarlo._`,
    'ask_phone'
  );
}

// Devuelve la respuesta, o null si el cliente pidió otra cosa (entonces se le atiende normalmente)
async function handleAskPhone(phone, text, nl, session) {
  const ticket = ticketDe(session);
  const ctx    = { ...(session.context || {}) };
  if (nl.intencion === 'omitir' || (nl.intencion === 'negar' && contarPalabras(norm(text)) <= 3)) {
    // Se recuerda la decisión para no volver a preguntar en cada saludo
    return enviar(phone, menuPrincipal(session.name, ticket), 'menu', { ...ctx, skip_phone: true });
  }
  const cel = nl.entidades.celular || nlu.normalizarCelular(text);
  if (cel) {
    await updateSession(phone, { contact_phone: cel, state: 'menu' });
    await execute('UPDATE tickets SET contact_phone=$1 WHERE phone=$2 AND contact_phone IS NULL', [cel, phone]).catch(() => {});
    await typingDelay(200);
    return logAndReturn(phone, `✅ Celular registrado: *${cel}*\n\n` + menuPrincipal(session.name, ticket));
  }
  if (['otro', 'opcion', 'datos', 'confirmar', 'saludo', 'menu'].includes(nl.intencion)) {
    return logAndReturn(phone, `Por favor, ingrese un número de celular válido _(ejemplo: 987 654 321)_ o escriba *omitir*.`);
  }
  ctx.skip_phone = true;
  await updateSession(phone, { state: 'menu', context: ctx });
  session.state   = 'menu';
  session.context = ctx;
  return null;
}

// ═══ Servicios ══════════════════════════════════════════════
const precioTexto = s => (s.price_soles == 0 ? '🎁 Sin costo' : `S/ ${s.price_soles}`);
const serviciosDisponibles = () => query('SELECT * FROM services WHERE available=true ORDER BY price_soles');

// Palabras clave de cada dispositivo dentro del nombre/código del servicio
const CLAVES_DISPOSITIVO = {
  'Disco duro':           ['hdd', 'disco duro'],
  'Unidad SSD / NVMe':    ['ssd', 'nvme'],
  'USB / MicroSD':        ['usb', 'microsd'],
  'Servidor / RAID':      ['raid', 'servidor'],
  'Celular / Tablet':     ['celular', 'movil', 'tablet'],
  'Computadora / Laptop': ['laptop', 'computadora'],
};
const PALABRAS_IGNORADAS = new Set([
  'que', 'del', 'los', 'las', 'una', 'uno', 'por', 'para', 'con', 'quiero', 'quisiera', 'ver', 'precio', 'precios',
  'cuanto', 'cuesta', 'costo', 'costaria', 'servicio', 'servicios', 'recuperacion', 'recuperar', 'datos', 'informacion',
  'mis', 'sus', 'esta', 'este', 'eso', 'ese', 'tiene', 'tienen', 'como', 'mas', 'muy', 'dispositivo', 'favor', 'porfa',
  'sale', 'vale', 'cobran', 'detalle', 'detalles', 'sobre', 'tipo', 'opcion', 'hola', 'buenas', 'buenos', 'dias',
  'tardes', 'noches', 'necesito', 'tengo', 'ustedes', 'hacen', 'hay', 'son', 'todo', 'toda', 'lista', 'otros', 'otro',
  'opciones', 'gracias', 'deme', 'dame', 'mostrar', 'muestrame',
]);

// Servicios que corresponden al texto ("el de SSD", "recuperación física", "¿cuánto cuesta una USB?")
function buscarServicios(svcs, text, e) {
  const tokens = norm(text).split(' ').filter(w => w.length >= 3 && !PALABRAS_IGNORADAS.has(w));
  const claves = CLAVES_DISPOSITIVO[e?.dispositivo] || [];
  const puntajes = svcs.map((s, i) => {
    const nombre = norm(`${s.name} ${s.code} ${s.category || ''}`);
    let p = 0;
    for (const t of tokens) if (new RegExp(`\\b${t.slice(0, 5)}`).test(nombre)) p += 1;
    for (const k of claves) if (nombre.includes(k)) p += 2;
    return { s, i, p };
  }).filter(x => x.p > 0);
  const max = Math.max(0, ...puntajes.map(x => x.p));
  return puntajes.filter(x => x.p === max);
}

function lineasServicios(lista) {
  return lista.map(({ s, i }) => `*${i + 1}. ${s.name}*\n   💰 ${precioTexto(s)}  ⏱ ${s.turnaround}`).join('\n\n');
}

async function mostrarServicios(phone, text, nl, session) {
  const svcs     = await serviciosDisponibles();
  const hallados = buscarServicios(svcs, text, nl.entidades);
  if (hallados.length === 1) return mostrarDetalle(phone, hallados[0].s, session);
  const lista  = hallados.length ? hallados : svcs.map((s, i) => ({ s, i }));
  const titulo = hallados.length ? '📋 *Servicios relacionados con su consulta:*' : '📋 *Servicios de recuperación de datos:*';
  await typingDelay(300);
  return enviar(phone,
    `${titulo}\n\n${lineasServicios(lista)}\n\n_Escriba el número o el nombre del servicio para ver el detalle, o *menú* para volver._`,
    'services', ctxBase(session));
}

// Para clientes que aún no terminan el registro: precios sin pedir que elijan
async function textoServiciosConsulta(text, nl) {
  const svcs     = await serviciosDisponibles();
  const hallados = buscarServicios(svcs, text, nl.entidades);
  const lista    = hallados.length ? hallados : svcs.map((s, i) => ({ s, i }));
  return `📋 *Precios de referencia:*\n\n${lineasServicios(lista)}\n\n_El diagnóstico es gratuito y solo se cobra si se recupera la información._`;
}

async function mostrarDetalle(phone, s, session) {
  await typingDelay(200);
  return enviar(phone,
    `*${s.name}*\n\n📄 ${s.description}\n💰 Precio desde: ${precioTexto(s)}\n⏱ Tiempo: ${s.turnaround}\n` +
    `_El precio final se confirma con el diagnóstico gratuito._\n\n` +
    `1️⃣ Solicitar cotización\n2️⃣ Ver otros servicios\n3️⃣ Volver al menú\n\n_También puede escribirme lo que necesita._`,
    'service_detail', { ...ctxBase(session), service_code: s.code });
}

async function handleServices(phone, text, nl, session) {
  if (nl.intencion === 'opcion') {
    const svcs = await serviciosDisponibles();
    const s    = svcs[parseInt(text, 10) - 1];
    if (s) return mostrarDetalle(phone, s, session);
    return logAndReturn(phone, `Seleccione un número del 1 al ${svcs.length}, escriba el nombre del servicio o *menú* para volver.`);
  }
  if (nl.intencion === 'cotizacion') return iniciarCotizacion(phone, session, nl.entidades);
  if (['otro', 'servicios', 'datos', 'disponibilidad'].includes(nl.intencion)) {
    const svcs     = await serviciosDisponibles();
    const hallados = buscarServicios(svcs, text, nl.entidades);
    if (hallados.length) return mostrarServicios(phone, text, nl, session);
  }
  return atenderIntencion(phone, text, nl, session, 'services');
}

async function handleServiceDetail(phone, text, nl, session) {
  const t = text.trim();
  if (t === '1' || ['cotizacion', 'confirmar'].includes(nl.intencion)) {
    const code  = session.context?.service_code;
    const [svc] = code ? await query('SELECT name FROM services WHERE code=$1', [code]) : [];
    const dispositivo = nl.entidades.dispositivo || (svc ? nlu.detectarDispositivo(svc.name) : null);
    return iniciarCotizacion(phone, session, { ...nl.entidades, dispositivo });
  }
  if (t === '2' || nl.intencion === 'servicios') return mostrarServicios(phone, t === '2' ? '' : text, nl, session);
  if (t === '3' || nl.intencion === 'negar') {
    await typingDelay(200);
    return enviar(phone, menuPrincipal(session.name || 'cliente', ticketDe(session)), 'menu');
  }
  if (nl.intencion === 'opcion') return logAndReturn(phone, 'Seleccione 1, 2 o 3, o escríbame lo que necesita.');
  return atenderIntencion(phone, text, nl, session, 'service_detail');
}

function textoDisponibilidad() {
  return query('SELECT * FROM services ORDER BY category, price_soles').then(svcs => {
    const cats = [...new Set(svcs.map(s => s.category || 'otros'))];
    let msg = `📦 *Disponibilidad de servicios:*\n\n`;
    for (const cat of cats) {
      msg += `*${cat.toUpperCase()}*\n`;
      svcs.filter(s => (s.category || 'otros') === cat).forEach(s => {
        msg += `${s.available ? '🟢' : '🔴'} ${s.name}\n`;
      });
      msg += '\n';
    }
    return msg.trim();
  });
}

async function mostrarDisponibilidad(phone) {
  const msg = await textoDisponibilidad();
  await typingDelay(200);
  return enviar(phone, `${msg}\n\n_Escriba *menú* para volver._\n_${SITE_URL}_`, 'menu');
}

// ═══ Cotización ═════════════════════════════════════════════
// Se completan tres datos: dispositivo, problema y urgencia. El cliente puede darlos
// todos en un mensaje ("mi disco no enciende, lo necesito urgente") o uno por uno.
const PREGUNTA_COTIZACION = {
  device:  '¿Qué tipo de dispositivo requiere recuperación?\n\n• Disco duro HDD\n• Unidad SSD / NVMe\n• USB / MicroSD\n• Servidor / RAID\n• Celular / Tablet\n• Otro\n\n_Puede describirlo con sus palabras._',
  symptom: 'Describa el síntoma o problema que presenta el dispositivo.\n_(Por ejemplo: «no enciende», «hace ruido», «borré archivos por error»)_',
  urgency: '¿Cuál es el nivel de urgencia?\n1️⃣ Urgente (mismo día)\n2️⃣ Normal (2–3 días hábiles)\n3️⃣ Sin urgencia\n\n_Puede responder con el número o con sus palabras._',
};
const ETIQUETA_URGENCIA = { urgente: '🔴 Urgente', normal: '🟡 Normal', sin_urgencia: '🟢 Sin urgencia' };
const URGENCIA_OPCION   = { '1': 'urgente', '2': 'normal', '3': 'sin_urgencia' };

const pasoCotizacion = c => (!c.dispositivo ? 'device' : !c.sintoma ? 'symptom' : !c.urgencia ? 'urgency' : null);

function iniciarCotizacion(phone, session, e = {}) {
  const c = { dispositivo: e.dispositivo || null, sintoma: e.sintoma || null, urgencia: e.urgencia || null };
  return avanzarCotizacion(phone, session, c, '📝 *Solicitud de cotización*\n\n');
}

async function referenciaPrecio(dispositivo) {
  const claves = CLAVES_DISPOSITIVO[dispositivo];
  if (!claves) return '';
  const svcs     = await serviciosDisponibles();
  const hallados = svcs.filter(s => claves.some(k => norm(`${s.name} ${s.code}`).includes(k)));
  if (!hallados.length) return '';
  const precios = hallados.map(s =>
    `${s.name}: ${s.price_soles == 0 ? 'sin costo' : `desde S/ ${s.price_soles}`}${s.turnaround ? ` (${s.turnaround})` : ''}`);
  return `💰 Referencia: ${precios.join('; ')}. El precio final se confirma con el diagnóstico gratuito.`;
}

async function avanzarCotizacion(phone, session, c, prefijo = '') {
  const paso = pasoCotizacion(c);
  if (!paso) return registrarCotizacion(phone, session, c, prefijo);

  let referencia = '';
  if (paso !== 'device' && !c.referencia_mostrada) {
    referencia = await referenciaPrecio(c.dispositivo);
    if (referencia) c.referencia_mostrada = true;
  }
  await updateSession(phone, { state: 'contact', context: { ...ctxBase(session), cotizacion: c, step: paso } });

  const resumen = [];
  if (c.dispositivo) resumen.push(`📱 Dispositivo: ${c.dispositivo}`);
  if (c.sintoma)     resumen.push(`🔧 Problema: ${c.sintoma}`);
  const cuerpo =
    (resumen.length ? `Entendido:\n${resumen.join('\n')}\n\n` : '') +
    (referencia ? `${referencia}\n\n` : '') +
    PREGUNTA_COTIZACION[paso];
  await typingDelay();
  return logAndReturn(phone, prefijo + cuerpo);
}

// ¿El mensaje responde al dato que se le pidió?
function respondeAlPaso(paso, e, t) {
  if (paso === 'device')  return !!e.dispositivo;
  if (paso === 'symptom') return !!e.sintoma;
  return !!(e.urgencia || URGENCIA_OPCION[t]);
}

async function handleCotizacion(phone, text, nl, session) {
  const ctx = session.context || {};
  // Sesiones de la versión anterior guardaban device/symptom sueltos en el contexto
  const c    = { ...(ctx.cotizacion || { dispositivo: ctx.device || null, sintoma: ctx.symptom || null, urgencia: null }) };
  const paso = ctx.step && ctx.step !== 'done' ? ctx.step : pasoCotizacion(c);
  const e    = nl.entidades;
  const t    = text.trim();

  // Paso desconocido (contexto perdido) → volver al menú en lugar de no responder
  if (!paso || !PREGUNTA_COTIZACION[paso]) {
    await typingDelay(200);
    return enviar(phone, menuPrincipal(session.name || 'cliente', ticketDe(session)), 'menu');
  }

  // Una pregunta en medio de la cotización: se responde y se repite el dato pedido
  if (['consulta', 'servicios', 'disponibilidad'].includes(nl.intencion) && !respondeAlPaso(paso, e, t)) {
    const respuesta = nl.intencion === 'servicios'
      ? await textoServiciosConsulta(text, nl)
      : await responderTexto(phone, text, session);
    await typingDelay(300);
    return logAndReturn(phone, `${respuesta || 'Un especialista le dará el detalle al revisar su solicitud.'}\n\n${PREGUNTA_COTIZACION[paso]}`);
  }

  // Datos que trae el mensaje (puede responder varios a la vez)
  if (e.dispositivo && !c.dispositivo) c.dispositivo = e.dispositivo;
  if (e.sintoma && !c.sintoma)         c.sintoma = e.sintoma;
  if (e.urgencia && !c.urgencia)       c.urgencia = e.urgencia;
  // Lo que respondió al paso actual, con sus palabras
  if (paso === 'device'  && !c.dispositivo) c.dispositivo = t.slice(0, 120);
  if (paso === 'symptom' && !c.sintoma)     c.sintoma = t.slice(0, 300);
  if (paso === 'urgency' && !c.urgencia)    c.urgencia = URGENCIA_OPCION[t] || t.slice(0, 60);

  return avanzarCotizacion(phone, session, c);
}

async function registrarCotizacion(phone, session, c, prefijo = '') {
  const name   = session.name || 'cliente';
  const ticket = ticketDe(session) || '—';
  const email  = session.email || session.context?.email || '';
  const urg    = ETIQUETA_URGENCIA[c.urgencia] || c.urgencia;

  if (ticket !== '—') {
    await execute(
      `UPDATE tickets SET summary=$1, email=$2, updated_at=NOW() WHERE ticket_number=$3`,
      [`Dispositivo: ${c.dispositivo} | Problema: ${c.sintoma} | Urgencia: ${urg}`, email, ticket]
    );
  }

  // device/symptom/urgency: los lee el panel en "Solicitudes recientes"
  await updateSession(phone, {
    state:   'waiting',
    context: { ...ctxBase(session), cotizacion: c, step: 'done', device: c.dispositivo, symptom: c.sintoma, urgency: urg },
  });

  trackEvent('NuevaCotizacion', { cliente: idCliente(phone), device: c.dispositivo, urgency: urg });
  await typingDelay(400);

  return logAndReturn(phone,
    `${prefijo}✅ *Solicitud registrada exitosamente*\n\n` +
    `👤 Solicitante: *${name}*\n` +
    `📧 Correo: ${email || '—'}\n` +
    `🎫 Ticket: *${ticket}*\n` +
    `📱 Dispositivo: ${c.dispositivo}\n` +
    `🔧 Problema: ${c.sintoma}\n` +
    `⚡ Urgencia: ${urg}\n\n` +
    `Un especialista de *Recupero 24/7* se comunicará con usted a la brevedad. El diagnóstico es gratuito: ` +
    `el precio final se confirma después de revisar su equipo, antes de que usted apruebe, y solo paga si recuperamos su información.\n\n` +
    `${await lineaHorario()}\n🌐 ${SITE_URL}`
  );
}

// ── En espera de un especialista ────────────────────────────
const RE_NUEVA_SOLICITUD = /\b(cotiza\w*|presupuesto|otr[oa] (equipo|disco|dispositivo|celular|usb|memoria|solicitud|laptop|computadora)|nueva solicitud)\b/;

async function handleWaiting(phone, text, nl, session) {
  if (['servicios', 'disponibilidad', 'consulta', 'opcion'].includes(nl.intencion) ||
      (nl.intencion === 'cotizacion' && RE_NUEVA_SOLICITUD.test(norm(text)))) {
    return atenderIntencion(phone, text, nl, session, 'waiting');
  }
  // El mensaje ya quedó guardado en el chat que ve el especialista. Para no repetir lo mismo a cada
  // línea, el recordatorio sale como mucho una vez cada ESPERA_AVISO_MINUTOS; el resto, en silencio.
  if (!(await puedeAvisarEspera(phone))) return null;
  const name   = session.name || 'cliente';
  const ticket = ticketDe(session) || '—';
  // Un detalle adicional ("también hace ruido") queda en el chat que ve el especialista
  const detalle = (nl.intencion === 'cotizacion' || (nl.intencion === 'otro' && contarPalabras(norm(text)) > 3))
    ? 'Hemos registrado su comentario para el especialista.\n\n' : '';
  await typingDelay(300);
  return logAndReturn(phone,
    `Estimado/a *${name}*, su solicitud (ticket *${ticket}*) está siendo atendida.\n\n${detalle}` +
    `Un especialista de *Recupero 24/7* se comunicará con usted a la brevedad. Todo lo que nos escriba queda registrado para él.\n\n` +
    `Si es urgente, escríbanos a ${EMPRESA.correo}. Escriba *menú* para volver al asistente.\n_${SITE_URL}_`
  );
}

// ═══ Consulta de casos ══════════════════════════════════════
// Un caso pertenece a quien escribe si su WhatsApp es el del ticket del caso (el
// remitente real que abrió la conversación) o el teléfono registrado en el caso.
// El celular que el cliente escribe en el chat no cuenta: no está verificado.
function esCasoDelRemitente(caso, remitente) {
  return !!remitente && [caso.ticket_phone, caso.phone].some(p => destinoWhatsApp(p) === remitente);
}

const fechaLarga = d => (d ? new Date(d).toLocaleDateString('es-PE', { timeZone: 'America/Lima', day: 'numeric', month: 'long', year: 'numeric' }) : '—');

// Problema que contó el cliente: el del caso o, si no se registró, el de su solicitud (ticket)
const problemaDelCaso = caso =>
  caso.symptom || (/Problema:\s*([^|]+)/.exec(caso.ticket_summary || '') || [])[1]?.trim() || null;

async function textoDetalleCaso(caso) {
  const estado   = await labelEstadoCaso(caso.status);
  const pago     = await labelEstadoPago(caso.pago);
  const problema = problemaDelCaso(caso);
  return `📋 *Estado de su caso*\n\n` +
    `🔢 N° caso: *${caso.caso_number}*\n` +
    (caso.ticket_number ? `🎫 Ticket: ${caso.ticket_number}\n` : '') +
    `👤 Solicitante: *${caso.name || '—'}*\n` +
    `📱 Dispositivo: ${caso.device || '—'}\n` +
    (problema ? `⚠️ Problema reportado: ${problema}\n` : '') +
    (caso.resumen ? `🩺 Diagnóstico: ${caso.resumen}\n` : '') +
    `🔧 Técnico: ${caso.technician || 'Sin asignar'}\n` +
    `📊 Estado: *${estado || '—'}*\n` +
    (caso.entregado_at ? `📦 Entregado el ${fechaLarga(caso.entregado_at)}\n` : '') +
    (pago ? `💳 Pago: ${pago}\n` : '') +
    (caso.description ? `📝 Detalle: ${caso.description}\n` : '') +
    `\n_Para más información: ${SITE_URL}_\n_Escriba *menú* para volver._`;
}

// Casos con ese número exacto (CASO-XXXX) o de ese ticket (RTD-XXXX); sin filtrar por dueño
async function casosPorNumero(numero) {
  return query(
    `SELECT c.*, t.phone AS ticket_phone, t.summary AS ticket_summary
       FROM casos c LEFT JOIN tickets t ON t.ticket_number = c.ticket_number
      WHERE UPPER(c.caso_number) = $1 OR UPPER(c.ticket_number) = $1
      ORDER BY c.created_at DESC LIMIT 20`,
    [numero]
  );
}

// Los casos con ese número que pertenecen a quien escribe (registra el intento si son de otro)
async function casosPropiosPorNumero(phone, numero) {
  const candidatos = await casosPorNumero(numero);
  const propios = candidatos.filter(c => esCasoDelRemitente(c, destinoWhatsApp(phone)));
  if (!propios.length && candidatos.length) {
    console.warn(`[CASO] ${idCliente(phone)} consultó ${numero}, que no le pertenece`);
    trackEvent('ConsultaCasoAjena', { cliente: idCliente(phone), numero });
  }
  return propios;
}

// Mismo mensaje si no existe o si es de otro cliente: no se revela que el número existe
const textoCasoNoEncontrado = (session, numero) =>
  `Estimado/a *${session.name || 'cliente'}*, no encontramos un caso *${numero}* asociado a este número de WhatsApp.\n\n` +
  `Verifique el número (formato CASO-XXXX o RTD-XXXX). Si su caso se registró con otro número, ` +
  `consúltelo desde ese WhatsApp o escriba *menú* y elija la opción 5 para hablar con un especialista.`;

// Detalle de un caso por número, solo si pertenece a quien consulta. Por ticket se toma el más reciente.
async function textoConsultaCaso(phone, numero, session) {
  const [caso] = await casosPropiosPorNumero(phone, numero);
  return caso ? textoDetalleCaso(caso) : textoCasoNoEncontrado(session, numero);
}

async function handleQueryCasoInput(phone, numero, session, text = '') {
  const casos = await casosPropiosPorNumero(phone, numero);
  if (casos.length && esPreguntaConcreta(text)) {
    const respuesta = await responderSobreCasos(phone, text, session, casos);
    if (respuesta) return respuesta;
  }
  await typingDelay(300);
  if (!casos.length) return enviar(phone, textoCasoNoEncontrado(session, numero), 'menu');
  return enviar(phone, await textoDetalleCaso(casos[0]), 'menu', conCasoVisto(session, casos[0].caso_number));
}

// ── Preguntas concretas sobre el caso ("¿cuál fue el problema?", "¿ya puedo recogerlo?") ──
// Las responde la IA con los datos de los casos del propio cliente. Sin IA, o si falla, se
// muestra la ficha del caso. "¿Cómo va mi caso?" o solo el número también muestran la ficha.
const PALABRAS_CONSULTA_GENERICA = new Set((
  'hola buenas buenos dias tardes noches quiero quisiera deseo necesito saber ver consultar revisar conocer ' +
  'me puede puedes podria podrian decir indicar informar el la los las cual es estado status situacion de del ' +
  'mi mis su sus caso casos ticket equipo solicitud pedido numero nro como va esta por favor porfa gracias y a'
).split(' '));

function esPreguntaConcreta(text) {
  const n = norm(text).replace(/\b(caso|rtd|ticket)\s?\d+\b/g, ' ').replace(/\b\d+\b/g, ' ');
  return n.split(' ').some(p => p && !PALABRAS_CONSULTA_GENERICA.has(p));
}

// Datos de los casos en texto para la IA (solo casos ya verificados como del cliente)
async function textoDatosCasos(casos) {
  const fecha = fechaLarga;
  const bloques = [];
  for (const c of casos) {
    bloques.push([
      `Caso ${c.caso_number}${c.ticket_number ? ` (ticket ${c.ticket_number})` : ''}`,
      `Dispositivo: ${c.device || 'no registrado'}`,
      `Problema reportado por el cliente: ${problemaDelCaso(c) || 'aún no registrado'}`,
      `Diagnóstico del técnico: ${c.resumen || 'aún no registrado'}`,
      `Observaciones del técnico: ${c.description || 'ninguna'}`,
      `Estado: ${(await labelEstadoCaso(c.status)) || c.status || '—'}`,
      ...(c.entregado_at ? [`Equipo entregado al cliente el ${fecha(c.entregado_at)} (proceso terminado)`] : []),
      `Pago: ${(await labelEstadoPago(c.pago)) || 'sin registrar'}`,
      `Técnico asignado: ${c.technician || 'Sin asignar'}`,
      `Registrado el ${fecha(c.created_at)}; última actualización el ${fecha(c.updated_at)}`,
    ].map(l => `- ${l}`).join('\n'));
  }
  return bloques.join('\n\n');
}

// Responde con IA una pregunta sobre `casos`, que deben ser del propio cliente (casosDelRemitente /
// casosPropiosPorNumero). Devuelve null sin IA, sin casos o sin respuesta: quien llama muestra la ficha.
async function responderSobreCasos(phone, text, session, casosDelCliente) {
  const casos = (casosDelCliente || []).slice(0, 5);
  if (!casos.length || !iaDisponible()) return null;
  const history   = await historialPrevio(phone, session, 6);
  const respuesta = await askAI(text, history, {
    nombre: session.name, tiempoMaxMs: tiempoRestante(session), casos: await textoDatosCasos(casos),
  });
  if (!respuesta) return null;
  trackEvent('PreguntaCasoRespondida', { cliente: idCliente(phone), casos: casos.length });
  await typingDelay(300);
  return enviar(phone, respuesta, 'menu', casos.length === 1 ? conCasoVisto(session, casos[0].caso_number) : ctxBase(session));
}

// Recuerda el caso mostrado para entender preguntas de seguimiento ("¿y qué pasó?")
const MINUTOS_CASO_VISTO = 30;
const conCasoVisto = (session, numero) => ({ ...ctxBase(session), caso_visto: { numero, en: Date.now() } });
const casoVistoReciente = session => {
  const v = session.context?.caso_visto;
  return !!(v?.numero && Date.now() - (v.en || 0) < MINUTOS_CASO_VISTO * 60000);
};

// Casos de quien escribe, sin que tenga que dar el número
async function casosDelRemitente(phone) {
  const remitente = destinoWhatsApp(phone);
  if (!remitente) return [];
  const m = /^whatsapp:\+(\d+)$/.exec(remitente);
  const variantes = m ? [m[1], m[1].startsWith('51') ? m[1].slice(2) : null].filter(Boolean) : [];
  const rows = await query(
    `SELECT c.*, t.phone AS ticket_phone, t.summary AS ticket_summary
       FROM casos c LEFT JOIN tickets t ON t.ticket_number = c.ticket_number
      WHERE t.phone = $1 OR c.phone = $1
         OR regexp_replace(COALESCE(c.phone, ''), '\\D', '', 'g') = ANY($2::text[])
      ORDER BY c.created_at DESC LIMIT 10`,
    [phone, variantes]
  );
  return rows.filter(c => esCasoDelRemitente(c, remitente));
}

async function textoMisCasos(phone, session, casosDelCliente = null) {
  const name  = session.name || 'cliente';
  const casos = casosDelCliente || await casosDelRemitente(phone);
  if (!casos.length) {
    return { casos, texto:
      `Estimado/a *${name}*, no encontramos casos registrados para este número de WhatsApp.\n\n` +
      `Si tiene su número de caso (CASO-XXXX) o de ticket (RTD-XXXX), escríbalo y lo consulto. ` +
      `Si entregó su equipo recientemente, le avisaremos por este medio cuando su caso quede registrado.` };
  }
  if (casos.length === 1) return { casos, texto: await textoDetalleCaso(casos[0]) };
  const lineas = [];
  for (const c of casos) lineas.push(`• *${c.caso_number}* — ${c.device || 'Dispositivo'} — ${(await labelEstadoCaso(c.status)) || c.status}`);
  return { casos, texto:
    `📋 *Sus casos registrados*\n\n${lineas.join('\n')}\n\n` +
    `Escriba el número del caso para ver el detalle (por ejemplo: ${casos[0].caso_number}).` };
}

async function consultarMisCasos(phone, session, text = '') {
  const casos = await casosDelRemitente(phone);
  if (casos.length && esPreguntaConcreta(text)) {
    const respuesta = await responderSobreCasos(phone, text, session, casos);
    if (respuesta) return respuesta;
  }
  const { texto } = await textoMisCasos(phone, session, casos);
  await typingDelay(300);
  if (casos.length === 1) return enviar(phone, texto, 'menu', conCasoVisto(session, casos[0].caso_number));
  return enviar(phone, texto, casos.length > 1 ? 'query_caso' : 'menu');
}

// Paso "ingrese su número de caso" (opción 6)
async function handleQueryCasoState(phone, text, nl, session) {
  const t = text.trim();
  if (/^\d{1,6}$/.test(t)) return handleQueryCasoInput(phone, nlu.normalizarNumeroCaso(`caso ${t}`), session);
  // "no lo tengo", "no sé", "mi caso": se buscan los casos de este número
  if (['otro', 'negar', 'datos'].includes(nl.intencion)) return consultarMisCasos(phone, session);
  // Una pregunta sobre sus casos ("¿cuál ya está listo?") se responde con sus datos
  if (nl.intencion === 'consulta') return consultarMisCasos(phone, session, text);
  return atenderIntencion(phone, text, nl, session, 'menu');
}

// ═══ Utilidades ═════════════════════════════════════════════
// "whatsapp:+51987654321" → "+51987654321"; un BSUID ("whatsapp:PE.123…") → null
function telefonoDeWhatsApp(from) {
  const m = /^whatsapp:(\+\d{8,15})$/.exec(from || '');
  return m ? m[1] : null;
}

// Mensajes anteriores al turno (para dar contexto a la IA): sin los que se están respondiendo, que la IA
// ya recibe como mensaje actual
async function historialPrevio(phone, session, n) {
  const entrantes = session.entrantes || [];
  let h = await getHistory(phone, n + entrantes.length);
  for (let i = entrantes.length - 1; i >= 0 && h.length; i--) {
    const ultimo = h[h.length - 1];
    if (ultimo.direction !== 'in' || ultimo.body !== entrantes[i].substring(0, 4000)) break;
    h = h.slice(0, -1);
  }
  return h.slice(-n);
}

async function enviar(phone, text, newState, newContext) {
  const updates = {};
  if (newState   !== undefined) updates.state   = newState;
  if (newContext !== undefined) updates.context = newContext;
  if (Object.keys(updates).length) await updateSession(phone, updates);
  await logMessage(phone, 'out', text);
  return text;
}

async function logAndReturn(phone, text) {
  await logMessage(phone, 'out', text);
  return text;
}

module.exports = { handleMessage };
