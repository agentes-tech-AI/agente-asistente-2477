// Catálogos administrables (etapas del caso, estados de pago, técnicos, síntomas) con caché en memoria.
import { obtener } from './api.js';
import { html } from './ui.js';

const cache = { estados: null, pagos: null, tecnicos: null, sintomas: null };

// Si ya hay una carga en curso, quien llama la espera en lugar de pedir todo otra vez
let enCurso = null;
export function cargarCatalogos(forzar = false) {
  if (enCurso && !forzar) return enCurso;
  const pedir = (clave, ruta) => (forzar || !cache[clave]
    ? obtener(ruta).then(r => { cache[clave] = r; }).catch(() => { cache[clave] = cache[clave] || []; })
    : Promise.resolve());
  const carga = Promise.all([
    pedir('estados', '/estados'), pedir('pagos', '/pagos'),
    pedir('tecnicos', '/tecnicos'), pedir('sintomas', '/sintomas'),
  ]).then(() => cache);
  enCurso = carga;
  carga.then(() => { if (enCurso === carga) enCurso = null; });
  return carga;
}
export const olvidarCatalogos = () => { enCurso = null; Object.keys(cache).forEach(k => { cache[k] = null; }); };

const porOrden = (a, b) => (a.orden || 0) - (b.orden || 0) || (a.id || 0) - (b.id || 0);
export const etapas = () => (cache.estados || []).filter(e => e.activo).sort(porOrden);
export const pagos = () => (cache.pagos || []).filter(p => p.activo).sort(porOrden);
export const tecnicos = () => (cache.tecnicos || []).filter(t => t.activo && t.nombre !== 'Sin asignar');
export const sintomas = () => (cache.sintomas || []).filter(s => s.activo);

export const nombreEtapa = clave => ((cache.estados || []).find(e => e.nombre === clave) || {}).label || clave || '—';
export function nombrePago(clave) {
  if (!clave) return 'Sin registrar';
  return ((cache.pagos || []).find(p => p.nombre === clave) || {}).label || clave;
}

// Colores por etapa: los de las etapas conocidas; el resto, azul
const COLOR_ETAPA = { no_iniciado: 'gris', en_revision: 'teal', espera_repuestos: 'morado', espera_usuario: 'ambar', listo_recoger: 'verde', entregado: 'azul', cancelado: 'rojo', por_cancelar: 'ambar' };
export const chipEtapa = clave => html`<span class="chip ${COLOR_ETAPA[clave] || 'azul'}">${nombreEtapa(clave)}</span>`;

// Etapa que cierra el proceso y si el panel la ofrece (puede desactivarse en Configuración)
export const ENTREGADO = 'entregado';
export const hayEtapaEntregado = () => etapas().some(e => e.nombre === ENTREGADO);
// Caso aún en el laboratorio (misma regla que el servidor): solo a estos se les cuenta el plazo
export const casoActivo = c => !['cancelado', 'listo_recoger', 'por_cancelar', ENTREGADO].includes(c.status) && c.pago !== 'cancelado';
export function chipPago(clave) {
  if (!clave) return html`<span class="chip gris">Sin registrar</span>`;
  const p = (cache.pagos || []).find(x => x.nombre === clave);
  const color = p ? p.color || 'bn' : ({ pagado: 'bg', cancelado: 'br' }[clave] || 'by');
  return html`<span class="chip ${color}">${nombrePago(clave)}</span>`;
}

// Estados de una solicitud (ticket)
export const ESTADO_SOLICITUD = { abierto: ['Abierta', 'azul'], en_proceso: ['En proceso', 'teal'], cerrado: ['Cerrada', 'gris'] };
export function chipSolicitud(s) {
  const [t, c] = ESTADO_SOLICITUD[s] || [s || '—', 'gris'];
  return html`<span class="chip ${c}">${t}</span>`;
}

// Paso de la conversación con el asistente
export const PASO_CONVERSACION = {
  welcome: 'Bienvenida', welcome_email: 'Registrando correo', welcome_confirm: 'Confirmando datos', welcome_fix: 'Corrigiendo datos',
  menu: 'En el menú', services: 'Viendo servicios', service_detail: 'Viendo un servicio', qa: 'Consultando', contact: 'Cotizando',
  waiting: 'Espera a un especialista', query_caso: 'Consultando su caso',
};

// <option> para selects
export function opciones(lista, actual, { valor = 'nombre', texto = 'label', vacio } = {}) {
  const items = lista.map(x => html`<option value="${x[valor]}" ${x[valor] === actual ? html`selected` : ''}>${x[texto]}</option>`);
  // Un valor guardado que ya no está activo se muestra igual, para no perderlo al editar
  const falta = actual && !lista.some(x => x[valor] === actual)
    ? html`<option value="${actual}" selected>${actual}</option>` : '';
  return html`${vacio !== undefined ? html`<option value="">${vacio}</option>` : ''}${items}${falta}`;
}
