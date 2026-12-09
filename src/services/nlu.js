// src/services/nlu.js — Comprensión del lenguaje natural del cliente
//
// interpretar(texto, { estado, paso, obtenerHistorial })
//   → { intencion, entidades: { nombre, email, celular, numero_caso, dispositivo, sintoma, urgencia }, fuente }
//
// Dos capas:
//  1. Reglas en español, sin costo ni demora, para lo inequívoco: opciones numéricas,
//     correos, celulares, números de caso, sí/no, saludos y frases frecuentes.
//  2. La IA de Azure Foundry para el texto libre. Devuelve intención y datos en JSON;
//     cada dato se valida y se descarta si no aparece en el mensaje (la IA no puede
//     inventar correos, celulares, números de caso ni nombres).
// Si la IA no está configurada (o NLU_IA=0), tarda o falla, se usa el resultado de las reglas.
const { getClient, iaDisponible } = require('./aiService');
const { trackException } = require('../config/azure');
const { norm, contarPalabras } = require('./texto');

const INTENCIONES = [
  'saludo', 'menu', 'opcion', 'servicios', 'disponibilidad', 'cotizacion', 'especialista',
  'estado_caso', 'consulta', 'confirmar', 'negar', 'datos', 'omitir', 'cancelar',
  'agradecimiento', 'despedida', 'otro',
];
const DISPOSITIVOS = ['Disco duro', 'Unidad SSD / NVMe', 'USB / MicroSD', 'Servidor / RAID', 'Celular / Tablet', 'Computadora / Laptop'];
const URGENCIAS    = ['urgente', 'normal', 'sin_urgencia'];
// Pasos en los que se pidió el celular: ahí cualquier número de 8 a 15 dígitos vale
const ESTADOS_CELULAR = ['welcome_phone', 'ask_phone'];

// ── Correo ───────────────────────────────────────────────────
const RE_EMAIL        = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i;
const RE_EMAIL_G      = new RegExp(RE_EMAIL.source, 'gi');
const RE_EMAIL_EXACTO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function extraerEmail(texto) {
  const m = RE_EMAIL.exec(String(texto || ''));
  return m ? m[0].toLowerCase() : null;
}

// ── Celular ──────────────────────────────────────────────────
// Normaliza un celular a E.164. Acepta "987 654 321", "+51 987-654-321",
// "51987654321", "0051…". Devuelve null si no es válido.
function normalizarCelular(texto) {
  let t = String(texto || '').replace(/[\s\-().]/g, '');
  if (/^00\d+$/.test(t)) t = '+' + t.slice(2);
  if (/^9\d{8}$/.test(t)) t = '+51' + t;              // celular peruano sin código de país
  else if (/^\d{8,15}$/.test(t)) t = '+' + t;          // ya incluye código de país
  return /^\+\d{8,15}$/.test(t) ? t : null;
}

