# Cómo contribuir

¡Gracias por ayudar! Puedes escribir en español o en inglés.

## Reportar un error
Abre un *issue* con: qué hiciste, qué esperabas, qué pasó, y tu navegador y sistema. No adjuntes imágenes privadas.

## Proponer cambios
1. Haz un *fork* y crea una rama.
2. Ejecuta `npm test` y prueba en el navegador con `python -m http.server 8000`.
3. Abre un *pull request* pequeño y explica el cambio.

## Principios del proyecto
- **Privacidad:** nada de subir imágenes, analíticas ni rastreadores.
- **Sencillez:** sitio estático, sin paso de compilación y sin recursos de terceros en tiempo de ejecución.
- La geometría va en `js/core.js` y lleva pruebas.
- Si añades un archivo al sitio, agrégalo a `sw.js` y cambia la versión de la caché.

## Traducciones
Copia un bloque de `js/i18n.js`, tradúcelo y añade la opción en el selector `#lang` de `index.html`.
La prueba automática comprueba que español e inglés tengan las mismas claves.
