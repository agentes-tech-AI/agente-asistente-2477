# Plan de pruebas — Atención en lenguaje natural

Asistente 2477 · Recupero 24/7 (WhatsApp)

## 1. Objetivo

Comprobar que el asistente entiende lo que el cliente escribe con sus propias palabras, en cualquier paso de la conversación, sin obligarlo a usar el menú numerado. También debe seguir atendiendo bien cuando la IA no responde.

## 2. Qué cambió

| Antes | Ahora |
|---|---|
| En el menú solo aceptaba del 1 al 6; cualquier otra cosa recibía «elija una opción del 1 al 6». | Entiende la intención: cotizar, precios, especialista, estado del caso, preguntas, saludo, agradecimiento. Los números siguen funcionando. |
| El primer mensaje se guardaba como nombre («quiero recuperar mi disco» quedaba como nombre del cliente). | Reconoce el nombre dentro de frases («me llamo…», «soy…») y responde la consulta antes de pedir los datos. |
| «mi correo es ana@x.com» se rechazaba como correo inválido. | Saca el correo y el celular de la frase. |
| La confirmación solo aceptaba «sí» o «no» exactos. | Acepta «sí, todo correcto», «el correo está mal» o «no, mi correo es otro: …» (corrige en el mismo mensaje). |
| Después de una pregunta libre el cliente quedaba en un modo de preguntas del que no salía. | Responde en cualquier paso y retoma lo que estaba pendiente. |
| Los servicios se elegían solo por número. | También por nombre («el de SSD»). |
| La cotización hacía siempre tres preguntas fijas. | Toma dispositivo, problema y urgencia de un solo mensaje o de varios, y solo pregunta lo que falta. |
| «¿Cómo va mi caso?» exigía el número de caso. | Muestra los casos del propio cliente; con varios, los lista. |
| Si pedía cotizar antes de registrarse, tenía que volver a pedirlo al terminar el registro. | Al terminar el registro continúa con lo que había pedido. |
| La IA podía inventar datos de la empresa (respondió una dirección en Miraflores que no existe). | Solo da los datos oficiales (Santiago de Surco, horario, emergencias 24/7 previa coordinación); si una respuesta trae una dirección, distrito, teléfono, correo o web que no son oficiales, se descarta. |

## 3. Cómo entiende los mensajes

Archivo: `src/services/nlu.js`.

1. **Reglas** (siempre, sin costo). Son frases y palabras clave en español que detectan la intención y extraen los datos: nombre, correo, celular, número de caso, dispositivo, síntoma y urgencia.
2. **IA** (Azure Foundry, `gpt-4o-mini`). Solo se usa cuando el mensaje no es inequívoco. Recibe el paso de la conversación y los últimos mensajes, y devuelve un JSON con la intención y los datos.
3. **Validación.** La IA no puede inventar datos: un correo, celular, número de caso o nombre que no aparece en el mensaje se descarta. Una intención o un dispositivo fuera de la lista también se descarta.
4. **Respaldo.** Si la IA falla, tarda más de `NLU_TIMEOUT_MS` o responde algo que no es JSON, se usan las reglas. Con `NLU_IA=0` solo se usan las reglas.

Las respuestas a preguntas libres siguen este orden: IA → preguntas frecuentes de la base → un mensaje con ejemplos de lo que puede escribir. A un mensaje en texto libre nunca responde «elija del 1 al 6».

**Tiempo de respuesta.** Entender el mensaje y responder con IA debe caber en `RESPUESTA_MAX_MS` (12 s por defecto). Si no queda tiempo para la IA, responde con las preguntas frecuentes.

**Cola de mensajes (desde diciembre de 2026).** El webhook ya no responde dentro de la petición de Twilio:

1. Guarda el mensaje en `mensajes_entrantes` y confirma a Twilio con una respuesta vacía en milisegundos. El `MessageSid` es único, así que un mensaje que Twilio entrega dos veces se responde una sola vez.
2. Muestra «escribiendo…» al cliente, salvo si espera a una persona.
3. Espera `AGRUPAR_MS` (3 s) por si el cliente sigue escribiendo, y responde la ráfaga en un solo mensaje. Nunca espera más de `AGRUPAR_MAX_MS` (8 s) desde el primer mensaje. Un saludo suelto dentro de una ráfaga se ignora («hola» + «2» = opción 2).
4. Responde un turno a la vez por conversación: lo que llega mientras responde va en el turno siguiente.
5. Envía la respuesta por la API de Twilio y reintenta los errores pasajeros (sin conexión, 429, 5xx). Un texto de más de 1.600 caracteres se envía en partes.
6. Si no puede responder, se disculpa con el cliente y la conversación aparece en Inicio del panel con el motivo «falla técnica».
7. Al arrancar, y cada minuto, retoma los mensajes que quedaron sin responder por un reinicio o un despliegue.