// Busca un celular dentro de una frase ("mi cel es 987 654 321"). En modo estricto
// (fuera del paso en que se pidió el celular) solo acepta celulares peruanos o números
// con código de país explícito (+…), para no confundirlo con un DNI u otras cifras.
const RE_NUMERO_CASO_TEXTO = /\b(?:caso|rtd|ticket)\s*[-#:]?\s*(?:n[^\s\d]{0,6}\s*)?\d{1,6}\b/gi;
function extraerCelular(texto, { estricto = true } = {}) {
  const t = String(texto || '').replace(RE_EMAIL_G, ' ').replace(RE_NUMERO_CASO_TEXTO, ' ');
  if (!estricto) {
    const directo = normalizarCelular(t.trim());
    if (directo) return directo;
  }
  for (const cand of t.match(/\+?\d[\d\s().-]{6,20}\d/g) || []) {
    const cel = normalizarCelular(cand);
    if (cel && (!estricto || /^\+519\d{8}$/.test(cel) || cand.trim().startsWith('+'))) return cel;
  }
  return null;
}

// ── Número de caso o de ticket ──────────────────────────────
// "caso-12", "CASO 0012", "caso número 12", "rtd-7", "ticket 7" → "CASO-0012" / "RTD-0007"
function normalizarNumeroCaso(texto) {
  const m = /\b(caso|rtd|ticket)\s?(?:(?:numero|nro|num|no|n)\s)?(\d{1,6})\b/.exec(norm(texto));
  if (!m) return null;
  return `${m[1] === 'caso' ? 'CASO' : 'RTD'}-${m[2].replace(/^0+(?=\d)/, '').padStart(4, '0')}`;
}

// ── Nombre ───────────────────────────────────────────────────
const RE_NOMBRE = /(?<!\p{L})(?:me llamo\s+|mi nombre es\s+|nombre\s*:\s*|soy\s+)(\p{L}[\p{L}'’-]*(?:\s+\p{L}[\p{L}'’-]*){0,6})/iu;
// Palabras en las que termina el nombre ("soy Ana *y* mi correo es…")
const CORTE_NOMBRE = new Set([
  'y', 'e', 'mi', 'mis', 'con', 'correo', 'email', 'mail', 'celular', 'cel', 'numero', 'telefono', 'tel',
  'whatsapp', 'quiero', 'quisiera', 'necesito', 'tengo', 'para', 'que', 'pero', 'les', 'le', 'escribo',
  'estoy', 'desde', 'por', 'gracias', 'el',
]);
// "soy de Lima", "soy cliente", "soy yo" no son nombres
const NO_ES_INICIO_NOMBRE = new Set([
  'de', 'del', 'la', 'el', 'un', 'una', 'yo', 'su', 'tu', 'muy', 'quien', 'alguien', 'persona', 'cliente',
  'nuevo', 'nueva', 'usuario', 'usuaria', 'interesado', 'interesada', 'estudiante',
]);
const CONECTORES = new Set(['de', 'del', 'la', 'las', 'los', 'y']);

