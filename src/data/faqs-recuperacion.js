// Preguntas frecuentes de recuperación de datos que no dependen de datos por confirmar con la empresa
// (propuesta de diciembre de 2026, documento «Preguntas frecuentes propuestas — Recupero 24/7»).
// Se cargan una sola vez (ver aplicarUnaVez en database.js): después se editan o borran desde el panel,
// y una pregunta borrada no vuelve.
//
// Palabras clave: el asistente elige una pregunta cuando una palabra del mensaje EMPIEZA con una de
// ellas, así que se evitan las demasiado generales. Por ejemplo, «olvide» sola atraparía «olvidé mi
// número de caso» y «programa» atraparía «quiero programar una cita».

const FAQS_RECUPERACION = [
  // ── Antes de traer el equipo ──
  {
    question: 'Mi disco hace ruido (clic, raspa o pita), ¿qué hago?',
    answer: 'Apáguelo y no lo vuelva a conectar: cada encendido puede rayar la superficie donde están sus datos. No lo abra ni lo golpee. Tráigalo para un diagnóstico gratuito.',
    keywords: ['ruido', 'suena', 'sonido', 'clic', 'click', 'raspa', 'pita', 'golpetea', 'zumba'],
  },
  {
    question: 'Se mojó mi celular o laptop, ¿qué hago?',
    answer: 'No lo encienda ni lo cargue, y no use arroz ni secadora. Si puede, desconecte la batería. Tráigalo cuanto antes: la corrosión avanza en horas.',
    keywords: ['mojo', 'mojado', 'agua', 'liquido', 'humedad', 'cafe', 'arroz', 'lluvia'],
  },
  {
    question: 'Borré archivos o vacié la papelera, ¿se pueden recuperar?',
    answer: 'En muchos casos sí, si no se sobrescribieron. Deje de usar ese disco o celular desde ahora: no guarde, descargue ni instale nada en él.',
    keywords: ['borre', 'borrado', 'elimine', 'eliminado', 'papelera', 'suprimi'],
  },
  {
    question: 'Formateé el disco o reinstalé Windows por error, ¿hay solución?',
    answer: 'Muchas veces sí. No instale nada ni copie archivos en ese disco, y tráigalo para diagnóstico. Cada instalación encima reduce lo que se puede recuperar.',
    keywords: ['formatee', 'formateado', 'reinstale', 'reinstalar', 'restableci', 'fabrica'],
  },
  {
    question: '¿Puedo usar un programa gratuito de recuperación?',
    answer: 'Si el equipo hace ruido, se cayó o se mojó, no: el programa fuerza el disco y empeora el daño. En un borrado simple, instalarlo en el mismo disco puede sobrescribir lo que busca.',
    keywords: ['programa de recuperacion', 'programa gratis', 'programa gratuito', 'software', 'recuva', 'easeus', 'testdisk', 'diskdigger', 'aplicacion de recuperacion'],
  },
  {
    question: 'Windows me pide formatear el disco o la memoria, ¿acepto?',
    answer: 'No acepte. Cancele el aviso y desconecte el dispositivo. Ese mensaje suele indicar un daño en la estructura del disco, y formatear borra el índice de sus archivos.',
    keywords: ['formatear', 'raw', 'reconoce', 'detecta', 'ilegible', 'inaccesible'],
  },
  {
    question: 'Se me cayó el disco o la laptop, ¿la sigo usando?',
    answer: 'Si después del golpe hace ruido, va lento o no se reconoce, apáguelo. Insistir en encenderlo puede volver permanente un daño recuperable.',
    keywords: ['cayo', 'caida', 'golpe'],
  },
  // ── Diagnóstico y precios ──
  {
    question: '¿El diagnóstico tiene costo?',
    answer: 'No. El diagnóstico es gratuito y sin compromiso, y suele estar listo el mismo día. Después le enviamos el presupuesto y usted decide si continúa.',
    keywords: ['diagnostico', 'evaluacion', 'gratis', 'gratuito'],
  },
  {
    question: '¿Por qué el precio cambia según el caso?',
    answer: 'Influyen la capacidad del equipo, el tipo de daño y si hacen falta piezas donantes compatibles. Por eso el diagnóstico va primero: usted conoce el precio antes de aprobar.',
    keywords: ['varia', 'caro', 'diferencia', 'descuento'],
  },
  // ── Dispositivos y casos ──
  {
    question: '¿Qué equipos atienden?',
    answer: 'Discos duros internos y externos, SSD y M.2 NVMe, USB, MicroSD y tarjetas de cámara, celulares Android e iPhone, y arreglos RAID, NAS y servidores.',
    keywords: ['equipos', 'dispositivos', 'marcas'],
  },
  {
    question: 'Olvidé el código de mi celular, ¿pueden sacar mis fotos?',
    answer: 'Generalmente no: los celulares actuales cifran los datos con ese código. Revise primero si tiene una copia en Google Fotos o iCloud.',
    keywords: ['olvide el codigo', 'olvide mi codigo', 'olvide la contrasena', 'olvide mi contrasena', 'olvide el patron', 'olvide mi patron', 'no recuerdo el codigo', 'bloqueado', 'desbloquear'],
  },
  {
    question: 'Otro técnico ya abrió o intentó recuperar mi disco, ¿lo atienden?',
    answer: 'Sí, aunque las posibilidades bajan si el disco se abrió fuera de un ambiente controlado. Cuéntenos qué se le hizo: ayuda al diagnóstico.',
    keywords: ['otro tecnico', 'otro lugar', 'abrieron', 'intentaron', 'no pudieron'],
  },
  // ── Proceso y seguimiento ──
  {
    question: '¿Cómo sé en qué va mi caso?',
    answer: 'Escríbanos «¿cómo va mi caso?» o su número de caso (CASO-0001) o de solicitud (RTD-0001). Además, le avisamos por este chat cada vez que su caso avanza.',
    keywords: ['seguimiento', 'avance', 'novedades', 'como va'],
  },
  {
    question: '¿Qué significa cada etapa de mi caso?',
    answer: 'No iniciado: recibimos su caso y aún no empieza el trabajo. En revisión: lo estamos diagnosticando o recuperando. En espera de repuestos: falta una pieza compatible. En espera de respuesta: necesitamos que usted apruebe o responda algo. Listo para recoger: sus datos están listos. Entregado: proceso terminado.',
    keywords: ['etapa', 'en revision', 'en espera', 'no iniciado'],
  },
  {
    question: '¿Por qué mi caso está en espera de repuestos?',
    answer: 'Algunos daños físicos exigen piezas de un disco donante del mismo modelo y versión. Conseguirlas puede sumar días; le avisamos apenas su caso avance.',
    keywords: ['repuesto', 'pieza', 'donante'],
  },
  {
    question: '¿Qué debo llevar con mi equipo?',
    answer: 'El equipo, su cargador o cable si lo tiene, y el código de desbloqueo si es un celular. Si busca archivos puntuales, anote sus nombres o carpetas: ayuda a priorizarlos.',
    keywords: ['llevar', 'cargador', 'cable', 'requisitos'],
  },
  // ── Prevención ──
  {
    question: '¿Cómo evito perder mis datos otra vez?',
    answer: 'Mantenga al menos dos copias de sus archivos importantes, una fuera del equipo (disco externo o nube). Revise de vez en cuando que esas copias se abren bien.',
    keywords: ['evitar', 'evito', 'prevenir', 'respaldo', 'backup', 'copia de seguridad'],
  },
].map(f => ({ ...f, keywords: f.keywords.join(',') }));

module.exports = { FAQS_RECUPERACION, CARGA_FAQS_RECUPERACION: 'faqs-recuperacion-2026-12' };