Con `PROCESAMIENTO_ASINCRONO=0` vuelve a responder dentro de la petición, como antes. También responde así si la cola no puede guardar el mensaje, por ejemplo mientras la base de datos arranca.

**Entregas y plantillas (desde diciembre de 2026).** Cada mensaje que sale por la API de Twilio pide un `statusCallback`, y Twilio informa a `/webhook/estado` (con firma) si se envió, se entregó, se leyó o no llegó:

1. El estado queda en el mensaje (`messages.entrega`, con el código de error de WhatsApp) y solo avanza: un «enviado» que llega tarde no tapa un «leído».
2. Las respuestas del asistente se marcan `tipo='respuesta'`, y los avisos de caso `tipo='aviso'` con su número de caso.
3. Si una respuesta del asistente no llega, la conversación aparece en Inicio con el motivo «falla técnica».
4. Si un aviso de caso no llega, aparece en Inicio durante 7 días, hasta que llegue un aviso posterior del mismo caso.
5. En el chat y en el historial del caso se ve cada mensaje como enviado, entregado, leído o no llegó (con el motivo).
6. **Configuración → WhatsApp** muestra el resumen de 30 días y los mensajes que no llegaron. También muestra si Meta aprobó cada plantilla de aviso, con su categoría (utilidad o marketing) y su texto, para confirmar que no tenga promociones.

Fuera de las 24 h desde el último mensaje del cliente, WhatsApp solo entrega plantillas aprobadas (error 63016). Desde octubre de 2026 una plantilla de marketing se cobra y Meta puede no entregarla (error 63049).

## 4. Niveles de prueba

| Nivel | Qué prueba | Archivos | Necesita | Cuándo |
|---|---|---|---|---|
| **N1** Comprensión | Intención y datos de cada frase; correo, celular, caso, nombre; cuándo se consulta a la IA; validación y respaldo de la IA (simulada) | `test/nlu.test.js`, `test/corpus-nlu.json` | Nada (sin base de datos ni IA) | En cada cambio: `npm test` y en cada PR (GitHub Actions «Pruebas») |
| **N2** Conversaciones completas | Mensajes sucesivos como en WhatsApp: respuestas, estados y datos guardados | `test/conversacion.test.js`, `test/apoyo-bd.js` | PostgreSQL de pruebas; IA simulada | En cada cambio: `npm test` y en cada PR |
| **N2** Cola de mensajes | Confirmación inmediata, mensajes repetidos, ráfagas, un turno a la vez, reintentos, fallas y mensajes retomados al arrancar | `test/cola.test.js` | PostgreSQL de pruebas; Twilio simulado | En cada cambio: `npm test` y en cada PR |
| **N2** Entregas y plantillas | `statusCallback` en cada envío, firma en `/webhook/estado`, estado que solo avanza, avisos y respuestas que no llegaron, resumen y revisión de plantillas | `test/entregas.test.js` | PostgreSQL de pruebas; Twilio simulado | En cada cambio: `npm test` y en cada PR |
| **N3** Precisión con la IA real | Corpus completo contra Azure Foundry; precisión de intenciones ≥ 90 % | `scripts/evaluar-nlu.js` | Credenciales de Azure Foundry (unas 75 llamadas, costo mínimo) | Antes de desplegar cambios en `nlu.js`, en el prompt o en el modelo |
| **N4** Prueba manual en WhatsApp | El guion de la sección 7 con un número real | — | Número de WhatsApp de pruebas (o sandbox de Twilio) apuntando a un entorno de pruebas | Antes de pasar a producción |
| **N5** Monitoreo en producción | Mensajes no entendidos, intenciones más frecuentes, uso de la IA | App Insights y tabla `messages` | Acceso a Azure | Cada semana durante el primer mes; luego cada mes |

