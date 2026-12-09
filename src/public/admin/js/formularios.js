// Formularios en diálogo: caso (nuevo/editar), cambio de etapa, pago, atención de una solicitud y evidencia.
import { crear, actualizar, obtener } from './api.js';
import { html, abrirDialogo, confirmar, leerCampos, conEspera, aviso, avisoNotificacion, leerResumen, telefonoVisible, icono } from './ui.js';
import { cargarCatalogos, etapas, pagos, tecnicos, sintomas, opciones, nombreEtapa, nombrePago } from './catalogos.js';

const MAX_EVIDENCIA = 5 * 1024 * 1024;

// Cuerpo completo para PUT /casos/:num (el servidor reemplaza todos los campos)
export const cuerpoCaso = (c, cambios = {}) => ({
  technician: c.technician || 'Sin asignar', status: c.status, description: c.description || '', device: c.device || '',
  resumen: c.resumen || '', pago: c.pago || null, name: c.name || '', ticket_number: c.ticket_number || null, phone: c.phone || '', ...cambios,
});

// ¿Pasar de una etapa a otra es avanzar? (espejo de la regla del servidor)
function esAvance(desde, hacia) {
  const lista = etapas();
  const orden = Object.fromEntries(lista.map(e => [e.nombre, Number(e.orden) || 0]));
  if (!(hacia in orden)) return false;
  const base = desde in orden ? orden[desde] : Math.min(...lista.map(e => Number(e.orden) || 0), 0);
  return orden[hacia] > base;
}
const textoReglaPago = 'Para avanzar de etapa, el pago debe estar registrado como «Pagado». Si no, el sistema rechazará el cambio.';

function selectTecnico(actual) {
  const a = actual && actual !== 'Sin asignar' ? actual : '';
  return html`<option value="Sin asignar">Sin asignar</option>${opciones(tecnicos(), a, { valor: 'nombre', texto: 'nombre' })}`;
}

function campoEvidencia(caso) {
  return html`<div class="campo"><span class="etiqueta">Comprobante de pago</span>
    <div class="adjunto">${icono('clip')}<div><b data-ev-nombre>${caso && caso.evidencia_nombre ? caso.evidencia_nombre : 'Sin archivo'}</b><br>PDF, JPG o PNG · máximo 5 MB</div>
      ${caso && caso.evidencia_nombre ? html`<button type="button" class="btn btn-chico" data-ver-ev>Ver</button>` : ''}
      <label class="btn btn-chico">Adjuntar<input type="file" accept=".pdf,.jpg,.jpeg,.png" data-archivo hidden></label></div></div>`;
}

function leerArchivo(input) {
  const f = input && input.files && input.files[0];
  if (!f) return Promise.resolve(null);
  if (f.size > MAX_EVIDENCIA) return Promise.reject(new Error('El archivo supera los 5 MB.'));
  return new Promise((ok, mal) => {
    const r = new FileReader();
    r.onload = () => ok({ base64: String(r.result).split(',')[1], nombre: f.name, tipo: f.type });
    r.onerror = () => mal(new Error('No se pudo leer el archivo.'));
    r.readAsDataURL(f);
  });
}

function conectarEvidencia(d, caso) {
  const input = d.querySelector('[data-archivo]');
  input.addEventListener('change', () => {
    const f = input.files[0]; if (!f) return;
    if (f.size > MAX_EVIDENCIA) { aviso('El archivo supera los 5 MB.', 'error'); input.value = ''; return; }
    d.querySelector('[data-ev-nombre]').textContent = f.name;
  });
  const ver = d.querySelector('[data-ver-ev]');
  if (ver) ver.addEventListener('click', () => verEvidencia(caso.caso_number));
}

