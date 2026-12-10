// Cliente de la API del panel. La clave solo vive en memoria (al recargar se vuelve a pedir).
let clave = '';
let alExpirar = () => {};

export const definirClave = k => { clave = k; };
export const alExpirarSesion = fn => { alExpirar = fn; };

export async function api(ruta, { metodo = 'GET', datos, conTotal = false, conAviso = false } = {}) {
  const r = await fetch('/api/admin' + ruta, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', 'x-admin-key': clave },
    body: datos !== undefined ? JSON.stringify(datos) : undefined,
  });
  if (r.status === 401) { alExpirar(); throw Object.assign(new Error('La sesión no es válida. Ingrese la clave de nuevo.'), { status: 401 }); }
  let cuerpo = null;
  try { cuerpo = await r.json(); } catch (_) { /* respuesta sin JSON */ }
  if (!r.ok) throw Object.assign(new Error((cuerpo && cuerpo.error) || `Error ${r.status}`), { status: r.status, datos: cuerpo });
  if (conTotal) return { items: cuerpo || [], total: parseInt(r.headers.get('X-Total-Count') || '0', 10) || (cuerpo || []).length };
  // Aviso del servidor junto con la respuesta (cabecera X-Aviso, codificada para viajar como texto ASCII)
  if (conAviso) {
    let aviso = r.headers.get('X-Aviso') || '';
    try { aviso = decodeURIComponent(aviso); } catch (_) { /* se muestra tal cual */ }
    return { items: cuerpo || [], aviso };
  }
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

// Comprobación de ingreso: servidor disponible y clave correcta
export async function ingresar(k) {
  const ping = await fetch('/api/admin/ping').then(r => {
    if (!r.ok) throw new Error(`El servidor no responde (${r.status}).`);
    return r.json();
  });
  if (!ping.hasKey) throw Object.assign(new Error('La clave del panel (ADMIN_API_KEY) no está configurada en el servidor.'), { ping });
  const r = await fetch('/api/admin/stats', { headers: { 'x-admin-key': k } });
  if (r.status === 401) throw Object.assign(new Error('La clave no es correcta.'), { ping });
  if (!r.ok) throw Object.assign(new Error(`Error del servidor (${r.status}).`), { ping });
  definirClave(k);
  return ping;
}
