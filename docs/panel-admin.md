# Panel de administración (`/admin`)

## Qué cambió

- **Diseño claro tipo CRM** con menú lateral: Inicio, Solicitudes, Casos, Conversaciones y Configuración
  (Servicios y precios, Preguntas frecuentes, Equipo y catálogos). En pantallas de menos de 1100 px el menú
  se abre con el botón ☰.
- **Inicio** muestra lo que requiere atención: casos fuera de plazo, solicitudes sin atender, casos sin técnico
  y equipos listos para recoger hace 2 días o más. Indicadores: casos activos, más de `PLAZO_CASO_DIAS` días
  abiertos, solicitudes sin atender, pago pendiente y conversión solicitud → caso de los últimos 30 días.
- **Buscador global (Ctrl K)**: casos, solicitudes y conversaciones por número, nombre, celular o correo.
  Reemplaza la pestaña «Consultar caso».
- **Ficha del caso** (`#/casos/CASO-0001`): etapas, datos, solicitud de origen, pago y comprobante, historial
  (solicitud, creación, avisos de WhatsApp y mensajes del cliente) y la conversación completa.
  Las acciones (editar, cambiar etapa, registrar pago, avisar, eliminar) están en la ficha, no en cada fila.
- **No se duplican casos**: una solicitud que ya tiene caso muestra el enlace al caso. La API responde 409 si
  se intenta crear otro para la misma solicitud; el panel pregunta y solo lo crea si se confirma.
- **Listas con búsqueda y paginación en el servidor** (25 por página) y vistas guardadas
  (Activos, Fuera de plazo, Sin técnico, Pago pendiente, Listos para recoger).
- **Conversaciones**: lista con búsqueda, hilo con formato de WhatsApp (negritas), separadores por día y
  enlaces a la solicitud y al caso. Sigue siendo de solo lectura (responder desde el panel es la fase 2).
- **Accesibilidad**: los diálogos se cierran con Escape y devuelven el foco al botón que los abrió; textos de
  13–14 px; botones de 40 px; etiquetas asociadas a cada campo; tablas que en el celular se ven como tarjetas.
- Corrección: «En revision» → «En revisión» (también en los avisos de WhatsApp).
- Corrección: el chat mostraba los 100 mensajes **más antiguos**; ahora muestra los 200 más recientes.

Sin cambios en el esquema de la base de datos. La regla de negocio se mantiene: una etapa solo avanza con el
pago registrado como «Pagado», y cada cambio de etapa avisa al cliente por WhatsApp.

## Código

| Archivo | Contenido |
|---|---|
| `src/public/admin.html` | Estructura: ingreso, menú lateral y barra superior |
| `src/public/admin/admin.css` | Estilos (tema claro, móvil) |
| `src/public/admin/js/app.js` | Ingreso, menú y rutas `#/…` |
| `src/public/admin/js/api.js` | Llamadas a `/api/admin` (la clave solo vive en memoria) |
| `src/public/admin/js/ui.js` | Plantillas con escape automático, formatos, diálogos y avisos |
| `src/public/admin/js/catalogos.js` | Etapas, pagos, técnicos y síntomas en caché |
| `src/public/admin/js/formularios.js` | Diálogos de caso, etapa, pago, solicitud y comprobante |
| `src/public/admin/js/buscador.js` | Buscador Ctrl K |
| `src/public/admin/js/vistas/*.js` | Una pantalla por archivo |

Son módulos de JavaScript que el navegador carga directamente: no hay paso de compilación.

### API nueva o ampliada

| Ruta | Cambio |
|---|---|
| `GET /stats` | Añade `indicadores`, `por_etapa`, `atencion` y `dias_fuera_de_plazo` (se conservan los campos anteriores) |
| `GET /buscar?q=` | Nueva: hasta 6 casos, solicitudes y conversaciones |
| `GET /casos` | Filtros `q`, `estado`, `tecnico`, `pago` (`sin`), `vista`, `desde`, `hasta`, `limit`, `offset`; total en `X-Total-Count` |
| `GET /casos/:num` | Nueva: ficha con solicitud, conversación, mensajes y otros casos del cliente |
| `POST /casos` | 409 si la solicitud ya tiene caso, salvo `confirmar_duplicado: true` |
| `PUT /casos/:num` | Acepta `phone` (antes se ignoraba al editar) |
| `GET /tickets` | Filtros `q`, `estado`, `sin_caso=1`, paginación; cada solicitud trae `caso_number` y `casos_count` |
| `GET /conversations` | Filtro `q`, paginación; trae `caso_number` y la dirección del último mensaje |
| `GET /messages/:phone` | Los 200 mensajes más recientes en orden cronológico |

Sin parámetros, `GET /casos`, `/tickets` y `/conversations` responden igual que antes.

## Pruebas

