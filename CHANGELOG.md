# Cambios

## 0.9.0

- Descargas rehechas sobre el JDownloader 2 oficial, sin compilar ni modificar. Se instala con su propio instalador, vive en `/config/jd2` y actualiza solo sus conectores. Detecta, comprueba y descarga todos los enlaces web, incluido MEGA; Gopeed queda solo para los enlaces magnet. Se retiran los lectores de alojamientos propios de Muxplorer.
- Corrige los enlaces que no se detectaban. El capturador cerraba la consulta con las primeras respuestas de JDownloader y perdía el resto; esos enlaces quedaban en su lista interna y se descartaban como duplicados en todos los intentos siguientes. Ahora espera al final real de cada captura y cada enlace pegado recibe siempre un resultado.
- Se descarga exactamente el enlace capturado, sin volver a analizarlo.
- Un alojamiento que bloquea la IP ya no detiene el resto de la cola (JDownloader esperaba a que se reiniciara el router).
- Las descargas, las pausas y las cuentas sobreviven a fallos y reinicios de JDownloader, que se vigila y se recupera solo. Una descarga perdida por un fallo se vuelve a añadir.
- Las cuentas muestran la respuesta real del alojamiento y no repiten el inicio de sesión en cada arranque. Real-Debrid y KatFile pasan a usuario y contraseña, y TeraBox a cookies, que es lo que admite JDownloader. Desaparece la cuenta por lote: JDownloader elige la adecuada.
- Seguridad: Click’n’Load ya no ejecuta en el servidor el código que envía la página web.
- Extensión 2.0: reCAPTCHA y hCaptcha, Click’n’Load y «Enviar a Muxplorer». Los enlaces se conservan hasta que Muxplorer los recibe, solo actúa en los orígenes autorizados y pide menos permisos. Se retiran Turnstile, CutCaptcha y la captura de enlaces finales en el navegador, que el motor oficial no admite.
- MakeMKV 2.1.0, que corrige el cierre de la 2.0.0 al leer discos sin protección y el tratamiento de BD+. Sustituye a la 1.18.4, retirada de la web oficial.

## 0.8.0

- Motor JDownloader 2 headless integrado: miles de conectores de alojamientos, desencriptadores de carpetas y acortadores, cuentas premium y Debrid de cualquier dominio soportado, contenedores `.dlc`/`.rsdf`/`.ccf` y Click'n'Load v2. Los CAPTCHA (imagen, clic, reCAPTCHA, hCaptcha, Turnstile y CutCaptcha) se resuelven dentro de Muxplorer o, si el sitio no se deja incrustar, en una pestaña.
- Extensión del navegador compatible con Firefox y Chrome, con menú «Enviar a Muxplorer» e interceptación de Click'n'Load.
- Cola más compacta: cada descarga ocupa una sola línea con una barra de progreso fina y acciones con icono.
- Paquetes plegables: los enlaces añadidos juntos (carpetas o lotes) y los multiparte se agrupan en un paquete con su progreso, velocidad y tiempo restante totales; se reordenan y priorizan juntos.
- El número de descargas en paralelo (1–20) se elige desde la propia cola.
- Visor de archivos comprimidos: doble clic (o «Ver contenido…») en un `.7z`, `.rar`, `.zip` o `.tar` muestra lo que hay dentro sin extraerlo, con filtro y soporte de contraseña.
- Nueva opción «Conservar archivos dañados» al extraer: publica lo recuperado aunque alguna parte falle la comprobación CRC o esté incompleta.

## 0.7.0

- Cola con orden y prioridades: cada descarga o paquete se puede subir, bajar, llevar al principio o al final y marcar con prioridad alta, normal o baja. Muxplorer decide cuántas descargas corren a la vez (configurable en Ajustes) y deja el resto «En cola».
- Descargas gratuitas como JDownloader: el servidor sigue los pasos del alojamiento (formularios, cuenta atrás, esperas entre descargas y límites) y pide el enlace final desde su propia IP. Los CAPTCHA de texto de XFileSharing se resuelven solos y los de imagen se muestran en la descarga.
- Extensión de Chrome (`apps/extension`) para resolver reCAPTCHA, hCaptcha y Turnstile dentro de Muxplorer sobre el dominio real del alojamiento. Si el servidor no puede continuar, la descarga se completa en el navegador y el enlace final vuelve a Muxplorer (extensión, marcador «Enviar a Muxplorer» o pegándolo).
- El comprobador lee nombre y tamaño de las páginas de alojamientos (KatFile, Rapidgator, 1fichier sin cuenta y sitios XFileSharing), detecta archivos borrados y ya no marca como «Sin confirmar» los enlaces que solo necesitan CAPTCHA.

## 0.6.1

- Marca como dudosos los enlaces con tamaño sin confirmar, archivos sin extensión y posibles páginas web. Los enlaces dudosos se pueden seleccionar manualmente.
- Mantiene visible la selección en el capturador, añade un filtro de enlaces dudosos y permite deseleccionar todo sin cambiar de filtro.

## 0.6.0

- Rediseña el gestor de descargas con tres secciones separadas (**Cola**, **Capturador** y **Ajustes**), modales personalizados y estética unificada con Muxplorer.
- Añade acciones globales en lote (_Pausar todo_, _Reanudar todo_, _Limpiar finalizadas_), acciones por paquete multiparte y contadores reales en los filtros de estado.
- Mejora el capturador con extracción inteligente de enlaces desde texto mezclado, importación/arrastre de archivos `.txt`, selector opcional de cuenta por lote, filtros rápidos y limpieza de enlaces no disponibles.

## 0.5.0

- Añade el inicio de sesión web de 1fichier con correo y contraseña y selección automática de la cuenta para sus enlaces.