// ── Caso: nuevo o editar ──────────────────────────────────
export async function abrirFormularioCaso({ caso = null, base = {}, alGuardar } = {}) {
  await cargarCatalogos();
  const c = caso || base;
  const nuevo = !caso;
  const etapaActual = nuevo ? (etapas()[0] || {}).nombre : c.status;
  const d = abrirDialogo({
    titulo: nuevo ? 'Nuevo caso' : `Editar ${c.caso_number}`, clase: 'ancho',
    cuerpo: html`<form data-form novalidate>
      <div class="fila-campos">
        <div class="campo"><label for="fc-name">Cliente</label><input id="fc-name" name="name" type="text" value="${c.name || ''}" required></div>
        <div class="campo"><label for="fc-phone">Celular de contacto</label><input id="fc-phone" name="phone" type="tel" value="${c.phone || ''}" placeholder="+51 987 654 321"></div>
      </div>
      <div class="fila-campos">
        <div class="campo"><label for="fc-device">Equipo</label><input id="fc-device" name="device" type="text" value="${c.device || ''}" placeholder="HDD Seagate 2 TB externo"></div>
        <div class="campo"><label for="fc-ticket">Solicitud de origen</label><input id="fc-ticket" name="ticket_number" type="text" value="${c.ticket_number || ''}" placeholder="RTD-0001"></div>
      </div>
      <div class="campo"><label for="fc-resumen">Síntoma o resumen</label>
        <input id="fc-resumen" name="resumen" type="text" list="fc-sintomas" value="${c.resumen || ''}" placeholder="Elija de la lista o escriba">
        <datalist id="fc-sintomas">${sintomas().map(s => html`<option value="${s.nombre}">`)}</datalist></div>
      <div class="fila-campos">
        <div class="campo"><label for="fc-tec">Técnico</label><select id="fc-tec" name="technician">${selectTecnico(c.technician)}</select></div>
        <div class="campo"><label for="fc-status">Etapa</label><select id="fc-status" name="status">${opciones(etapas(), etapaActual)}</select></div>
        <div class="campo"><label for="fc-pago">Pago</label><select id="fc-pago" name="pago">${opciones(pagos(), c.pago || '', { vacio: 'Sin registrar' })}</select></div>
      </div>
      <div class="aviso ambar" data-regla hidden>${textoReglaPago}</div>
      <div class="campo" style="margin-top:14px"><label for="fc-desc">Diagnóstico y seguimiento</label><textarea id="fc-desc" name="description">${c.description || ''}</textarea></div>
      ${campoEvidencia(nuevo ? null : c)}
    </form>`,
    pie: html`<button type="button" class="btn" data-cerrar>Cancelar</button><button type="button" class="btn btn-p" data-guardar>${nuevo ? 'Crear caso' : 'Guardar cambios'}</button>`,
  });
  const form = d.querySelector('[data-form]');
  const regla = d.querySelector('[data-regla]');
  const revisarRegla = () => {
    const v = leerCampos(form);
    regla.hidden = !(esAvance(nuevo ? (etapas()[0] || {}).nombre : c.status, v.status) && v.pago !== 'pagado');
  };
  form.addEventListener('change', revisarRegla); revisarRegla();
  conectarEvidencia(d, c);

  const boton = d.querySelector('[data-guardar]');
  boton.addEventListener('click', () => conEspera(boton, async () => {
    const v = leerCampos(form);
    if (!v.name) { aviso('Escriba el nombre del cliente.', 'error'); d.querySelector('#fc-name').focus(); return; }
    const datos = { ...v, pago: v.pago || null, ticket_number: v.ticket_number ? v.ticket_number.toUpperCase() : null };
    try {
      const evidencia = await leerArchivo(d.querySelector('[data-archivo]'));
      let r;
      if (nuevo) {
        try { r = await crear('/casos', datos); }
        catch (e) {
          if (e.status !== 409) throw e;
          const seguir = await confirmar({ titulo: 'La solicitud ya tiene un caso', mensaje: `${e.message} ¿Quiere crear otro caso para la misma solicitud?`, accion: 'Crear otro caso' });
          if (!seguir) return;
          r = await crear('/casos', { ...datos, confirmar_duplicado: true });
        }
      } else {
        r = await actualizar('/casos/' + encodeURIComponent(c.caso_number), cuerpoCaso(c, datos));
      }
      const numero = nuevo ? r.caso_number : c.caso_number;
      if (evidencia) await crear(`/casos/${encodeURIComponent(numero)}/evidencia`, evidencia);
      d.close();
      avisoNotificacion(nuevo ? `Caso ${numero} creado` : 'Cambios guardados', r.notificacion);
      if (alGuardar) alGuardar(numero);
    } catch (e) { aviso(e.message, 'error'); }
  }));
}

