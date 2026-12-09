// Base PostgreSQL desechable para las pruebas de conversación.
//
//  - Si están definidas TEST_PGHOST, TEST_PGPORT, TEST_PGDATABASE, TEST_PGUSER y TEST_PGPASSWORD,
//    se usa esa base. Sus tablas se VACÍAN en cada prueba: el nombre de la base debe contener
//    "test" o "prueba" (protección contra apuntar por error a producción). Como todos los archivos
//    de prueba comparten esa base, `npm test` los corre de a uno (--test-concurrency=1).
//  - Si no, se levanta un PostgreSQL temporal con el paquete embedded-postgres, si está instalado:
//      npm install --no-save embedded-postgres
//  - Si no hay ninguna de las dos, devuelve null y las pruebas de conversación se omiten.
const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

async function iniciarBaseDePrueba() {
  if (process.env.TEST_PGHOST) {
    const db = process.env.TEST_PGDATABASE || '';
    if (!/test|prueba/i.test(db)) {
      throw new Error('TEST_PGDATABASE debe ser una base de pruebas (su nombre debe contener "test" o "prueba"): sus tablas se vacían.');
    }
    Object.assign(process.env, {
      PGHOST: process.env.TEST_PGHOST, PGPORT: process.env.TEST_PGPORT || '5432', PGDATABASE: db,
      PGUSER: process.env.TEST_PGUSER || '', PGPASSWORD: process.env.TEST_PGPASSWORD || '',
      PGSSLMODE: process.env.TEST_PGSSLMODE || 'disable',
    });
    return { detener: async () => {} };
  }

  let entrada;
  try { entrada = require.resolve('embedded-postgres'); } catch (_) { return null; }
  const { default: EmbeddedPostgres } = await import(pathToFileURL(entrada).href);

  const dir    = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-asistente-'));
  const puerto = 55000 + Math.floor(Math.random() * 5000);
  const pg = new EmbeddedPostgres({
    databaseDir: dir, user: 'postgres', password: 'postgres', port: puerto, persistent: false,
    // UTF8: los datos iniciales (FAQ) tienen tildes y emojis
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => {}, onError: () => {},
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('asistente_test');
  Object.assign(process.env, {
    PGHOST: 'localhost', PGPORT: String(puerto), PGDATABASE: 'asistente_test',
    PGUSER: 'postgres', PGPASSWORD: 'postgres', PGSSLMODE: 'disable',
  });
  return {
    detener: async () => {
      await pg.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

module.exports = { iniciarBaseDePrueba };
