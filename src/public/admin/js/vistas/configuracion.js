// Configuración: servicios y precios, preguntas frecuentes, equipo y catálogos (técnicos, síntomas, etapas, pagos),
// WhatsApp (entregas y plantillas) y usuarios.
import { obtener, crear, actualizar, borrar, esAdmin, usuarioActual } from '../api.js';
import { html, pintar, abrirDialogo, confirmar, leerCampos, conEspera, aviso, soles, icono, fmtFechaHora, telefonoVisible } from '../ui.js';
import { cargarCatalogos } from '../catalogos.js';
import { motivoEntrega } from '../entregas.js';

const CATEGORIAS = { disco: 'Discos', flash: 'USB y memorias', servidor: 'Servidores y RAID', movil: 'Celulares', diagnostico: 'Diagnóstico' };
const COLORES = { bn: 'Gris', by: 'Ámbar', bg: 'Verde', br: 'Rojo', bt: 'Turquesa' };
const chipActivo = a => html`<span class="chip ${a ? 'verde' : 'gris'}">${a ? 'Activo' : 'Inactivo'}</span>`;

// Formulario genérico en diálogo con botón Eliminar opcional
function formulario({ titulo, campos, valores = {}, alGuardar, alEliminar, textoEliminar }) {
  const d = abrirDialogo({
    titulo,
    cuerpo: html`<form data-form>${campos.map(c => {
      const id = 'cf-' + c.nombre, v = valores[c.nombre] ?? c.defecto ?? '';
      const ctrl = c.tipo === 'textarea' ? html`<textarea id="${id}" name="${c.nombre}">${v}</textarea>`
        : c.tipo === 'select' ? html`<select id="${id}" name="${c.nombre}">${Object.entries(c.opciones).map(([k, t]) => html`<option value="${k}" ${String(v) === k ? html`selected` : ''}>${t}</option>`)}</select>`
        : html`<input id="${id}" name="${c.nombre}" type="${c.tipo || 'text'}" value="${v}" ${c.autocompletar ? html`autocomplete="${c.autocompletar}"` : ''} ${c.bloqueado ? html`disabled` : ''} ${c.paso ? html`step="${c.paso}"` : ''}>`;
      return html`<div class="campo"><label for="${id}">${c.etiqueta}</label>${ctrl}${c.ayuda ? html`<small>${c.ayuda}</small>` : ''}</div>`;
    })}</form>`,
    pie: html`${alEliminar ? html`<button type="button" class="btn btn-peligro izq" data-eliminar>${icono('basura')}Eliminar</button>` : ''}
      <button type="button" class="btn" data-cerrar>Cancelar</button><button type="button" class="btn btn-p" data-guardar>Guardar</button>`,
  });
  const boton = d.querySelector('[data-guardar]');
  boton.addEventListener('click', () => conEspera(boton, async () => {
    try { await alGuardar(leerCampos(d.querySelector('[data-form]'))); d.close(); aviso('Guardado'); }
    catch (e) { aviso(e.message, 'error'); }
  }));
  const bEl = d.querySelector('[data-eliminar]');
  if (bEl) bEl.addEventListener('click', async () => {
    const ok = await confirmar({ titulo: 'Eliminar', mensaje: textoEliminar, accion: 'Eliminar definitivamente', peligro: true });
    if (!ok) return;
    try { await alEliminar(); d.close(); aviso('Eliminado'); } catch (e) { aviso(e.message, 'error'); }
  });
}

function tabla(encabezados, filas, vacio) {
  if (!filas.length) return html`<div class="vacio">${vacio}</div>`;
  return html`<div class="tabla-caja"><table class="tabla apilable"><thead><tr>${encabezados.map(([t, w]) => html`<th scope="col" style="width:${w}">${t}</th>`)}</tr></thead>
    <tbody>${filas}</tbody></table></div>`;
}

