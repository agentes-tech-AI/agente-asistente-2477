// Preguntas frecuentes de pagos y cobro, con las respuestas que confirmó la empresa en diciembre de 2026
// (dudas D2, D3 y D4 del documento «Preguntas frecuentes propuestas — Recupero 24/7»):
//  · medios de pago: Yape, Plin y transferencia bancaria (no efectivo ni tarjeta)
//  · el cliente paga al recoger su equipo, con los datos ya recuperados; no hay adelanto
//  · si no se recupera la información, no paga nada
//  · los precios del catálogo son «desde»: el precio final se confirma con el diagnóstico
//
// Reemplazan a dos de las seis preguntas iniciales, que afirmaban datos sin confirmar. En una base que ya
// tiene las iniciales se actualizan una sola vez (ver seedFaqsPagos en database.js); después se editan
// desde el panel. `anterior` es la pregunta a la que reemplaza.
//
// Palabras clave: el asistente elige una pregunta cuando una palabra del mensaje EMPIEZA con una de ellas.
// «tarjeta» no va porque atraparía «recuperar una tarjeta de memoria»; «credito» y «debito» la cubren.
const FAQS_PAGOS = [
  {
    anterior: '¿Qué formas de pago aceptan?',
    question: '¿Qué formas de pago aceptan?',
    answer:   'Aceptamos Yape, Plin y transferencia bancaria (BCP, Interbank o BBVA); por ahora no aceptamos efectivo ni tarjeta. ' +
              'Usted paga al recoger su equipo, cuando sus datos ya están recuperados: no pedimos adelanto. 💳',
    keywords: 'pago,paga,pague,yape,plin,transferencia,deposito,banco,efectivo,credito,debito,adelant',
  },
  {
    anterior: '¿Tienen garantía de recuperación?',
    question: '¿Cobran si no recuperan mis datos?',
    answer:   'No. El diagnóstico es gratuito y usted solo paga si logramos recuperar su información; si no la recuperamos, no paga nada. ' +
              'Nadie puede asegurar la recuperación antes del diagnóstico, porque depende del daño del equipo: por eso primero lo revisamos ' +
              'y le enviamos el presupuesto, y usted decide si continúa.',
    keywords: 'garantia,garantiz,cobran,cobro,riesgo',
  },
];

module.exports = { FAQS_PAGOS, CARGA_FAQS_PAGOS: 'faqs-pagos-2026-12' };