## 5. Matriz de escenarios

R = registro · A = atención · C = casos · S = seguridad y privacidad · I = IA

| ID | Escenario | Ejemplo del cliente | Resultado esperado | Cubierto en |
|---|---|---|---|---|
| R1 | Saludo inicial | «Hola» | Bienvenida y pide el nombre | N2 |
| R2 | Nombre dentro de una frase | «me llamo ana pérez» | Guarda «Ana Pérez» y pide el correo | N1, N2 |
| R3 | Nombre y correo juntos | «soy Luis Gómez y mi correo es luis@correo.pe» | Pasa directo a la confirmación | N1, N2 |
| R4 | Consulta como primer mensaje | «¿Cuánto cuesta recuperar una USB?» | Da el precio y pide el nombre; la pregunta no se guarda como nombre | N2 |
| R5 | Nombre suelto como primer mensaje | «Rosa Quispe» | Primero la bienvenida; el nombre se acepta cuando se pide | N2 |
| R6 | Pide cotizar antes de registrarse | «se me borraron las fotos del celular» | Registra los datos y continúa la cotización sin volver a preguntar | N2 |
| R7 | Confirmación con sus palabras | «sí, todo bien» · «ok perfecto» | Registro completado | N1, N2 |
| R8 | Corrige dentro de la confirmación | «no, mi correo es otro: ana@nuevo.pe» | Cambia el correo y vuelve a confirmar | N1, N2 |
| R9 | Indica qué corregir | «el nombre está mal» | Pide solo ese dato | N2 |
| R10 | Correo inválido | «ana@correo» | Lo vuelve a pedir | N2 |
| R11 | Número oculto por WhatsApp | «mi celular es 987 654 321» | Guarda +51987654321 | N1, N2 |
| R12 | Saludo a mitad del registro | «hola» | Recuerda el dato que falta | N2 |
| R13 | Pregunta a mitad del registro | «¿atienden los sábados?» | Responde y retoma el dato pedido | N2 |
| A1 | Precios | «quiero ver los precios» | Lista de servicios | N1, N2 |
| A2 | Servicio por su nombre | «el de SSD» | Detalle del servicio | N2 |
| A3 | Cotización paso a paso | «sí, quiero cotizar» → síntoma → «no hay apuro» | Solicitud registrada con urgencia «Sin urgencia» | N2 |
| A4 | Cotización en un mensaje | «mi disco duro externo se cayó… lo necesito urgente» | Solicitud registrada sin más preguntas | N1, N2 |
| A5 | Menú numerado | «1», «menú», «4», «2» | Funciona igual que antes | N2 |
| A6 | Especialista | «quiero hablar con una persona» | Derivación a un especialista | N1, N2 |
| A7 | Agradecimiento y despedida | «muchas gracias» · «chau» | Respuesta cordial, sin repetir el menú | N2 |
| A8 | Mensaje incomprensible | «xyz qwerty» | Ejemplos de lo que puede escribir | N2 |
| A9 | Consulta sin IA | «¿Qué formas de pago aceptan?» | Respuesta de las preguntas frecuentes | N2 |
| A10 | Pregunta en medio de la cotización | «¿cuánto demora el proceso?» | Responde y repite el dato pedido | N2 |
| A11 | Cancelar | «mejor no» | Vuelve al menú | N1, N2 |
| A12 | Número oculto, cliente ya registrado | «hola» → «prefiero no» | Pide el celular una vez y permite omitirlo | N2 |
| A13 | Comentario mientras espera | «también hace un ruido raro» | Se registra como comentario; no abre otra solicitud | N2 |
| A14 | Conversación iniciada antes del cambio | Cotización a medias guardada con el formato anterior | Se completa sin errores | N2 |
| C1 | Estado sin número (un caso) | «¿cómo va mi caso?» | Muestra su caso | N2 |
| C2 | Varios casos | «¿cómo va mi caso?» → «2» | Lista los casos y luego el detalle | N2 |
| C3 | Sin casos | «¿Ya está listo mi equipo?» | Lo indica y ofrece consultar con el número | N2 |
| C4 | Número de caso en una frase | «quiero saber el estado del caso 1» | Detalle de CASO-0001 | N1, N2 |
| C5 | Pregunta concreta sobre su caso | «¿me confirmas el estado y cuál fue el problema?» | La IA responde exactamente eso con los datos del caso (problema, diagnóstico, estado, pago); no repite la ficha | N1, N2 |
| C6 | Pregunta de seguimiento | Ficha del caso → «¿y qué fue lo que pasó?» | Responde sobre el caso que se acaba de mostrar | N2 |
| C7 | Varios casos | «¿cuál de mis equipos ya está listo?» | La IA recibe todos sus casos y responde cuál | N2 |
| C8 | Pregunta concreta sin IA o si la IA falla | «¿cuál fue el problema de mi disco?» | Ficha del caso, que incluye el problema reportado y el diagnóstico | N2 |
| S1 | Caso de otro cliente | Otro número pregunta por CASO-0001 | Mismo mensaje que un caso inexistente; evento `ConsultaCasoAjena` | N2 |
| S4 | La IA solo ve casos propios | Otro cliente pregunta por «mi equipo» o por CASO-0001 | La IA recibe solo los casos de quien escribe; con un caso ajeno no se llama a la IA | N2 |
| S2 | La IA inventa un dato | La IA devuelve un correo que no está en el mensaje | Se descarta; vuelve a pedir el correo | N1, N2 |
| S3 | Un DNI no es un celular | «mi DNI es 45678912» | No se guarda como celular | N1 |
| I1 | La IA guía la cotización | «mi compu ya no quiere prender…» | Usa el dispositivo y el síntoma que entendió la IA | N1, N2 |
| I2 | Consulta respondida por la IA | «¿y eso de la garantía cómo es?» | Respuesta de la IA | N2 |
| I3 | «sí» después de un ofrecimiento | La IA ofrece cotizar → «sí» | Inicia la cotización | N2 |
| I4 | La IA falla o tarda | Tiempo agotado | Se entiende con las reglas | N1, N2 |
| I5 | La IA responde algo que no es JSON | Texto libre | Se usan las reglas | N1 |
| I6 | Queda poco tiempo para responder | Tiempo restante < 1,5 s | No espera a la IA; responde con las preguntas frecuentes | N2 |
| D1 | Instrucciones de la IA | Cualquier consulta | La IA recibe la ubicación (Santiago de Surco, Lima, Perú), el horario, las emergencias 24/7 previa coordinación, la regla «no inventar» y temperatura ≤ 0,3 | N2 |
| D2 | La IA inventa una dirección | «cuál es la dirección» → «Av. José Larco 812, Of. 601, Miraflores» | Se descarta; responde con la ubicación oficial y ofrece un especialista; evento `RespuestaIADescartada` | N1, N2 |
| D3 | Dato inventado en una respuesta anterior | El historial trae «Miraflores» y la IA lo repite | Se descarta: las respuestas anteriores del asistente no sirven de respaldo | N1, N2 |
| D4 | La IA inventa un teléfono, correo o web | «(01) 445-7788», «ventas@…pe» | Se descarta; responde con las preguntas frecuentes | N1, N2 |
| D5 | El cliente menciona su distrito | «vivo en Miraflores, ¿me queda cerca?» | Se acepta la respuesta que lo menciona | N1, N2 |
| D6 | Sin falsos positivos | Precios, plazos, fechas, horas y números de caso o ticket | No se descartan | N1 |
| D7 | Ubicación y horario sin IA | «¿cuál es la dirección?», «¿atienden los domingos?» | Respuesta fija con los datos oficiales | N1, N2 |