// "ana maría DE la cruz" → "Ana María de la Cruz"
function formatearNombre(texto) {
  return String(texto || '').trim().replace(/[.!]+$/, '').split(/\s+/).filter(Boolean)
    .map((w, i) => (i > 0 && CONECTORES.has(w.toLowerCase()))
      ? w.toLowerCase()
      : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

function extraerNombre(texto) {
  const m = RE_NOMBRE.exec(String(texto || ''));
  if (!m) return null;
  const palabras = [];
  for (const w of m[1].split(/\s+/)) {
    if (CORTE_NOMBRE.has(norm(w))) break;
    palabras.push(w);
  }
  if (!palabras.length || NO_ES_INICIO_NOMBRE.has(norm(palabras[0]))) return null;
  return formatearNombre(palabras.join(' '));
}

// ¿El mensaje completo parece solo un nombre? ("Ana Pérez" sí; "hola", "quiero cotizar" no)
const NO_ES_NOMBRE = new Set([
  'hola', 'holi', 'buenas', 'buenos', 'buen', 'dia', 'dias', 'tardes', 'noches', 'saludos', 'hi', 'hey', 'hello', 'alo',
  'gracias', 'si', 'no', 'ok', 'okey', 'vale', 'listo', 'claro', 'perfecto', 'correcto', 'bien', 'mal', 'nada',
  'menu', 'inicio', 'opciones', 'volver', 'omitir', 'ayuda', 'info', 'informacion', 'consulta', 'pregunta',
  'quiero', 'quisiera', 'necesito', 'tengo', 'puedo', 'pueden', 'como', 'que', 'cuanto', 'cuando', 'donde', 'porque',
  'precio', 'precios', 'costo', 'servicio', 'servicios', 'cotizar', 'cotizacion', 'recuperar', 'recuperacion', 'datos',
  'disco', 'discos', 'usb', 'ssd', 'memoria', 'celular', 'laptop', 'computadora', 'caso', 'ticket', 'estado',
  'especialista', 'asesor', 'hablar', 'urgente', 'favor', 'porfa', 'porfavor', 'mi', 'me', 'es', 'esta', 'estoy',
  'test', 'prueba', 'el', 'un', 'una', 'yo',
]);
function esNombrePlausible(texto) {
  const t = String(texto || '').trim().replace(/[.!]+$/, '');
  if (t.length < 2 || t.length > 60) return false;
  if (!/^\p{L}[\p{L}'’\- ]*$/u.test(t)) return false;
  const palabras = norm(t).split(' ');
  return palabras.length <= 6 && !palabras.some(w => NO_ES_NOMBRE.has(w));
}

// ── Dispositivo, urgencia y síntoma ─────────────────────────
const RE_DISPOSITIVO = [
  ['Unidad SSD / NVMe',    /\b(ssd|nvme|m 2|estado solido)\b/],
  ['Servidor / RAID',      /\b(raid|servidor|servidores|server|nas)\b/],
  ['Disco duro',           /\b(disco|discos|hdd)\b/],
  ['USB / MicroSD',        /\b(usb|pendrive|pen drive|memoria|memorias|micro ?sd|microsd|sd|tarjeta|flash)\b/],
  ['Celular / Tablet',     /\b(celular|celulares|telefono|movil|iphone|android|samsung|xiaomi|huawei|motorola|tablet|ipad|smartphone)\b/],
  ['Computadora / Laptop', /\b(laptop|portatil|computadora|compu|pc|macbook|imac|notebook|ordenador|mac)\b/],
];
function detectarDispositivo(texto) {
  const n = norm(texto).replace(/\btarjeta(s)? de (credito|debito)\b/g, ' ');
  for (const [dispositivo, re] of RE_DISPOSITIVO) if (re.test(n)) return dispositivo;
  return null;
}

function detectarUrgencia(texto) {
  const n = norm(texto);
  if (/\b(no (es|me) (urgente|apura)|no corre prisa|sin (urgencia|apuro|prisa)|no hay (apuro|prisa|urgencia)|no tengo (apuro|prisa)|cuando (puedan|sea posible|tengan tiempo)|con calma|sin presion)\b/.test(n)) return 'sin_urgencia';
  if (/\b(urgente|urgentemente|urgencia|emergencia|hoy mismo|para hoy|lo antes posible|cuanto antes|ya mismo|lo necesito ya|inmediat\w*|asap|mismo dia)\b/.test(n)) return 'urgente';
  if (/\b(normal|unos dias|un par de dias|2 3 dias|2 o 3 dias|dos o tres dias|esta semana|en la semana)\b/.test(n)) return 'normal';
  return null;
}

// Frases que describen una falla o pérdida de información
const RE_SINTOMA = /\b(no (enciende|prende|reconoce|detecta|lee|arranca|carga|aparece|funciona|abre|monta|responde|inicia)|hace (ruido|ruidos|click|clic|clicks)|suena|ruido|ruidos|se (me )?(borr|elimin|perd|formate|dan|quem|moj|cay|golpe|romp|malogr|bloque|apag|desconfigur|corromp)\w*|borre|elimine|formatee|formate\w*|perdi|danad[oa]s?|malograd[oa]s?|rot[oa]|quemad[oa]|mojad[oa]|corrupt[oa]s?|virus|ransomware|encriptad[oa]s?|cifrad[oa]s?|secuestr\w*|cayo|golpe|pantalla negra|pantallazo azul)\b/;

function extraerEntidades(raw, estado) {
  const n       = norm(raw);
  const celular = extraerCelular(raw, { estricto: !ESTADOS_CELULAR.includes(estado) });
  let dispositivo = detectarDispositivo(n);
  // "mi celular es 987…" habla del número de contacto, no del equipo a recuperar
  if (celular && dispositivo === 'Celular / Tablet') dispositivo = null;
  return {
    nombre:      extraerNombre(raw),
    email:       extraerEmail(raw),
    celular,
    numero_caso: normalizarNumeroCaso(raw),
    dispositivo,
    sintoma:     RE_SINTOMA.test(n) ? sinSaludo(raw).slice(0, 300) : null,
    urgencia:    detectarUrgencia(n),
  };
}

// "Hola, buenas tardes, se me cayó el disco" → "se me cayó el disco"
const RE_SALUDO_INICIAL = /^\s*(hola+|holi|buenos\s+d[ií]as|buenas\s+(tardes|noches)|buenas|buen\s+d[ií]a|saludos|hi|hey)\b[\s,.;:!¡]*/i;
function sinSaludo(raw) {
  let t = String(raw || '').trim();
  while (RE_SALUDO_INICIAL.test(t)) t = t.replace(RE_SALUDO_INICIAL, '');
  t = t.trim() || String(raw || '').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// ── Capa 1: reglas ───────────────────────────────────────────
const MENU_EXACTO = new Set([
  'menu', 'inicio', 'start', '0', 'volver', 'regresar', 'opciones', 'atras', 'menu principal', 'ver menu',
  'ver el menu', 'volver al menu', 'ir al menu', 'regresar al menu', 'mostrar menu', 'ver opciones',
  'volver al inicio', 'ir al inicio', 'regresar al inicio', 'empezar de nuevo',
]);
const RE_SALUDO      = /^(hola+|holi|holis|buenos dias|buenas tardes|buenas noches|buen dia|buenas|saludos|hello|hi|hey|alo|que tal)\b\s*/;
const RE_SALUDO_COLA = /^(como (esta|estas|estan|le va|les va)|que tal|que hay)( \w+)?$/;

const RE = {
  agradecimiento: /^((muchas|mil|muchisimas) )?gracias\b|^(ok|okey|listo|perfecto|genial|excelente|vale|super|bien|entendido)( muchas| mil)? gracias\b|^(te|le|les) agradezco|^se agradece/,
  despedida:      /^(chau|chao|adios|hasta (luego|pronto|manana)|nos vemos|bye|que tenga (un )?buen dia)\b/,
  cancelar:       /^(cancelar|cancela|cancelo|ya no|olvidalo|olvidelo|dejalo|dejelo|mejor no|no gracias)\b/,
  especialista:   /\b(especialista|asesor|asesora|ejecutivo|ejecutiva|humano|persona real|una persona|alguien real|operador|operadora|atencion personal|atencion personalizada|hablar con (alguien|un tecnico|el tecnico|una persona|ustedes|un humano)|que me (llamen|contacten|llame|contacte)|llamenme|llameme|me (pueden|podrian) llamar|pueden llamarme|comunicarme con (alguien|ustedes|un|una))\b/,
  estado_caso:    /\b(estado de (mi|el|la)|estado del|como va (mi|el|la)|avance de|avances|seguimiento|novedad|novedades|ya esta listo|esta listo mi|que paso con mi|cuando (estara|estaria|me (lo|la) entregan|lo entregan|puedo recoger)|puedo (ir a )?recoger|consultar (mi|el) caso|ver mi caso|mi caso$|como esta mi (caso|equipo|disco|celular|laptop|usb|memoria)|cual es el (estado|diagnostico|detalle)|cual fue el (problema|diagnostico|detalle|resultado)|(detalle|diagnostico|problema|resultado) (de mi|del|de el) (caso|ticket)|(detalle|diagnostico|resultado) (de mi|del) (equipo|disco|celular|laptop|usb|memoria)|que diagnostico (le )?(dieron|tiene|hicieron))\b/,
  servicios:      /\b(precio|precios|cuanto (cuesta|cuestan|cobran|vale|valen|sale|salen|costaria|seria|me cobrarian)|costo|costos|tarifa|tarifas|servicios|que (servicios|hacen|ofrecen)|catalogo|lista de precios)\b/,
  cotizacion:     /\b(cotiza\w*|presupuesto|(quiero|necesito|quisiera|deseo|queria) (recuperar|que (me )?recuperen|una recuperacion|ayuda con|que revisen)|recuperar (mis|mi|la|las|los|el|toda|todo|informacion|datos|archivos|fotos|videos|documentos))\b/,
  disponibilidad: /\b(disponib\w*|tienen (el )?servicio|hacen recuperacion(es)?)\b/,
  pregunta:       /^(que|como|cuanto|cuantos|cuanta|cuando|donde|por que|porque|pueden|puede|podrian|podria|tienen|hacen|es posible|se puede|cual|cuales|hay|aceptan|trabajan|atienden|recuperan|ofrecen|garantizan|cobran)\b/,
  confirmar:      /^(si|sii+|sip|ok|okey|okay|oki|vale|correcto|correctos|confirmo|confirmar|confirmado|exacto|afirmativo|perfecto|de acuerdo|claro|dale|listo|esta bien|estan bien|todo bien|todo correcto|esta correcto|estan correctos|asi es|yes|eso es|es correcto|son correctos|bien)\b/,
  negar:          /^(no|nop|nope|negativo|incorrecto|incorrectos|esta mal|estan mal|hay un error|equivocado|corregir|cambiar|editar)\b/,
  correccion:     /\b(incorrect[oa]s?|equivocad[oa]s?|esta mal|estan mal|hay un error|corregir|corrijo|cambiar|editar|no es (mi|el|correcto)|me equivoque)\b/,
  omitir:         /^(omitir|omito|saltar|paso|prefiero no( darlo)?|no quiero( darlo| dar mi numero)?|no tengo( celular)?|luego|despues|ahora no)$/,
};

function interpretarConReglas(texto, estado = '') {
  const raw = String(texto || '').trim();
  let n = norm(raw);
  const entidades = extraerEntidades(raw, estado);
  const resultado = intencion => ({ intencion, entidades, fuente: 'reglas' });

  if (!n) return resultado('otro');
  if (MENU_EXACTO.has(n)) return resultado('menu');
  if (/^\d{1,2}$/.test(n) && !/\p{L}/u.test(raw)) return resultado('opcion');

  // Saludo al inicio ("hola, buenas tardes, quiero cotizar…"): se analiza el resto
  let saludo = false, m;
  while (n && (m = RE_SALUDO.exec(n))) { saludo = true; n = n.slice(m[0].length).trim(); }
  if (saludo && (!n || RE_SALUDO_COLA.test(n))) return resultado('saludo');

  const palabras = contarPalabras(n);
  if (MENU_EXACTO.has(n) || (/\b(menu|opciones)\b/.test(n) && palabras <= 5)) return resultado('menu');

  // Respuesta a "¿sus datos son correctos?"
  if (estado === 'welcome_confirm') {
    if (RE.correccion.test(n) || /\bpero\b/.test(n) || RE.negar.test(n)) return resultado('negar');
    if (RE.confirmar.test(n) || (/\b(correcto|correctos|bien)\b/.test(n) && palabras <= 6)) return resultado('confirmar');
  }
  if (ESTADOS_CELULAR.includes(estado) && RE.omitir.test(n)) return resultado('omitir');

  if (entidades.numero_caso) return resultado('estado_caso');
  if (RE.agradecimiento.test(n) && palabras <= 6) return resultado('agradecimiento');
  if (RE.despedida.test(n) && palabras <= 6) return resultado('despedida');
  if (RE.cancelar.test(n) && palabras <= 4) return resultado('cancelar');
  if (RE.especialista.test(n) && !/\bno (quiero|necesito) hablar\b/.test(n)) return resultado('especialista');
  if (RE.estado_caso.test(n)) return resultado('estado_caso');
  if (RE.servicios.test(n)) return resultado('servicios');
  // Una pregunta ("¿se puede recuperar un disco que no enciende?") se responde; no inicia una cotización
  if (raw.includes('?') || RE.pregunta.test(n)) return resultado(RE.disponibilidad.test(n) ? 'disponibilidad' : 'consulta');
  if (RE.cotizacion.test(n) || RE_SINTOMA.test(n)) return resultado('cotizacion');
  if (RE.disponibilidad.test(n)) return resultado('disponibilidad');
  if (RE.confirmar.test(n) && palabras <= 4) return resultado('confirmar');
  if (RE.negar.test(n) && palabras <= 3) return resultado('negar');
  if (entidades.email || entidades.celular || entidades.nombre) return resultado('datos');
  return resultado('otro');
}

// ¿Las reglas bastan? Evita llamar a la IA para "1", "hola", "sí", un correo suelto, etc.
function esInequivoco(reglas, texto, estado) {
  const n = norm(texto);
  const { intencion, entidades } = reglas;
  if (!n || intencion === 'opcion' || intencion === 'omitir') return true;
  if (['menu', 'saludo', 'agradecimiento', 'despedida'].includes(intencion) && contarPalabras(n) <= 4) return true;
  if (estado === 'welcome_confirm' && ['confirmar', 'negar'].includes(intencion) && contarPalabras(n) <= 3) return true;
  // Solo un dato: un correo, un celular o un número de caso, sin más texto
  const resto = norm(String(texto).replace(RE_EMAIL_G, ' ').replace(/[\d+\-().]/g, ' '))
    .replace(/\b(caso|rtd|ticket|mi|es|correo|email|celular|cel|numero|telefono|el|nro)\b/g, '').trim();
  if ((entidades.email || entidades.celular || entidades.numero_caso) && !resto) return true;
  if (estado === 'welcome' && esNombrePlausible(texto)) return true;
  return false;
}

// ── Capa 2: IA ───────────────────────────────────────────────
const PROMPT_NLU = `Eres el módulo de comprensión del asistente de WhatsApp de Recupero 24/7, empresa de recuperación de datos en Lima, Perú.
Recibes un JSON con: "contexto" (qué le pidió el asistente al cliente), "conversacion" (mensajes recientes) y "mensaje" (el último mensaje del cliente).
Responde SOLO un objeto JSON con esta forma exacta:
{"intencion": "...", "nombre": null, "email": null, "celular": null, "numero_caso": null, "dispositivo": null, "sintoma": null, "urgencia": null}

Valores de "intencion":
- saludo: solo saluda.
- menu: pide ver el menú u opciones.
- servicios: pregunta por servicios, precios o costos.
- disponibilidad: pregunta si un servicio está disponible o si recuperan cierto tipo de equipo.
- cotizacion: pide recuperar información o una cotización, o describe un problema con su equipo sin preguntar nada.
- especialista: quiere hablar con una persona, asesor o especialista, o que lo llamen.
- estado_caso: pregunta por el estado o avance de su caso, ticket o equipo entregado, o por su detalle (qué pasó, el problema o diagnóstico encontrado, el pago, cuándo recogerlo).
- consulta: hace una pregunta general o técnica (horario, garantía, pagos, envío, si algo es posible, cómo funciona).
- confirmar: responde que sí a lo que se le preguntó.
- negar: responde que no o quiere corregir algo.
- datos: solo entrega sus datos (nombre, correo o celular).
- omitir: no quiere dar el dato que se le pidió.
- cancelar: quiere dejar lo que estaba haciendo.
- agradecimiento, despedida.
- otro: nada de lo anterior.
Si el cliente responde "sí" a algo que el asistente le ofreció (cotizar, hablar con un especialista, ver su caso), usa la intención de ese ofrecimiento.

Datos (usa null si no aparecen; NUNCA inventes ni completes datos):
- nombre: el nombre de la persona solo si lo dice ("me llamo…", "soy…") o si el asistente le pidió el nombre y el mensaje es un nombre.
- email y celular: tal como los escribió.
- numero_caso: con formato CASO-#### o RTD-#### si menciona un número de caso o de ticket.
- dispositivo: uno de "Disco duro", "Unidad SSD / NVMe", "USB / MicroSD", "Servidor / RAID", "Celular / Tablet", "Computadora / Laptop"; null si es otro o no lo dice.
- sintoma: el problema del equipo, breve y con las palabras del cliente.
- urgencia: "urgente", "normal" o "sin_urgencia", solo si la expresa.`;

const CONTEXTO_ESTADO = {
  welcome:         'Le pidió su nombre completo.',
  welcome_email:   'Le pidió su correo electrónico.',
  welcome_phone:   'Le pidió su número de celular.',
  ask_phone:       'Le pidió su número de celular (puede omitirlo).',
  welcome_confirm: 'Le mostró sus datos (nombre, correo, celular) y le preguntó si son correctos.',
  welcome_fix:     'Le preguntó qué dato desea corregir: nombre, correo o celular.',
  menu:            'Le mostró el menú de opciones o terminó de atender su pedido anterior.',
  services:        'Le mostró la lista de servicios con precios.',
  service_detail:  'Le mostró el detalle de un servicio y le ofreció cotizar.',
  query_caso:      'Le pidió su número de caso o de ticket.',
  qa:              'Está respondiendo sus consultas técnicas.',
  waiting:         'Su solicitud espera que un especialista lo contacte.',
};
const CONTEXTO_COTIZACION = {
  device:  'Está registrando una cotización y le pidió el tipo de dispositivo.',
  symptom: 'Está registrando una cotización y le pidió describir el problema del dispositivo.',
  urgency: 'Está registrando una cotización y le pidió el nivel de urgencia.',
};
const contextoDe = (estado, paso) =>
  (estado === 'contact' ? CONTEXTO_COTIZACION[paso] : CONTEXTO_ESTADO[estado]) || 'Conversación general.';

const digitos = s => String(s || '').replace(/\D/g, '');

// Valida la respuesta de la IA: intención conocida y datos que aparecen en el mensaje
function validarSalidaIA(data, texto) {
  const d = data && typeof data === 'object' ? data : {};
  const intencion = INTENCIONES.includes(d.intencion) && d.intencion !== 'opcion' ? d.intencion : 'otro';
  const textoMin  = String(texto || '').toLowerCase();

  const emailIA = typeof d.email === 'string' ? d.email.trim().toLowerCase() : '';
  const email   = RE_EMAIL_EXACTO.test(emailIA) && textoMin.includes(emailIA) ? emailIA : null;

  let celular = d.celular ? normalizarCelular(String(d.celular)) : null;
  if (celular && !digitos(texto).includes(digitos(celular).slice(-9))) celular = null;

  let numero_caso = d.numero_caso ? normalizarNumeroCaso(String(d.numero_caso).replace(/-/g, ' ')) : null;
  if (numero_caso && !digitos(texto).includes(String(Number(digitos(numero_caso))))) numero_caso = null;

  let nombre = null;
  if (typeof d.nombre === 'string' && d.nombre.trim()) {
    const cand = d.nombre.trim().replace(/\s+/g, ' ');
    const palabrasTexto = new Set(norm(texto).split(' '));
    if (cand.length <= 60 && /^\p{L}[\p{L}'’\- ]*$/u.test(cand) && norm(cand).split(' ').every(w => palabrasTexto.has(w))) {
      nombre = formatearNombre(cand);
    }
  }

  return {
    intencion,
    entidades: {
      nombre, email, celular, numero_caso,
      dispositivo: DISPOSITIVOS.includes(d.dispositivo) ? d.dispositivo : null,
      sintoma:     typeof d.sintoma === 'string' && d.sintoma.trim() ? d.sintoma.trim().slice(0, 300) : null,
      urgencia:    URGENCIAS.includes(d.urgencia) ? d.urgencia : null,
    },
  };
}

async function interpretarConIA(texto, { estado, paso, historial }) {
  const conversacion = (historial || []).map(h =>
    `${h.direction === 'in' ? 'Cliente' : 'Asistente'}: ${String(h.body || '').slice(0, 300)}`);
  const res = await getClient().chat.completions.create({
    model:           process.env.AZURE_FOUNDRY_DEPLOYMENT || 'gpt-4o-mini',
    messages: [
      { role: 'system', content: PROMPT_NLU },
      { role: 'user',   content: JSON.stringify({ contexto: contextoDe(estado, paso), conversacion, mensaje: texto }) },
    ],
    temperature:     0,
    max_tokens:      250,
    response_format: { type: 'json_object' },
  }, { timeout: parseInt(process.env.NLU_TIMEOUT_MS || '6000', 10), maxRetries: 0 });
  const contenido = res?.choices?.[0]?.message?.content || '';
  return validarSalidaIA(JSON.parse(contenido), texto);
}

// Los datos con formato fijo (correo, celular, n° de caso) se toman de las reglas si
// las hay; la interpretación (intención, dispositivo, síntoma, urgencia) de la IA.
function combinar(ia, reglas) {
  const r = reglas.entidades, i = ia.entidades;
  return {
    intencion: ia.intencion,
    entidades: {
      nombre:      i.nombre || r.nombre,
      email:       r.email || i.email,
      celular:     r.celular || i.celular,
      numero_caso: r.numero_caso || i.numero_caso,
      dispositivo: i.dispositivo || r.dispositivo,
      sintoma:     i.sintoma || r.sintoma,
      urgencia:    i.urgencia || r.urgencia,
    },
    fuente: 'ia',
  };
}

const iaParaComprension = () => iaDisponible() && process.env.NLU_IA !== '0';

async function interpretar(texto, { estado = '', paso = null, obtenerHistorial = null } = {}) {
  const reglas = interpretarConReglas(texto, estado);
  if (!iaParaComprension() || esInequivoco(reglas, texto, estado)) return reglas;
  try {
    const historial = obtenerHistorial ? await obtenerHistorial().catch(() => []) : [];
    const ia = await interpretarConIA(texto, { estado, paso, historial });
    return combinar(ia, reglas);
  } catch (err) {
    trackException(err, { service: 'nlu' });
    console.warn('[NLU] Se usan las reglas (IA no disponible):', err.message);
    return reglas;
  }
}

module.exports = {
  interpretar, interpretarConReglas, esInequivoco, validarSalidaIA,
  extraerEmail, extraerCelular, normalizarCelular, normalizarNumeroCaso,
  extraerNombre, esNombrePlausible, formatearNombre, detectarDispositivo, detectarUrgencia,
  INTENCIONES, DISPOSITIVOS, URGENCIAS,
};
