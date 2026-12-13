// Ficha del caso: etapas, datos, solicitud de origen, pago, historial y conversación de WhatsApp.
import { obtener, crear, borrar, actualizar } from '../api.js';
import { html, pintar, fmtFecha, fmtFechaHora, fmtHora, fmtDia, hace, chipDias, leerResumen, chipUrgencia, telefonoVisible,
  textoWhatsApp, icono, iniciales, confirmar, aviso, avisoNotificacion, avisarCambio } from '../ui.js';
import { cargarCatalogos, etapas, nombreEtapa, nombrePago, chipEtapa, chipPago, chipSolicitud, PASO_CONVERSACION,
  ENTREGADO, hayEtapaEntregado, casoActivo } from '../catalogos.js';
import { abrirFormularioCaso, abrirCambioEtapa, abrirPago, verEvidencia, cuerpoCaso } from '../formularios.js';
import { marcaEntrega, chipEntrega, noLlego } from '../entregas.js';

// Avisos automáticos que el sistema envió al cliente (tipo 'aviso'; los anteriores se reconocen por su encabezado)
const esAviso = m => m.direction === 'out' && (m.tipo === 'aviso' || /Caso registrado|Avance de su caso|Equipo entregado/i.test(m.body || ''));
const estadoDelAviso = body => ((/ha pasado a:\s*\*([^*]+)\*/.exec(body || '') || /Estado:\s*\*([^*]+)\*/.exec(body || '') || [])[1] || '').trim();

function pasos(caso) {
  const lista = etapas();
  const i = lista.findIndex(e => e.nombre === caso.status);
  if (i < 0) return html`<p class="tarjeta-cuerpo" style="margin:0">Etapa actual: ${chipEtapa(caso.status)}</p>`;
  // «Entregado» cierra el proceso: se muestra como completada, con su fecha
  const final = caso.status === ENTREGADO;
  return html`<ol class="etapas" aria-label="Etapas del caso">${lista.map((e, k) => {
    const hecho = k < i || (final && k === i);
    const clase = hecho ? 'hecho' : k === i ? 'actual' : '';
    const nota = k < i ? 'Completada' : k === i ? (final ? `Proceso terminado${caso.entregado_at ? ' · ' + fmtFecha(caso.entregado_at) : ''}` : 'Etapa actual') : 'Pendiente';
    return html`<li class="${clase}" ${k === i ? html`aria-current="step"` : ''}><span class="paso">${hecho ? '✓' : k + 1}</span>
      <div><b>${e.label}</b><small>${nota}</small></div></li>`;
  })}</ol>`;
}

function historial(d) {
  const { caso, ticket, mensajes } = d;
  const eventos = [];
  if (ticket) eventos.push({ fecha: ticket.created_at, quien: 'IA', color: 'teal', texto: html`El cliente registró la solicitud <b>${ticket.ticket_number}</b> por WhatsApp` });
  eventos.push({ fecha: caso.created_at, quien: 'RC', color: 'gris', texto: html`Se creó el caso <b>${caso.caso_number}</b>${caso.ticket_number ? html` desde la solicitud ${caso.ticket_number}` : ''}` });
  mensajes.filter(esAviso).forEach(m => {
    const est = estadoDelAviso(m.body);
    eventos.push({ fecha: m.created_at, quien: 'WA', color: noLlego(m) ? 'rojo' : 'verde', texto: html`Aviso por WhatsApp al cliente${est ? html`: <b>${est}</b>` : ''} ${chipEntrega(m)}`, cita: m.body });
  });
  // Últimos mensajes del cliente desde que se creó el caso (la conversación completa está en su pestaña)
  const desde = new Date(caso.created_at).getTime();
  mensajes.filter(m => m.direction === 'in' && new Date(m.created_at).getTime() >= desde).slice(-15).forEach(m => {
    eventos.push({ fecha: m.created_at, quien: iniciales(caso.name), color: 'azul', texto: html`El cliente escribió por WhatsApp`, cita: m.body });
  });
  if (caso.entregado_at) {
    eventos.push({ fecha: caso.entregado_at, quien: 'RC', color: 'verde', texto: html`<b>Equipo entregado al cliente</b>: proceso terminado` });
  }
  if (caso.updated_at && new Date(caso.updated_at).getTime() - desde > 60000 && caso.updated_at !== caso.entregado_at) {
    eventos.push({ fecha: caso.updated_at, quien: 'RC', color: 'gris', texto: html`Última modificación del caso (etapa actual: ${nombreEtapa(caso.status)})` });
  }
  eventos.sort((a, b) => new Date(b.fecha) - new Date(a.fecha));
  return html`${eventos.map(e => html`<div class="evento"><span class="avatar chip ${e.color}" aria-hidden="true">${e.quien}</span>
    <div><div>${e.texto} <time datetime="${e.fecha}" title="${fmtFechaHora(e.fecha)}">· ${hace(e.fecha)}</time></div>
    ${e.cita ? html`<blockquote>${textoWhatsApp(e.cita)}</blockquote>` : ''}</div></div>`)}
    <p style="margin:0;padding:12px 18px;font-size:12px;color:var(--suave)">El registro de quién hizo cada cambio llegará con los usuarios individuales.</p>`;
}