## 6. Criterios de aceptación

- **N1 y N2:** el 100 % de las pruebas pasa, y el check «Pruebas» del PR está en verde.
- **N3:** con IA, la precisión de intenciones es ≥ 90 % (`UMBRAL_NLU`). Con solo reglas (`--reglas`), el 100 % de las frases no marcadas `soloIA`.
- **N4:** el guion de la sección 7 se completa sin fallos bloqueantes, y cada respuesta llega en menos de 10 s.
- **N5, primer mes:**
  - Los mensajes no entendidos (`MensajeNoEntendido`) son menos del 5 % de los entrantes.
  - Ningún evento `ConsultaCasoAjena` queda sin revisar.
  - Ninguna respuesta enviada trae una dirección, teléfono, correo o web que no sea oficial. Revise los eventos `RespuestaIADescartada` para saber qué intentó inventar la IA.
  - Un mensaje en texto libre nunca recibe «elija una opción del 1 al 6» (solo se usa si escriben un número fuera del menú, como «7»).

## 7. Guion de prueba manual (N4)

Use un número que no esté registrado y otro que sí lo esté. Marque cada paso.

**Cliente nuevo**

- [ ] «Hola, se me cayó el disco externo y ya no lo reconoce la compu» → responde sobre el *disco duro* y pide el nombre.
- [ ] «ana pérez» → «Muchas gracias, *Ana Pérez*» y pide el correo.
- [ ] «mi correo es ana@correo.pe» → muestra la confirmación de datos.
- [ ] «el correo está mal» → pide solo el correo; «ana@nuevo.pe» → vuelve a confirmar con el correo nuevo.
- [ ] «sí, correcto» → registro completado con ticket RTD-XXXX y continúa la cotización preguntando la urgencia.
- [ ] «para hoy si se puede» → solicitud registrada, urgencia 🔴 Urgente.
- [ ] En el panel `/admin`, la solicitud aparece con dispositivo, problema y urgencia.

