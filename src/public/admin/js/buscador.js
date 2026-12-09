// Buscador global (Ctrl K): casos, solicitudes y conversaciones, más accesos rápidos.
import { obtener, consulta } from './api.js';
import { html, pintar, icono, demorar, leerResumen, telefonoVisible } from './ui.js';
import { nombreEtapa } from './catalogos.js';
import { abrirFormularioCaso } from './formularios.js';

const ACCESOS = [
  { texto: 'Nuevo caso', icono: 'mas', accion: () => abrirFormularioCaso({ alGuardar: n => { location.hash = '#/casos/' + encodeURIComponent(n); } }) },
  { texto: 'Solicitudes sin atender', icono: 'solicitud', ir: '#/solicitudes?vista=sin_atender' },
  { texto: 'Casos fuera de plazo', icono: 'caso', ir: '#/casos?vista=fuera_de_plazo' },
  { texto: 'Casos listos para recoger', icono: 'caso', ir: '#/casos?vista=listos' },
  { texto: 'Conversaciones', icono: 'whatsapp', ir: '#/conversaciones' },
];

let dialogo = null;

export function abrirBuscador() {
  if (dialogo) return;
  const origen = document.activeElement;
  const d = document.createElement('dialog');
  d.className = 'paleta';
  d.setAttribute('aria-label', 'Buscar');
  pintar(d, html`<div class="paleta-entrada">${icono('buscar')}
      <input type="search" placeholder="Número de caso o solicitud, nombre, celular o correo" aria-label="Buscar"
        role="combobox" aria-expanded="true" aria-controls="paleta-lista" aria-autocomplete="list" autocomplete="off"></div>
    <div class="paleta-lista" id="paleta-lista" role="listbox" aria-label="Resultados"></div>
    <div class="paleta-pie"><span><kbd>↑</kbd> <kbd>↓</kbd> moverse</span><span><kbd>Enter</kbd> abrir</span><span><kbd>Esc</kbd> cerrar</span></div>`);
  document.body.appendChild(d);
  dialogo = d;
  const entrada = d.querySelector('input'), lista = d.querySelector('.paleta-lista');
  let items = [], activo = 0, consultaActual = '';

  const elegir = i => {
    const it = items[i]; if (!it) return;
    d.close();
    if (it.ir) location.hash = it.ir; else if (it.accion) it.accion();
  };
  const marcar = i => {
    activo = Math.max(0, Math.min(i, items.length - 1));
    lista.querySelectorAll('.paleta-item').forEach((el, j) => el.setAttribute('aria-selected', j === activo ? 'true' : 'false'));
    const el = lista.querySelector(`[data-i="${activo}"]`);
    if (el) { el.scrollIntoView({ block: 'nearest' }); entrada.setAttribute('aria-activedescendant', el.id); }
  };
  const dibujar = grupos => {
    items = [];
    const partes = grupos.filter(g => g.items.length).map(g => html`<div class="paleta-grupo">${g.titulo}</div>${g.items.map(it => {
      const i = items.push(it) - 1;
      return html`<div class="paleta-item" role="option" id="pi-${i}" data-i="${i}">${icono(it.icono)}<span>${it.texto}</span>${it.detalle ? html`<small>${it.detalle}</small>` : ''}</div>`;
    })}`);
    pintar(lista, partes.length ? partes : html`<div class="vacio">Sin resultados para «${consultaActual}»</div>`);
    marcar(0);
  };

  const buscar = demorar(async q => {
    consultaActual = q;
    if (q.length < 2) { dibujar([{ titulo: 'Accesos rápidos', items: ACCESOS }]); return; }
    try {
      const r = await obtener('/buscar' + consulta({ q }));
      if (q !== entrada.value.trim()) return;
      dibujar([
        { titulo: 'Casos', items: r.casos.map(c => ({ icono: 'caso', texto: `${c.caso_number} · ${c.device || 'Equipo sin detalle'}`, detalle: `${c.name || ''} · ${nombreEtapa(c.status)}`, ir: '#/casos/' + encodeURIComponent(c.caso_number) })) },
        { titulo: 'Solicitudes', items: r.solicitudes.map(t => ({ icono: 'solicitud', texto: `${t.ticket_number} · ${t.name || 'Sin nombre'}`, detalle: leerResumen(t.summary).dispositivo || telefonoVisible(t), ir: '#/solicitudes' + consulta({ q: t.ticket_number }) })) },
        { titulo: 'Conversaciones', items: r.conversaciones.map(c => ({ icono: 'whatsapp', texto: c.name || telefonoVisible(c), detalle: c.ticket_number || telefonoVisible(c), ir: '#/conversaciones/' + encodeURIComponent(c.phone) })) },
      ]);
    } catch (e) { pintar(lista, html`<div class="vacio">${e.message}</div>`); }
  }, 200);

  entrada.addEventListener('input', () => buscar(entrada.value.trim()));
  entrada.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); marcar(activo + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); marcar(activo - 1); }
    else if (e.key === 'Enter') { e.preventDefault(); elegir(activo); }
  });
  lista.addEventListener('click', e => { const it = e.target.closest('.paleta-item'); if (it) elegir(Number(it.dataset.i)); });
  lista.addEventListener('mousemove', e => { const it = e.target.closest('.paleta-item'); if (it && Number(it.dataset.i) !== activo) marcar(Number(it.dataset.i)); });
  d.addEventListener('click', e => { if (e.target === d) d.close(); });
  d.addEventListener('close', () => { d.remove(); dialogo = null; if (origen && document.contains(origen)) origen.focus(); });
  d.showModal();
  entrada.focus();
  dibujar([{ titulo: 'Accesos rápidos', items: ACCESOS }]);
}