// ── Servicios ─────────────────────────────────────────────
async function servicios(el, vigente) {
  const lista = await obtener('/services');
  if (!vigente()) return;
  const campos = esNuevo => [
    { nombre: 'code', etiqueta: 'Código', bloqueado: !esNuevo, ayuda: 'Sin espacios, por ejemplo HDD-FISICA' },
    { nombre: 'name', etiqueta: 'Nombre' },
    { nombre: 'description', etiqueta: 'Descripción', tipo: 'textarea' },
    { nombre: 'price_soles', etiqueta: 'Precio desde (S/)', tipo: 'number', paso: '0.01' },
    { nombre: 'turnaround', etiqueta: 'Tiempo estimado' },
    { nombre: 'category', etiqueta: 'Categoría', tipo: 'select', opciones: CATEGORIAS, defecto: 'disco' },
    { nombre: 'available', etiqueta: '¿Lo ofrece el asistente?', tipo: 'select', opciones: { true: 'Sí, visible en WhatsApp', false: 'No, oculto' }, defecto: 'true' },
  ];
  const datos = v => ({ ...v, price_soles: parseFloat(v.price_soles) || 0, available: v.available === 'true' });
  const recargar = () => servicios(el, vigente);
  pintar(el, html`
    <div class="encabezado"><div><h1>Servicios y precios</h1><p>El asistente usa este catálogo para informar servicios y precios referenciales.</p></div>
      <div class="acciones"><button type="button" class="btn btn-p" data-nuevo>${icono('mas')}Nuevo servicio</button></div></div>
    <section class="tarjeta">${tabla([['Servicio', '40%'], ['Precio desde', '14%'], ['Tiempo', '18%'], ['Categoría', '16%'], ['Estado', '12%']],
      lista.map(s => html`<tr class="fila-enlace" data-code="${s.code}"><td data-label="Servicio"><b>${s.name}</b><span class="sec">${s.description || ''}</span><span class="sec">${s.code}</span></td>
        <td data-label="Precio desde" class="num">${Number(s.price_soles) === 0 ? 'Gratis' : soles(s.price_soles)}</td><td data-label="Tiempo">${s.turnaround || '—'}</td>
        <td data-label="Categoría">${CATEGORIAS[s.category] || s.category || '—'}</td><td data-label="Estado">${chipActivo(s.available)}</td></tr>`),
      'No hay servicios registrados.')}</section>`);
  el.querySelector('[data-nuevo]').addEventListener('click', () => formulario({
    titulo: 'Nuevo servicio', campos: campos(true),
    alGuardar: async v => { if (!v.code || !v.name) throw new Error('El código y el nombre son obligatorios.'); await crear('/services', datos(v)); recargar(); },
  }));
  el.querySelectorAll('tr[data-code]').forEach(tr => tr.addEventListener('click', () => {
    const s = lista.find(x => x.code === tr.dataset.code);
    formulario({
      titulo: `Editar ${s.name}`, campos: campos(false), valores: { ...s, available: String(s.available !== false) },
      alGuardar: async v => { await actualizar('/services/' + encodeURIComponent(s.code), datos(v)); recargar(); },
      alEliminar: async () => { await borrar('/services/' + encodeURIComponent(s.code)); recargar(); },
      textoEliminar: `Se eliminará el servicio «${s.name}» y el asistente dejará de ofrecerlo. Si solo quiere ocultarlo, márquelo como oculto.`,
    });
  }));
}

