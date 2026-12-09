// Panel Recupero 24/7 — arranque, ingreso, menú y navegación por rutas (#/…)
import { ingresar, alExpirarSesion, definirClave, obtener } from './api.js';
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
  { patron: /^\/configuracion\/(servicios|faq|equipo)$/, seccion: m => 'configuracion/' + m[1], vista: configuracion },
];

const $ = id => document.getElementById(id);
let navegacion = 0;

// ── Ingreso ───────────────────────────────────────────────
function estadoIngreso(texto, tipo) {
  const e = $('ingreso-estado');
  e.textContent = texto; e.className = 'ingreso-estado ' + tipo; e.hidden = !texto;
}

async function alIngresar(ev) {
  ev.preventDefault();
  const k = $('clave').value.trim();
  if (!k) { estadoIngreso('Escriba la clave de acceso.', 'error'); return; }
  estadoIngreso('Verificando…', 'info');
  $('ingreso-diag').hidden = true;
  try {
    await ingresar(k);
    $('clave').value = '';
    estadoIngreso('', 'info');
    $('ingreso').hidden = true;
    $('app').hidden = false;
    await cargarCatalogos(true);
    if (!location.hash || location.hash === '#') location.hash = '#/inicio';
    else mostrarRuta();
    actualizarContadores();
  } catch (e) {
    estadoIngreso(e.message, 'error');
    if (e.ping) {
      const d = $('ingreso-diag');
      d.textContent = `Servidor: disponible · Clave del panel: ${e.ping.hasKey ? 'configurada' : 'no configurada'} · Base de datos: ${e.ping.db ? 'configurada' : 'sin configurar'}`;
      d.hidden = false;
    }
  }
}

function salir() {
  definirClave('');
  olvidarCatalogos();
  $('app').hidden = true;
  $('ingreso').hidden = false;
  $('contenido').innerHTML = '';
  $('clave').focus();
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
    document.title = (titulo ? titulo.textContent + ' · ' : '') + 'Recupero 24/7';
    if (titulo) { titulo.tabIndex = -1; titulo.focus({ preventScroll: true }); }
    window.scrollTo(0, 0);
  } catch (e) {
    if (id !== navegacion || e.status === 401) return;
    pintar(contenedor, html`<div class="tarjeta"><div class="vacio"><b>No se pudo cargar esta sección.</b><br>${e.message}<br><br>
      <button type="button" class="btn" data-reintentar>Reintentar</button></div></div>`);
    contenedor.querySelector('[data-reintentar]').addEventListener('click', mostrarRuta);
  }
}

// Contador de solicitudes sin atender en el menú
async function actualizarContadores() {
  try {
    const s = await obtener('/stats');
    const n = (s.indicadores || {}).solicitudes_sin_atender || 0;
    const el = $('cuenta-solicitudes');
    el.textContent = n; el.hidden = !n;
    el.setAttribute('aria-label', `${n} sin atender`);
  } catch (_) { /* sin contador */ }
}

// ── Menú en móvil ─────────────────────────────────────────
function abrirMenu() { $('app').classList.add('menu-abierto'); $('btn-menu').setAttribute('aria-expanded', 'true'); $('lateral').querySelector('a').focus(); }
function cerrarMenu() { $('app').classList.remove('menu-abierto'); $('btn-menu').setAttribute('aria-expanded', 'false'); }

document.addEventListener('DOMContentLoaded', () => {
  $('form-ingreso').addEventListener('submit', alIngresar);
  $('clave').focus();
  $('btn-salir').addEventListener('click', salir);
  $('btn-menu').addEventListener('click', () => ($('app').classList.contains('menu-abierto') ? cerrarMenu() : abrirMenu()));
  $('app').addEventListener('click', e => { if (e.target === $('app')) cerrarMenu(); });
  $('btn-buscar').addEventListener('click', abrirBuscador);
  $('btn-nuevo-caso').addEventListener('click', () => abrirFormularioCaso({ alGuardar: num => { location.hash = '#/casos/' + encodeURIComponent(num); } }));
  window.addEventListener('hashchange', mostrarRuta);
  // Las vistas avisan cuando cambian datos que afectan al contador del menú
  document.addEventListener('panel:cambio', actualizarContadores);
  document.addEventListener('keydown', e => {
    if ($('app').hidden) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); abrirBuscador(); }
    if (e.key === 'Escape' && $('app').classList.contains('menu-abierto')) cerrarMenu();
  });
  alExpirarSesion(() => { if (!$('app').hidden) { salir(); estadoIngreso('La sesión no es válida. Ingrese la clave de nuevo.', 'error'); } });
  window.addEventListener('unhandledrejection', e => { if (e.reason && e.reason.status !== 401) aviso(e.reason.message || 'Error inesperado', 'error'); });
});