Automáticas: `test/admin.test.js` (17 pruebas de la API; necesitan PostgreSQL, ver `test/apoyo-bd.js`).

Guion manual (con datos de prueba):

- [ ] Ingresar con la clave. Una clave incorrecta muestra «La clave no es correcta».
- [ ] Inicio: los indicadores coinciden con las listas a las que llevan al hacer clic.
- [ ] Solicitudes → «Sin atender» → «Crear caso»: el formulario viene con cliente, celular, equipo y problema;
      al guardar se abre la ficha del caso nuevo y la solicitud ya no aparece en «Sin atender».
- [ ] En «Todas», una solicitud con caso muestra el enlace al caso y no el botón «Crear caso».
- [ ] Ficha de un caso con pago pendiente → «Cambiar etapa» a una etapa posterior: aparece el aviso y el
      sistema rechaza el cambio. Con el pago en «Pagado», el cambio se guarda y se avisa al cliente.
- [ ] «Registrar pago» con un PDF o una imagen de hasta 5 MB; «Ver comprobante» lo muestra.
- [ ] Ctrl K → escribir un nombre → Enter abre el resultado. Escape cierra el buscador.
- [ ] Escape cierra cualquier diálogo y el foco vuelve al botón que lo abrió.
- [ ] Conversaciones: las negritas de WhatsApp se ven en negrita y los días se separan.
- [ ] Celular (375 px): el menú se abre con ☰ y las filas se ven como tarjetas.

## Configuración

| Variable | Valor por defecto | Uso |
|---|---|---|
| `PLAZO_CASO_DIAS` | 7 | Días tras los cuales un caso activo se considera fuera de plazo |
| `SESSION_SECRET` | derivada de `ADMIN_API_KEY` | Firma de las sesiones del panel. Si cambia, todos deben volver a ingresar |

## Fase 2 — Etapa «Entregado» (cierre del proceso)

- Nueva etapa final **Entregado** (orden 6), después de «Listo para recoger». Se crea sola al arrancar la app.
- En la ficha de un caso «Listo para recoger» la acción principal es **Marcar como entregado**: pide confirmación,
  guarda la fecha de entrega (`casos.entregado_at`) y envía al cliente la constancia por WhatsApp
  («Equipo entregado»). Como todo avance, exige el pago en «Pagado»; si no lo está, ofrece registrarlo.
- Al entregar, la solicitud de origen pasa a **Cerrada** (si no tiene otros casos pendientes). Si el caso se
  regresa a otra etapa, se borra la fecha de entrega y la solicitud vuelve a «En proceso».
- Un caso entregado deja de contar como activo y nunca aparece «fuera de plazo»; sus días se cuentan hasta la
  entrega. Tampoco se marca «fuera de plazo» un caso «Listo para recoger» (antes sí, en la ficha).
- Casos tiene la vista **Entregados** (los más recientes primero) e Inicio el indicador de entregados de los
  últimos 30 días. El gráfico «Casos por etapa» muestra solo el trabajo en curso.
- El asistente de WhatsApp informa la fecha de entrega cuando el cliente consulta su caso.

## Dirección y horario en Preguntas frecuentes

- La dirección y el horario que da el asistente ya no están fijos en el código: son las preguntas
  «¿Dónde están ubicados?» y «¿Cuál es su horario de atención?» de **Configuración → Preguntas frecuentes**,
  marcadas «Dato de la empresa». Se crean solas al arrancar si faltan (columna `faq.clave`).
- Lo que se escriba en su respuesta es lo que el asistente usa: con IA (va en sus instrucciones y el filtro de
  datos inventados lo acepta), sin IA (respuesta fija) y en la línea de horario de los mensajes de solicitud
  registrada y de atención por especialista.
- Se pueden editar, pero no eliminar ni dejar sin respuesta. Los textos iniciales están en `src/config/empresa.js`.
- Web, correo y WhatsApp de la empresa siguen en `src/config/empresa.js`.

## Preguntas frecuentes de recuperación de datos

- 17 preguntas que no dependen de datos por confirmar: primeros auxilios (ruido, equipo mojado, borrado,
  formateo, programas gratuitos, caídas), diagnóstico y precio, equipos que se atienden, código olvidado,
  etapas del caso y prevención. Los textos están en `src/data/faqs-recuperacion.js`.
- Se cargan **una sola vez** al arrancar: la carga queda anotada en la tabla `migraciones_datos`. Después se
  editan o borran desde el panel como cualquier otra, y una pregunta borrada no vuelve. No se duplica una
  pregunta que ya exista con el mismo texto.
- Sus palabras clave evitan términos generales que atraparían otros mensajes (por ejemplo, «olvide» sola
  atraparía «olvidé mi número de caso»).