// ── Preguntas frecuentes ──────────────────────────────────
async function faq(el, vigente) {
  const lista = await obtener('/faq');
  if (!vigente()) return;
  const campos = [
    { nombre: 'question', etiqueta: 'Pregunta' },
    { nombre: 'answer', etiqueta: 'Respuesta', tipo: 'textarea' },
    { nombre: 'keywords', etiqueta: 'Palabras clave', ayuda: 'Separadas por comas. Ayudan al asistente a reconocer la pregunta.' },
  ];
  // Dirección y horario: el asistente los toma de estas preguntas (se editan, no se eliminan)
  const QUE_GUARDA = { ubicacion: 'la dirección', horario: 'el horario de atención' };
  const camposFija = f => campos.map(c => c.nombre !== 'answer' ? c : { ...c,
    ayuda: `El asistente responde con este texto cuando le preguntan por ${QUE_GUARDA[f.clave] || 'este dato'}. Escriba solo datos reales.` });
  const recargar = () => faq(el, vigente);
  pintar(el, html`
    <div class="encabezado"><div><h1>Preguntas frecuentes</h1><p>Respuestas que el asistente puede dar tal cual. La dirección y el horario que da el asistente salen de las preguntas marcadas «Dato de la empresa».</p></div>
      <div class="acciones"><button type="button" class="btn btn-p" data-nuevo>${icono('mas')}Nueva pregunta</button></div></div>
    <section class="tarjeta">${tabla([['Pregunta y respuesta', '70%'], ['Palabras clave', '30%']],
      lista.map(f => html`<tr class="fila-enlace" data-id="${f.id}"><td data-label="Pregunta"><b>${f.question}</b>${f.clave ? html` <span class="chip teal">Dato de la empresa</span>` : ''}<span class="sec">${(f.answer || '').slice(0, 140)}${(f.answer || '').length > 140 ? '…' : ''}</span></td>
        <td data-label="Palabras clave"><span class="sec">${(f.keywords || '').split(',').map(k => k.trim()).filter(Boolean).join(', ') || '—'}</span></td></tr>`), 'No hay preguntas registradas.')}</section>`);
  el.querySelector('[data-nuevo]').addEventListener('click', () => formulario({
    titulo: 'Nueva pregunta frecuente', campos,
    alGuardar: async v => { if (!v.question || !v.answer) throw new Error('La pregunta y la respuesta son obligatorias.'); await crear('/faq', v); recargar(); },
  }));
  el.querySelectorAll('tr[data-id]').forEach(tr => tr.addEventListener('click', () => {
    const f = lista.find(x => String(x.id) === tr.dataset.id);
    formulario({
      titulo: f.clave ? 'Editar dato de la empresa' : 'Editar pregunta frecuente', campos: f.clave ? camposFija(f) : campos, valores: f,
      alGuardar: async v => { if (!v.question || !v.answer) throw new Error('La pregunta y la respuesta son obligatorias.'); await actualizar('/faq/' + f.id, v); recargar(); },
      ...(f.clave ? {} : {
        alEliminar: async () => { await borrar('/faq/' + f.id); recargar(); },
        textoEliminar: `Se eliminará la pregunta «${f.question}».`,
      }),
    });
  }));
}