// ── Cambiar etapa ─────────────────────────────────────────
export async function abrirCambioEtapa(caso, alGuardar) {
  await cargarCatalogos();
  const d = abrirDialogo({
    titulo: `Cambiar etapa de ${caso.caso_number}`, clase: 'angosto',
    cuerpo: html`<div class="campo"><label for="ce-status">Nueva etapa</label><select id="ce-status">${opciones(etapas(), caso.status)}</select></div>
      <div class="aviso ambar" data-regla hidden>${textoReglaPago} El pago de este caso está como «${nombrePago(caso.pago)}».</div>
      <p class="sec" style="color:var(--suave);font-size:13px;margin:12px 0 0">Si la etapa cambia, el cliente recibe el aviso por WhatsApp.</p>`,
    pie: html`<button type="button" class="btn" data-cerrar>Cancelar</button><button type="button" class="btn btn-p" data-guardar>Cambiar etapa</button>`,
  });
  const sel = d.querySelector('#ce-status'), regla = d.querySelector('[data-regla]');
  const revisar = () => { regla.hidden = !(esAvance(caso.status, sel.value) && caso.pago !== 'pagado'); };
  sel.addEventListener('change', revisar); revisar();
  const boton = d.querySelector('[data-guardar]');
  boton.addEventListener('click', () => conEspera(boton, async () => {
    if (sel.value === caso.status) { d.close(); return; }
    try {
      const r = await actualizar('/casos/' + encodeURIComponent(caso.caso_number), cuerpoCaso(caso, { status: sel.value }));
      d.close();
      avisoNotificacion(`Etapa cambiada a «${nombreEtapa(sel.value)}»`, r.notificacion);
      if (alGuardar) alGuardar();
    } catch (e) { aviso(e.message, 'error'); }
  }));
}

// ── Registrar pago ────────────────────────────────────────
export async function abrirPago(caso, alGuardar) {
  await cargarCatalogos();
  const d = abrirDialogo({
    titulo: `Pago de ${caso.caso_number}`, clase: 'angosto',
    cuerpo: html`<div class="campo"><label for="pg-pago">Estado del pago</label><select id="pg-pago">${opciones(pagos(), caso.pago || '', { vacio: 'Sin registrar' })}</select></div>
      ${campoEvidencia(caso)}`,
    pie: html`<button type="button" class="btn" data-cerrar>Cancelar</button><button type="button" class="btn btn-p" data-guardar>Guardar pago</button>`,
  });
  conectarEvidencia(d, caso);
  const boton = d.querySelector('[data-guardar]');
  boton.addEventListener('click', () => conEspera(boton, async () => {
    try {
      const pago = d.querySelector('#pg-pago').value || null;
      const evidencia = await leerArchivo(d.querySelector('[data-archivo]'));
      if (pago !== (caso.pago || null)) await actualizar('/casos/' + encodeURIComponent(caso.caso_number), cuerpoCaso(caso, { pago }));
      if (evidencia) await crear(`/casos/${encodeURIComponent(caso.caso_number)}/evidencia`, evidencia);
      d.close(); aviso('Pago guardado');
      if (alGuardar) alGuardar();
    } catch (e) { aviso(e.message, 'error'); }
  }));
}

// ── Ver comprobante ───────────────────────────────────────
export async function verEvidencia(numero) {
  try {
    const ev = await obtener(`/casos/${encodeURIComponent(numero)}/evidencia`);
    // Solo se muestran imágenes y PDF; cualquier otro tipo solo se ofrece para descargar
    const tipo = /^(image\/(png|jpe?g|gif|webp)|application\/pdf)$/i.test(ev.tipo || '') ? ev.tipo : (ev.tipo ? 'application/octet-stream' : 'image/jpeg');
    const url = `data:${tipo};base64,${ev.base64}`;
    const esPdf = tipo === 'application/pdf';
    const esImagen = tipo.startsWith('image/');
    abrirDialogo({
      titulo: `Comprobante · ${ev.nombre || numero}`, clase: 'ancho',
      cuerpo: esPdf ? html`<embed src="${url}" type="application/pdf" style="width:100%;height:65vh">`
        : esImagen ? html`<img src="${url}" alt="Comprobante de pago del caso ${numero}" style="max-width:100%;border-radius:8px;display:block;margin:0 auto">`
        : html`<p style="margin:0">Este archivo no se puede mostrar aquí. Descárguelo para abrirlo.</p>`,
      pie: html`<a class="btn" href="${url}" download="${ev.nombre || 'comprobante'}">Descargar</a><button type="button" class="btn btn-p" data-cerrar>Cerrar</button>`,
    });
  } catch (_) { aviso('Este caso no tiene comprobante adjunto.', 'error'); }
}

