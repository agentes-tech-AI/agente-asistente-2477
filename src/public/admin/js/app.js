// Panel Recupero 24/7 — arranque, ingreso, menú y navegación por rutas (#/…)
import { ingresar, alExpirarSesion, cerrarSesion, restaurarSesion, diagnostico, obtener, usuarioActual } from './api.js';
import { aviso, html, pintar } from './ui.js';
import { cargarCatalogos, olvidarCatalogos } from './catalogos.js';
import { abrirFormularioCaso } from './formularios.js';
import { abrirBuscador } from './buscador.js';
import * as inicio from './vistas/inicio.js';
import * as solicitudes from './vistas/solicitudes.js';
import * as casos from './vistas/casos.js';
import * as caso from './vistas/caso.js';
import * as conversaciones from './vistas/conversaciones.js';
import * as configuracion from './vistas/configuracion.js';

const RUTAS = [
  { patron: /^\/inicio$/, seccion: 'inicio', vista: inicio },
  { patron: /^\/solicitudes$/, seccion: 'solicitudes', vista: solicitudes },
  { patron: /^\/casos$/, seccion: 'casos', vista: casos },
  { patron: /^\/casos\/([^/]+)$/, seccion: 'casos', vista: caso },
  { patron: /^\/conversaciones(?:\/(.+))?$/, seccion: 'conversaciones', vista: conversaciones },
  { patron: /^\/configuracion\/(servicios|faq|equipo|usuarios|whatsapp)$/, seccion: m => 'configuracion/' + m[1], vista: configuracion },
];

// Título fijo de la pestaña del navegador, en todas las pantallas
const TITULO = 'Panel Admin, laboratorio 24/7';
const $ = id => document.getElementById(id);
let navegacion = 0;

// ── Ingreso ───────────────────────────────────────────────
function estadoIngreso(texto, tipo) {
  const e = $('ingreso-estado');
  e.textContent = texto; e.className = 'ingreso-estado ' + tipo; e.hidden = !texto;
}

async function alIngresar(ev) {
  ev.preventDefault();
  const nombre = $('usuario').value.trim();
  const clave = $('clave').value;
  if (!nombre || !clave) { estadoIngreso('Escriba su usuario y su contraseña.', 'error'); return; }
  estadoIngreso('Verificando…', 'info');
  $('ingreso-diag').hidden = true;
  const boton = ev.submitter || $('form-ingreso').querySelector('button[type=submit]');
  boton.disabled = true;
  try {
    const u = await ingresar(nombre, clave);
    $('clave').value = '';
    estadoIngreso('', 'info');
    entrar(u);
  } catch (e) {
    estadoIngreso(e.message, 'error');
    $('clave').select();
    if (e.diagnosticar) {
      const ping = await diagnostico();
      const d = $('ingreso-diag');
      d.textContent = ping
        ? `Servidor: disponible · Clave del panel: ${ping.hasKey ? 'configurada' : 'no configurada'} · Base de datos: ${ping.db ? 'configurada' : 'sin configurar'}`
        : 'Servidor: no responde';
      d.hidden = false;
    }
  } finally { boton.disabled = false; }
}

// Muestra el panel para el usuario que ingresó. Los catálogos se piden aquí y cada vista los espera
// (cargarCatalogos reutiliza la petición en curso), así la primera pantalla no espera de más.
function entrar(u) {
  pintarUsuario(u);
  $('ingreso').hidden = true;
  $('app').hidden = false;
  cargarCatalogos(true);
  if (!location.hash || location.hash === '#') location.hash = '#/inicio';
  else mostrarRuta();
  derivacionesVistas = null;
  actualizarContadores();
  // Cada minuto se revisa si alguien espera a una persona (consulta liviana; en pestañas ocultas no se pide)
  clearInterval(revisionPeriodica);
  revisionPeriodica = setInterval(() => { if (!document.hidden) actualizarContadores(); }, 60000);
}

function pintarUsuario(u) {
  const nombre = [u.nombres, u.apellidos].filter(Boolean).join(' ') || u.usuario;
  const iniciales = ((u.nombres || '')[0] || '') + ((u.apellidos || '')[0] || (u.nombres || '').split(/\s+/)[1]?.[0] || '');
  $('pie-avatar').textContent = (iniciales || u.usuario.slice(0, 2)).toUpperCase();
  $('pie-nombre').textContent = nombre;
  $('pie-detalle').textContent = [u.rol === 'admin' ? 'Administrador' : 'Usuario', u.ubicacion].filter(Boolean).join(' · ');
  $('menu-usuarios').hidden = u.rol !== 'admin';
}

// Con «Salir» el siguiente ingreso empieza en Inicio; si la sesión venció, se vuelve a la misma pantalla
function salir({ conservarRuta = false } = {}) {
  clearInterval(revisionPeriodica);
  cerrarSesion();
  if (!conservarRuta) { history.replaceState(null, '', location.pathname + location.search); $('usuario').value = ''; }
  document.title = TITULO;
  olvidarCatalogos();
  $('app').hidden = true;
  $('ingreso').hidden = false;
  $('contenido').innerHTML = '';
  $('usuario').focus();
}

