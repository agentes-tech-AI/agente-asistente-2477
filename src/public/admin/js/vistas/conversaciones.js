// Conversaciones de WhatsApp: lista con búsqueda y el hilo del cliente elegido (solo lectura en esta versión).
import { obtener, consulta } from '../api.js';
import { html, pintar, hace, telefonoVisible, iniciales, demorar, icono, aviso } from '../ui.js';
import { PASO_CONVERSACION } from '../catalogos.js';
import { chat } from './caso.js';
import { marcarAtendida } from './inicio.js';

const LIMITE = 30;
const estado = { q: '', cantidad: LIMITE };

export async function mostrar(el, { m, vigente }) {
  const elegido = m && m[1] ? decodeURIComponent(m[1]) : '';

  pintar(el, html`
    <div class="encabezado"><div><h1>Conversaciones</h1><p>Lo que conversó cada cliente con el asistente de WhatsApp</p></div></div>
    <section class="tarjeta chat-caja ${elegido ? 'con-hilo' : ''}" style="overflow:hidden">
      <div class="chat-lista" aria-label="Conversaciones">
        <div style="padding:12px 14px;border-bottom:1px solid var(--borde)">
          <input type="search" placeholder="Buscar por nombre, celular o solicitud" aria-label="Buscar conversación" value="${estado.q}" data-buscar>
        </div>
        <div class="chat-lista-items" data-items><div class="cargando">Cargando…</div></div>
      </div>
      <div class="chat-hilo" data-hilo>${elegido ? html`<div class="cargando">Cargando…</div>` : html`<div class="vacio" style="margin:auto">Elija una conversación de la lista.</div>`}</div>
    </section>`);

  const items = el.querySelector('[data-items]');
  const cargarLista = async () => {
    const { items: convs, total } = await obtener('/conversations' + consulta({ q: estado.q, limit: estado.cantidad }), { conTotal: true });
    if (!vigente()) return;
    pintar(items, convs.length ? html`${convs.map(c => {
      const ultimo = (c.last_direction === 'in' ? '' : 'Asistente: ') + String(c.last_msg || '').replace(/[*_~]/g, '');
      return html`<a class="conv" href="#/conversaciones/${encodeURIComponent(c.phone)}" ${c.phone === elegido ? html`aria-current="true"` : ''}>
        <span class="avatar">${iniciales(c.name || '?')}</span>
        <div><div class="linea"><b>${c.name || telefonoVisible(c)}</b><small style="color:var(--suave)">${hace(c.updated_at)}</small></div>
          <div class="ultimo">${ultimo || 'Sin mensajes'}</div>
          <div class="acciones" style="margin-top:6px">${c.state === 'waiting' ? html`<span class="chip ambar">Espera a un especialista</span>` : ''}${c.caso_number ? html`<span class="chip teal">${c.caso_number}</span>` : c.ticket_number ? html`<span class="chip azul">${c.ticket_number}</span>` : ''}</div></div></a>`;
    })}${total > convs.length ? html`<div style="padding:12px;text-align:center"><button type="button" class="btn btn-chico" data-mas>Cargar más (${total - convs.length})</button></div>` : ''}`
      : html`<div class="vacio">${estado.q ? 'Sin resultados.' : 'Todavía no hay conversaciones.'}</div>`);
    const mas = items.querySelector('[data-mas]');
    if (mas) mas.addEventListener('click', () => { estado.cantidad += LIMITE; cargarLista(); });
  };

  const cargarHilo = async () => {
    if (!elegido) return;
    const hilo = el.querySelector('[data-hilo]');
    const [busq, mensajes] = await Promise.all([
      obtener('/conversations' + consulta({ q: elegido, limit: 1 })),
      obtener('/messages/' + encodeURIComponent(elegido)),
    ]);
    if (!vigente()) return;
    const c = busq.find(x => x.phone === elegido) || { phone: elegido };
    pintar(hilo, html`
      <div class="chat-cab">
        <a class="btn btn-chico solo-movil" href="#/conversaciones" aria-label="Volver a la lista">${icono('atras')}</a>
        <span class="avatar">${iniciales(c.name || '?')}</span>
        <div><b>${c.name || telefonoVisible(c)}</b><div style="font-size:13px;color:var(--suave)">${telefonoVisible(c)}${c.state ? ` · ${PASO_CONVERSACION[c.state] || c.state}` : ''}</div></div>
        ${c.ticket_number ? html`<a class="btn btn-chico" href="#/solicitudes?q=${encodeURIComponent(c.ticket_number)}">Solicitud ${c.ticket_number}</a>` : ''}
        ${c.caso_number ? html`<a class="btn btn-chico btn-p" href="#/casos/${encodeURIComponent(c.caso_number)}">Caso ${c.caso_number}</a>` : ''}
        ${c.espera_motivo ? html`<button type="button" class="btn btn-chico btn-p" data-atendida>Marcar atendida</button>` : ''}
      </div>
      ${chat(mensajes, c.name)}
      <div class="chat-pie">Vista de solo lectura. Responder y tomar la conversación desde el panel llegará en la siguiente fase.</div>`);
    const atendida = hilo.querySelector('[data-atendida]');
    if (atendida) atendida.addEventListener('click', async () => {
      try { await marcarAtendida(elegido, atendida); cargarLista(); cargarHilo(); } catch (e) { aviso(e.message, 'error'); }
    });
    const caja = hilo.querySelector('.mensajes');
    if (caja) { caja.style.maxHeight = '70vh'; caja.scrollTop = caja.scrollHeight; }
  };

  const buscar = demorar(() => { estado.cantidad = LIMITE; cargarLista(); }, 300);
  el.querySelector('[data-buscar]').addEventListener('input', e => { estado.q = e.target.value.trim(); buscar(); });
  await Promise.all([cargarLista(), cargarHilo()]);
}
