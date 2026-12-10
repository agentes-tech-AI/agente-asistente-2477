// Pruebas de los archivos del panel (src/routes/estaticos.js): compresión, versión en la ruta, caché,
// página /admin con módulos anunciados y compresión de las respuestas JSON. No necesitan base de datos.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const express = require('express');
const { crearEstaticos, comprimirJson } = require('../src/routes/estaticos');

const PUBLICO = path.join(__dirname, '..', 'src', 'public');
let servidor = null, puerto = 0, est = null;

before(async () => {
  est = crearEstaticos(PUBLICO);
  const app = express();
  app.use('/static/v', est.conVersion);
  app.use('/static', est.sinVersion);
  app.get('/admin', est.paginaAdmin);
  app.get('/api/grande', comprimirJson, (req, res) => res.json({ filas: Array.from({ length: 200 }, (_, i) => ({ i, texto: 'Caso de prueba ' + i })) }));
  app.get('/api/chica', comprimirJson, (req, res) => res.json({ ok: true }));
  await new Promise(ok => { servidor = app.listen(0, ok); });
  puerto = servidor.address().port;
});
after(() => new Promise(ok => servidor.close(ok)));

// Petición «cruda» para ver los bytes y las cabeceras tal como llegan
function pedir(ruta, cabeceras = {}) {
  return new Promise((ok, mal) => {
    http.get({ host: '127.0.0.1', port: puerto, path: ruta, headers: cabeceras }, r => {
      const partes = [];
      r.on('data', p => partes.push(p));
      r.on('end', () => ok({ status: r.statusCode, h: r.headers, cuerpo: Buffer.concat(partes) }));
    }).on('error', mal);
  });
}
const leer = rel => fs.readFileSync(path.join(PUBLICO, rel));
const modulosDelPanel = () => {
  const lista = [];
  const recorrer = dir => fs.readdirSync(path.join(PUBLICO, dir), { withFileTypes: true })
    .forEach(e => (e.isDirectory() ? recorrer(`${dir}/${e.name}`) : e.name.endsWith('.js') && lista.push(`${dir}/${e.name}`)));
  recorrer('admin/js');
  return lista;
};

test('la página del panel usa rutas con versión, anuncia todos sus módulos y no se guarda', async () => {
  const r = await pedir('/admin');
  const pagina = r.cuerpo.toString();
  assert.equal(r.status, 200);
  assert.equal(r.h['cache-control'], 'no-cache');
  assert.match(r.h['content-type'], /text\/html/);
  assert.ok(!/(src|href)="\/static\/(?!v\/)/.test(pagina), 'no quedan rutas sin versión');
  assert.ok(pagina.includes(`src="/static/v/${est.version}/admin/js/app.js"`));
  for (const m of modulosDelPanel()) assert.ok(pagina.includes(`<link rel="modulepreload" href="/static/v/${est.version}/${m}">`), m);
});

test('la pestaña del navegador muestra el título del panel y el ícono de la empresa', async () => {
  const pagina = (await pedir('/admin')).cuerpo.toString();
  assert.ok(pagina.includes('<title>Panel Admin, laboratorio 24/7</title>'));
  const iconos = [...pagina.matchAll(/<link rel="(?:icon|apple-touch-icon)" href="([^"]+)"/g)].map(x => x[1]);
  assert.equal(iconos.length, 3, 'ícono de 32 px, de 192 px y para iPhone');
  for (const ruta of iconos) {
    const r = await pedir(ruta);
    assert.equal(r.status, 200, ruta);
    assert.match(r.h['content-type'], /image\/png/, ruta);
    assert.ok(r.cuerpo.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), `${ruta} es un PNG`);
  }
});

