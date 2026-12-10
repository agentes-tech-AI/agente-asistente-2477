// Cliente de la API del panel. La sesión se guarda en sessionStorage: sobrevive a recargar la página
// y se borra al salir o al cerrar la pestaña.
const LLAVE_SESION = 'recupero-panel-sesion';
let token = leerGuardado();
let usuario = null;
let alExpirar = () => {};

function leerGuardado() {
  try { return sessionStorage.getItem(LLAVE_SESION) || ''; } catch (_) { return ''; }
}
function guardarSesion(t, u) {
  token = t || '';
  usuario = u || null;
  try { if (token) sessionStorage.setItem(LLAVE_SESION, token); else sessionStorage.removeItem(LLAVE_SESION); } catch (_) { /* modo privado */ }
}

export const alExpirarSesion = fn => { alExpirar = fn; };
export const usuarioActual = () => usuario;
export const esAdmin = () => !!usuario && usuario.rol === 'admin';
export const cerrarSesion = () => guardarSesion('', null);

export async function api(ruta, { metodo = 'GET', datos, conTotal = false } = {}) {
  const r = await fetch('/api/admin' + ruta, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: datos !== undefined ? JSON.stringify(datos) : undefined,
  });
  if (r.status === 401) { alExpirar(); throw Object.assign(new Error('La sesión venció. Ingrese de nuevo.'), { status: 401 }); }
  let cuerpo = null;
  try { cuerpo = await r.json(); } catch (_) { /* respuesta sin JSON */ }
  if (!r.ok) throw Object.assign(new Error((cuerpo && cuerpo.error) || `Error ${r.status}`), { status: r.status, datos: cuerpo });
  if (conTotal) return { items: cuerpo || [], total: parseInt(r.headers.get('X-Total-Count') || '0', 10) || (cuerpo || []).length };
  return cuerpo;
}

export const obtener = (ruta, opciones) => api(ruta, opciones);
export const crear = (ruta, datos) => api(ruta, { metodo: 'POST', datos });
export const actualizar = (ruta, datos) => api(ruta, { metodo: 'PUT', datos });
export const borrar = ruta => api(ruta, { metodo: 'DELETE' });

// Construye "?a=1&b=2" sin los valores vacíos
export function consulta(params) {
  const q = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => { if (v !== '' && v !== null && v !== undefined) q.set(k, v); });
  const s = q.toString();
  return s ? '?' + s : '';
}

// Ingreso con usuario y contraseña (el administrador principal usa la clave de acceso de siempre)
export async function ingresar(nombreUsuario, clave) {
  let r;
  try {
    r = await fetch('/api/admin/sesion', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usuario: nombreUsuario, clave }),
    });
  } catch (_) { throw new Error('No hay conexión con el servidor.'); }
  let cuerpo = null;
  try { cuerpo = await r.json(); } catch (_) { /* sin JSON */ }
  if (!r.ok) throw Object.assign(new Error((cuerpo && cuerpo.error) || `Error del servidor (${r.status}).`), { diagnosticar: r.status >= 500 || r.status === 404 });
  guardarSesion(cuerpo.token, cuerpo.usuario);
  return usuario;
}

// Al recargar la página: retoma la sesión guardada si sigue vigente
export async function restaurarSesion() {
  if (!token) return null;
  try { usuario = await api('/yo'); return usuario; } catch (_) { guardarSesion('', null); return null; }
}

// Estado del servidor, para explicar un error al ingresar
export async function diagnostico() {
  try { const r = await fetch('/api/admin/ping'); return r.ok ? await r.json() : null; } catch (_) { return null; }
}