- **Pagos y cobro** (`src/data/faqs-pagos.js`, confirmado por la empresa en diciembre de 2026): Yape, Plin y
  transferencia (no efectivo ni tarjeta); se paga al recoger, con los datos ya recuperados y sin adelanto; si
  no se recupera, no se paga. Una carga única reemplazó las dos respuestas iniciales que afirmaban esto sin
  confirmar: «¿Qué formas de pago aceptan?» y «¿Tienen garantía de recuperación?», que pasó a llamarse
  «¿Cobran si no recuperan mis datos?». La IA presenta los precios como «desde» y no garantiza la recuperación.
- Las otras preguntas de la propuesta esperan datos de la empresa (comprobantes, entrega de datos, celulares,
  garantía tras la entrega, entre otros). Cuando estén confirmados, se agregan con otra carga única con
  nombre nuevo.

## Usuarios y acceso con usuario y contraseña

- **Ingreso**: cada persona entra con su **usuario** y **contraseña**. El **administrador principal** entra con
  el usuario `admin` y, como contraseña, la clave de acceso de siempre (`ADMIN_API_KEY`). Puede cambiar su
  nombre, usuario y ubicación desde el panel; su contraseña sigue siendo esa clave y no se puede eliminar ni
  dejar de ser administrador.
- **Configuración → Usuarios** (solo administradores): crear, editar y eliminar usuarios con nombres,
  apellidos, usuario, ubicación, rol y contraseña (mínimo 8 caracteres). Al editar, la contraseña vacía no
  cambia. Un administrador no puede eliminarse a sí mismo.
- **Roles**: *Usuario* usa todo el panel menos Usuarios; *Administrador* además administra usuarios.
- **Inicio** saluda por nombre («Buenas noches, Lucía») y el pie del menú muestra nombre, rol y ubicación.
- **Seguridad**: las contraseñas se guardan cifradas (scrypt con sal). La sesión dura 12 horas, sobrevive a
  recargar la página y se borra al salir o cerrar la pestaña. Cambiar la contraseña de un usuario, o
  eliminarlo, cierra sus sesiones abiertas. Tras 5 intentos fallidos en 15 minutos (por IP y usuario) el
  ingreso se bloquea 5 minutos. La clave compartida por cabecera `x-admin-key` sigue funcionando para
  integraciones y entra como el administrador principal.
- API: `POST /api/admin/sesion` (público), `GET /api/admin/yo`, `GET|POST /api/admin/usuarios`,
  `PUT|DELETE /api/admin/usuarios/:id` (solo administradores) y `GET /api/admin/contadores` (contador del menú).

## Velocidad del panel y del chat

- **Panel**: los archivos se cargan en memoria al arrancar, ya comprimidos (brotli o gzip: de 131 KB a unos
  37 KB). Se piden con la versión en la ruta (`/static/v/<versión>/…`) y el navegador los guarda un año;
  al desplegar cambia la versión y se descarga lo nuevo. La página `/admin` anuncia todos los módulos para
  que se descarguen a la vez. El logo del ingreso bajó de 91 KB a 11 KB. Las respuestas JSON de más de
  1 KB también se comprimen.
- **Inicio**: las estadísticas pasaron de unas 20 consultas seguidas a 8 en paralelo, y el ingreso ya no pide
  las estadísticas completas tres veces (el contador del menú usa `/contadores`). Los catálogos se piden una
  sola vez aunque varias pantallas los necesiten a la vez.
- **Chat**: la pausa «escribiendo…» (`TYPING_DELAY_MS`) viene desactivada: cada respuesta llegaba entre 1 y
  1,7 segundos más tarde sin necesidad. Si en Azure está configurada, conviene ponerla en `0` o quitarla.
  El límite de mensajes y la sesión del cliente se leen a la vez.
- `GET /api/admin/ping` incluye `arranque` (hora en que arrancó el servidor): sirve para confirmar que un
  despliegue ya está en marcha.

## Colores corporativos, ícono y título

- La paleta de la empresa está al inicio de `src/public/admin/admin.css`: marino `#0D172B`, turquesa
  `#01B0C0`, cian `#17E1F3` y verde `#5FCCA2`, y el degradado del logo (turquesa → cian → verde).
- El turquesa de la marca no se lee bien como texto sobre blanco, así que se usa de fondo (botón principal,
  etapas completadas) con texto marino. Enlaces, pestañas y foco usan un turquesa más oscuro (`#017D88`).
  Todos los textos cumplen un contraste de al menos 4,5 a 1.
- El ícono de la pestaña es el mismo de recuperotusdatos.com (los dos aros), en `src/public/admin/icono-32.png`,
  `icono-192.png` e `icono-180.png` (este último para iPhone).
- La pestaña del navegador dice siempre «Panel Admin, laboratorio 24/7».

## Pendiente para la fase 2

Registro de quién hizo cada cambio; quitar la clave en la URL (`?key=`);
responder y tomar conversaciones desde el panel; tablero del laboratorio con tarjetas que se arrastran.