// ── Equipo y catálogos ────────────────────────────────────
async function equipo(el, vigente) {
  const [tecs, sins, ests, pags] = await Promise.all([obtener('/tecnicos'), obtener('/sintomas'), obtener('/estados'), obtener('/pagos')]);
  if (!vigente()) return;
  const recargar = async () => { await cargarCatalogos(true); equipo(el, vigente); };
  const activo = { nombre: 'activo', etiqueta: 'Estado', tipo: 'select', opciones: { true: 'Activo', false: 'Inactivo' }, defecto: 'true' };
  const conActivo = v => ({ ...v, activo: v.activo === 'true' });
  const ordenar = l => [...l].sort((a, b) => (a.orden || 0) - (b.orden || 0));

  const secciones = {
    tecnicos: {
      titulo: 'Técnicos', boton: 'Nuevo técnico', ruta: '/tecnicos',
      lista: tecs.filter(t => t.nombre !== 'Sin asignar'),
      columnas: [['Nombre', '45%'], ['Correo', '40%'], ['Estado', '15%']],
      fila: t => html`<td data-label="Nombre"><b>${t.nombre}</b></td><td data-label="Correo">${t.email || '—'}</td><td data-label="Estado">${chipActivo(t.activo)}</td>`,
      campos: [{ nombre: 'nombre', etiqueta: 'Nombre' }, { nombre: 'email', etiqueta: 'Correo', tipo: 'email' }, activo],
      datos: conActivo, eliminar: t => `Se eliminará a ${t.nombre}. Sus casos conservarán el nombre. Si ya no trabaja con ustedes, puede marcarlo como inactivo.`,
    },
    sintomas: {
      titulo: 'Síntomas frecuentes', boton: 'Nuevo síntoma', ruta: '/sintomas', lista: sins,
      columnas: [['Síntoma', '80%'], ['Estado', '20%']],
      fila: s => html`<td data-label="Síntoma">${s.nombre}</td><td data-label="Estado">${chipActivo(s.activo)}</td>`,
      campos: [{ nombre: 'nombre', etiqueta: 'Síntoma' }, activo], datos: conActivo, eliminar: s => `Se eliminará el síntoma «${s.nombre}» de la lista de sugerencias.`,
    },
    estados: {
      titulo: 'Etapas del caso', boton: 'Nueva etapa', ruta: '/estados', lista: ordenar(ests),
      columnas: [['Orden', '10%'], ['Nombre visible', '40%'], ['Clave interna', '35%'], ['Estado', '15%']],
      fila: e => html`<td data-label="Orden" class="num">${e.orden}</td><td data-label="Nombre"><b>${e.label}</b></td><td data-label="Clave"><code>${e.nombre}</code></td><td data-label="Estado">${chipActivo(e.activo)}</td>`,
      campos: [{ nombre: 'label', etiqueta: 'Nombre visible', ayuda: 'Es el texto que recibe el cliente en los avisos de WhatsApp.' },
        { nombre: 'nombre', etiqueta: 'Clave interna', ayuda: 'Sin espacios, por ejemplo en_diagnostico. No la cambie si ya hay casos en esta etapa.' },
        { nombre: 'orden', etiqueta: 'Orden', tipo: 'number', defecto: '10', ayuda: 'Las etapas avanzan de menor a mayor orden.' }, activo],
      datos: v => ({ ...conActivo(v), orden: parseInt(v.orden, 10) || 0 }), eliminar: e => `Se eliminará la etapa «${e.label}». Los casos que estén en ella mostrarán solo su clave interna.`,
    },
    pagos: {
      titulo: 'Estados de pago', boton: 'Nuevo estado de pago', ruta: '/pagos', lista: ordenar(pags),
      columnas: [['Orden', '10%'], ['Así se ve', '35%'], ['Clave interna', '40%'], ['Estado', '15%']],
      fila: p => html`<td data-label="Orden" class="num">${p.orden}</td><td data-label="Así se ve"><span class="chip ${p.color || 'bn'}">${p.label}</span></td><td data-label="Clave"><code>${p.nombre}</code></td><td data-label="Estado">${chipActivo(p.activo)}</td>`,
      campos: [{ nombre: 'label', etiqueta: 'Nombre visible' },
        { nombre: 'nombre', etiqueta: 'Clave interna', ayuda: 'Sin espacios. La clave «pagado» es la que permite avanzar de etapa.' },
        { nombre: 'color', etiqueta: 'Color', tipo: 'select', opciones: COLORES, defecto: 'bn' },
        { nombre: 'orden', etiqueta: 'Orden', tipo: 'number', defecto: '10' }, activo],
      datos: v => ({ ...conActivo(v), orden: parseInt(v.orden, 10) || 0 }), eliminar: p => `Se eliminará el estado de pago «${p.label}».`,
    },
  };

  pintar(el, html`
    <div class="encabezado"><div><h1>Equipo y catálogos</h1><p>Técnicos, síntomas sugeridos, etapas del caso y estados de pago.</p></div></div>
    ${Object.entries(secciones).map(([k, s]) => html`<section class="tarjeta" aria-labelledby="t-${k}">
      <div class="tarjeta-cab"><h2 id="t-${k}">${s.titulo}</h2><button type="button" class="btn btn-chico" data-nuevo="${k}">${icono('mas')}${s.boton}</button></div>
      ${tabla(s.columnas, s.lista.map(x => html`<tr class="fila-enlace" data-seccion="${k}" data-id="${x.id}">${s.fila(x)}</tr>`), 'Sin registros.')}</section>`)}`);

  el.querySelectorAll('[data-nuevo]').forEach(b => b.addEventListener('click', () => {
    const s = secciones[b.dataset.nuevo];
    formulario({
      titulo: s.boton, campos: s.campos,
      alGuardar: async v => { const nombre = v.nombre || v.label; if (!nombre) throw new Error('Complete el nombre.'); await crear(s.ruta, s.datos(v)); await recargar(); },
    });
  }));
  el.querySelectorAll('tr[data-seccion]').forEach(tr => tr.addEventListener('click', () => {
    const s = secciones[tr.dataset.seccion];
    const x = s.lista.find(y => String(y.id) === tr.dataset.id);
    formulario({
      titulo: `Editar · ${x.label || x.nombre}`, campos: s.campos, valores: { ...x, activo: String(x.activo !== false) },
      alGuardar: async v => { await actualizar(`${s.ruta}/${x.id}`, s.datos(v)); await recargar(); },
      alEliminar: async () => { await borrar(`${s.ruta}/${x.id}`); await recargar(); },
      textoEliminar: s.eliminar(x),
    });
  }));
}

