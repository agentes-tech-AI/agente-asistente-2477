// scripts/evaluar-nlu.js — Mide qué tan bien entiende el asistente
//
// Pasa cada frase de test/corpus-nlu.json por la capa de comprensión (src/services/nlu.js)
// y la compara con la intención y los datos esperados.
//
//   npm run evaluar-nlu              → con la IA de Azure Foundry (variables AZURE_FOUNDRY_* o archivo .env)
//   npm run evaluar-nlu -- --reglas  → solo con las reglas, sin IA
//
// Termina con código 1 si la precisión de intenciones queda bajo UMBRAL_NLU (0.9 por defecto).
// No escribe en la base de datos; con IA, cada frase es una llamada a Azure (costo bajo, ~80 llamadas).
require('dotenv').config();

const soloReglas = process.argv.includes('--reglas');
if (soloReglas) process.env.NLU_IA = '0';

const nlu    = require('../src/services/nlu');
const { iaDisponible } = require('../src/services/aiService');
const corpus = require('../test/corpus-nlu.json');

const UMBRAL = parseFloat(process.env.UMBRAL_NLU || '0.9');

function difEntidades(obtenidas, esperadas = {}) {
  const errores = [];
  for (const [campo, valor] of Object.entries(esperadas)) {
    const ok = valor === true ? !!obtenidas[campo] : obtenidas[campo] === valor;
    if (!ok) errores.push(`${campo}: esperado ${JSON.stringify(valor)}, obtenido ${JSON.stringify(obtenidas[campo])}`);
  }
  return errores;
}

(async () => {
  if (!soloReglas && !iaDisponible()) {
    console.error('No hay IA configurada (AZURE_FOUNDRY_ENDPOINT / AZURE_FOUNDRY_API_KEY). Use --reglas para evaluar solo las reglas.');
    process.exit(2);
  }
  const casos = soloReglas ? corpus.filter(c => !c.soloIA) : corpus;
  console.log(`Evaluando ${casos.length} frases ${soloReglas ? 'solo con reglas' : 'con IA + reglas'}…\n`);

  let intOk = 0, intTotal = 0, entOk = 0, entTotal = 0, conIA = 0;
  const confusiones = {};
  const inicio = Date.now();

  for (const c of casos) {
    const estado = c.estado || 'menu';
    const r = await nlu.interpretar(c.texto, { estado });
    if (r.fuente === 'ia') conIA++;
    const fallos = [];

    if (c.intencion) {
      intTotal++;
      if (r.intencion === c.intencion) intOk++;
      else {
        fallos.push(`intención: esperada ${c.intencion}, obtenida ${r.intencion}`);
        const k = `${c.intencion} → ${r.intencion}`;
        confusiones[k] = (confusiones[k] || 0) + 1;
      }
    }
    if (c.entidades) {
      entTotal++;
      const errores = difEntidades(r.entidades, c.entidades);
      if (errores.length) fallos.push(...errores); else entOk++;
    }

    const marca = fallos.length ? '✖' : '✔';
    console.log(`${marca} [${estado}] «${c.texto}» → ${r.intencion} (${r.fuente})`);
    for (const f of fallos) console.log(`     ${f}`);
  }

  const precision = intTotal ? intOk / intTotal : 1;
  const segundos  = ((Date.now() - inicio) / 1000).toFixed(1);
  console.log(`\nIntenciones correctas: ${intOk}/${intTotal} (${(precision * 100).toFixed(1)} %)`);
  console.log(`Datos correctos:       ${entOk}/${entTotal}`);
  console.log(`Resueltas con IA:      ${conIA}/${casos.length} · ${segundos} s en total`);
  if (Object.keys(confusiones).length) {
    console.log('\nConfusiones más frecuentes:');
    for (const [k, n] of Object.entries(confusiones).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${n}`);
  }
  if (precision < UMBRAL) {
    console.log(`\n✖ La precisión (${(precision * 100).toFixed(1)} %) está bajo el umbral (${UMBRAL * 100} %).`);
    process.exit(1);
  }
  console.log(`\n✔ Precisión sobre el umbral (${UMBRAL * 100} %).`);
})().catch(err => { console.error(err); process.exit(2); });