## 0.4.1

- Distingue las credenciales rechazadas, los bloqueos de acceso y los límites de solicitudes de 1fichier.
- Indica qué variable de configuración falta cuando Gopeed está desactivado.

## 0.4.0

- Añade cuentas de TeraBox, Nitroflare, Rapidgator y KatFile con comprobación de credenciales y selección automática por enlace.
- Comprueba la disponibilidad de los enlaces antes de enviarlos a la cola y elimina el límite de 20 por lote.
- Agrupa los volúmenes numerados y avisa de las partes que faltan en un paquete.

## 0.3.0

- Ajustes de descargas con carpeta predeterminada en Downloads o PlexMedia y destino alternativo para cada lote.
- Cuentas de 1fichier, MEGA y Real-Debrid con secretos cifrados. Descarga de enlaces públicos de archivos y carpetas de MEGA.
- Búsqueda por nombre, filtros de estado, destino en el historial y velocidad total de las descargas.

## 0.2.0

- Gestor de descargas integrado con Gopeed 1.9.3, con alta por lotes, progreso, pausa, reanudación y cancelación.
- Publicación recuperable de archivos y paquetes en Downloads, con acceso directo desde el explorador y protección contra sobrescrituras.
- MakeMKV detecta fallos de guardado aunque el motor devuelva código 0, descarta MKV parciales y muestra los errores de origen o del motor en lugar de un aviso genérico sobre la licencia.
- Las operaciones fallidas retiran el porcentaje del motor para evitar mostrarse al 100 %.

## 0.1.6

- MKVToolNix permite añadir varios archivos desde el diálogo de remux y combinar sus pistas sin recodificar.
- Archivos y pistas identificados por color, número y nombre de origen; retirada de fuentes adicionales y protección contra duplicados.
- Las pistas de vídeo adicionales aparecen desmarcadas para facilitar añadir audios de otras películas.

## 0.1.5

- Filas de pistas más compactas (64 px) y logos de hasta 80 × 40 px.
- Editor simplificado de tags desde el menú contextual del MKV: título, nombres e idiomas de pistas y flags default/forced mediante `mkvpropedit`, sin remuxear. Detección de cambios desde la apertura y verificación posterior de metadatos.
- Revisión de pistas por grupos plegables de vídeo, audio y subtítulos, con tipografía mayor y sin repetir el archivo de origen en cada fila.
- Borrado de todos los nombres de pista desde el pie de la modal, banderas de idioma y logos de códec del skin Kodi Aeon Nox SiLVO. Códec y canales en la primera columna, logo en una columna independiente de hasta 80 px antes del nombre de pista, sin número de pista visible.
- Extensión `.mkv` automática en los campos de salida de revisión y remux; eliminados los avisos redundantes de la modal.
- Inicio manual sin límite de tareas simultáneas; eliminado el bloqueo al pulsar Empezar con dos trabajos activos.
- Concurrencia automática sin máximo fijo y cola sin el anterior tope de 100 trabajos. La planificación no depende del límite visual del historial.

## 0.1.4

- Preparación de ISO/BDMV con MKVToolNix en la cola de operaciones, con progreso, cancelación y reapertura para elegir títulos.
- La preparación ISO se conserva y reutiliza al crear los MKV para evitar una segunda extracción completa.
- Botón Empezar para ejecutar manualmente una segunda tarea, respetando un máximo de dos activas.
- Revisión de pistas editable con teclado: corregido el manejador del fondo del diálogo que impedía enfocar los campos, además de evitar controles de foco simultáneos.
- Tipografía más grande y textos de pistas con mayor contraste.
- Icono para retirar operaciones terminadas de la lista, con limpieza de temporales y conservación del resultado y del historial.

## 0.1.3

- Dos opciones para ISO/BDMV: MKVToolNix 103.0 sobre fuentes descifradas (con capítulos MPLS) y MakeMKV.
- MakeMKV fijado a 1.18.4 para evitar la regresión Linux de 2.0.0 al abrir Blu-ray desde archivos; recuperación de activación también tras salida anormal o aviso de versión antigua.
- Progreso actualizado por HTTP cada dos segundos además de SSE, sin retener el máximo anterior si 7-Zip reinicia su contador.
- Logs JSON de servidor, operaciones, procesos, progreso y activación, con credenciales redactadas.
- Pruebas reales de ambos motores desde ISO y BDMV, revisión de pistas y publicación, con un Blu-ray sintético incluido en el repositorio.

## 0.1.2

- Progreso de extracción en directo sin esperar al siguiente redibujado y eventos SSE independientes para cada actualización.
- Activación beta de MakeMKV desde su anuncio oficial al detectar evaluación pendiente o caducada, conservando licencias personales.
- Botones laterales del ratón para navegar por el historial del panel y de los selectores sin salir de la aplicación.

## 0.1.1

- MakeMKV se instala con permisos de ejecución correctos y queda habilitado desde el primer arranque. Se elimina el diálogo adicional de aceptación y el aviso de instalación manual.
- La imagen se comprueba ejecutando MakeMKV como usuario sin privilegios; las pruebas de Docker y navegador verifican que aparece disponible automáticamente.
- Se leen en directo los porcentajes que 7-Zip redibuja sobre la misma línea y se descartan valores atrasados o porcentajes que forman parte de un nombre de archivo.
- La validación, publicación y limpieza de una extracción se muestran como etapas independientes sin un porcentaje estimado.
- Al cancelar se retira el porcentaje incompleto y se muestra la cancelación como un estado normal, sin un falso error.
- Las respuestas HTTP antiguas no pueden sustituir el progreso ni el estado recibido después por SSE.
- Las imágenes validadas se publican con una etiqueta de versión, además de `latest` y la etiqueta del commit.