// ── Usuarios (solo administradores) ───────────────────────
const ROLES = { usuario: 'Usuario: todo el panel, menos usuarios', admin: 'Administrador: también administra usuarios' };
async function usuarios(el, vigente) {
  if (!esAdmin()) {
    pintar(el, html`<div class="encabezado"><div><h1>Usuarios</h1></div></div>
      <div class="tarjeta"><div class="vacio">Solo un administrador puede ver y administrar los usuarios.</div></div>`);
    return;
  }
  const lista = await obtener('/usuarios');
  if (!vigente()) return;
  const yo = usuarioActual() || {};
  const recargar = () => usuarios(el, vigente);
  const campos = ({ nuevo, principal }) => [
    { nombre: 'nombres', etiqueta: 'Nombres' },
    { nombre: 'apellidos', etiqueta: 'Apellidos' },
    { nombre: 'usuario', etiqueta: 'Usuario', autocompletar: 'off', ayuda: 'Con este nombre ingresa al panel. Letras sin tildes, números, punto o guion.' },
    { nombre: 'ubicacion', etiqueta: 'Ubicación', ayuda: 'Sede, ciudad o área. Por ejemplo: Laboratorio Surco' },
    ...(principal ? [] : [
      { nombre: 'rol', etiqueta: 'Rol', tipo: 'select', opciones: ROLES, defecto: 'usuario' },
      { nombre: 'clave', etiqueta: nuevo ? 'Contraseña' : 'Nueva contraseña', tipo: 'password', autocompletar: 'new-password',
        ayuda: nuevo ? 'Mínimo 8 caracteres. Entréguela a la persona por un medio seguro.' : 'Déjela vacía para no cambiarla. Mínimo 8 caracteres.' },
    ]),
  ];
  const nombreDe = u => [u.nombres, u.apellidos].filter(Boolean).join(' ');
  pintar(el, html`
    <div class="encabezado"><div><h1>Usuarios</h1><p>Las personas que ingresan al panel. Cada una entra con su usuario y contraseña.</p></div>
      <div class="acciones"><button type="button" class="btn btn-p" data-nuevo>${icono('mas')}Nuevo usuario</button></div></div>
    <section class="tarjeta">${tabla([['Nombre', '32%'], ['Usuario', '18%'], ['Ubicación', '28%'], ['Rol', '22%']], lista.map(u => html`<tr class="fila-enlace" data-id="${u.id}" tabindex="0">
      <td data-label="Nombre"><b>${nombreDe(u)}</b>${u.id === yo.id ? html` <span class="sec">(usted)</span>` : ''}</td>
      <td data-label="Usuario">${u.usuario}</td>
      <td data-label="Ubicación">${u.ubicacion || html`<span class="sec">—</span>`}</td>
      <td data-label="Rol"><span class="chip ${u.rol === 'admin' ? 'azul' : 'gris'}">${u.principal ? 'Administrador principal' : u.rol === 'admin' ? 'Administrador' : 'Usuario'}</span></td></tr>`), 'No hay usuarios registrados.')}</section>
    <p class="sec" style="margin-top:12px">El administrador principal ingresa con la clave de acceso del servidor y no se puede eliminar.</p>`);
  el.querySelector('[data-nuevo]').addEventListener('click', () => formulario({
    titulo: 'Nuevo usuario', campos: campos({ nuevo: true }),
    alGuardar: async v => { await crear('/usuarios', v); recargar(); },
  }));
  const abrir = tr => {
    const u = lista.find(x => String(x.id) === tr.dataset.id);
    const puedeEliminar = !u.principal && u.id !== yo.id;
    formulario({
      titulo: u.principal ? 'Editar administrador principal' : 'Editar usuario', campos: campos({ nuevo: false, principal: u.principal }), valores: u,
      alGuardar: async v => {
        await actualizar('/usuarios/' + u.id, v);
        if (u.id === yo.id) {   // el saludo, el pie del menú y los permisos usan estos datos
          const { clave, ...datos } = v;
          Object.assign(yo, datos);
          document.dispatchEvent(new CustomEvent('panel:usuario'));
        }
        recargar();
      },
      ...(puedeEliminar ? {
        alEliminar: async () => { await borrar('/usuarios/' + u.id); recargar(); },
        textoEliminar: `Se eliminará el usuario «${u.usuario}» (${nombreDe(u)}). Ya no podrá ingresar al panel.`,
      } : {}),
    });
  };
  el.querySelectorAll('tr[data-id]').forEach(tr => {
    tr.addEventListener('click', () => abrir(tr));
    tr.addEventListener('keydown', e => { if (e.key === 'Enter') abrir(tr); });
  });
}