**Cliente registrado**

- [ ] «¿cuánto cuesta recuperar un SSD?» → detalle del servicio SSD / NVMe.
- [ ] «sí, quiero cotizar» → pide el síntoma (ya sabe el dispositivo).
- [ ] «¿cuánto demora?» → responde y vuelve a pedir el síntoma.
- [ ] «mejor no» → vuelve al menú.
- [ ] «¿cómo va mi caso?» → muestra sus casos (o indica que no tiene).
- [ ] «¿qué días atienden?» → lunes a viernes de 9:00 a.m. a 7:00 p.m. y sábados de 9:00 a.m. a 2:00 p.m.; emergencias 24/7 previa coordinación.
- [ ] «¿cómo envío mi disco?» → en persona o por courier, sin inventar distritos ni direcciones.
- [ ] «¿cuál es la dirección?» → Santiago de Surco, Lima, Perú; la dirección exacta la confirma un especialista. Nunca una calle ni otro distrito.
- [ ] «¿me confirmas el estado y cuál fue el problema?» → responde con el problema y el estado de su caso, sin repetir la ficha.
- [ ] «¿y cuándo lo puedo recoger?» → responde sobre ese mismo caso; si el dato no está registrado, lo dice y ofrece un especialista.
- [ ] «estado del caso 9999» → «no encontramos un caso…».
- [ ] «quiero hablar con una persona» → derivación a un especialista.
- [ ] «1» → lista de servicios (el menú numerado sigue funcionando).
- [ ] «asdfgh» → mensaje con ejemplos, sin «elija una opción del 1 al 6».
- [ ] «muchas gracias» y «chau» → respuestas cordiales.

**Número oculto** (cuenta con nombre de usuario de WhatsApp, si está disponible)

- [ ] Durante el registro pide el celular; «mi cel es 987 654 321» se guarda como +51987654321.

**Otro cliente**

- [ ] Desde otro número, «estado del caso N» con un caso del primer cliente → «no encontramos un caso…», sin mostrar datos.

## 8. Cómo ejecutar las pruebas

Instale las dependencias (una vez):

```powershell
npm ci
```

Las pruebas de conversación (N2) necesitan PostgreSQL. Hay dos opciones:

**A. PostgreSQL temporal automático.** No requiere instalar nada más; se descarga una vez (ocupa ~110 MB):

```powershell
npm install --no-save embedded-postgres
```

**B. Una base de pruebas propia.** Su nombre debe contener «test» o «prueba», porque sus tablas se vacían en cada prueba. Nunca use la base de producción.

```powershell
$env:TEST_PGHOST='localhost'; $env:TEST_PGDATABASE='asistente_test'; $env:TEST_PGUSER='postgres'; $env:TEST_PGPASSWORD='postgres'
```

Sin ninguna de las dos, las pruebas de conversación aparecen como omitidas y las de comprensión se ejecutan igual.

Ejecute las pruebas N1 y N2:

```powershell
npm test
```

Ejecute la evaluación con la IA real (N3). Usa las variables `AZURE_FOUNDRY_*` del archivo `.env`:

```powershell
npm run evaluar-nlu
```

Ejecute la evaluación solo con reglas, sin IA:

```powershell
npm run evaluar-nlu -- --reglas
```

