// Pruebas de usuarios del panel: ingreso con usuario y contraseña, sesiones, permisos y protecciones
// del administrador principal. Necesitan PostgreSQL (ver test/apoyo-bd.js).
Object.assign(process.env, {
  NODE_ENV: 'test', REDIS_URL: '', AZURE_FOUNDRY_API_KEY: '', NOTIFICACIONES_DRY_RUN: '1',
  TWILIO_WHATSAPP_NUMBER: 'whatsapp:+10000000000', ADMIN_API_KEY: 'clave-de-prueba-panel', SESSION_SECRET: '',
});

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { iniciarBaseDePrueba } = require('./apoyo-bd');
const db = require('../src/data/database');
const adminRoutes = require('../src/routes/admin');
const ses = require('../src/services/sesiones');

const CLAVE = process.env.ADMIN_API_KEY;
let bd = null, servidor = null, base = '';
before(async () => {
  bd = await iniciarBaseDePrueba();
  if (!bd) return;
  await db.initSchema();
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRoutes);
  await new Promise(ok => { servidor = app.listen(0, ok); });
  base = `http://127.0.0.1:${servidor.address().port}/api/admin`;
});
after(async () => {
  if (servidor) await new Promise(ok => servidor.close(ok));
  if (!bd) return;
  await db.getPool().end();
  await bd.detener();
});
beforeEach(async () => {
  ses.__reiniciarIntentos();
  if (!bd) return;
  await db.execute('DELETE FROM usuarios WHERE NOT principal');
  await db.execute(`UPDATE usuarios SET usuario='admin', nombres='Administrador', apellidos='', ubicacion='', rol='admin' WHERE principal`);
});

// token: sesión (Bearer); clave: clave compartida (x-admin-key)
async function llamar(ruta, { metodo = 'GET', datos, token, clave } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (clave) headers['x-admin-key'] = clave;
  const r = await fetch(base + ruta, { method: metodo, headers, body: datos ? JSON.stringify(datos) : undefined });
  return { status: r.status, cuerpo: await r.json().catch(() => null) };
}
const ingresar = (usuario, clave) => llamar('/sesion', { metodo: 'POST', datos: { usuario, clave } });
async function sesionAdmin() { return (await ingresar('admin', CLAVE)).cuerpo.token; }
async function crearUsuario(datos, token) {
  const r = await llamar('/usuarios', { metodo: 'POST', token: token || await sesionAdmin(), datos });
  assert.equal(r.status, 200, JSON.stringify(r.cuerpo));
  return r.cuerpo.id;
}
const LUCIA = { usuario: 'lucia.ramos', nombres: 'Lucía', apellidos: 'Ramos Díaz', ubicacion: 'Laboratorio Surco', rol: 'usuario', clave: 'segura-123' };

function prueba(nombre, fn) {
  test(nombre, async t => {
    if (!bd) return t.skip('sin PostgreSQL: ver test/apoyo-bd.js');
    await fn();
  });
}

prueba('el administrador principal se crea una sola vez y entra con «admin» y la clave de siempre', async () => {
  await db.initSchema();
  assert.equal((await db.query('SELECT 1 FROM usuarios WHERE principal')).length, 1);
  const r = await ingresar('Admin', CLAVE);
  assert.equal(r.status, 200);
  assert.equal(r.cuerpo.usuario.rol, 'admin');
  assert.equal(r.cuerpo.usuario.principal, true);
  const yo = await llamar('/yo', { token: r.cuerpo.token });
  assert.equal(yo.cuerpo.nombres, 'Administrador');
  // La clave compartida sigue funcionando sin sesión y entra como el principal
  assert.equal((await llamar('/yo', { clave: CLAVE })).cuerpo.principal, true);
});

prueba('datos incompletos o incorrectos no dan acceso', async () => {
  assert.equal((await llamar('/sesion', { metodo: 'POST', datos: {} })).status, 400);
  const mala = await ingresar('admin', 'no-es-la-clave');
  assert.equal(mala.status, 401);
  const inexistente = await ingresar('nadie', 'no-es-la-clave');
  assert.equal(inexistente.status, 401);
  assert.equal(inexistente.cuerpo.error, mala.cuerpo.error, 'no revela si el usuario existe');
  assert.equal((await llamar('/casos')).status, 401);
});