// ── WhatsApp: ¿llegan los mensajes y están aprobadas las plantillas? ──
const ESTADO_PLANTILLA = {
  approved: ['verde', 'Aprobada'], pending: ['ambar', 'En revisión'], received: ['ambar', 'En revisión'],
  rejected: ['rojo', 'Rechazada'], paused: ['rojo', 'Pausada por Meta'], disabled: ['rojo', 'Desactivada por Meta'],
  unsubmitted: ['ambar', 'No enviada a Meta'], sin_configurar: ['gris', 'Sin configurar'],
  sin_consultar: ['gris', 'Sin credenciales de Twilio'], error: ['rojo', 'No se pudo revisar'],
};
const CATEGORIA = { UTILITY: ['verde', 'Utilidad'], MARKETING: ['ambar', 'Marketing'], AUTHENTICATION: ['gris', 'Autenticación'] };
// Palabras que suelen hacer que Meta clasifique un aviso como marketing (se cobra y puede no llegar)
const PROMOCIONAL = /descuento|promoci|oferta|gratis|\d+\s*%|aprovech|últimos días|no te pierdas/i;

// El aviso al equipo está apagado si no hay números en AVISO_EQUIPO_WHATSAPP: no se envía nada ni se paga nada
const equipoApagado = p => p.clave === 'aviso_equipo' && p.activo === false;

function notaPlantilla(p) {
  if (equipoApagado(p)) return 'Desactivado: no se envía nada por WhatsApp, así que no tiene costo. Las derivaciones se ven en Inicio → Requiere atención.';
  if (p.estado === 'sin_configurar') return p.clave === 'aviso_equipo'
    ? 'Se envía como texto libre: solo le llega a quien del equipo haya escrito a este número en las últimas 24 h.'
    : 'Se envía como texto libre: solo llega si el cliente escribió en las últimas 24 h.';
  if (p.estado === 'error') return p.error;
  if (p.estado === 'rejected' && p.motivo_rechazo) return 'Motivo: ' + p.motivo_rechazo;
  if (p.categoria === 'MARKETING') return 'Meta la clasificó como marketing: cuesta más y puede no entregarse. Conviene redactarla como aviso del caso, sin promociones.';
  if (p.texto && PROMOCIONAL.test(p.texto)) return 'El texto tiene palabras promocionales: Meta podría pasarla a marketing.';
  return '';
}

