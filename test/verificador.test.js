// Pruebas del filtro de datos inventados (src/services/verificador.js) y de las respuestas fijas
// de ubicación y horario. No necesitan base de datos ni IA.
//   npm test
process.env.AZURE_FOUNDRY_API_KEY = '';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { datosNoRespaldados } = require('../src/services/verificador');
const { respuestaInstitucional, EMPRESA } = require('../src/services/aiService');

// Lo que la IA recibe como datos de la empresa
const OFICIAL = Object.values(EMPRESA).join('\n');

describe('Filtro de datos inventados', () => {
  test('descarta la dirección inventada de la captura', () => {
    const p = datosNoRespaldados(
      'Nuestra dirección es: Av. José Larco 812, Of. 601, Miraflores, Lima, Perú.', [OFICIAL]);
    assert.ok(p.some(x => x.includes('av jose larco 812')), p.join());
    assert.ok(p.some(x => x.includes('of 601')), p.join());
    assert.ok(p.some(x => x.includes('miraflores')), p.join());
  });

  test('descarta un distrito inventado aunque no haya calle', () => {
    const p = datosNoRespaldados('Puede enviar su disco a nuestra oficina en Lima (Miraflores) o por courier.', [OFICIAL]);
    assert.deepEqual(p, ['ubicación: miraflores']);
  });

  test('acepta la ubicación oficial, también abreviada', () => {
    assert.deepEqual(datosNoRespaldados('Estamos en Santiago de Surco, Lima, Perú.', [OFICIAL]), []);
    assert.deepEqual(datosNoRespaldados('Nuestro laboratorio está en Surco.', [OFICIAL]), []);
  });

  test('acepta un distrito que mencionó el propio cliente', () => {
    const r = 'Estamos en Santiago de Surco; desde Miraflores puede traerlo o enviarlo por courier.';
    assert.deepEqual(datosNoRespaldados(r, [OFICIAL, 'vivo en Miraflores, ¿me queda cerca?']), []);
  });

  test('teléfonos: acepta el oficial (con o sin +51) y descarta los inventados', () => {
    assert.deepEqual(datosNoRespaldados('Escríbanos al 913 643 066.', [OFICIAL]), []);
    assert.deepEqual(datosNoRespaldados('Escríbanos al +51913643066.', [OFICIAL]), []);
    assert.deepEqual(datosNoRespaldados('Llámenos al (01) 445-7788.', [OFICIAL]), ['teléfono: 4457788']);
    assert.deepEqual(datosNoRespaldados('Le escribimos al 987 654 321.', [OFICIAL]), ['teléfono: 987654321']);
  });

  test('correos y páginas web: solo los oficiales', () => {
    assert.deepEqual(datosNoRespaldados('Escríbanos a contacto@recuperotusdatos.com.', [OFICIAL]), []);
    assert.deepEqual(datosNoRespaldados('Más información en www.recuperotusdatos.com/contacto', [OFICIAL]), []);
    assert.deepEqual(datosNoRespaldados('Escriba a ventas@recuperotusdatos.pe', [OFICIAL]), ['correo: ventas@recuperotusdatos.pe']);
    assert.deepEqual(datosNoRespaldados('Visite recupera-datos.pe', [OFICIAL]), ['web: recupera-datos.pe']);
  });

  test('no confunde precios, plazos, fechas, horas ni números de caso con datos inventados', () => {
    const r = 'Su caso CASO-0001 (ticket RTD-0001) se registró el 9 de diciembre de 2026. ' +
      'La recuperación HDD lógica cuesta desde S/ 150 (24–48 horas) y la de RAID desde S/ 1 500 (5-10 días hábiles). ' +
      'Atendemos de 9:00 a.m. a 7:00 p.m.; para emergencias, 24/7 previa coordinación. ' +
      'Actualizado el 09-12-2026 (también escrito 2026-12-09), con los archivos del periodo 2025-2026.';
    assert.deepEqual(datosNoRespaldados(r, [OFICIAL]), []);
  });

  test('una respuesta anterior del asistente no sirve de respaldo', () => {
    // Solo son fuente las instrucciones y los mensajes del cliente
    assert.deepEqual(datosNoRespaldados('Le recuerdo: estamos en Miraflores.', [OFICIAL, 'cuál es la dirección']), ['ubicación: miraflores']);
  });
});

describe('Respuestas fijas de ubicación y horario', () => {
  test('dirección: da la ubicación oficial, sin calle inventada', () => {
    for (const m of ['cua es la direccion', '¿Dónde están ubicados?', 'en que distrito quedan', '¿dónde queda su oficina?']) {
      const r = respuestaInstitucional(m);
      assert.match(r || '', /Santiago de Surco, Lima, Perú/, m);
      assert.match(r, /especialista/, m);
      assert.deepEqual(datosNoRespaldados(r, [OFICIAL]), [], m);
    }
  });

  test('horario y emergencias 24/7 previa coordinación', () => {
    for (const m of ['Que dias atienden', '¿atienden los domingos?', '¿cuál es su horario?', 'es una emergencia, ¿atienden 24/7?']) {
      const r = respuestaInstitucional(m);
      assert.match(r || '', /lunes a viernes de 9:00 a\.m\. a 7:00 p\.m\. y sábados de 9:00 a\.m\. a 2:00 p\.m\./, m);
      assert.match(r, /emergencias las 24 horas, los 7 días de la semana, previa coordinación/, m);
    }
  });

  test('usa los textos de Preguntas frecuentes que se le pasan', () => {
    const datos = { ubicacion: 'Estamos en Av. Primavera 1234, Surco.', horario: 'Atendemos de lunes a sábado.' };
    assert.match(respuestaInstitucional('¿cuál es la dirección?', datos), /Av\. Primavera 1234, Surco\./);
    assert.match(respuestaInstitucional('¿qué horario tienen?', datos), /de lunes a sábado\./);
  });

  test('otras consultas no reciben la respuesta fija', () => {
    for (const m of ['quiero cotizar', 'como envio mi disco', '¿cuánto cuesta recuperar un USB?', '¿en cuántos días está listo?']) {
      assert.equal(respuestaInstitucional(m), null, m);
    }
  });
});
