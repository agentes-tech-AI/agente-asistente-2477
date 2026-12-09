// Utilidades de interfaz: plantillas seguras, formatos, insignias, diálogos y avisos.

// ── Plantillas: todo valor interpolado se escapa salvo que venga de html`` o crudo() ──
class Crudo { constructor(s) { this.s = s; } toString() { return this.s; } }
export const crudo = s => new Crudo(String(s ?? ''));

export function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function valor(v) {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Crudo) return v.s;
  if (Array.isArray(v)) return v.map(valor).join('');
  return esc(v);
}
export function html(partes, ...valores) {
  let out = partes[0];
  valores.forEach((v, i) => { out += valor(v) + partes[i + 1]; });
  return new Crudo(out);
}
export function pintar(el, plantilla) { el.innerHTML = valor(plantilla); }

// ── Formatos ──
const fechaHora = new Intl.DateTimeFormat('es-PE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const fechaCorta = new Intl.DateTimeFormat('es-PE', { day: 'numeric', month: 'short', year: 'numeric' });
const soloHora = new Intl.DateTimeFormat('es-PE', { hour: '2-digit', minute: '2-digit' });
const diaLargo = new Intl.DateTimeFormat('es-PE', { weekday: 'long', day: 'numeric', month: 'long' });
export const fmtFechaHora = d => (d ? fechaHora.format(new Date(d)) : '—');
export const fmtFecha = d => (d ? fechaCorta.format(new Date(d)) : '—');
export const fmtHora = d => (d ? soloHora.format(new Date(d)) : '');
export const fmtDia = d => {
  const f = new Date(d), hoy = new Date(), ayer = new Date(Date.now() - 864e5);
  if (f.toDateString() === hoy.toDateString()) return 'Hoy';
  if (f.toDateString() === ayer.toDateString()) return 'Ayer';
  const t = diaLargo.format(f); return t.charAt(0).toUpperCase() + t.slice(1);
};
export function hace(d) {
  if (!d) return '—';
  const min = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  if (min < 1) return 'ahora';
  if (min < 60) return `hace ${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `hace ${h} h`;
  const dias = Math.round(h / 24);
  return dias === 1 ? 'ayer' : `hace ${dias} d`;
}
export const soles = n => `S/ ${Number(n || 0).toLocaleString('es-PE', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

// Número visible de WhatsApp: "whatsapp:+51…" → "+51…"; número oculto (BSUID) → "Número oculto"
export function telefonoVisible(o) {
  if (o && o.contact_phone) return o.contact_phone;
  const p = String((o && o.phone) || '');
  const m = /^whatsapp:(\+\d+)$/.exec(p); if (m) return m[1];
  const b = /^whatsapp:([A-Z]{2})\.(.+)$/.exec(p); if (b) return `Número oculto (${b[1]}…${b[2].slice(-4)})`;
  return p || '—';
}

// Resumen del asistente: "Dispositivo: X | Problema: Y | Urgencia: Z"
export function leerResumen(texto) {
  const t = String(texto || '');
  const campo = n => ((new RegExp(n + ':\\s*([^|]+)', 'i').exec(t) || [])[1] || '').trim();
  const r = { dispositivo: campo('Dispositivo'), problema: campo('Problema'), urgencia: campo('Urgencia').replace(/^[^\p{L}\p{N}]+/u, '') };
  r.libre = r.dispositivo || r.problema || r.urgencia ? '' : t;
  return r;
}
export function chipUrgencia(u) {
  if (!u) return '';
  const c = /urgente/i.test(u) ? 'rojo' : /normal/i.test(u) ? 'ambar' : 'gris';
  return html`<span class="chip ${c}">${u}</span>`;
}

// Texto de WhatsApp: *negrita*, _cursiva_, ~tachado~ (después de escapar)
export function textoWhatsApp(s) {
  return crudo(esc(s)
    .replace(/\*([^*\n]+)\*/g, '<b>$1</b>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?]|$)/g, '$1<i>$2</i>')
    .replace(/~([^~\n]+)~/g, '<s>$1</s>'));
}

export function iniciales(nombre) {
  const p = String(nombre || '').trim().split(/\s+/).filter(Boolean);
  return ((p[0] || '?')[0] + (p[1] ? p[1][0] : '')).toUpperCase();
}

export function chipDias(dias, limite = 7) {
  const n = parseInt(dias, 10) || 0;
  const c = n > limite ? 'rojo' : n >= limite - 2 ? 'ambar' : 'gris';
  const t = n > limite ? `${n} d · fuera de plazo` : `${n} d`;
  return html`<span class="chip ${c}" title="Abierto hace ${n} días">${t}</span>`;
}

// ── Iconos (trazo) ──
const RUTAS = {
  cerrar: '<path d="M6 6l12 12M18 6L6 18"/>',
  mas: '<path d="M12 5v14M5 12h14"/>',
  editar: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  whatsapp: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.4A8 8 0 1 1 21 12z"/>',
  pago: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18"/>',
  etapa: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  basura: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  clip: '<path d="M21 11l-8.5 8.5a5 5 0 0 1-7-7L14 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 7"/>',
  atras: '<path d="M15 18l-6-6 6-6"/>',
  buscar: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  caso: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  solicitud: '<path d="M4 4h16v12H8l-4 4z"/>',
  persona: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  ir: '<path d="M9 18l6-6-6-6"/>',
};
export const icono = (n, clase = 'icono') =>
  crudo(`<svg class="${clase}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${RUTAS[n] || ''}</svg>`);

// ── Aviso flotante ──
let tAviso = null;
export function aviso(mensaje, tipo = 'info') {
  const t = document.getElementById('toast');
  t.textContent = mensaje;
  t.className = 'toast' + (tipo === 'error' ? ' error' : '');
  t.hidden = false;
  // Como popover queda por encima de los diálogos abiertos (capa superior)
  if (t.showPopover) { if (t.matches(':popover-open')) t.hidePopover(); t.showPopover(); }
  clearTimeout(tAviso);
  tAviso = setTimeout(() => { if (t.hidePopover && t.matches(':popover-open')) t.hidePopover(); t.hidden = true; }, mensaje.length > 60 ? 6000 : 3500);
}
export function avisoNotificacion(base, n) {
  if (!n) return aviso(base);
  if (n.ok) aviso(`${base}. Se avisó al cliente por WhatsApp.`);
  else aviso(`${base}. No se pudo avisar al cliente: ${n.error || 'error'}`, 'error');
}

// ── Diálogos (dialog nativo: Escape cierra, el foco queda dentro y vuelve al botón de origen) ──
export function abrirDialogo({ titulo, cuerpo, pie, clase = '', alAbrir, alCerrar }) {
  const d = document.createElement('dialog');
  d.className = 'modal ' + clase;
  const id = 'dlg-' + Math.random().toString(36).slice(2, 8);
  d.setAttribute('aria-labelledby', id + '-t');
  pintar(d, html`
    <div class="modal-cab"><h2 id="${id}-t">${titulo}</h2>
      <button type="button" class="modal-cerrar" data-cerrar aria-label="Cerrar">${icono('cerrar')}</button></div>
    <div class="modal-cuerpo">${cuerpo}</div>
    ${pie ? html`<div class="modal-pie">${pie}</div>` : ''}`);
  const origen = document.activeElement;
  document.body.appendChild(d);
  d.addEventListener('click', e => { if (e.target.closest('[data-cerrar]')) d.close(); });
  d.addEventListener('close', () => {
    d.remove();
    if (origen && document.contains(origen)) origen.focus();
    if (alCerrar) alCerrar(d.returnValue);
  });
  d.showModal();
  const primero = d.querySelector('.modal-cuerpo input:not([type=hidden]):not([disabled]), .modal-cuerpo select, .modal-cuerpo textarea');
  if (primero) primero.focus();
  if (alAbrir) alAbrir(d);
  return d;
}

export function confirmar({ titulo, mensaje, accion = 'Confirmar', peligro = false }) {
  return new Promise(resolver => {
    let ok = false;
    const d = abrirDialogo({
      titulo, clase: 'angosto',
      cuerpo: html`<p style="margin:0">${mensaje}</p>`,
      pie: html`<button type="button" class="btn" data-cerrar>Cancelar</button>
        <button type="button" class="btn ${peligro ? 'btn-peligro-lleno' : 'btn-p'}" data-ok>${accion}</button>`,
      alCerrar: () => resolver(ok),
    });
    d.querySelector('[data-ok]').addEventListener('click', () => { ok = true; d.close(); });
    d.querySelector('[data-ok]').focus();
  });
}

// Lee los campos con atributo name de un contenedor
export function leerCampos(el) {
  const datos = {};
  el.querySelectorAll('[name]').forEach(c => {
    datos[c.name] = c.type === 'checkbox' ? c.checked : c.value.trim();
  });
  return datos;
}

// Bloquea un botón mientras se guarda
export async function conEspera(boton, fn) {
  const texto = boton.textContent;
  boton.disabled = true; boton.textContent = 'Guardando…';
  try { return await fn(); } finally { boton.disabled = false; boton.textContent = texto; }
}

// Paginador simple: "Mostrando 1–25 de 40" + Anterior / Siguiente
export function paginador({ total, offset, limit }) {
  if (!total) return '';
  const desde = offset + 1, hasta = Math.min(offset + limit, total);
  return html`<div class="paginador"><span>Mostrando ${desde}–${hasta} de ${total}</span>
    <span class="acciones"><button type="button" class="btn btn-chico" data-pagina="${offset - limit}" ${offset <= 0 ? crudo('disabled') : ''}>Anterior</button>
    <button type="button" class="btn btn-chico" data-pagina="${offset + limit}" ${hasta >= total ? crudo('disabled') : ''}>Siguiente</button></span></div>`;
}

// Avisa al resto del panel que cambiaron datos (p. ej. para actualizar el contador del menú)
export const avisarCambio = () => document.dispatchEvent(new CustomEvent('panel:cambio'));

export function demorar(fn, ms = 250) {
  let t = null;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}