test('los archivos con versión llegan comprimidos y se guardan un año', async () => {
  const original = leer('admin/js/vistas/configuracion.js');
  const ruta = `/static/v/${est.version}/admin/js/vistas/configuracion.js`;
  const br = await pedir(ruta, { 'accept-encoding': 'gzip, deflate, br' });
  assert.equal(br.status, 200);
  assert.equal(br.h['content-encoding'], 'br');
  assert.match(br.h['cache-control'], /max-age=31536000, immutable/);
  assert.match(br.h['content-type'], /text\/javascript/);
  assert.equal(br.h.vary, 'Accept-Encoding');
  assert.ok(br.cuerpo.length < original.length / 2, 'pesa menos de la mitad');
  assert.deepEqual(zlib.brotliDecompressSync(br.cuerpo), original);

  const gz = await pedir(ruta, { 'accept-encoding': 'gzip' });
  assert.equal(gz.h['content-encoding'], 'gzip');
  assert.deepEqual(zlib.gunzipSync(gz.cuerpo), original);

  const plano = await pedir(ruta);
  assert.equal(plano.h['content-encoding'], undefined);
  assert.deepEqual(plano.cuerpo, original);

  const otraVez = await pedir(ruta, { 'if-none-match': br.h.etag });
  assert.equal(otraVez.status, 304);
});

test('una versión anterior o una ruta sin versión entrega lo actual sin guardarlo', async () => {
  const vieja = await pedir('/static/v/0000000000/admin/admin.css', { 'accept-encoding': 'gzip' });
  assert.equal(vieja.status, 200);
  assert.equal(vieja.h['cache-control'], 'no-cache');
  const sin = await pedir('/static/admin/admin.css');
  assert.equal(sin.status, 200);
  assert.equal(sin.h['cache-control'], 'no-cache');
  assert.deepEqual(sin.cuerpo, leer('admin/admin.css'));
  const imagen = await pedir(`/static/v/${est.version}/admin/logo-ingreso.jpg`, { 'accept-encoding': 'br' });
  assert.equal(imagen.h['content-encoding'], undefined, 'las imágenes no se recomprimen');
  assert.equal(imagen.h['content-type'], 'image/jpeg');
  assert.equal((await pedir(`/static/v/${est.version}/no-existe.js`)).status, 404);
});

test('la versión cambia cuando cambia un archivo', () => {
  const temporal = fs.mkdtempSync(path.join(require('os').tmpdir(), 'estaticos-'));
  fs.mkdirSync(path.join(temporal, 'admin', 'js'), { recursive: true });
  fs.writeFileSync(path.join(temporal, 'admin.html'), '<html><head></head><body><script type="module" src="/static/admin/js/app.js"></script></body></html>');
  fs.writeFileSync(path.join(temporal, 'admin', 'js', 'app.js'), 'console.log(1)');
  const antes = crearEstaticos(temporal).version;
  assert.equal(crearEstaticos(temporal).version, antes, 'mismo contenido, misma versión');
  fs.writeFileSync(path.join(temporal, 'admin', 'js', 'app.js'), 'console.log(2)');
  assert.notEqual(crearEstaticos(temporal).version, antes);
  fs.rmSync(temporal, { recursive: true, force: true });
});

test('cada import de los módulos del panel apunta a un archivo que existe', () => {
  for (const m of modulosDelPanel()) {
    const texto = leer(m).toString();
    for (const [, destino] of texto.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)) {
      assert.ok(destino.startsWith('.'), `${m}: import relativo (${destino})`);
      assert.ok(fs.existsSync(path.join(PUBLICO, path.dirname(m), destino)), `${m} importa ${destino}, que no existe`);
    }
  }
});

test('las respuestas JSON grandes se comprimen y las chicas no', async () => {
  const grande = await pedir('/api/grande', { 'accept-encoding': 'gzip, br' });
  assert.equal(grande.h['content-encoding'], 'br');
  assert.match(grande.h['content-type'], /application\/json/);
  assert.equal(JSON.parse(zlib.brotliDecompressSync(grande.cuerpo)).filas.length, 200);
  const gz = await pedir('/api/grande', { 'accept-encoding': 'gzip' });
  assert.equal(JSON.parse(zlib.gunzipSync(gz.cuerpo)).filas[5].texto, 'Caso de prueba 5');
  const sin = await pedir('/api/grande');
  assert.equal(JSON.parse(sin.cuerpo).filas.length, 200);
  const chica = await pedir('/api/chica', { 'accept-encoding': 'gzip, br' });
  assert.equal(chica.h['content-encoding'], undefined);
  assert.deepEqual(JSON.parse(chica.cuerpo), { ok: true });
});