En GitHub, el flujo `.github/workflows/pruebas.yml` ejecuta `npm test` con una base PostgreSQL en cada pull request y en cada push a `main`. No despliega nada.

## 9. Cómo ampliar el corpus de frases

`test/corpus-nlu.json` es una lista de frases reales o realistas. Cada frase tiene estos campos:

| Campo | Significado |
|---|---|
| `texto` | Lo que escribe el cliente |
| `estado` | Paso de la conversación (por defecto `menu`): `welcome`, `welcome_email`, `welcome_phone`, `welcome_confirm`, `services`, `service_detail`, `contact`, `ask_phone`… |
| `intencion` | Intención esperada; `null` si no importa |
| `entidades` | Datos esperados: valor exacto, `true` (debe tener algún valor) o `null` (no debe tener) |
| `soloIA` | `true` si solo la IA puede entenderla; N1 la omite y N3 la evalúa |

Cuando el monitoreo (N5) muestre un mensaje mal entendido:

1. Agréguelo al corpus con la respuesta esperada.
2. Ejecute `npm test`. Si falla, ajuste las reglas en `nlu.js` o márquelo `soloIA`.
3. Ejecute `npm run evaluar-nlu` para confirmar que la IA lo entiende.

## 10. Monitoreo en producción (N5)

**Intenciones de la última semana**, y cuántas resolvió la IA y cuántas las reglas (App Insights → Logs):

```kusto
customEvents
| where timestamp > ago(7d) and name == "IntencionDetectada"
| summarize mensajes = count() by intencion = tostring(customDimensions.intencion), fuente = tostring(customDimensions.fuente)
| order by mensajes desc
```

**Porcentaje de mensajes no entendidos:**

```kusto
customEvents
| where timestamp > ago(7d) and name in ("IntencionDetectada", "MensajeNoEntendido")
| summarize total = countif(name == "IntencionDetectada"), noEntendidos = countif(name == "MensajeNoEntendido")
| extend porcentaje = round(100.0 * noEntendidos / total, 1)
```

**Qué escribieron los clientes cuando el asistente no entendió** (PostgreSQL). Use estos mensajes para ampliar el corpus; contienen datos de clientes, así que no los copie fuera de la empresa:

```sql
SELECT i.created_at, i.body
FROM messages o
JOIN LATERAL (
  SELECT body, created_at FROM messages
  WHERE phone = o.phone AND direction = 'in' AND created_at <= o.created_at
  ORDER BY created_at DESC LIMIT 1
) i ON true
WHERE o.direction = 'out'
  AND o.body LIKE '%no logré entender%'
  AND o.created_at > NOW() - INTERVAL '7 days'
ORDER BY i.created_at DESC;
```

**Respuestas de la IA descartadas por datos inventados** (qué intentó inventar):

```kusto
customEvents
| where timestamp > ago(7d) and name == "RespuestaIADescartada"
| project timestamp, motivo = tostring(customDimensions.motivo)
| order by timestamp desc
```

**Tiempo de respuesta real**, desde el primer mensaje del cliente hasta que sale la respuesta (incluye la espera de la ráfaga). Desde que existe la cola, la duración del webhook en `requests` ya no lo mide: el webhook solo confirma.

```kusto
customEvents
| where timestamp > ago(30d) and name == "MensajeEnviado" and isnotempty(customDimensions.latencia_ms)
| extend latencia_s = todouble(customDimensions.latencia_ms) / 1000, mensajes = toint(customDimensions.mensajes)
| summarize respuestas = count(), p50_s = round(percentile(latencia_s, 50), 1), p95_s = round(percentile(latencia_s, 95), 1),
            max_s = round(max(latencia_s), 1), rafagas = countif(mensajes > 1)
```

**Mensajes repetidos por Twilio y respuestas que no se pudieron enviar:**

```kusto
union
  (customEvents | where timestamp > ago(30d) and name == "MensajeDuplicado" | summarize veces = count() by que = "Mensaje repetido descartado"),
  (traces | where timestamp > ago(30d) and message startswith "[COLA]" | summarize veces = count() by que = substring(message, 0, 60))
| order by veces desc
```

**Mensajes que no llegaron**, por tipo y código de error de WhatsApp (63016: fuera de las 24 h sin plantilla; 63049: Meta no entregó un mensaje de marketing; 63003 y 63024: número sin WhatsApp o inválido). `sin_registro` son los avisos al equipo, que no se guardan en Conversaciones:

