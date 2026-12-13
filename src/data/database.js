// src/data/database.js — Azure Database for PostgreSQL
const { Pool } = require('pg');

let pool = null;

function getPool() {
  if (!pool) {
    pool = new Pool({
      host:     process.env.PGHOST,
      port:     parseInt(process.env.PGPORT || '5432'),
      database: process.env.PGDATABASE,
      user:     process.env.PGUSER,
      password: process.env.PGPASSWORD,
      // Azure exige TLS (PGSSLMODE=require); PGSSLMODE=disable solo para un Postgres local
      ssl:      process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: true },
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
    pool.on('error', (err) => console.error('[DB] Error pool:', err.message));
  }
  return pool;
}

async function query(sql, params = []) {
  const result = await getPool().query(sql, params);
  return result.rows;
}

async function queryOne(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

async function execute(sql, params = []) {
  const result = await getPool().query(sql, params);
  return result.rowCount;
}

// ── Generador de números de ticket/caso ─────────────────
// Usa MAX(numero)+1 en lugar de COUNT(*)+1: si se elimina un registro
// intermedio, COUNT repetiría un número ya usado (violación UNIQUE).
async function nextNumber(table, column, prefix) {
  const row = await queryOne(
    `SELECT COALESCE(MAX(NULLIF(regexp_replace(${column}, '\\D', '', 'g'), '')::int), 0) AS n FROM ${table}`
  );
  const n = (row?.n || 0) + 1;
  return `${prefix}-${String(n).padStart(4, '0')}`;
}

const nextTicketNumber = () => nextNumber('tickets', 'ticket_number', 'RTD');
const nextCasoNumber   = () => nextNumber('casos',   'caso_number',   'CASO');

// ── Esquema completo ─────────────────────────────────────
async function initSchema() {
  console.log('[DB] Verificando esquema...');

  await execute(`
    CREATE TABLE IF NOT EXISTS services (
      id          SERIAL PRIMARY KEY,
      code        TEXT UNIQUE NOT NULL,
      name        TEXT NOT NULL,
      description TEXT,
      price_soles NUMERIC(10,2) NOT NULL DEFAULT 0,
      available   BOOLEAN DEFAULT true,
      turnaround  TEXT,
      category    TEXT
    )`);

  await execute(`
    CREATE TABLE IF NOT EXISTS faq (
      id       SERIAL PRIMARY KEY,
      question TEXT NOT NULL,
      answer   TEXT NOT NULL,
      keywords TEXT
    )`);

  await execute(`
    CREATE TABLE IF NOT EXISTS conversations (
      id            SERIAL PRIMARY KEY,
      phone         TEXT UNIQUE NOT NULL,
      name          TEXT,
      state         TEXT DEFAULT 'welcome',
      context       JSONB DEFAULT '{}',
      ticket_number TEXT,
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    )`);

  await execute(`CREATE INDEX IF NOT EXISTS idx_conv_phone ON conversations(phone)`);

  await execute(`
    CREATE TABLE IF NOT EXISTS tickets (
      id            SERIAL PRIMARY KEY,
      ticket_number TEXT UNIQUE NOT NULL,
      phone         TEXT NOT NULL,
      name          TEXT,
      summary       TEXT,
      status        TEXT DEFAULT 'abierto',
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    )`);

  await execute(`CREATE INDEX IF NOT EXISTS idx_ticket_number ON tickets(ticket_number)`);
  await execute(`CREATE INDEX IF NOT EXISTS idx_ticket_phone  ON tickets(phone)`);

  await execute(`
    CREATE TABLE IF NOT EXISTS casos (
      id            SERIAL PRIMARY KEY,
      caso_number   TEXT UNIQUE NOT NULL,
      ticket_number TEXT,
      phone         TEXT NOT NULL,
      name          TEXT,
      technician    TEXT DEFAULT 'Sin asignar',
      status        TEXT DEFAULT 'no_iniciado',
      description   TEXT,
      device        TEXT,
      symptom       TEXT,
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    )`);

  await execute(`CREATE INDEX IF NOT EXISTS idx_caso_number ON casos(caso_number)`);
  await execute(`CREATE INDEX IF NOT EXISTS idx_caso_ticket ON casos(ticket_number)`);

  await execute(`
    CREATE TABLE IF NOT EXISTS messages (
      id         SERIAL PRIMARY KEY,
      phone      TEXT NOT NULL,
      direction  TEXT NOT NULL,
      body       TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

  await execute(`CREATE INDEX IF NOT EXISTS idx_msg_phone ON messages(phone, created_at DESC)`);
  // ¿Llegó cada mensaje? (services/entregas.js): SID de Twilio, tipo ('respuesta' del asistente o 'aviso'
  // de caso), caso avisado y el último estado que informó Twilio (sent, delivered, read, undelivered, failed)
  for (const col of ['sid TEXT', 'tipo TEXT', 'caso_number TEXT', 'entrega TEXT', 'entrega_error TEXT', 'entrega_en TIMESTAMPTZ']) {
    await execute(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS ${col} DEFAULT NULL`).catch(()=>{});
  }
  await execute(`CREATE INDEX IF NOT EXISTS idx_msg_sid ON messages(sid) WHERE sid IS NOT NULL`).catch(()=>{});
  await execute(`CREATE INDEX IF NOT EXISTS idx_msg_aviso ON messages(caso_number, id) WHERE tipo='aviso'`).catch(()=>{});

  // Cola de mensajes entrantes (services/colaMensajes.js): el webhook confirma a Twilio al instante y el
  // mensaje se responde después. message_sid único = un mensaje que Twilio entrega dos veces se descarta.
  await execute(`
    CREATE TABLE IF NOT EXISTS mensajes_entrantes (
      id               BIGSERIAL PRIMARY KEY,
      message_sid      TEXT NOT NULL UNIQUE,
      phone            TEXT NOT NULL,
      para             TEXT,
      body             TEXT,
      profile_name     TEXT,
      external_user_id TEXT,
      estado           TEXT NOT NULL DEFAULT 'pendiente',
      intentos         INT  NOT NULL DEFAULT 0,
      recibido_en      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      tomado_en        TIMESTAMPTZ,
      respondido_en    TIMESTAMPTZ,
      error            TEXT
    )`);
  await execute(`CREATE INDEX IF NOT EXISTS idx_entrantes_abiertos ON mensajes_entrantes (phone, id) WHERE estado IN ('pendiente','procesando')`);
  await execute(`CREATE INDEX IF NOT EXISTS idx_entrantes_recibido ON mensajes_entrantes (recibido_en)`);

  // Columnas nuevas en tablas existentes (migracion segura)
  await execute(`ALTER TABLE conversations ADD COLUMN IF NOT EXISTS ticket_number TEXT`).catch(()=>{});



  // ── Estados de Pago (administrables) ────────────────────
  await execute(`
    CREATE TABLE IF NOT EXISTS estados_pago (
      id     SERIAL PRIMARY KEY,
      nombre TEXT UNIQUE NOT NULL,
      label  TEXT NOT NULL,
      color  TEXT DEFAULT 'bn',
      activo BOOLEAN DEFAULT true,
      orden  INT DEFAULT 0
    )`);

  // Seed estados pago iniciales
  const pagosSeed = [
    {n:'pendiente',   l:'Pendiente de pago',    c:'by', o:1},
    {n:'pagado',      l:'Pagado',               c:'bg', o:2},
    {n:'por_cancelar',l:'Por cancelar',         c:'by', o:3},
    {n:'cancelado',   l:'Cancelado (sin cobro)',c:'br', o:4},
  ];
  for (const p of pagosSeed) {
    await execute("INSERT INTO estados_pago (nombre,label,color,orden) VALUES ($1,$2,$3,$4) ON CONFLICT (nombre) DO UPDATE SET label=$2,color=$3,orden=$4", [p.n,p.l,p.c,p.o]).catch(()=>{});
  }
  // ── Técnicos ─────────────────────────────────────────────
  await execute(`
    CREATE TABLE IF NOT EXISTS tecnicos (
      id     SERIAL PRIMARY KEY,
      nombre TEXT UNIQUE NOT NULL,
      email  TEXT,
      activo BOOLEAN DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

  await execute(`
    CREATE TABLE IF NOT EXISTS sintomas (
      id     SERIAL PRIMARY KEY,
      nombre TEXT UNIQUE NOT NULL,
      activo BOOLEAN DEFAULT true
    )`);

  // Columnas nuevas en casos (migración segura)
  await execute("ALTER TABLE casos ADD COLUMN IF NOT EXISTS pago TEXT DEFAULT NULL").catch(()=>{});
  await execute("ALTER TABLE casos ADD COLUMN IF NOT EXISTS resumen TEXT DEFAULT NULL").catch(()=>{});


  // ── Estados de caso (administrables) ───────────────────
  await execute(`
    CREATE TABLE IF NOT EXISTS estados_caso (
      id     SERIAL PRIMARY KEY,
      nombre TEXT UNIQUE NOT NULL,
      label  TEXT NOT NULL,
      activo BOOLEAN DEFAULT true,
      orden  INT DEFAULT 0
    )`);

  // Seed estados iniciales (sin por_cancelar ni cancelado — esos van en pago)
  const estadosSeed = [
    {n:'no_iniciado',    l:'No iniciado',             o:1},
    {n:'en_revision',    l:'En revisión',           o:2},
    {n:'espera_repuestos',l:'En espera de repuestos', o:3},
    {n:'espera_usuario', l:'En espera de respuesta',  o:4},
    {n:'listo_recoger',  l:'Listo para recoger',      o:5},
    {n:'entregado',      l:'Entregado',               o:6},   // cierre del proceso
  ];
  for (const e of estadosSeed) {
    await execute("INSERT INTO estados_caso (nombre,label,orden) VALUES ($1,$2,$3) ON CONFLICT (nombre) DO UPDATE SET label=$2,orden=$3", [e.n,e.l,e.o]).catch(()=>{});
  }

  // Columnas para evidencia de pago en casos
  await execute("ALTER TABLE casos ADD COLUMN IF NOT EXISTS evidencia_pago TEXT DEFAULT NULL").catch(()=>{});
  await execute("ALTER TABLE casos ADD COLUMN IF NOT EXISTS evidencia_nombre TEXT DEFAULT NULL").catch(()=>{});
  await execute("ALTER TABLE casos ADD COLUMN IF NOT EXISTS evidencia_tipo TEXT DEFAULT NULL").catch(()=>{});
  // Fecha en que el equipo se entregó al cliente (etapa «Entregado»)
  await execute("ALTER TABLE casos ADD COLUMN IF NOT EXISTS entregado_at TIMESTAMPTZ DEFAULT NULL").catch(()=>{});
  // Seed técnicos iniciales
  await execute("INSERT INTO tecnicos (nombre) VALUES ('Sin asignar') ON CONFLICT DO NOTHING").catch(()=>{});

  // Seed síntomas iniciales
  const sintomas0 = ['No enciende','Hace ruidos','No reconocido','Borrado accidental','Formato accidental','Daño físico','Falla de cabezas','Motor quemado','Chip dañado','Corrupción de datos'];
  for (const s of sintomas0) {
    await execute("INSERT INTO sintomas (nombre) VALUES ($1) ON CONFLICT DO NOTHING", [s]).catch(()=>{});
  }

  // Migraciones seguras — email
  await execute("ALTER TABLE conversations ADD COLUMN IF NOT EXISTS email TEXT DEFAULT NULL").catch(()=>{});
  await execute("ALTER TABLE tickets ADD COLUMN IF NOT EXISTS email TEXT DEFAULT NULL").catch(()=>{});
  await execute("ALTER TABLE tickets ADD COLUMN IF NOT EXISTS acuerdo TEXT DEFAULT NULL").catch(()=>{});
  // Migraciones seguras — celular de contacto (WhatsApp puede ocultar el número: usernames / BSUID)
  await execute("ALTER TABLE conversations ADD COLUMN IF NOT EXISTS contact_phone TEXT DEFAULT NULL").catch(()=>{});
  await execute("ALTER TABLE conversations ADD COLUMN IF NOT EXISTS external_user_id TEXT DEFAULT NULL").catch(()=>{});
  // Cliente que espera a una persona (services/derivaciones.js): motivo, desde cuándo y último recordatorio
  await execute("ALTER TABLE conversations ADD COLUMN IF NOT EXISTS espera_motivo TEXT DEFAULT NULL").catch(()=>{});
  await execute("ALTER TABLE conversations ADD COLUMN IF NOT EXISTS espera_desde TIMESTAMPTZ DEFAULT NULL").catch(()=>{});
  await execute("ALTER TABLE conversations ADD COLUMN IF NOT EXISTS espera_aviso_en TIMESTAMPTZ DEFAULT NULL").catch(()=>{});
  await execute("ALTER TABLE tickets ADD COLUMN IF NOT EXISTS contact_phone TEXT DEFAULT NULL").catch(()=>{});
  // Preguntas frecuentes fijas (dirección y horario): se reconocen por su clave
  await execute("ALTER TABLE faq ADD COLUMN IF NOT EXISTS clave TEXT DEFAULT NULL").catch(()=>{});
  await execute("CREATE UNIQUE INDEX IF NOT EXISTS faq_clave_unica ON faq (clave) WHERE clave IS NOT NULL").catch(()=>{});
  // Cargas de datos que se hacen una sola vez (ver aplicarUnaVez)
  await execute(`CREATE TABLE IF NOT EXISTS migraciones_datos (
      nombre      TEXT PRIMARY KEY,
      aplicada_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`).catch(()=>{});
  // Una sola vez: quienes pidieron un especialista en los últimos 30 días y siguen esperando pasan a pendientes
  await aplicarUnaVez('derivaciones-pendientes-2026-12', cliente => cliente.query(`UPDATE conversations c SET espera_motivo='especialista', espera_desde=c.updated_at
    WHERE c.state='waiting' AND c.espera_motivo IS NULL AND EXISTS (SELECT 1 FROM messages m WHERE m.phone=c.phone
      AND m.direction='out' AND m.body LIKE '%Atención por especialista%' AND m.created_at > NOW() - INTERVAL '30 days')`));
  // Usuarios del panel. El «principal» es el administrador que entra con la clave compartida
  // (ADMIN_API_KEY): no se puede borrar ni dejar de ser administrador.
  await execute(`CREATE TABLE IF NOT EXISTS usuarios (
      id          SERIAL PRIMARY KEY,
      usuario     TEXT NOT NULL,
      nombres     TEXT NOT NULL,
      apellidos   TEXT NOT NULL DEFAULT '',
      ubicacion   TEXT NOT NULL DEFAULT '',
      rol         TEXT NOT NULL DEFAULT 'usuario',
      clave_hash  TEXT,
      principal   BOOLEAN NOT NULL DEFAULT false,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`).catch(()=>{});
  await execute("CREATE UNIQUE INDEX IF NOT EXISTS usuarios_usuario_unico ON usuarios (lower(usuario))").catch(()=>{});
  await execute("CREATE UNIQUE INDEX IF NOT EXISTS usuarios_un_principal ON usuarios (principal) WHERE principal").catch(()=>{});
  console.log('[DB] Esquema OK ✓');
  await seedData();
}

// Cada tabla se siembra por separado: si una falla a mitad, la otra se
// reintenta en el siguiente arranque en lugar de quedar vacía para siempre.
async function seedData() {
  await seedServices();
  await seedFaqs();
  await seedFaqsEmpresa();
  await seedFaqsRecuperacion();
  await seedFaqsPagos();
  await seedAdministrador();
}

// El administrador principal existe siempre (entra con el usuario «admin» y la clave compartida;
// después puede cambiar sus nombres, usuario y ubicación desde el panel)
async function seedAdministrador() {
  await execute(
    `INSERT INTO usuarios (usuario, nombres, rol, principal)
       SELECT 'admin', 'Administrador', 'admin', true
        WHERE NOT EXISTS (SELECT 1 FROM usuarios WHERE principal)
          AND NOT EXISTS (SELECT 1 FROM usuarios WHERE lower(usuario)='admin')`
  ).catch(err => console.error('[DB] Administrador principal:', err.message));
}

// Carga de datos que se hace una sola vez: queda anotada en migraciones_datos en la misma transacción.
// Si falla, no se anota y se reintenta en el siguiente arranque. Así, lo que después se borre desde
// el panel no vuelve a aparecer.
async function aplicarUnaVez(nombre, cargar) {
  const cliente = await getPool().connect();
  try {
    await cliente.query('BEGIN');
    const { rowCount } = await cliente.query(
      'INSERT INTO migraciones_datos (nombre) VALUES ($1) ON CONFLICT (nombre) DO NOTHING', [nombre]);
    if (rowCount) await cargar(cliente);
    await cliente.query('COMMIT');
    if (rowCount) console.log(`[DB] Carga «${nombre}» aplicada ✓`);
  } catch (err) {
    await cliente.query('ROLLBACK').catch(() => {});
    console.error(`[DB] Carga «${nombre}»:`, err.message);
  } finally {
    cliente.release();
  }
}

// Preguntas frecuentes de recuperación de datos: se agregan una vez, sin duplicar las que ya existan
async function seedFaqsRecuperacion() {
  const { FAQS_RECUPERACION, CARGA_FAQS_RECUPERACION } = require('./faqs-recuperacion');
  await aplicarUnaVez(CARGA_FAQS_RECUPERACION, async cliente => {
    for (const f of FAQS_RECUPERACION) {
      await cliente.query(
        `INSERT INTO faq (question,answer,keywords) SELECT $1::text,$2::text,$3::text
          WHERE NOT EXISTS (SELECT 1 FROM faq WHERE lower(question)=lower($1::text))`,
        [f.question, f.answer, f.keywords]);
    }
  });
}

// Pagos y cobro (src/data/faqs-pagos.js): reemplaza una sola vez las respuestas iniciales, que afirmaban datos
// sin confirmar. Si alguna ya no existe, la agrega. Después se editan desde el panel y no se vuelven a tocar.
async function seedFaqsPagos() {
  const { FAQS_PAGOS, CARGA_FAQS_PAGOS } = require('./faqs-pagos');
  await aplicarUnaVez(CARGA_FAQS_PAGOS, async cliente => {
    for (const f of FAQS_PAGOS) {
      const { rowCount } = await cliente.query(
        'UPDATE faq SET question=$2, answer=$3, keywords=$4 WHERE clave IS NULL AND lower(question) IN (lower($1), lower($2))',
        [f.anterior, f.question, f.answer, f.keywords]);
      if (!rowCount) await cliente.query('INSERT INTO faq (question,answer,keywords) VALUES ($1,$2,$3)', [f.question, f.answer, f.keywords]);
    }
  });
}

// Dirección y horario como preguntas frecuentes: se crean si faltan y luego se editan desde el panel
async function seedFaqsEmpresa() {
  const { FAQ_EMPRESA } = require('../config/empresa');
  for (const f of FAQ_EMPRESA) {
    await execute(
      `INSERT INTO faq (clave,question,answer,keywords) SELECT $1::text,$2::text,$3::text,$4::text
        WHERE NOT EXISTS (SELECT 1 FROM faq WHERE clave=$1::text)`,
      [f.clave, f.question, f.answer, f.keywords]
    ).catch(err => console.error('[DB] FAQ de la empresa:', err.message));
  }
}

async function seedServices() {
  const row = await queryOne('SELECT COUNT(*)::int AS n FROM services');
  if (row.n > 0) return;
  console.log('[DB] Insertando catálogo inicial de servicios...');

  const services = [
    ['DIAG-GRATIS', 'Diagnóstico gratuito',       'Evaluación sin costo ni compromiso',                        0,   'Mismo día',        'diagnostico'],
    ['USB-FLASH',   'Recuperación USB / MicroSD',  'Pendrives, memorias SD y tarjetas de cámara',               80,  '12–24 horas',      'flash'],
    ['HDD-LOGIC',   'Recuperación HDD lógica',     'Falla lógica, borrado accidental o formateo',              150,  '24–48 horas',      'disco'],
    ['SSD-NAND',    'Recuperación SSD / NVMe',     'Unidades SSD, M.2 NVMe y chips NAND Flash',               250,  '2–4 días hábiles', 'disco'],
    ['HDD-FISICA',  'Recuperación HDD física',     'Daño físico, cabezas caídas o motor quemado',             380,  '3–5 días hábiles', 'disco'],
    ['RAID-SERVER', 'Recuperación RAID / Servidor','Arrays RAID 0/1/5/6/10, NAS y servidores empresariales',  650,  '5–10 días hábiles','servidor'],
  ];

  for (const s of services) {
    await execute(
      `INSERT INTO services (code,name,description,price_soles,turnaround,category)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (code) DO NOTHING`, s
    );
  }
  console.log('[DB] Servicios insertados ✓');
}

async function seedFaqs() {
  const row = await queryOne('SELECT COUNT(*)::int AS n FROM faq');
  if (row.n > 0) return;
  console.log('[DB] Insertando FAQs iniciales...');

  const faqs = [
    ['¿Cómo envío mi dispositivo?',
     'Puede traer su dispositivo a nuestras instalaciones o enviarlo por courier con embalaje seguro. Le proporcionamos las instrucciones necesarias. Visítenos en recuperotusdatos.com',
     'envio,courier,traer,oficina,llevar,como,donde'],
    ['¿Cuánto tiempo demora el proceso?',
     'El tiempo depende del tipo de daño: fallas lógicas entre 24 y 48 horas, daños físicos entre 3 y 7 días hábiles. Le mantenemos informado durante todo el proceso.',
     'tiempo,cuanto,demora,tarda,plazo,dias,rapido'],
    ['¿Recuperan fotos de celular?',
     'Sí, recuperamos fotos, videos, contactos y archivos de dispositivos Android e iOS. Cuéntenos más sobre su caso para brindarle una cotización exacta.',
     'celular,fotos,android,iphone,ios,movil,telefono'],
    ['¿Trabajan con discos de Mac?',
     'Sí, trabajamos con todos los sistemas de archivos: Mac (HFS+, APFS), Windows (NTFS, FAT32) y Linux (ext4). También con SSD propietarios de MacBook.',
     'mac,apple,macbook,hfs,apfs,imac'],
    // Pagos y cobro: los textos confirmados por la empresa (src/data/faqs-pagos.js)
    ...require('./faqs-pagos').FAQS_PAGOS.map(f => [f.question, f.answer, f.keywords]),
  ];

  for (const f of faqs) {
    await execute(`INSERT INTO faq (question,answer,keywords) VALUES ($1,$2,$3)`, f);
  }
  console.log('[DB] FAQs insertadas ✓');
}

module.exports = { getPool, query, queryOne, execute, initSchema, nextTicketNumber, nextCasoNumber };