async function whatsapp(el, vigente) {
  const d = await obtener('/whatsapp');
  if (!vigente()) return;
  const r = d.resumen || {};
  const fila = (titulo, x = {}) => html`<tr><td data-label="Tipo"><b>${titulo}</b></td><td data-label="Enviados" class="num">${x.enviados || 0}</td>
    <td data-label="Entregados" class="num">${x.entregados || 0}</td><td data-label="Leídos" class="num">${x.leidos || 0}</td>
    <td data-label="No llegaron" class="num">${x.no_llegaron ? html`<span class="chip rojo">${x.no_llegaron}</span>` : 0}</td>
    <td data-label="Sin confirmar" class="num">${x.sin_confirmar || 0}</td></tr>`;
  const chip = ([clase, texto]) => html`<span class="chip ${clase}">${texto}</span>`;
  pintar(el, html`
    <div class="encabezado"><div><h1>WhatsApp</h1><p>Si los mensajes llegan a los clientes y si las plantillas de los avisos están aprobadas.</p></div></div>
    ${d.confirmacion_activa ? '' : html`<section class="tarjeta"><div class="tarjeta-cuerpo">El servidor no tiene una dirección pública configurada (TWILIO_WEBHOOK_URL), así que Twilio no puede informar si los mensajes llegan.</div></section>`}
    <section class="tarjeta" aria-labelledby="t-entregas"><div class="tarjeta-cab"><h2 id="t-entregas">Entregas de los últimos 30 días</h2></div>
      ${tabla([['Tipo', '30%'], ['Enviados', '14%'], ['Entregados', '14%'], ['Leídos', '14%'], ['No llegaron', '14%'], ['Sin confirmar', '14%']],
        [fila('Avisos de caso', r.aviso), fila('Respuestas del asistente', r.respuesta)], '')}
      <p class="tarjeta-cuerpo" style="margin:0;font-size:12px;color:var(--suave)">«Entregados» incluye los leídos. Solo cuentan los mensajes enviados desde que el panel registra las entregas.</p></section>
    <section class="tarjeta" aria-labelledby="t-plantillas"><div class="tarjeta-cab"><h2 id="t-plantillas">Plantillas de los avisos</h2></div>
      ${tabla([['Aviso', '24%'], ['Plantilla', '40%'], ['Estado en Meta', '18%'], ['Categoría', '18%']], (d.plantillas || []).map(p => {
        const nota = notaPlantilla(p);
        return html`<tr><td data-label="Aviso"><b>${p.aviso}</b><span class="sec"><code>${p.variable}</code></span></td>
          <td data-label="Plantilla">${p.nombre ? html`<b>${p.nombre}</b>${p.idioma ? html` <span class="sec">${p.idioma}</span>` : ''}` : '—'}
            ${p.texto ? html`<p class="texto-plantilla">${p.texto}</p>` : ''}${nota ? html`<span class="sec">${nota}</span>` : ''}</td>
          <td data-label="Estado en Meta">${chip(equipoApagado(p) && p.estado === 'sin_configurar' ? ['gris', 'Desactivado'] : ESTADO_PLANTILLA[p.estado] || ['gris', p.estado])}</td>
          <td data-label="Categoría">${p.categoria ? chip(CATEGORIA[p.categoria] || ['gris', p.categoria]) : '—'}</td></tr>`;
      }), 'No hay plantillas configuradas.')}</section>
    <section class="tarjeta" aria-labelledby="t-fallas"><div class="tarjeta-cab"><h2 id="t-fallas">Mensajes que no llegaron (30 días)</h2></div>
      ${tabla([['Fecha', '18%'], ['Cliente', '26%'], ['Mensaje', '20%'], ['Motivo', '36%']], (d.fallas || []).map(f => html`<tr>
          <td data-label="Fecha">${fmtFechaHora(f.entrega_en || f.created_at)}</td>
          <td data-label="Cliente"><a href="#/conversaciones/${encodeURIComponent(f.phone)}">${f.name || telefonoVisible(f)}</a></td>
          <td data-label="Mensaje">${f.tipo === 'aviso' && f.caso_number ? html`Aviso del caso <a href="#/casos/${encodeURIComponent(f.caso_number)}">${f.caso_number}</a>` : 'Respuesta del asistente'}</td>
          <td data-label="Motivo">${motivoEntrega(f.entrega_error)}</td></tr>`), 'Todos los mensajes llegaron.')}</section>`);
}

export async function mostrar(el, { m, vigente }) {
  const seccion = m[1];
  if (seccion === 'whatsapp') return whatsapp(el, vigente);
  if (seccion === 'servicios') return servicios(el, vigente);
  if (seccion === 'faq') return faq(el, vigente);
  if (seccion === 'usuarios') return usuarios(el, vigente);
  return equipo(el, vigente);
}