// ── Atender una solicitud (ticket) ────────────────────────
export function abrirSolicitud(t, alGuardar) {
  const r = leerResumen(t.summary);
  const d = abrirDialogo({
    titulo: `Solicitud ${t.ticket_number}`, clase: 'ancho',
    cuerpo: html`
      <div class="aviso info" style="margin-bottom:16px"><b>Lo que registró el asistente</b><br>
        ${r.libre ? r.libre : html`Equipo: ${r.dispositivo || '—'} · Problema: ${r.problema || '—'} · Urgencia: ${r.urgencia || '—'}`}<br>
        WhatsApp: ${telefonoVisible(t)}</div>
      <form data-form>
        <div class="fila-campos">
          <div class="campo"><label for="fs-name">Nombre del cliente</label><input id="fs-name" name="name" type="text" value="${t.name || ''}"></div>
          <div class="campo"><label for="fs-email">Correo</label><input id="fs-email" name="email" type="email" value="${t.email || ''}"></div>
          <div class="campo"><label for="fs-cel">Celular de contacto</label><input id="fs-cel" name="contact_phone" type="tel" value="${t.contact_phone || ''}" placeholder="+51 987 654 321"></div>
        </div>
        <div class="campo"><label for="fs-acuerdo">Acuerdo con el cliente</label>
          <textarea id="fs-acuerdo" name="acuerdo" placeholder="Diagnóstico inicial, precio acordado, plazo y condiciones">${t.acuerdo || ''}</textarea>
          <small>Si luego crea el caso, este texto pasa al diagnóstico y seguimiento.</small></div>
        <div class="campo" style="max-width:260px"><label for="fs-status">Estado de la solicitud</label>
          <select id="fs-status" name="status">${['abierto', 'en_proceso', 'cerrado'].map(s => html`<option value="${s}" ${t.status === s ? html`selected` : ''}>${{ abierto: 'Abierta', en_proceso: 'En proceso', cerrado: 'Cerrada' }[s]}</option>`)}</select></div>
      </form>`,
    pie: html`${t.caso_number
      ? html`<a class="btn izq" href="#/casos/${encodeURIComponent(t.caso_number)}" data-cerrar>Ver caso ${t.caso_number}</a>`
      : html`<button type="button" class="btn izq" data-crear-caso>Guardar y crear caso</button>`}
      <button type="button" class="btn" data-cerrar>Cancelar</button><button type="button" class="btn btn-p" data-guardar>Guardar</button>`,
  });
  const form = d.querySelector('[data-form]');
  const guardar = async () => {
    const v = leerCampos(form);
    await actualizar('/tickets/' + encodeURIComponent(t.ticket_number), { ...v, contact_phone: v.contact_phone || null });
    return v;
  };
  const boton = d.querySelector('[data-guardar]');
  boton.addEventListener('click', () => conEspera(boton, async () => {
    try { await guardar(); d.close(); aviso('Solicitud guardada'); if (alGuardar) alGuardar(); }
    catch (e) { aviso(e.message, 'error'); }
  }));
  const bCaso = d.querySelector('[data-crear-caso]');
  if (bCaso) bCaso.addEventListener('click', () => conEspera(bCaso, async () => {
    try {
      const v = await guardar();
      d.close();
      if (alGuardar) alGuardar();
      abrirFormularioCaso({ base: baseCasoDesdeSolicitud({ ...t, ...v }), alGuardar: num => { location.hash = '#/casos/' + encodeURIComponent(num); } });
    } catch (e) { aviso(e.message, 'error'); }
  }));
}

// Datos iniciales de un caso a partir de una solicitud
export function baseCasoDesdeSolicitud(t) {
  const r = leerResumen(t.summary);
  const cel = t.contact_phone || (/^whatsapp:(\+\d+)$/.exec(t.phone || '') || [])[1] || t.phone || '';
  return { ticket_number: t.ticket_number, name: t.name || '', phone: cel, device: r.dispositivo, resumen: r.problema, description: t.acuerdo || '' };
}
