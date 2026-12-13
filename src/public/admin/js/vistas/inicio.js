// Inicio: lo que requiere atención hoy, indicadores útiles y solicitudes nuevas.
import { obtener, crear, usuarioActual } from '../api.js';
import { html, pintar, hace, leerResumen, chipUrgencia, telefonoVisible, icono, avisarCambio, conEspera, aviso } from '../ui.js';
import { cargarCatalogos, etapas, nombreEtapa, ENTREGADO } from '../catalogos.js';
import { abrirFormularioCaso, abrirSolicitud, baseCasoDesdeSolicitud } from '../formularios.js';
import { motivoEntrega } from '../entregas.js';

function saludo() {
  const h = new Date().getHours();
  return h < 12 ? 'Buenos días' : h < 19 ? 'Buenas tardes' : 'Buenas noches';
}

const MOTIVO_ESPERA = {
  especialista: 'pidió hablar con un especialista',
  limite: 'escribió muchos mensajes hoy y espera respuesta',
  falla: 'no recibió respuesta por una falla técnica',
};

// Marca como atendido a un cliente que esperaba a una persona (el asistente vuelve a responderle)
export async function marcarAtendida(phone, boton) {
  await conEspera(boton, () => crear('/conversations/' + encodeURIComponent(phone) + '/atendida', {}));
  aviso('Conversación marcada como atendida. El asistente vuelve a responder al cliente.');
  avisarCambio();
}

function indicador({ titulo, valor, detalle, ir, alerta }) {
  return html`<a class="indicador ${alerta ? 'alerta' : ''}" href="${ir}"><small>${titulo}</small><b>${valor}</b><span>${detalle}</span></a>`;
}