export function chat(mensajes, nombre) {
  if (!mensajes.length) return html`<div class="vacio">No hay mensajes de WhatsApp para este cliente.</div>`;
  let dia = '';
  return html`<div class="mensajes" style="max-height:none">${mensajes.map(m => {
    const d = fmtDia(m.created_at);
    const sep = d !== dia ? html`<div class="separador-dia">${d}</div>` : '';
    dia = d;
    const salida = m.direction !== 'in';
    return html`${sep}<div class="burbuja ${salida ? 'salida' : ''} ${noLlego(m) ? 'no-llego' : ''}">${salida ? html`<span class="quien">${esAviso(m) ? 'Aviso automático' : 'Asistente'}</span>` : html`<span class="solo-lector">${nombre || 'Cliente'}:</span>`}${textoWhatsApp(m.body)}<time datetime="${m.created_at}">${fmtHora(m.created_at)}</time>${salida ? marcaEntrega(m) : ''}</div>`;
  })}</div>`;
}

export async function mostrar(el, { m, vigente }) {
  const numero = decodeURIComponent(m[1]);
  const catalogos = cargarCatalogos();   // en paralelo con la ficha del caso
  let d;
  try { d = await obtener('/casos/' + encodeURIComponent(numero)); }
  catch (e) {
    if (e.status !== 404) throw e;
    pintar(el, html`<nav class="ruta" aria-label="Ruta"><a href="#/casos">Casos</a> / ${numero}</nav>
      <div class="tarjeta"><div class="vacio"><h1 style="font-size:18px">No existe el caso ${numero}</h1><p>Puede que se haya eliminado. <a href="#/casos">Volver a Casos</a></p></div></div>`);
    return;
  }
  await catalogos;
  if (!vigente()) return;
  const { caso, ticket, conversacion, otros_casos: otros, mensajes } = d;
  const r = leerResumen(ticket && ticket.summary);
  const sinTecnico = !caso.technician || caso.technician === 'Sin asignar';
  const recargar = () => { avisarCambio(); mostrar(el, { m, vigente }); };
  // Listo para recoger → la acción principal es registrar la entrega
  const porEntregar = caso.status === 'listo_recoger' && hayEtapaEntregado();

  pintar(el, html`
    <nav class="ruta" aria-label="Ruta"><a href="#/casos">Casos</a> / ${caso.caso_number}</nav>
    <div class="encabezado">
      <div style="min-width:0">
        <div class="acciones"><h1>${caso.device || 'Equipo sin detalle'}</h1>${chipEtapa(caso.status)}${chipPago(caso.pago)}${casoActivo(caso) ? chipDias(caso.dias_abierto) : ''}</div>
        <p>${caso.caso_number}${caso.ticket_number ? ` · Solicitud ${caso.ticket_number}` : ''} · ${caso.name || 'Cliente sin nombre'} · Recibido el ${fmtFecha(caso.created_at)}${caso.entregado_at ? ` · Entregado el ${fmtFecha(caso.entregado_at)}` : ''}</p>
      </div>
      <div class="acciones">
        <button type="button" class="btn" data-accion="notificar">${icono('whatsapp')}Avisar por WhatsApp</button>
        <button type="button" class="btn" data-accion="pago">${icono('pago')}Registrar pago</button>
        <button type="button" class="btn ${porEntregar ? '' : 'btn-p'}" data-accion="etapa">${icono('etapa')}Cambiar etapa</button>
        ${porEntregar ? html`<button type="button" class="btn btn-p" data-accion="entregar">${icono('check')}Marcar como entregado</button>` : ''}
      </div>
    </div>
    <section class="tarjeta" aria-label="Etapas">${pasos(caso)}</section>
    <div class="rejilla">
      <div style="flex:1 1 300px;display:flex;flex-direction:column;gap:16px">
        <section class="tarjeta" aria-labelledby="t-datos">
          <div class="tarjeta-cab"><h2 id="t-datos">Datos del caso</h2><button type="button" class="btn btn-chico" data-accion="editar">${icono('editar')}Editar</button></div>
          <div class="tarjeta-cuerpo"><dl class="datos">
            <dt>Técnico</dt><dd>${sinTecnico ? html`<span class="chip ambar">Sin asignar</span>` : caso.technician}</dd>
            <dt>Síntoma</dt><dd>${caso.resumen || caso.symptom || '—'}</dd>
            <dt>Diagnóstico y seguimiento</dt><dd style="white-space:pre-wrap">${caso.description || '—'}</dd>
            ${caso.entregado_at
              ? html`<dt>Entrega</dt><dd>${fmtFechaHora(caso.entregado_at)} · ${caso.dias_abierto} días después de recibirlo</dd>`
              : html`<dt>Abierto</dt><dd>${caso.dias_abierto} días · actualizado ${hace(caso.updated_at)}</dd>`}
          </dl></div>
        </section>
        ${ticket ? html`<section class="tarjeta" aria-labelledby="t-sol">
          <div class="tarjeta-cab"><h2 id="t-sol">Solicitud ${ticket.ticket_number}</h2>${chipSolicitud(ticket.status)}</div>
          <div class="tarjeta-cuerpo"><dl class="datos">
            ${r.libre ? html`<dt>Resumen</dt><dd>${r.libre}</dd>` : html`<dt>Equipo</dt><dd>${r.dispositivo || '—'}</dd><dt>Problema</dt><dd>${r.problema || '—'}</dd><dt>Urgencia</dt><dd>${chipUrgencia(r.urgencia) || '—'}</dd>`}
            <dt>Acuerdo</dt><dd style="white-space:pre-wrap">${ticket.acuerdo || '—'}</dd>
            <dt>Recibida</dt><dd>${fmtFechaHora(ticket.created_at)}</dd>
          </dl></div></section>` : ''}
      </div>

      <section class="tarjeta" style="flex:2 1 420px" aria-labelledby="t-hist">
        <h2 id="t-hist" class="solo-lector">Historial</h2>
        <div class="pestanas" role="tablist" aria-label="Historial del caso">
          <button type="button" role="tab" id="tab-act" aria-controls="pan-act" aria-selected="true">Actividad</button>
          <button type="button" role="tab" id="tab-chat" aria-controls="pan-chat" aria-selected="false" tabindex="-1">Conversación de WhatsApp · ${mensajes.length}</button>
        </div>
        <div role="tabpanel" id="pan-act" aria-labelledby="tab-act">${historial(d)}</div>
        <div role="tabpanel" id="pan-chat" aria-labelledby="tab-chat" hidden>${chat(mensajes, caso.name)}</div>
      </section>

      <div style="flex:1 1 280px;display:flex;flex-direction:column;gap:16px">
        <section class="tarjeta" aria-labelledby="t-pago">
          <div class="tarjeta-cab"><h2 id="t-pago">Pago</h2>${chipPago(caso.pago)}</div>
          <div class="tarjeta-cuerpo" style="display:flex;flex-direction:column;gap:10px">
            ${caso.tiene_evidencia ? html`<button type="button" class="btn" data-accion="ver-ev">${icono('clip')}Ver comprobante (${caso.evidencia_nombre || 'archivo'})</button>` : html`<span style="color:var(--suave);font-size:13px">Sin comprobante adjunto.</span>`}
            <button type="button" class="btn btn-p" data-accion="pago">Registrar pago o comprobante</button>
            ${caso.pago !== 'pagado' ? html`<div class="aviso ambar">La etapa no puede avanzar hasta que el pago esté registrado como «Pagado».</div>` : ''}
          </div>
        </section>
        <section class="tarjeta" aria-labelledby="t-cli">
          <div class="tarjeta-cab"><h2 id="t-cli">Cliente</h2></div>
          <div class="tarjeta-cuerpo" style="display:flex;flex-direction:column;gap:8px">
            <b>${caso.name || (ticket && ticket.name) || 'Sin nombre'}</b>
            <div style="font-size:14px;line-height:1.7">
              <div>${caso.phone || (ticket ? telefonoVisible(ticket) : '—')}</div>
              ${ticket && ticket.email ? html`<div>${ticket.email}</div>` : ''}
              ${conversacion ? html`<div style="color:var(--suave);font-size:13px">Asistente: ${PASO_CONVERSACION[conversacion.state] || conversacion.state} · ${hace(conversacion.updated_at)}</div>` : ''}
            </div>
            ${d.telefono_chat && conversacion ? html`<a class="btn" href="#/conversaciones/${encodeURIComponent(d.telefono_chat)}">${icono('whatsapp')}Abrir conversación</a>` : ''}
          </div>
        </section>
        ${otros.length ? html`<section class="tarjeta" aria-labelledby="t-otros">
          <div class="tarjeta-cab"><h2 id="t-otros">Otros casos del cliente</h2></div>
          ${otros.map(o => html`<div class="atencion-item"><div><a class="codigo" href="#/casos/${encodeURIComponent(o.caso_number)}">${o.caso_number}</a><p>${o.device || 'Equipo'} · ${fmtFecha(o.created_at)}</p></div>${chipEtapa(o.status)}</div>`)}
        </section>` : ''}
        <section class="tarjeta" aria-labelledby="t-mas">
          <div class="tarjeta-cab"><h2 id="t-mas">Más acciones</h2></div>
          <div class="tarjeta-cuerpo"><button type="button" class="btn btn-peligro" data-accion="eliminar">${icono('basura')}Eliminar caso</button></div>
        </section>
      </div>
    </div>`);

  // Pestañas (flechas izquierda/derecha según el patrón de pestañas accesibles)
  const tabs = [...el.querySelectorAll('[role="tab"]')];
  const elegir = t => tabs.forEach(x => {
    const sel = x === t;
    x.setAttribute('aria-selected', String(sel)); x.tabIndex = sel ? 0 : -1;
    el.querySelector('#' + x.getAttribute('aria-controls')).hidden = !sel;
    if (sel) x.focus();
  });
  tabs.forEach((t, k) => {
    t.addEventListener('click', () => elegir(t));
    t.addEventListener('keydown', e => {
      if (e.key === 'ArrowRight') elegir(tabs[(k + 1) % tabs.length]);
      if (e.key === 'ArrowLeft') elegir(tabs[(k - 1 + tabs.length) % tabs.length]);
    });
  });

  const acciones = {
    editar: () => abrirFormularioCaso({ caso, alGuardar: recargar }),
    etapa: () => abrirCambioEtapa(caso, recargar),
    pago: () => abrirPago(caso, recargar),
    'ver-ev': () => verEvidencia(caso.caso_number),
    entregar: async () => {
      // Misma regla que cualquier avance: sin pago registrado como «Pagado» no se puede entregar
      if (caso.pago !== 'pagado') {
        const ok = await confirmar({ titulo: 'Falta registrar el pago', mensaje: `Para marcar el equipo como entregado, el pago debe estar registrado como «Pagado». Ahora está como «${nombrePago(caso.pago)}».`, accion: 'Registrar pago' });
        if (ok) abrirPago(caso, recargar);
        return;
      }
      const ok = await confirmar({ titulo: `Entregar ${caso.caso_number}`, mensaje: `Se registrará que ${caso.name || 'el cliente'} recogió su ${caso.device || 'equipo'} y el proceso quedará terminado. El cliente recibirá la constancia de entrega por WhatsApp.`, accion: 'Confirmar entrega' });
      if (!ok) return;
      try {
        const r = await actualizar('/casos/' + encodeURIComponent(caso.caso_number), cuerpoCaso(caso, { status: ENTREGADO }));
        avisoNotificacion('Entrega registrada', r.notificacion);
        recargar();
      } catch (e) { aviso(e.message, 'error'); }
    },
    notificar: async () => {
      const ok = await confirmar({ titulo: 'Avisar al cliente', mensaje: `Se enviará a ${caso.name || 'el cliente'} por WhatsApp la etapa actual del caso: «${nombreEtapa(caso.status)}».`, accion: 'Enviar aviso' });
      if (!ok) return;
      try { const r = await crear(`/casos/${encodeURIComponent(caso.caso_number)}/notificar`, {}); avisoNotificacion('Aviso enviado', r.notificacion); recargar(); }
      catch (e) { aviso(e.message, 'error'); }
    },
    eliminar: async () => {
      const ok = await confirmar({ titulo: `Eliminar ${caso.caso_number}`, mensaje: `Se borrará el caso ${caso.caso_number} (${caso.device || 'equipo'} de ${caso.name || 'cliente'}) con su comprobante de pago. Esta acción no se puede deshacer.`, accion: 'Eliminar definitivamente', peligro: true });
      if (!ok) return;
      try { await borrar('/casos/' + encodeURIComponent(caso.caso_number)); aviso(`Caso ${caso.caso_number} eliminado`); avisarCambio(); location.hash = '#/casos'; }
      catch (e) { aviso(e.message, 'error'); }
    },
  };
  el.querySelectorAll('[data-accion]').forEach(b => b.addEventListener('click', () => acciones[b.dataset.accion]()));
}
