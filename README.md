# HyprCut

Editor de video local y sencillo para Linux. Funciona como una app web servida desde Python, con FFmpeg haciendo los recortes y la exportacion MP4.

## Requisitos

- Python 3
- `ffmpeg`
- `ffprobe`

No necesita npm, Rust ni dependencias de Python externas.

## Ejecutar

```bash
python3 server.py
```

Abre `http://127.0.0.1:8787`.

## Flujo de uso

1. Importa videos o imagenes desde `Importar medios`, o arrastralos desde el explorador.
2. Arrastra cada medio desde la biblioteca a la timeline.
3. Mueve el playhead haciendo click en la timeline o reproduciendo el montaje.
4. Pulsa `Ctrl+B` o el boton `Cortar` para partir el clip en ese punto.
5. Usa `+`, `-` o `100%` para acercar o alejar la timeline. Tambien puedes usar `Ctrl++`, `Ctrl+-` y `Ctrl+0`.
6. Reordena clips arrastrandolos, borra los que no quieras y ajusta inicio/final si hace falta.
7. Pulsa `Exportar MP4`.

Los medios importados quedan en `media/uploads/` y las exportaciones en `media/exports/`.

## Verificacion rapida

```bash
python3 scripts/smoke_test.py
```

La prueba crea videos e imagenes temporales, los importa por la API, exporta un montaje y valida el MP4 final con `ffprobe`.
