# ▦ PosterTiler

**Convierte cualquier imagen en un póster gigante con tu impresora.** Divide la imagen en hojas A4 (u otro tamaño) y descarga un PDF con las páginas en orden.

Gratis, de código abierto, sin registro, sin marcas de agua y sin límite de tamaño por plan. **Tus imágenes se procesan en tu dispositivo y no se suben a ningún servidor.**

👉 **[Usar PosterTiler en el navegador](https://gino2727.github.io/PosterTiler/)**

![Captura de PosterTiler](docs/captura.png)

[English version below](#english)

## Funciones

- **Importar:** archivo (JPG, PNG, WEBP, GIF, SVG, BMP), arrastrar y soltar, portapapeles o enlace directo (si la web de origen lo permite).
- **Hojas:** A5, A4, A3, A2, Carta, Oficio, Tabloide o medida propia. Hasta 30 × 30.
- **Tamaño final:** pide "100 cm de ancho" y se calculan hojas y orientación.
- **Montaje:** recortar y pegar (con solape), con marco o sin márgenes.
- **Edición:** mover, escalar, alinear, girar, reflejar, brillo, contraste, saturación, nitidez y blanco y negro.
- **Impresión:** marcas de corte, etiquetas A1, A2…, orden por filas o columnas, excluir hojas o reimprimir una sola.
- **Salida:** PDF con guía de montaje y control de escala, o ZIP con un PNG por hoja.
- **Vistas:** póster completo, hoja por hoja y simulación en la pared.
- **Además:** español e inglés, tema claro y oscuro, deshacer y rehacer, proyectos `.ptiler`, uso en móvil y sin conexión después de la primera visita.

## 💚 Apoyá el proyecto

Soy un desarrollador independiente y hago apps que creo que pueden ayudar a otras personas. No quiero cobrar por usarlas, para que todo el mundo pueda aprovecharlas. La gente como vos, que apoya, me hace la diferencia para seguir creando proyectos.

*El aporte es opcional: la app funciona igual.*

**[Donar con Mercado Pago](https://link.mercadopago.com.ar/ginobrandi)**

| Transferencia | Alias |
|---|---|
| Mercado Pago (pesos) | `gino.brandi` |
| Banco Galicia (pesos) | `gino.brandi2` |
| Banco Galicia (dólares) | `gino.brandiD` |

## Cómo imprimir

1. Imprime al **100 % ("Tamaño real")**, nunca con "Ajustar a la página".
2. Mide la línea de control de la guía.
3. En "Recortar y pegar", corta solo el borde izquierdo y/o superior y pega cada hoja encima de la anterior.

## Ejecutar en tu equipo

No hay paso de compilación ni dependencias que instalar. Como usa módulos de JavaScript, necesita un servidor local (no funciona abriendo `index.html` con doble clic):

```bash
python -m http.server 8000     # y abre http://localhost:8000
npm test                       # pruebas (Node 22 o superior)
```

## Publicar con GitHub Pages

1. En el repositorio: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. Sube los cambios a la rama `main` (o ejecuta el flujo desde la pestaña **Actions**).
3. La dirección será `https://TU-USUARIO.github.io/NOMBRE-DEL-REPO/`.

## Estructura

| Ruta | Contenido |
|---|---|
| `index.html`, `css/` | Interfaz |
| `js/core.js` | Geometría del mosaico (sin DOM, con pruebas) |
| `js/render.js` | Procesado de imagen en canvas |
| `js/export.js` | PDF y ZIP |
| `js/app.js` | Controles y vista previa |
| `js/i18n.js` | Traducciones |
| `vendor/` | [pdf-lib](https://github.com/Hopding/pdf-lib) y [fflate](https://github.com/101arrowz/fflate), ambas con licencia MIT |
| `desktop/` | Versión de escritorio en Python con CustomTkinter |

## Limitaciones

- Las imágenes muy grandes se reducen a 40 megapíxeles (16 en iPhone y iPad) por los límites del navegador.
- La resolución exportada nunca supera la de la imagen original: ampliar no añade detalle.
- Muchas webs bloquean la importación por enlace. En ese caso, descarga la imagen primero.

## Contribuir

Los reportes de errores, ideas y traducciones son bienvenidos. Lee [CONTRIBUTING.md](CONTRIBUTING.md).

## English

**Turn any image into a giant poster with your own printer.** PosterTiler splits an image into A4 (or other size) sheets and creates a print-ready PDF with the pages in order. It is free and open source, needs no account, and processes images locally in your browser. The interface is available in Spanish and English.

Run it locally with `python -m http.server 8000`, and run tests with `npm test`.

## Licencia

[MIT](LICENSE): puedes usarlo, modificarlo y compartirlo, conservando el aviso de licencia. Las bibliotecas de `vendor/` mantienen sus propias licencias.