prueba('el administrador crea un usuario y este entra con su contraseña y ve sus datos', async () => {
  await crearUsuario(LUCIA);
  const fila = await db.queryOne('SELECT clave_hash FROM usuarios WHERE usuario=$1', [LUCIA.usuario]);
  assert.ok(fila.clave_hash.startsWith('scrypt$') && !fila.clave_hash.includes(LUCIA.clave), 'la contraseña no se guarda en claro');
  const r = await ingresar('Lucia.Ramos', LUCIA.clave);
  assert.equal(r.status, 200);
  const yo = (await llamar('/yo', { token: r.cuerpo.token })).cuerpo;
  assert.deepEqual([yo.nombres, yo.apellidos, yo.ubicacion, yo.rol], ['Lucía', 'Ramos Díaz', 'Laboratorio Surco', 'usuario']);
  const lista = (await llamar('/usuarios', { token: await sesionAdmin() })).cuerpo;
  assert.deepEqual(lista.map(u => u.usuario), ['admin', 'lucia.ramos'], 'el principal va primero');
  assert.ok(lista.every(u => !('clave_hash' in u)), 'la lista no incluye contraseñas');
});

prueba('un usuario usa todo el panel menos la administración de usuarios', async () => {
  await crearUsuario(LUCIA);
  const token = (await ingresar(LUCIA.usuario, LUCIA.clave)).cuerpo.token;
  assert.equal((await llamar('/casos', { token })).status, 200);
  assert.equal((await llamar('/stats', { token })).status, 200);
  assert.equal((await llamar('/contadores', { token })).status, 200);
  assert.equal((await llamar('/usuarios', { token })).status, 403);
  assert.equal((await llamar('/usuarios', { metodo: 'POST', token, datos: { ...LUCIA, usuario: 'otro' } })).status, 403);
  const id = (await db.queryOne('SELECT id FROM usuarios WHERE usuario=$1', [LUCIA.usuario])).id;
  assert.equal((await llamar('/usuarios/' + id, { metodo: 'PUT', token, datos: { ...LUCIA, rol: 'admin' } })).status, 403, 'no puede darse permisos');
});

prueba('valida los datos del usuario', async () => {
  const token = await sesionAdmin();
  const crear = datos => llamar('/usuarios', { metodo: 'POST', token, datos: { ...LUCIA, ...datos } });
  assert.equal((await crear({ clave: 'corta' })).status, 400);
  assert.equal((await crear({ clave: '' })).status, 400);
  assert.equal((await crear({ usuario: 'con espacio' })).status, 400);
  assert.equal((await crear({ usuario: 'ñandú' })).status, 400);
  assert.equal((await crear({ nombres: '  ' })).status, 400);
  assert.equal((await crear({ rol: 'dueño' })).status, 400);
  assert.equal((await crear({})).status, 200);
  const repetido = await crear({ usuario: 'LUCIA.RAMOS' });
  assert.equal(repetido.status, 400);
  assert.match(repetido.cuerpo.error, /Ya existe/);
  assert.equal((await crear({ usuario: 'Admin' })).status, 400, 'no puede repetir el usuario del principal');
});

prueba('cambiar la contraseña cierra las sesiones anteriores', async () => {
  const id = await crearUsuario(LUCIA);
  const vieja = (await ingresar(LUCIA.usuario, LUCIA.clave)).cuerpo.token;
  assert.equal((await llamar('/yo', { token: vieja })).status, 200);
  const admin = await sesionAdmin();
  // Editar sin contraseña la conserva
  assert.equal((await llamar('/usuarios/' + id, { metodo: 'PUT', token: admin, datos: { ...LUCIA, ubicacion: 'Sede Miraflores', clave: '' } })).status, 200);
  assert.equal((await llamar('/yo', { token: vieja })).cuerpo.ubicacion, 'Sede Miraflores');
  assert.equal((await llamar('/usuarios/' + id, { metodo: 'PUT', token: admin, datos: { ...LUCIA, clave: 'otra-clave-456' } })).status, 200);
  assert.equal((await llamar('/yo', { token: vieja })).status, 401);
  assert.equal((await ingresar(LUCIA.usuario, LUCIA.clave)).status, 401);
  assert.equal((await ingresar(LUCIA.usuario, 'otra-clave-456')).status, 200);
});

