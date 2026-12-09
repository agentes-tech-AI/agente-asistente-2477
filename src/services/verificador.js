// src/services/verificador.js — Detecta datos de contacto o ubicación que la IA inventó.
// Una respuesta solo puede dar direcciones, distritos, teléfonos, correos o páginas web que figuren
// en sus fuentes: las instrucciones (datos de la empresa, preguntas frecuentes, catálogo, casos) y
// lo que escribió el propio cliente. Las respuestas anteriores del asistente NO son fuente: pueden
// traer un dato inventado antes.
const { norm } = require('./texto');

// Distritos de Lima y Callao, y ciudades del Perú. Se omiten nombres que también son palabras
// comunes o nombres de persona (Ate, Comas, Independencia, Magdalena) para no descartar respuestas válidas.
const LUGARES = [
  'ancon', 'barranco', 'brena', 'carabayllo', 'chaclacayo', 'chorrillos', 'cieneguilla', 'el agustino',
  'jesus maria', 'la molina', 'la victoria', 'lince', 'los olivos', 'lurigancho', 'lurin', 'magdalena del mar',
  'miraflores', 'pachacamac', 'pucusana', 'pueblo libre', 'puente piedra', 'punta hermosa', 'punta negra',
  'rimac', 'san bartolo', 'san borja', 'san isidro', 'san juan de lurigancho', 'san juan de miraflores',
  'san luis', 'san martin de porres', 'san miguel', 'santa anita', 'santa maria del mar', 'santiago de surco',
  'surco', 'surquillo', 'villa el salvador', 'villa maria del triunfo', 'callao', 'bellavista', 'la perla',
  'la punta', 'ventanilla', 'carmen de la legua', 'mi peru',
  'arequipa', 'trujillo', 'chiclayo', 'piura', 'cusco', 'huancayo', 'tacna', 'iquitos', 'chimbote',
  'pucallpa', 'cajamarca', 'puno', 'ayacucho', 'huanuco', 'tumbes', 'huaraz',
];
const RE_LUGAR = new RegExp(`\\b(${LUGARES.join('|')})\\b`, 'g');

// Sobre texto normalizado: "Av. José Larco 812, Of. 601" → "av jose larco 812 of 601"
const RE_CALLE   = /\b(av|avda|avenida|jr|jiron|calle|psje|pasaje|prolongacion|prol|malecon|alameda|carretera|urb|urbanizacion|mz|manzana)( [a-z]+){0,5} (n |nro |no )?\d{1,5}\b/g;
const RE_INTERNO = /\b(of|oficina|dpto|departamento|interior|int|piso|lote|lt)( n| nro| no)? \d{1,4}\b/g;

// Sobre texto original en minúsculas
const RE_TELEFONO = /\+?\d(?:[ -]?\d){6,14}/g;
const RE_CORREO   = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/g;
const RE_WEB      = /\b(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+(?:com\.pe|gob\.pe|org\.pe|com|pe|net|org|info|io|app|me|ly))\b/g;

const encontrados = (re, texto, grupo = 0) => [...texto.matchAll(re)].map(m => m[grupo]);
const digitos = s => s.replace(/\D/g, '');

// Teléfonos (7 dígitos o más), sin contar fechas ("09-12-2026", "2026-12-09") ni rangos de años ("2025-2026")
const RE_FECHA  = /^(\d{1,2}-\d{1,2}-\d{2,4}|\d{4}-\d{1,2}-\d{1,2}|(19|20)\d{2} ?- ?(19|20)\d{2})$/;
const telefonos = texto => encontrados(RE_TELEFONO, texto)
  .filter(t => !RE_FECHA.test(t.trim())).map(digitos).filter(d => d.length >= 7);

// Devuelve los datos de `respuesta` que no figuran en `fuentes` (lista vacía si todo está respaldado).
function datosNoRespaldados(respuesta, fuentes = []) {
  const textoFuentes = fuentes.filter(Boolean).join('\n');
  const n  = norm(respuesta);
  const nf = ` ${norm(textoFuentes)} `;
  const r  = String(respuesta || '').toLowerCase();
  const rf = textoFuentes.toLowerCase();
  const problemas = [];

  // Direcciones, oficinas y lugares: deben aparecer tal cual en las fuentes
  for (const x of [...encontrados(RE_CALLE, n), ...encontrados(RE_INTERNO, n), ...encontrados(RE_LUGAR, n)]) {
    if (!nf.includes(` ${x} `)) problemas.push(`ubicación: ${x}`);
  }

  // Teléfonos: con o sin el prefijo +51
  const telefonosFuente = telefonos(textoFuentes);
  for (const t of telefonos(String(respuesta || ''))) {
    if (!telefonosFuente.some(f => f.includes(t) || t.includes(f))) problemas.push(`teléfono: ${t}`);
  }

  for (const c of encontrados(RE_CORREO, r)) if (!rf.includes(c)) problemas.push(`correo: ${c}`);

  // Páginas web (se revisa el dominio, no la ruta); los dominios de los correos ya se revisaron arriba
  const sinCorreos = r.replace(RE_CORREO, ' ');
  for (const d of encontrados(RE_WEB, sinCorreos, 1)) if (!rf.includes(d)) problemas.push(`web: ${d}`);

  return [...new Set(problemas)];
}

module.exports = { datosNoRespaldados };
