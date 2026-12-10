// src/routes/estaticos.js — Archivos del panel livianos y rápidos.
//
// · Al arrancar, los archivos de src/public se leen una vez y se guardan en memoria ya comprimidos
//   (brotli y gzip): cada petición solo elige la versión que acepta el navegador.
// · La «versión» es una huella del contenido. La página del panel pide /static/v/<versión>/…, que el
//   navegador guarda un año sin volver a preguntar; al desplegar cambia la versión y se descarga lo nuevo.
// · La página /admin no se guarda (no-cache) y anuncia todos sus módulos (modulepreload), así el
//   navegador los pide a la vez en lugar de uno tras otro.
// · Las respuestas JSON del panel grandes también se comprimen (comprimirJson).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const TIPOS = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon',
};
const COMPRIMIBLE = /\.(html|js|css|json|svg|txt)$/i;
const MAX_EN_MEMORIA = 2 * 1024 * 1024;   // archivos más grandes no se precargan
const UN_ANO = 'public, max-age=31536000, immutable';

function listar(dir, base = '') {
  return fs.readdirSync(path.join(dir, base), { withFileTypes: true }).flatMap(e => {
    const rel = base ? `${base}/${e.name}` : e.name;
    return e.isDirectory() ? listar(dir, rel) : [rel];
  });
}

function comprimido(cuerpo) {
  return {
    br: zlib.brotliCompressSync(cuerpo, { params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: cuerpo.length } }),
    gzip: zlib.gzipSync(cuerpo, { level: 9 }),
  };
}

function entrada(rel, cuerpo) {
  const e = {
    tipo: TIPOS[path.extname(rel).toLowerCase()] || 'application/octet-stream',
    cuerpo,
    etag: '"' + crypto.createHash('sha1').update(cuerpo).digest('base64url').slice(0, 16) + '"',
  };
  if (COMPRIMIBLE.test(rel) && cuerpo.length > 512) Object.assign(e, comprimido(cuerpo));
  return e;
}

// Elige brotli, gzip o sin comprimir según lo que acepte el navegador
function codificacion(req, e) {
  const acepta = String(req.headers['accept-encoding'] || '');
  if (e.br && /\bbr\b/.test(acepta)) return 'br';
  if (e.gzip && /\bgzip\b/.test(acepta)) return 'gzip';
  return null;
}

function enviar(req, res, e, cache) {
  res.setHeader('Content-Type', e.tipo);
  res.setHeader('Cache-Control', cache);
  res.setHeader('ETag', e.etag);
  if (e.br || e.gzip) res.setHeader('Vary', 'Accept-Encoding');
  if (req.headers['if-none-match'] === e.etag) { res.statusCode = 304; return res.end(); }
  const cod = codificacion(req, e);
  const cuerpo = cod ? e[cod] : e.cuerpo;
  if (cod) res.setHeader('Content-Encoding', cod);
  res.setHeader('Content-Length', cuerpo.length);
  res.end(req.method === 'HEAD' ? undefined : cuerpo);
}

function crearEstaticos(dirPublico) {
  const archivos = new Map();
  const huella = crypto.createHash('sha256');
  for (const rel of listar(dirPublico).sort()) {
    const ruta = path.join(dirPublico, rel);
    if (fs.statSync(ruta).size > MAX_EN_MEMORIA) continue;
    const cuerpo = fs.readFileSync(ruta);
    huella.update(rel).update(cuerpo);
    archivos.set('/' + rel, entrada(rel, cuerpo));
  }
  const version = huella.digest('hex').slice(0, 10);
  const prefijo = `/static/v/${version}`;

  // Página del panel: rutas con versión y todos los módulos anunciados de una vez
  const modulos = [...archivos.keys()].filter(r => r.startsWith('/admin/js/') && r.endsWith('.js'));
  const precarga = modulos.map(r => `<link rel="modulepreload" href="${prefijo}${r}">`).join('\n');
  const htmlAdmin = String(fs.readFileSync(path.join(dirPublico, 'admin.html')))
    .replace(/(src|href)="\/static\//g, `$1="${prefijo}/`)
    .replace('</head>', `${precarga}\n</head>`);
  const paginaAdmin = entrada('admin.html', Buffer.from(htmlAdmin));

  return {
    version,
    // /static/v/<versión>/… — se guarda un año (si la versión es vieja, se entrega lo actual sin guardarlo)
    conVersion(req, res, next) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const m = /^\/([0-9a-f]{10})(\/.*)$/.exec(req.path);
      const e = m && archivos.get(m[2]);
      if (!e) return next();
      return enviar(req, res, e, m[1] === version ? UN_ANO : 'no-cache');
    },
    // /static/… sin versión (enlaces antiguos): comprimido, y el navegador confirma si cambió
    sinVersion(req, res, next) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const e = archivos.get(req.path);
      return e ? enviar(req, res, e, 'no-cache') : next();
    },
    paginaAdmin(req, res) { enviar(req, res, paginaAdmin, 'no-cache'); },
  };
}

// Comprime las respuestas JSON de más de 1 KB (listas de casos, indicadores, conversaciones)
function comprimirJson(req, res, next) {
  const acepta = String(req.headers['accept-encoding'] || '');
  const br = /\bbr\b/.test(acepta), gzip = /\bgzip\b/.test(acepta);
  if (!br && !gzip) return next();
  const json = res.json.bind(res);
  res.json = cuerpo => {
    const texto = JSON.stringify(cuerpo);
    if (texto === undefined || texto.length < 1024) return json(cuerpo);
    const datos = br
      ? zlib.brotliCompressSync(texto, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: texto.length } })
      : zlib.gzipSync(texto, { level: 6 });
    res.setHeader('Content-Encoding', br ? 'br' : 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.type('application/json');
    return res.send(datos);
  };
  next();
}

module.exports = { crearEstaticos, comprimirJson };
