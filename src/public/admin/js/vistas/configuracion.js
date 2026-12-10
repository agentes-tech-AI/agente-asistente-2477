// Configuración: servicios y precios, preguntas frecuentes, y equipo y catálogos (técnicos, síntomas, etapas, pagos).
import { obtener, crear, actualizar, borrar } from '../api.js';
import { html, pintar, abrirDialogo, confirmar, leerCampos, conEspera, aviso, soles, icono } from '../ui.js';
import { cargarCatalogos } from '../catalogos.js';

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
        : html`<input id="${id}" name="${c.nombre}" type="${c.tipo || 'text'}" value="${v}" ${c.bloqueado ? html`disabled` : ''} ${c.paso ? html`step="${c.paso}"` : ''}>`;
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
  const { items: lista, aviso: problema } = await obtener('/faq', { conAviso: true });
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
    ${problema ? html`<div class="aviso error" style="margin-bottom:16px">${problema}</div>` : ''}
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

export async function mostrar(el, { m, vigente }) {
  const seccion = m[1];
  if (seccion === 'servicios') return servicios(el, vigente);
  if (seccion === 'faq') return faq(el, vigente);
  return equipo(el, vigente);
}