prueba('un usuario eliminado ya no puede usar su sesión', async () => {
  const id = await crearUsuario(LUCIA);
  const token = (await ingresar(LUCIA.usuario, LUCIA.clave)).cuerpo.token;
  assert.equal((await llamar('/usuarios/' + id, { metodo: 'DELETE', token: await sesionAdmin() })).status, 200);
  assert.equal((await llamar('/yo', { token })).status, 401);
});

prueba('el administrador principal no se puede eliminar, degradar ni cambiar de contraseña desde el panel', async () => {
  const admin = await sesionAdmin();
  const principal = await db.queryOne('SELECT id FROM usuarios WHERE principal');
  assert.equal((await llamar('/usuarios/' + principal.id, { metodo: 'DELETE', token: admin })).status, 400);
  const datos = { usuario: 'jefe', nombres: 'Rosa', apellidos: 'Del Villar', ubicacion: 'Surco', rol: 'usuario' };
  assert.equal((await llamar('/usuarios/' + principal.id, { metodo: 'PUT', token: admin, datos: { ...datos, clave: 'nueva-clave-1' } })).status, 400);
  assert.equal((await llamar('/usuarios/' + principal.id, { metodo: 'PUT', token: admin, datos })).status, 200);
  const fila = await db.queryOne('SELECT usuario, rol FROM usuarios WHERE principal');
  assert.deepEqual(fila, { usuario: 'jefe', rol: 'admin' }, 'cambia sus datos pero sigue siendo administrador');
  // Entra con su nuevo usuario y la misma clave compartida
  const r = await ingresar('jefe', CLAVE);
  assert.equal(r.status, 200);
  assert.equal((await llamar('/yo', { token: r.cuerpo.token })).cuerpo.nombres, 'Rosa');
  assert.equal((await ingresar('admin', CLAVE)).status, 401);
});

prueba('un administrador no puede eliminarse a sí mismo', async () => {
  const id = await crearUsuario({ ...LUCIA, rol: 'admin' });
  const token = (await ingresar(LUCIA.usuario, LUCIA.clave)).cuerpo.token;
  assert.equal((await llamar('/usuarios', { token })).status, 200, 'un administrador agregado también administra usuarios');
  assert.equal((await llamar('/usuarios/' + id, { metodo: 'DELETE', token })).status, 400);
});

prueba('una sesión alterada o vencida no sirve', async () => {
  const token = await sesionAdmin();
  const [cuerpo, firma] = token.split('.');
  const datos = JSON.parse(Buffer.from(cuerpo, 'base64url'));
  const alterado = Buffer.from(JSON.stringify({ ...datos, u: datos.u + 1 })).toString('base64url') + '.' + firma;
  assert.equal((await llamar('/yo', { token: alterado })).status, 401);
  assert.equal((await llamar('/yo', { token: token + 'x' })).status, 401);
  const principal = await db.queryOne('SELECT * FROM usuarios WHERE principal');
  const vencido = ses.crearSesion(principal, Date.now() - ses.DURACION_SESION_MS - 1000);
  assert.equal((await llamar('/yo', { token: vencido })).status, 401);
  assert.equal((await llamar('/yo', { token: ses.crearSesion(principal) })).status, 200);
});

prueba('tras varios intentos fallidos el ingreso se bloquea unos minutos', async () => {
  for (let i = 0; i < ses.MAX_FALLOS; i++) assert.equal((await ingresar('admin', 'mala-' + i)).status, 401);
  const bloqueado = await ingresar('admin', CLAVE);
  assert.equal(bloqueado.status, 429, 'ni con la clave correcta mientras dura el bloqueo');
  assert.match(bloqueado.cuerpo.error, /Demasiados intentos/);
  ses.__reiniciarIntentos();
  assert.equal((await ingresar('admin', CLAVE)).status, 200);
});

prueba('el contador del menú cuenta las solicitudes abiertas sin caso', async () => {
  await db.execute('TRUNCATE tickets, casos, conversations RESTART IDENTITY');
  await db.execute(`INSERT INTO tickets (ticket_number,phone,status) VALUES ('RTD-1','p1','abierto'),('RTD-2','p2','abierto'),('RTD-3','p3','cerrado')`);
  await db.execute(`INSERT INTO casos (caso_number,ticket_number,phone,status) VALUES ('CASO-1','RTD-2','p2','en_revision')`);
  assert.deepEqual((await llamar('/contadores', { token: await sesionAdmin() })).cuerpo, { solicitudes_sin_atender: 1, derivaciones_pendientes: 0 });
});