// ── Navegación ────────────────────────────────────────────
function leerRuta() {
  const h = location.hash.replace(/^#/, '') || '/inicio';
  const [ruta, qs] = h.split('?');
  return { ruta, params: new URLSearchParams(qs || '') };
}

async function mostrarRuta() {
  if ($('app').hidden) return;
  const { ruta, params } = leerRuta();
  const r = RUTAS.find(x => x.patron.test(ruta));
  if (!r) { location.hash = '#/inicio'; return; }
  const m = ruta.match(r.patron);
  const seccion = typeof r.seccion === 'function' ? r.seccion(m) : r.seccion;
  document.querySelectorAll('.menu a').forEach(a => {
    if (a.dataset.seccion === seccion) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  cerrarMenu();
  const id = ++navegacion;
  const contenedor = $('contenido');
  pintar(contenedor, html`<div class="cargando">Cargando…</div>`);
  try {
    await r.vista.mostrar(contenedor, { m, params, vigente: () => id === navegacion });
    if (id !== navegacion) return;
    const titulo = contenedor.querySelector('h1');
    document.title = TITULO;
    if (titulo) { titulo.tabIndex = -1; titulo.focus({ preventScroll: true }); }
    window.scrollTo(0, 0);
  } catch (e) {
    if (id !== navegacion || e.status === 401) return;
    pintar(contenedor, html`<div class="tarjeta"><div class="vacio"><b>No se pudo cargar esta sección.</b><br>${e.message}<br><br>
      <button type="button" class="btn" data-reintentar>Reintentar</button></div></div>`);
    contenedor.querySelector('[data-reintentar]').addEventListener('click', mostrarRuta);
  }
}

// Contadores del menú (consulta liviana, no las estadísticas completas): solicitudes sin atender y
// clientes que esperan a una persona. Si llega un pedido nuevo de especialista, se avisa en pantalla.
let revisionPeriodica = null;
let derivacionesVistas = null;
function pintarCuenta(id, n, etiqueta) {
  const el = $(id);
  el.textContent = n; el.hidden = !n;
  el.setAttribute('aria-label', `${n} ${etiqueta}`);
}
async function actualizarContadores() {
  try {
    const c = await obtener('/contadores');
    const esperan = c.derivaciones_pendientes || 0;
    pintarCuenta('cuenta-solicitudes', c.solicitudes_sin_atender || 0, 'sin atender');
    pintarCuenta('cuenta-conversaciones', esperan, esperan === 1 ? 'cliente espera a una persona' : 'clientes esperan a una persona');
    if (derivacionesVistas !== null && esperan > derivacionesVistas) {
      aviso(esperan - derivacionesVistas === 1 ? 'Un cliente pidió hablar con una persona. Véalo en Inicio.' : `${esperan - derivacionesVistas} clientes piden hablar con una persona. Véalos en Inicio.`);
    }
    derivacionesVistas = esperan;
  } catch (_) { /* sin contador */ }
}

// ── Menú en móvil ─────────────────────────────────────────
function abrirMenu() { $('app').classList.add('menu-abierto'); $('btn-menu').setAttribute('aria-expanded', 'true'); $('lateral').querySelector('a').focus(); }
function cerrarMenu() { $('app').classList.remove('menu-abierto'); $('btn-menu').setAttribute('aria-expanded', 'false'); }

document.addEventListener('DOMContentLoaded', async () => {
  const logo = $('logo-ingreso');
  if (logo.complete && !logo.naturalWidth) logo.hidden = true;
  else logo.addEventListener('error', () => { logo.hidden = true; });
  $('form-ingreso').addEventListener('submit', alIngresar);
  $('btn-salir').addEventListener('click', () => salir());
  $('btn-menu').addEventListener('click', () => ($('app').classList.contains('menu-abierto') ? cerrarMenu() : abrirMenu()));
  $('app').addEventListener('click', e => { if (e.target === $('app')) cerrarMenu(); });
  $('btn-buscar').addEventListener('click', abrirBuscador);
  $('btn-nuevo-caso').addEventListener('click', () => abrirFormularioCaso({ alGuardar: num => { location.hash = '#/casos/' + encodeURIComponent(num); } }));
  window.addEventListener('hashchange', mostrarRuta);
  // Las vistas avisan cuando cambian datos que afectan al contador del menú
  document.addEventListener('panel:cambio', actualizarContadores);
  document.addEventListener('panel:usuario', () => { if (usuarioActual()) pintarUsuario(usuarioActual()); });
  document.addEventListener('keydown', e => {
    if ($('app').hidden) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); abrirBuscador(); }
    if (e.key === 'Escape' && $('app').classList.contains('menu-abierto')) cerrarMenu();
  });
  alExpirarSesion(() => { if (!$('app').hidden) { salir({ conservarRuta: true }); estadoIngreso('La sesión venció. Ingrese de nuevo.', 'error'); } });
  window.addEventListener('unhandledrejection', e => { if (e.reason && e.reason.status !== 401) aviso(e.reason.message || 'Error inesperado', 'error'); });

  // Al recargar la página se retoma la sesión, si sigue vigente
  const u = await restaurarSesion();
  if (u) entrar(u);
  else { $('ingreso').hidden = false; $('usuario').focus(); }
});
