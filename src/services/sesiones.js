// src/services/sesiones.js — Ingreso al panel: contraseñas, sesiones firmadas y freno a los intentos fallidos.
//
// · Contraseñas: scrypt con sal aleatoria (nunca se guardan en claro).
// · Sesión: «datos.firma» con HMAC-SHA256; dura una jornada. La firma usa SESSION_SECRET o, si no existe,
//   una llave derivada de ADMIN_API_KEY. Lleva la «versión» de la credencial del usuario: si cambia su
//   contraseña (o la clave compartida del administrador principal), las sesiones anteriores dejan de valer.
// · Intentos fallidos: tras 5 en 15 minutos (por IP y usuario), el ingreso se bloquea 5 minutos.
const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);

const DURACION_SESION_MS = 12 * 60 * 60 * 1000;
const LARGO_MINIMO_CLAVE = 8;
const MAX_FALLOS = 5;
const VENTANA_FALLOS_MS = 15 * 60 * 1000;
const BLOQUEO_MS = 5 * 60 * 1000;

// ── Contraseñas ───────────────────────────────────────────
async function cifrarClave(clave) {
  const sal = crypto.randomBytes(16);
  const hash = await scrypt(String(clave), sal, 64);
  return `scrypt$${sal.toString('base64')}$${hash.toString('base64')}`;
}

async function claveCorrecta(clave, guardada) {
  const [tipo, sal, hash] = String(guardada || '').split('$');
  if (tipo !== 'scrypt' || !sal || !hash) return false;
  const esperado = Buffer.from(hash, 'base64');
  const calculado = await scrypt(String(clave), Buffer.from(sal, 'base64'), esperado.length);
  return crypto.timingSafeEqual(calculado, esperado);
}

// Compara dos textos en tiempo constante (para la clave compartida)
function igualSeguro(a, b) {
  const x = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const y = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(x, y);
}

// ── Sesiones firmadas ─────────────────────────────────────
function llaveDeFirma() {
  const base = process.env.SESSION_SECRET || process.env.ADMIN_API_KEY || '';
  return crypto.createHmac('sha256', base).update('sesiones-panel-recupero').digest();
}
const firmar = texto => crypto.createHmac('sha256', llaveDeFirma()).update(texto).digest('base64url');

// Cambia cuando cambia la contraseña del usuario (o la clave compartida, para el administrador principal)
function versionCredencial(usuario) {
  const base = usuario.principal ? 'clave:' + (process.env.ADMIN_API_KEY || '') : 'hash:' + (usuario.clave_hash || '');
  return crypto.createHash('sha256').update(base).digest('base64url').slice(0, 12);
}

function crearSesion(usuario, ahora = Date.now()) {
  const cuerpo = Buffer.from(JSON.stringify({ u: usuario.id, v: versionCredencial(usuario), exp: ahora + DURACION_SESION_MS })).toString('base64url');
  return `${cuerpo}.${firmar(cuerpo)}`;
}

// Devuelve { u, v, exp } si la sesión es auténtica y no venció; si no, null
function leerSesion(token, ahora = Date.now()) {
  const [cuerpo, firma, sobra] = String(token || '').split('.');
  if (!cuerpo || !firma || sobra !== undefined) return null;
  const recibida = Buffer.from(firma), esperada = Buffer.from(firmar(cuerpo));
  if (recibida.length !== esperada.length || !crypto.timingSafeEqual(recibida, esperada)) return null;
  try {
    const datos = JSON.parse(Buffer.from(cuerpo, 'base64url').toString('utf8'));
    return datos && Number(datos.exp) > ahora ? datos : null;
  } catch (_) { return null; }
}

// ── Intentos fallidos ─────────────────────────────────────
const intentos = new Map();

function ingresoBloqueado(llave, ahora = Date.now()) {
  const r = intentos.get(llave);
  return !!(r && r.hasta > ahora);
}

function registrarFallo(llave, ahora = Date.now()) {
  let r = intentos.get(llave);
  if (!r || ahora - r.desde > VENTANA_FALLOS_MS) r = { fallos: 0, desde: ahora, hasta: 0 };
  r.fallos += 1;
  if (r.fallos >= MAX_FALLOS) { r.hasta = ahora + BLOQUEO_MS; r.fallos = 0; r.desde = ahora; }
  if (intentos.size > 10000) intentos.clear();   // tope de memoria ante un ataque masivo
  intentos.set(llave, r);
}

const registrarExito = llave => { intentos.delete(llave); };
const __reiniciarIntentos = () => intentos.clear();

module.exports = {
  cifrarClave, claveCorrecta, igualSeguro, versionCredencial, crearSesion, leerSesion,
  ingresoBloqueado, registrarFallo, registrarExito, __reiniciarIntentos,
  DURACION_SESION_MS, LARGO_MINIMO_CLAVE, MAX_FALLOS,
};
