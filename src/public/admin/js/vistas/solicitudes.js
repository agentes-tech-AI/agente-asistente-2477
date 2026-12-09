// Solicitudes: lo que el asistente registró por WhatsApp. Desde aquí se atienden y se convierten en casos.
import { obtener, consulta } from '../api.js';
import { html, pintar, hace, fmtFechaHora, leerResumen, chipUrgencia, telefonoVisible, paginador, demorar, icono, avisarCambio } from '../ui.js';
import { chipSolicitud } from '../catalogos.js';
import { abrirSolicitud, abrirFormularioCaso, baseCasoDesdeSolicitud } from '../formularios.js';

const VISTAS = [
  { id: 'sin_atender', texto: 'Sin atender', params: { estado: 'abierto', sin_caso: '1' } },
  { id: 'abiertas', texto: 'Abiertas', params: { estado: 'abierto' } },
  { id: 'en_proceso', texto: 'En proceso', params: { estado: 'en_proceso' } },
  { id: 'cerradas', texto: 'Cerradas', params: { estado: 'cerrado' } },
  { id: 'todas', texto: 'Todas', params: {} },
];
const LIMITE = 25;
const estado = { vista: 'sin_atender', q: '', offset: 0 };

export async function mostrar(el, { params, vigente }) {
  if (params.get('vista')) estado.vista = params.get('vista');
  if (params.has('q')) { estado.q = params.get('q'); estado.vista = 'todas'; }
  estado.offset = 0;

  pintar(el, html`
    <div class="encabezado"><div><h1>Solicitudes</h1><p>Lo que registró el asistente por WhatsApp. Atiéndalas y conviértalas en casos.</p></div></div>
    <section class="tarjeta">
      <div class="filtros">
        <div class="vistas" role="group" aria-label="Filtrar solicitudes">${VISTAS.map(v => html`<button type="button" data-vista="${v.id}" aria-pressed="${v.id === estado.vista}">${v.texto}</button>`)}</div>
        <span style="flex:1"></span>
        <input type="search" class="campo-busqueda" placeholder="Buscar por número, nombre, celular o correo" aria-label="Buscar solicitudes" value="${estado.q}" data-buscar>
      </div>
      <div data-lista><div class="cargando">Cargando…</div></div>
    </section>`);

  const lista = el.querySelector('[data-lista]');
  const cargar = async () => {
    const v = VISTAS.find(x => x.id === estado.vista) || VISTAS[4];
    const { items, total } = await obtener('/tickets' + consulta({ ...v.params, q: estado.q, limit: LIMITE, offset: estado.offset }), { conTotal: true });
    if (!vigente()) return;
    if (!items.length) {
      pintar(lista, html`<div class="vacio">${estado.q ? html`No hay solicitudes que coincidan con «${estado.q}».` : 'No hay solicitudes en esta vista.'}</div>`);
      return;
    }
    const porNumero = Object.fromEntries(items.map(t => [t.ticket_number, t]));
    pintar(lista, html`<div class="tabla-caja"><table class="tabla apilable">
      <thead><tr><th scope="col" style="width:14%">Solicitud</th><th scope="col" style="width:20%">Cliente</th><th scope="col" style="width:28%">Equipo y problema</th><th scope="col" style="width:10%">Urgencia</th><th scope="col" style="width:10%">Estado</th><th scope="col" style="width:18%">Caso</th></tr></thead>
      <tbody>${items.map(t => {
        const r = leerResumen(t.summary);
        return html`<tr>
          <td data-label="Solicitud"><button type="button" class="btn-texto btn btn-chico" style="padding:0 4px" data-atender="${t.ticket_number}"><span class="codigo">${t.ticket_number}</span></button><span class="sec nowrap" title="${fmtFechaHora(t.created_at)}">${hace(t.created_at)}</span></td>
          <td data-label="Cliente">${t.name || '—'}<span class="sec">${telefonoVisible(t)}</span>${t.email ? html`<span class="sec">${t.email}</span>` : ''}</td>
          <td data-label="Equipo">${r.dispositivo || r.libre || '—'}${r.problema ? html`<span class="sec">${r.problema}</span>` : ''}</td>
          <td data-label="Urgencia">${chipUrgencia(r.urgencia) || '—'}</td>
          <td data-label="Estado">${chipSolicitud(t.status)}</td>
          <td data-label="Caso">${t.caso_number
            ? html`<a href="#/casos/${encodeURIComponent(t.caso_number)}" class="codigo">${t.caso_number}</a>${t.casos_count > 1 ? html`<span class="sec">y ${t.casos_count - 1} más</span>` : ''}`
            : html`<button type="button" class="btn btn-chico btn-p" data-crear-caso="${t.ticket_number}">${icono('mas')}Crear caso</button>`}</td>
        </tr>`;
      })}</tbody></table></div>${paginador({ total, offset: estado.offset, limit: LIMITE })}`);

    lista.querySelectorAll('[data-atender]').forEach(b => b.addEventListener('click', () => abrirSolicitud(porNumero[b.dataset.atender], () => { avisarCambio(); cargar(); })));
    lista.querySelectorAll('[data-crear-caso]').forEach(b => b.addEventListener('click', () => abrirFormularioCaso({
      base: baseCasoDesdeSolicitud(porNumero[b.dataset.crearCaso]),
      alGuardar: num => { avisarCambio(); location.hash = '#/casos/' + encodeURIComponent(num); },
    })));
    lista.querySelectorAll('[data-pagina]').forEach(b => b.addEventListener('click', () => { estado.offset = Math.max(0, Number(b.dataset.pagina)); cargar(); }));
  };

  el.querySelectorAll('[data-vista]').forEach(b => b.addEventListener('click', () => {
    estado.vista = b.dataset.vista; estado.offset = 0;
    el.querySelectorAll('[data-vista]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    cargar();
  }));
  const buscar = demorar(() => { estado.offset = 0; cargar(); }, 300);
  el.querySelector('[data-buscar]').addEventListener('input', e => { estado.q = e.target.value.trim(); buscar(); });
  await cargar();
}
