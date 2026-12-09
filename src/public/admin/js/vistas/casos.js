// Casos: lista con vistas guardadas, filtros y búsqueda en el servidor. Cada fila abre la ficha del caso.
import { obtener, consulta } from '../api.js';
import { html, pintar, paginador, demorar, chipDias, fmtFecha } from '../ui.js';
import { cargarCatalogos, etapas, pagos, tecnicos, chipEtapa, chipPago, opciones, casoActivo } from '../catalogos.js';

const VISTAS = [
  { id: 'activos', texto: 'Activos' },
  { id: 'fuera_de_plazo', texto: 'Fuera de plazo' },
  { id: 'sin_tecnico', texto: 'Sin técnico' },
  { id: 'pago_pendiente', texto: 'Pago pendiente' },
  { id: 'listos', texto: 'Listos para recoger' },
  { id: 'entregados', texto: 'Entregados' },
  { id: 'todos', texto: 'Todos' },
];
const LIMITE = 25;
const estado = { vista: 'activos', q: '', estado: '', tecnico: '', pago: '', offset: 0 };

export async function mostrar(el, { params, vigente }) {
  await cargarCatalogos();
  // Los enlaces de Inicio fijan la vista o la etapa
  if (params.toString()) {
    Object.assign(estado, { vista: params.get('vista') || 'todos', estado: params.get('estado') || '', tecnico: params.get('tecnico') || '', pago: '', q: params.get('q') || '' });
  }
  estado.offset = 0;

  pintar(el, html`
    <div class="encabezado"><div><h1>Casos</h1><p>Equipos de los clientes. Abra un caso para ver su historial, cambiar la etapa, registrar el pago o la entrega.</p></div>
</div>
    <section class="tarjeta">
      <div class="filtros">
        <div class="vistas" role="group" aria-label="Vistas de casos">${VISTAS.map(v => html`<button type="button" data-vista="${v.id}" aria-pressed="${v.id === estado.vista}">${v.texto}</button>`)}</div>
      </div>
      <div class="filtros">
        <input type="search" class="campo-busqueda" placeholder="Buscar caso, cliente, equipo o celular" aria-label="Buscar casos" value="${estado.q}" data-buscar>
        <label class="solo-lector" for="f-etapa">Etapa</label>
        <select id="f-etapa" data-filtro="estado" style="width:auto">${opciones(etapas(), estado.estado, { vacio: 'Todas las etapas' })}</select>
        <label class="solo-lector" for="f-tecnico">Técnico</label>
        <select id="f-tecnico" data-filtro="tecnico" style="width:auto"><option value="">Todos los técnicos</option><option value="Sin asignar" ${estado.tecnico === 'Sin asignar' ? html`selected` : ''}>Sin asignar</option>${opciones(tecnicos(), estado.tecnico === 'Sin asignar' ? '' : estado.tecnico, { valor: 'nombre', texto: 'nombre' })}</select>
        <label class="solo-lector" for="f-pago">Pago</label>
        <select id="f-pago" data-filtro="pago" style="width:auto"><option value="">Cualquier pago</option><option value="sin" ${estado.pago === 'sin' ? html`selected` : ''}>Sin registrar</option>${opciones(pagos(), estado.pago === 'sin' ? '' : estado.pago)}</select>
        <button type="button" class="btn btn-texto" data-limpiar>Limpiar filtros</button>
      </div>
      <div data-lista><div class="cargando">Cargando…</div></div>
    </section>`);

  const lista = el.querySelector('[data-lista]');
  const cargar = async () => {
    const vista = estado.vista === 'todos' ? '' : estado.vista;
    const { items, total } = await obtener('/casos' + consulta({ vista, q: estado.q, estado: estado.estado, tecnico: estado.tecnico, pago: estado.pago, limit: LIMITE, offset: estado.offset }), { conTotal: true });
    if (!vigente()) return;
    if (!items.length) { pintar(lista, html`<div class="vacio">No hay casos con estos filtros.</div>`); return; }
    pintar(lista, html`<div class="tabla-caja"><table class="tabla apilable">
      <thead><tr><th scope="col" style="width:13%">Caso</th><th scope="col" style="width:25%">Equipo</th><th scope="col" style="width:17%">Cliente</th><th scope="col" style="width:14%">Técnico</th><th scope="col" style="width:12%">Etapa</th><th scope="col" style="width:10%">Pago</th><th scope="col" style="width:9%">Abierto</th></tr></thead>
      <tbody>${items.map(c => html`<tr class="fila-enlace" data-ir="${c.caso_number}">
        <td data-label="Caso"><a class="codigo" href="#/casos/${encodeURIComponent(c.caso_number)}">${c.caso_number}</a><span class="sec">${fmtFecha(c.created_at)}</span></td>
        <td data-label="Equipo">${c.device || '—'}${c.resumen ? html`<span class="sec">${c.resumen}</span>` : ''}</td>
        <td data-label="Cliente">${c.name || '—'}${c.ticket_number ? html`<span class="sec">${c.ticket_number}</span>` : ''}</td>
        <td data-label="Técnico">${!c.technician || c.technician === 'Sin asignar' ? html`<span class="chip ambar">Sin asignar</span>` : c.technician}</td>
        <td data-label="Etapa">${chipEtapa(c.status)}</td>
        <td data-label="Pago">${chipPago(c.pago)}${c.evidencia_nombre ? html`<span class="sec">Con comprobante</span>` : ''}</td>
        <td data-label="Abierto">${casoActivo(c) ? chipDias(c.dias_abierto)
          : c.entregado_at ? html`<span class="sec nowrap" style="margin:0" title="Entregado el ${fmtFecha(c.entregado_at)}">${c.dias_abierto} d · entregado</span>`
          : html`<span class="sec nowrap" style="margin:0">${c.dias_abierto} d</span>`}</td>
      </tr>`)}</tbody></table></div>${paginador({ total, offset: estado.offset, limit: LIMITE })}`);
    lista.querySelectorAll('tr[data-ir]').forEach(tr => tr.addEventListener('click', e => {
      if (e.target.closest('a,button')) return;
      location.hash = '#/casos/' + encodeURIComponent(tr.dataset.ir);
    }));
    lista.querySelectorAll('[data-pagina]').forEach(b => b.addEventListener('click', () => { estado.offset = Math.max(0, Number(b.dataset.pagina)); cargar(); }));
  };

  el.querySelectorAll('[data-vista]').forEach(b => b.addEventListener('click', () => {
    estado.vista = b.dataset.vista; estado.offset = 0;
    el.querySelectorAll('[data-vista]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    cargar();
  }));
  el.querySelectorAll('[data-filtro]').forEach(s => s.addEventListener('change', () => { estado[s.dataset.filtro] = s.value; estado.offset = 0; cargar(); }));
  const buscar = demorar(() => { estado.offset = 0; cargar(); }, 300);
  el.querySelector('[data-buscar]').addEventListener('input', e => { estado.q = e.target.value.trim(); buscar(); });
  el.querySelector('[data-limpiar]').addEventListener('click', () => {
    Object.assign(estado, { q: '', estado: '', tecnico: '', pago: '', offset: 0 });
    el.querySelector('[data-buscar]').value = '';
    el.querySelectorAll('[data-filtro]').forEach(s => { s.value = ''; });
    cargar();
  });
  await cargar();
}