export async function mostrar(el, { vigente }) {
  const [, s] = await Promise.all([cargarCatalogos(), obtener('/stats')]);
  if (!vigente()) return;
  const i = s.indicadores || {};
  const a = s.atencion || {};
  const plazo = s.dias_fuera_de_plazo || 7;
  const conversion = i.solicitudes_30d ? Math.round((i.solicitudes_con_caso_30d / i.solicitudes_30d) * 100) : null;

  // Lista "Requiere atención": lo más urgente primero
  const pendientes = [
    // Primero, quien espera a una persona: el cliente está del otro lado del chat ahora
    ...(a.derivaciones || []).map(d => ({ color: '#C0392B',
      titulo: html`${d.name || telefonoVisible(d)} ${MOTIVO_ESPERA[d.espera_motivo] || 'espera a una persona'}`,
      detalle: `${d.ticket_number ? 'Ticket ' + d.ticket_number + ' · ' : ''}${telefonoVisible(d)} · espera ${hace(d.espera_desde)}${d.ultimo_mensaje ? ' · «' + d.ultimo_mensaje.slice(0, 80) + '»' : ''}`,
      accion: html`<span class="acciones"><a class="btn btn-chico btn-p" href="#/conversaciones/${encodeURIComponent(d.phone)}">Ver chat</a>
        <button type="button" class="btn btn-chico" data-atendida="${d.phone}">Marcar atendida</button></span>` })),
    // Avisos de caso que WhatsApp no entregó: el cliente no sabe del avance
    ...(a.avisos_no_entregados || []).map(v => ({ color: '#C0392B',
      titulo: html`El aviso del caso <a href="#/casos/${encodeURIComponent(v.caso_number)}">${v.caso_number}</a> no llegó a ${v.name || 'el cliente'}`,
      detalle: `${v.device || 'Equipo'} · ${motivoEntrega(v.entrega_error)} · ${hace(v.entrega_en)}. Avísele por otro medio o reenvíe el aviso desde el caso.`,
      accion: html`<a class="btn btn-chico" href="#/casos/${encodeURIComponent(v.caso_number)}">Abrir</a>` })),
    ...(a.casos_fuera_de_plazo || []).map(c => ({ color: '#C0392B', titulo: html`<a href="#/casos/${encodeURIComponent(c.caso_number)}">${c.caso_number}</a> · ${c.device || 'Equipo'} lleva ${c.dias_abierto} días abierto`, detalle: `${c.name || 'Cliente'} · ${nombreEtapa(c.status)} · ${c.technician || 'Sin asignar'}`, accion: html`<a class="btn btn-chico" href="#/casos/${encodeURIComponent(c.caso_number)}">Abrir</a>` })),
    ...(a.solicitudes_sin_atender || []).map(t => {
      const r = leerResumen(t.summary);
      return { color: '#E3A008', titulo: html`Solicitud ${t.ticket_number} de ${t.name || 'cliente sin nombre'} sin atender`, detalle: `${r.dispositivo || 'Equipo sin detalle'}${r.urgencia ? ' · ' + r.urgencia : ''} · ${hace(t.created_at)}`, accion: html`<button type="button" class="btn btn-chico" data-crear-caso="${t.ticket_number}">Crear caso</button>`, ticket: t };
    }),
    ...(a.casos_sin_tecnico || []).map(c => ({ color: '#E3A008', titulo: html`<a href="#/casos/${encodeURIComponent(c.caso_number)}">${c.caso_number}</a> no tiene técnico asignado`, detalle: `${c.device || 'Equipo'} · ${c.name || 'Cliente'}`, accion: html`<a class="btn btn-chico" href="#/casos/${encodeURIComponent(c.caso_number)}">Asignar</a>` })),
    ...(a.casos_listos || []).filter(c => (c.dias_listo || 0) >= 2).map(c => ({ color: '#1E4FB0', titulo: html`<a href="#/casos/${encodeURIComponent(c.caso_number)}">${c.caso_number}</a> está listo para recoger hace ${c.dias_listo} días`, detalle: `${c.name || 'Cliente'} · ${c.device || 'Equipo'} · márquelo como entregado cuando lo recoja`, accion: html`<a class="btn btn-chico" href="#/casos/${encodeURIComponent(c.caso_number)}">Abrir</a>` })),
  ];

  const conteo = Object.fromEntries((s.por_etapa || []).map(x => [x.status, x.n]));
  // El gráfico muestra el trabajo en curso: los entregados se cuentan en su indicador
  const lista = etapas().filter(e => e.nombre !== ENTREGADO);
  const otras = (s.por_etapa || []).filter(x => !lista.some(e => e.nombre === x.status));
  const filas = [...lista.map(e => ({ clave: e.nombre, n: conteo[e.nombre] || 0 })), ...otras.map(x => ({ clave: x.status, n: x.n }))];
  const maximo = Math.max(1, ...filas.map(f => f.n));
  const nuevas = a.solicitudes_sin_atender || [];

  pintar(el, html`
    <div class="encabezado"><div><h1>${saludo()}, ${(usuarioActual() || {}).nombres || 'equipo'}</h1><p>Esto es lo que requiere atención hoy</p></div></div>
    <section class="indicadores" aria-label="Indicadores">
      ${indicador({ titulo: 'Casos activos', valor: i.casos_activos || 0, detalle: `${i.casos_listos || 0} listos para recoger`, ir: '#/casos?vista=activos' })}
      ${indicador({ titulo: `Más de ${plazo} días abiertos`, valor: i.casos_fuera_de_plazo || 0, detalle: 'Casos activos fuera de plazo', ir: '#/casos?vista=fuera_de_plazo', alerta: i.casos_fuera_de_plazo > 0 })}
      ${indicador({ titulo: 'Solicitudes sin atender', valor: i.solicitudes_sin_atender || 0, detalle: 'Abiertas y sin caso', ir: '#/solicitudes?vista=sin_atender', alerta: i.solicitudes_sin_atender > 0 })}
      ${indicador({ titulo: 'Pago pendiente', valor: i.casos_pago_pendiente || 0, detalle: 'Casos activos sin pago registrado', ir: '#/casos?vista=pago_pendiente' })}
      ${indicador({ titulo: 'Entregados', valor: i.casos_entregados_30d || 0, detalle: 'Equipos entregados en los últimos 30 días', ir: '#/casos?vista=entregados' })}
      ${indicador({ titulo: 'Solicitud → caso', valor: conversion === null ? '—' : conversion + ' %', detalle: `Últimos 30 días · ${i.solicitudes_con_caso_30d || 0} de ${i.solicitudes_30d || 0}`, ir: '#/solicitudes' })}
    </section>
    <div class="rejilla">
      <section class="tarjeta" style="flex:2 1 460px" aria-labelledby="t-atencion">
        <div class="tarjeta-cab"><h2 id="t-atencion">Requiere atención</h2><span class="chip ${pendientes.length ? 'rojo' : 'verde'}">${pendientes.length ? pendientes.length + ' pendientes' : 'Todo al día'}</span></div>
        ${pendientes.length ? pendientes.map(p => html`<div class="atencion-item"><span class="punto" style="background:${p.color}"></span>
            <div><b>${p.titulo}</b><p>${p.detalle}</p></div>${p.accion}</div>`)
          : html`<div class="vacio">No hay casos fuera de plazo ni solicitudes pendientes.</div>`}
      </section>
      <section class="tarjeta" style="flex:1 1 300px" aria-labelledby="t-etapas">
        <div class="tarjeta-cab"><h2 id="t-etapas">Casos por etapa</h2><a href="#/casos?vista=todos">Ver todos</a></div>
        <div class="tarjeta-cuerpo barras">${filas.map(f => html`<a class="barra-etapa" href="#/casos?estado=${encodeURIComponent(f.clave)}" style="color:inherit">
          <span>${nombreEtapa(f.clave)}</span><span class="pista"><span class="relleno" style="width:${Math.round((f.n / maximo) * 100)}%"></span></span><b class="num">${f.n}</b></a>`)}</div>
      </section>
    </div>
    <section class="tarjeta" aria-labelledby="t-nuevas">
      <div class="tarjeta-cab"><h2 id="t-nuevas">Solicitudes nuevas del asistente</h2><a href="#/solicitudes?vista=sin_atender">Ver todas</a></div>
      ${nuevas.length ? html`<div class="tabla-caja"><table class="tabla apilable">
        <thead><tr><th scope="col">Solicitud</th><th scope="col">Cliente</th><th scope="col">Equipo y problema</th><th scope="col">Urgencia</th><th scope="col">Recibida</th><th scope="col"><span class="solo-lector">Acciones</span></th></tr></thead>
        <tbody>${nuevas.map(t => {
          const r = leerResumen(t.summary);
          return html`<tr><td data-label="Solicitud"><span class="codigo">${t.ticket_number}</span></td>
            <td data-label="Cliente">${t.name || '—'}<span class="sec">${telefonoVisible(t)}</span></td>
            <td data-label="Equipo">${r.dispositivo || r.libre || '—'}<span class="sec">${r.problema}</span></td>
            <td data-label="Urgencia">${chipUrgencia(r.urgencia) || '—'}</td>
            <td data-label="Recibida" class="nowrap">${hace(t.created_at)}</td>
            <td data-label=""><span class="acciones"><button type="button" class="btn btn-chico" data-atender="${t.ticket_number}">Atender</button>
              <button type="button" class="btn btn-chico btn-p" data-crear-caso="${t.ticket_number}">${icono('mas')}Crear caso</button></span></td></tr>`;
        })}</tbody></table></div>` : html`<div class="vacio">No hay solicitudes nuevas sin atender.</div>`}
    </section>`);

  const porNumero = Object.fromEntries(nuevas.map(t => [t.ticket_number, t]));
  const refrescar = () => { avisarCambio(); mostrar(el, { vigente }); };
  el.querySelectorAll('[data-crear-caso]').forEach(b => b.addEventListener('click', () => {
    const t = porNumero[b.dataset.crearCaso];
    abrirFormularioCaso({ base: baseCasoDesdeSolicitud(t), alGuardar: num => { avisarCambio(); location.hash = '#/casos/' + encodeURIComponent(num); } });
  }));
  el.querySelectorAll('[data-atender]').forEach(b => b.addEventListener('click', () => abrirSolicitud(porNumero[b.dataset.atender], refrescar)));
  el.querySelectorAll('[data-atendida]').forEach(b => b.addEventListener('click', async () => {
    try { await marcarAtendida(b.dataset.atendida, b); mostrar(el, { vigente }); } catch (e) { aviso(e.message, 'error'); }
  }));
}
