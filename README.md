# Folio

Aplicación web **100% client-side** para preparar, convertir y revisar deberes académicos con máxima nitidez directamente desde el navegador (PC y celular), sin subir archivos a ningún servidor externo.

## Módulos

- **Imágenes a PDF:** carga múltiple (JPG, PNG, WebP y HEIC), corrección automática de orientación EXIF, incrustación sin pérdida con `pdf-lib` + `/Interpolate true`, filtros de escáner no destructivos (*Original*, *Nítido* y *Escáner B/N*), 3 niveles de compresión con peso real en vivo, A4 automático o tamaño original, vista previa interactiva en `<canvas>` con `pdfjs-dist` (zoom hasta 300%) e impresión limpia.
- **Word a PDF (`.docx` → `.pdf`):** vista previa fiel con `docx-preview` y exportación local multipágina en alta resolución.
- **PDF a Word (`.pdf` → `.docx`):** extracción estructurada de texto editable con `pdfjs-dist` + `docx` y detección automática de PDFs escaneados para incrustar páginas en alta nitidez.

## Desarrollo local

```bash
npm install
npm run dev
```

Para compilar a producción:

```bash
npm run build
```