```kusto
customEvents
| where timestamp > ago(30d) and name == "MensajeNoEntregado"
| summarize veces = count() by tipo = tostring(customDimensions.tipo), error = tostring(customDimensions.error)
| order by veces desc
```

**Intentos de ver casos ajenos:**

```kusto
customEvents
| where timestamp > ago(30d) and name == "ConsultaCasoAjena"
| project timestamp, cliente = tostring(customDimensions.cliente), numero = tostring(customDimensions.numero)
```

## 11. Configuración

| Variable | Por defecto | Para qué |
|---|---|---|
| `NLU_IA` | `1` | `0` usa solo las reglas para entender los mensajes |
| `NLU_TIMEOUT_MS` | `6000` | Tiempo máximo de la IA para entender un mensaje |
| `AI_TIMEOUT_MS` | `9000` | Tiempo máximo de la IA para responder una consulta |
| `AI_TEMPERATURE` | `0.2` | Creatividad de la IA al responder (0 a 1); baja para que no invente datos |
| `RESPUESTA_MAX_MS` | `12000` | Tiempo máximo para responder un mensaje completo |
| `PROCESAMIENTO_ASINCRONO` | `1` | `0` responde dentro de la petición de Twilio, sin cola |
| `AGRUPAR_MS` | `3000` | Espera por si el cliente sigue escribiendo |
| `AGRUPAR_MAX_MS` | `8000` | Espera máxima desde el primer mensaje de la ráfaga |
| `INDICADOR_ESCRIBIENDO` | `1` | `0` no muestra «escribiendo…» (función en beta de Twilio) |
| `TWILIO_STATUS_CALLBACK_URL` | `/webhook/estado` del mismo servidor | Dónde informa Twilio si cada mensaje llegó; sin URL pública (desarrollo local) no se pide |
| `TYPING_DELAY_MS` | `0` | Pausa «escribiendo…» antes de responder; desactivada por defecto |
| `UMBRAL_NLU` | `0.9` | Precisión mínima de `evaluar-nlu` |

## 12. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| La IA tarda y Twilio corta la respuesta | El webhook confirma al instante y responde después por la API (cola); tiempos límite de la IA y presupuesto de 12 s; respaldo con reglas y preguntas frecuentes |
| Twilio entrega dos veces el mismo mensaje | `MessageSid` único en `mensajes_entrantes`: el repetido se descarta |
| Un reinicio o despliegue deja mensajes sin responder | Quedan pendientes en `mensajes_entrantes` y se retoman al arrancar y cada minuto |
| Un aviso de caso no llega (fuera de las 24 h, plantilla no aprobada o clasificada como marketing) | `statusCallback`: el aviso que no llegó aparece en Inicio y en Configuración → WhatsApp, que también muestra si cada plantilla está aprobada y su categoría |
| Twilio informa el estado antes de que el envío quede guardado | Si el mensaje aún no figura, se reintenta a los 3 s; el estado solo avanza, así que el orden de llegada no importa |
| La IA entiende mal o inventa datos | Validación de los datos contra el mensaje, lista cerrada de intenciones y dispositivos, corpus y evaluación N3 |
| La IA inventa datos de la empresa (dirección, teléfono, correo, web) | Datos oficiales en las instrucciones, regla «no inventar», temperatura 0,2 y filtro que descarta la respuesta si trae un dato que no está en sus fuentes (D1–D7) |
| Mayor costo de IA | Los mensajes inequívocos (números, saludos, correos, «sí» al confirmar) no llaman a la IA; la clasificación es un JSON corto con `gpt-4o-mini` |
| Un cliente ve datos de otro | Se mantiene la regla del PR #4 (solo casos propios, mismo mensaje para caso ajeno o inexistente); cubierto en N2 (S1) y en el guion N4 |
| Clientes acostumbrados al menú | El menú numerado sigue funcionando igual (A5) |
| Conversaciones en curso al desplegar | Las cotizaciones a medias con el formato anterior se completan (A14); el panel sigue leyendo dispositivo, problema y urgencia |
| Sin Redis o PostgreSQL de pruebas en el equipo de desarrollo | Sin `REDIS_URL` la sesión se lee de PostgreSQL; las pruebas N2 se omiten si no hay base |
