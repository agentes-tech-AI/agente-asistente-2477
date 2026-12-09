// src/config/empresa.js — Datos oficiales de la empresa que el asistente puede dar.
// La ubicación y el horario se administran desde el panel (Preguntas frecuentes): estas son las
// respuestas iniciales, que se crean una sola vez y se usan si la base de datos no responde.

const EMPRESA = {
  ubicacion:   'Estamos en Santiago de Surco, Lima, Perú. La dirección exacta se la confirma un especialista ' +
               'al coordinar la entrega de su equipo, en persona o por courier.',
  horario:     'Atendemos de lunes a viernes de 9:00 a.m. a 7:00 p.m. y sábados de 9:00 a.m. a 2:00 p.m. ' +
               'También atendemos emergencias las 24 horas, los 7 días de la semana, previa coordinación con un especialista.',
  web:         'recuperotusdatos.com',
  correo:      'contacto@recuperotusdatos.com',
  whatsapp:    '+51 913 643 066',
};

// Preguntas frecuentes fijas: se identifican por `clave`; se pueden editar en el panel, no eliminar
const FAQ_EMPRESA = [
  { clave: 'ubicacion', question: '¿Dónde están ubicados?', answer: EMPRESA.ubicacion,
    keywords: 'direccion,ubicacion,ubicados,donde,distrito,local,sede,llegar' },
  { clave: 'horario', question: '¿Cuál es su horario de atención?', answer: EMPRESA.horario,
    keywords: 'horario,hora,atienden,abren,cierran,sabado,domingo,feriado,emergencia' },
];

module.exports = { EMPRESA, FAQ_EMPRESA };
