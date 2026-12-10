# Panel de administración (`/admin`) — Fase 1 del rediseño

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
- Las otras 27 preguntas de la propuesta esperan datos de la empresa (forma de pago, comprobantes, entrega de
  datos, celulares, garantía, entre otros). Cuando estén confirmados, se agregan con otra carga única con
  nombre nuevo.

## Pendiente para la fase 2

Usuarios con acceso propio, roles y registro de quién hizo cada cambio; quitar la clave en la URL (`?key=`);
responder y tomar conversaciones desde el panel; tablero del laboratorio con tarjetas que se arrastran.
