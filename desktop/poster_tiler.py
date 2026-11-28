# -*- coding: utf-8 -*-
"""
PosterTiler - divide una imagen en varias hojas y genera un PDF listo para imprimir.

Instalación:   pip install customtkinter "pillow>=10.1" reportlab
Opcional:      pip install tkinterdnd2        (arrastrar y soltar archivos)
Ejecutar:      python poster_tiler.py
"""
from __future__ import annotations

import io
import json
import math
import os
import queue
import subprocess
import sys
import threading
import tkinter as tk
import urllib.request
from dataclasses import asdict, dataclass, field, fields
from tkinter import colorchooser, filedialog, messagebox

import customtkinter as ctk
from PIL import (Image, ImageDraw, ImageEnhance, ImageFont, ImageGrab,
                 ImageOps, ImageTk)
from reportlab.lib.units import mm as MM
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas as pdfcanvas

try:  # Arrastrar y soltar es opcional
    from tkinterdnd2 import DND_FILES, TkinterDnD
except ImportError:
    DND_FILES = TkinterDnD = None

Image.MAX_IMAGE_PIXELS = 400_000_000

PAPERS = {  # ancho x alto en mm, en vertical
    "A4": (210, 297), "A3": (297, 420), "A5": (148, 210), "A2": (420, 594),
    "Carta": (215.9, 279.4), "Oficio / Legal": (215.9, 355.6),
    "Tabloide": (279.4, 431.8), "Personalizado": None,
}
MODE_CUT, MODE_FRAME, MODE_BLEED = "Recortar y pegar", "Con marco", "Sin márgenes"
MODE_HELP = {
    MODE_CUT: "Cartel continuo. En cada hoja se recorta solo el borde izquierdo y/o "
              "superior, y se pega encima de la hoja anterior.",
    MODE_FRAME: "Cada hoja conserva su borde blanco, como una cuadrícula de cuadros. "
                "No hace falta recortar.",
    MODE_BLEED: "La imagen llega al borde del papel. Solo sirve si tu impresora "
                "imprime sin bordes.",
}
UNITS = {"mm": 1.0, "cm": 10.0, "in": 25.4}


# ───────────────────────────── Modelo y geometría ─────────────────────────────
@dataclass
class Settings:
    paper: str = "A4"
    custom_w: float = 210.0
    custom_h: float = 297.0
    orientation: str = "Vertical"
    rows: int = 2
    cols: int = 2
    mode: str = MODE_CUT
    margin: float = 7.0
    overlap: float = 10.0
    # Imagen
    fit: str = "Ajustar"
    zoom: float = 1.0
    off_x: float = 0.0          # desplazamiento relativo al tamaño del póster
    off_y: float = 0.0
    background: str = "#ffffff"
    rotation: int = 0           # grados en sentido horario
    flip_h: bool = False
    flip_v: bool = False
    grayscale: bool = False
    brightness: float = 1.0
    contrast: float = 1.0
    saturation: float = 1.0
    sharpness: float = 1.0
    # Salida
    excluded: list = field(default_factory=list)   # ["fila,columna", ...]
    skip_blank: bool = True
    order: str = "Por filas"
    cut_marks: bool = True
    glue_marks: bool = True
    labels: bool = True
    guide: str = "Al final"
    dpi: int = 300
    quality: int = 92
    lossless: bool = False
    # Vista en la pared (cm)
    wall_w: float = 320.0
    wall_h: float = 250.0
    poster_bottom: float = 100.0
    poster_pos: float = 0.5
    wall_color: str = "#e9e3d8"

    @classmethod
    def from_dict(cls, data: dict) -> "Settings":
        valid = {f.name for f in fields(cls)}
        return cls(**{k: v for k, v in data.items() if k in valid})


class Layout:
    """Todas las medidas en mm. El origen está arriba a la izquierda."""

    def __init__(self, s: Settings, img_size=None):
        self.s = s
        size = PAPERS.get(s.paper) or (s.custom_w, s.custom_h)
        short, long_ = sorted(size)
        self.page_w, self.page_h = ((short, long_) if s.orientation == "Vertical"
                                    else (long_, short))
        limit = min(self.page_w, self.page_h) / 2 - 10
        self.margin = 0.0 if s.mode == MODE_BLEED else max(0.0, min(s.margin, limit))
        self.tile_w = self.page_w - 2 * self.margin
        self.tile_h = self.page_h - 2 * self.margin
        max_overlap = min(self.tile_w, self.tile_h) / 2
        self.overlap = 0.0 if s.mode == MODE_FRAME else max(0.0, min(s.overlap, max_overlap))
        self.step_x = self.tile_w - self.overlap
        self.step_y = self.tile_h - self.overlap
        self.width = s.cols * self.tile_w - (s.cols - 1) * self.overlap
        self.height = s.rows * self.tile_h - (s.rows - 1) * self.overlap
        self.img_size = img_size
        self.img_rect = self._image_rect() if img_size else None

    def _image_rect(self):
        iw, ih = self.img_size
        if self.s.fit == "Estirar":
            w, h = self.width, self.height
        else:
            pick = max if self.s.fit == "Rellenar" else min
            scale = pick(self.width / iw, self.height / ih)
            w, h = iw * scale, ih * scale
        w, h = w * self.s.zoom, h * self.s.zoom
        x = (self.width - w) / 2 + self.s.off_x * self.width
        y = (self.height - h) / 2 + self.s.off_y * self.height
        return x, y, w, h

    def tile_rect(self, r, c):
        return c * self.step_x, r * self.step_y, self.tile_w, self.tile_h

    def intersection(self, r, c):
        """Parte de la imagen visible en la hoja (r, c), en mm del póster."""
        if not self.img_rect:
            return None
        tx, ty, tw, th = self.tile_rect(r, c)
        x, y, w, h = self.img_rect
        x0, y0 = max(tx, x), max(ty, y)
        x1, y1 = min(tx + tw, x + w), min(ty + th, y + h)
        return (x0, y0, x1, y1) if x1 - x0 > 0.5 and y1 - y0 > 0.5 else None

    def is_excluded(self, r, c):
        return f"{r},{c}" in self.s.excluded

    def pages(self):
        """Hojas a imprimir, ya ordenadas."""
        rows, cols = range(self.s.rows), range(self.s.cols)
        if self.s.order == "Por columnas":
            cells = [(r, c) for c in cols for r in rows]
        else:
            cells = [(r, c) for r in rows for c in cols]
        return [(r, c) for r, c in cells
                if not self.is_excluded(r, c)
                and not (self.s.skip_blank and self.img_rect and not self.intersection(r, c))]

    def effective_dpi(self):
        if not self.img_rect:
            return 0
        _, _, w, h = self.img_rect
        return min(self.img_size[0] / (w / 25.4), self.img_size[1] / (h / 25.4))

    def physical_size(self):
        """Tamaño del cartel montado (con marco se juntan las hojas completas)."""
        if self.s.mode == MODE_FRAME:
            return self.s.cols * self.page_w, self.s.rows * self.page_h
        return self.width, self.height


def tile_name(r, c):
    letters, n = "", r + 1
    while n:
        n, rem = divmod(n - 1, 26)
        letters = chr(65 + rem) + letters
    return f"{letters}{c + 1}"


# ───────────────────────────── Procesado de imagen ────────────────────────────
def flatten(img: Image.Image) -> Image.Image:
    """Corrige la orientación EXIF y convierte a RGB o RGBA."""
    img = ImageOps.exif_transpose(img)
    if img.mode in ("RGBA", "LA", "PA") or "transparency" in img.info:
        return img.convert("RGBA")
    return img.convert("RGB")


def process_image(img: Image.Image, s: Settings) -> Image.Image:
    transposes = {90: Image.Transpose.ROTATE_270, 180: Image.Transpose.ROTATE_180,
                  270: Image.Transpose.ROTATE_90}
    if s.rotation in transposes:
        img = img.transpose(transposes[s.rotation])
    if s.flip_h:
        img = ImageOps.mirror(img)
    if s.flip_v:
        img = ImageOps.flip(img)
    alpha = img.getchannel("A") if img.mode == "RGBA" else None
    rgb = img.convert("RGB")
    if s.grayscale:
        rgb = ImageOps.grayscale(rgb).convert("RGB")
    for enhancer, value in ((ImageEnhance.Brightness, s.brightness),
                            (ImageEnhance.Contrast, s.contrast),
                            (ImageEnhance.Color, s.saturation),
                            (ImageEnhance.Sharpness, s.sharpness)):
        if abs(value - 1) > 0.001:
            rgb = enhancer(rgb).enhance(value)
    if alpha is not None:
        rgb.putalpha(alpha)
    return rgb


def tile_bitmap(img, lay: Layout, r, c, dpi):
    """Recorta la porción de una hoja. Devuelve (bitmap, x, y, ancho, alto) en mm
    relativos al área imprimible. No amplía por encima de la resolución original."""
    inter = lay.intersection(r, c)
    if not inter:
        return None
    x0, y0, x1, y1 = inter
    ix, iy, iw, ih = lay.img_rect
    sx, sy = img.width / iw, img.height / ih
    box = (max(0.0, (x0 - ix) * sx), max(0.0, (y0 - iy) * sy),
           min(float(img.width), (x1 - ix) * sx), min(float(img.height), (y1 - iy) * sy))
    px_w = max(1, round(min((x1 - x0) / 25.4 * dpi, box[2] - box[0])))
    px_h = max(1, round(min((y1 - y0) / 25.4 * dpi, box[3] - box[1])))
    part = img.resize((px_w, px_h), Image.Resampling.LANCZOS, box=box)
    if part.mode == "RGBA":
        base = Image.new("RGB", part.size, lay.s.background)
        base.paste(part, mask=part.getchannel("A"))
        part = base
    tx, ty = lay.tile_rect(r, c)[:2]
    return part, x0 - tx, y0 - ty, x1 - x0, y1 - y0


def page_marks(lay: Layout, r, c, number, total):
    """Marcas de una hoja en mm de página. Las usan el PDF, los PNG y la vista previa."""
    s, m = lay.s, lay.margin
    lines, texts = [], []                  # lines: (x1, y1, x2, y2, discontinua)
    right, bottom = m + lay.tile_w, m + lay.tile_h
    if m >= 2:
        end = m - 0.8                      # las marcas no invaden la imagen

        def vertical(x, dashed=False):
            lines.extend([(x, 0, x, end, dashed), (x, lay.page_h - end, x, lay.page_h, dashed)])

        def horizontal(y, dashed=False):
            lines.extend([(0, y, end, y, dashed), (lay.page_w - end, y, lay.page_w, y, dashed)])

        if s.mode == MODE_CUT:
            if s.cut_marks:                # solo los bordes que hay que cortar
                if c > 0:
                    vertical(m)
                if r > 0:
                    horizontal(m)
            if s.glue_marks and lay.overlap > 0:   # hasta dónde llega la hoja siguiente
                if c < s.cols - 1:
                    vertical(right - lay.overlap, True)
                if r < s.rows - 1:
                    horizontal(bottom - lay.overlap, True)
        elif s.mode == MODE_FRAME and s.cut_marks:
            for x in (m, right):
                vertical(x)
            for y in (m, bottom):
                horizontal(y)
    if s.labels and m >= 4:
        size = min(3.0, m * 0.55)
        text = f"{tile_name(r, c)}  ·  hoja {number} de {total}  ·  fila {r + 1}, columna {c + 1}"
        texts.append((lay.page_w / 2, lay.page_h - m / 2, text, size))
    return lines, texts


def render_page(img, lay: Layout, r, c, number, total, dpi):
    """Hoja completa como imagen (vista previa y exportación PNG)."""
    k = dpi / 25.4
    page = Image.new("RGB", (round(lay.page_w * k), round(lay.page_h * k)), "white")
    draw = ImageDraw.Draw(page)
    m = lay.margin
    draw.rectangle([round(m * k), round(m * k), round((m + lay.tile_w) * k) - 1,
                    round((m + lay.tile_h) * k) - 1], fill=lay.s.background)
    tile = tile_bitmap(img, lay, r, c, dpi)
    if tile:
        part, x, y, w, h = tile
        size = (max(1, round(w * k)), max(1, round(h * k)))
        page.paste(part.resize(size, Image.Resampling.LANCZOS),
                   (round((m + x) * k), round((m + y) * k)))
    lines, texts = page_marks(lay, r, c, number, total)
    width = max(1, round(0.25 * k))
    for x1, y1, x2, y2, dashed in lines:
        if dashed:
            length = math.hypot(x2 - x1, y2 - y1)
            pos = 0.0
            while pos < length:
                a, b = pos / length, min(pos + 1.2, length) / length
                draw.line([(x1 + (x2 - x1) * a) * k, (y1 + (y2 - y1) * a) * k,
                           (x1 + (x2 - x1) * b) * k, (y1 + (y2 - y1) * b) * k],
                          fill="#555555", width=width)
                pos += 2.2
        else:
            draw.line([x1 * k, y1 * k, x2 * k, y2 * k], fill="black", width=width)
    for x, y, text, size in texts:
        font = ImageFont.load_default(size=max(6, round(size * k)))
        draw.text((x * k, y * k), text, fill="#444444", font=font, anchor="mm")
    return page


def render_poster(img, lay: Layout, max_px=1200, show_excluded=True):
    """Miniatura del póster completo."""
    k = max_px / max(lay.width, lay.height)
    out = Image.new("RGB", (max(1, round(lay.width * k)), max(1, round(lay.height * k))),
                    lay.s.background)
    x, y, w, h = lay.img_rect
    x0, y0, x1, y1 = max(0, x), max(0, y), min(lay.width, x + w), min(lay.height, y + h)
    if x1 > x0 and y1 > y0:
        sx, sy = img.width / w, img.height / h
        box = (max(0, (x0 - x) * sx), max(0, (y0 - y) * sy),
               min(img.width, (x1 - x) * sx), min(img.height, (y1 - y) * sy))
        size = (max(1, round((x1 - x0) * k)), max(1, round((y1 - y0) * k)))
        part = img.resize(size, Image.Resampling.BILINEAR, box=box)
        out.paste(part, (round(x0 * k), round(y0 * k)),
                  part if part.mode == "RGBA" else None)
    if not show_excluded:
        printed = set(lay.pages())
        draw = ImageDraw.Draw(out)
        # Primero se borran las hojas omitidas y luego se restauran los solapes impresos
        original = out.copy()
        for r in range(lay.s.rows):
            for c in range(lay.s.cols):
                if lay.is_excluded(r, c):
                    tx, ty, tw, th = lay.tile_rect(r, c)
                    draw.rectangle([tx * k, ty * k, (tx + tw) * k, (ty + th) * k],
                                   fill=lay.s.wall_color)
        for r, c in printed:
            tx, ty, tw, th = lay.tile_rect(r, c)
            area = (round(tx * k), round(ty * k), round((tx + tw) * k), round((ty + th) * k))
            out.paste(original.crop(area), area[:2])
    return out


# ───────────────────────────────── Exportación ────────────────────────────────
class Cancelled(Exception):
    pass


def draw_guide_page(pdf, img, lay: Layout, pages):
    """Hoja con el mapa de montaje y una línea para comprobar la escala."""
    W, H = lay.page_w, lay.page_h
    pad = max(10.0, lay.margin)
    base = min(1.0, min(W, H) / 210)

    def text(x, y, value, size=10, bold=False):
        pdf.setFont("Helvetica-Bold" if bold else "Helvetica", size * base)
        pdf.drawString(x * MM, (H - y) * MM, value)

    pdf.setFillColorRGB(0, 0, 0)
    text(pad, pad + 6 * base, "Guía de montaje", 18, True)
    pw, ph = lay.physical_size()
    text(pad, pad + 13 * base,
         f"Tamaño final: {pw / 10:.1f} x {ph / 10:.1f} cm  ·  {len(pages)} hojas "
         f"{lay.s.paper} ({lay.s.orientation.lower()})  ·  {lay.s.mode}")

    top = pad + 18 * base
    avail_w, avail_h = W - 2 * pad, H - top - pad - 48 * base
    k = min(avail_w / lay.width, avail_h / lay.height)
    mw, mh = lay.width * k, lay.height * k
    left = (W - mw) / 2
    thumb = render_poster(img, lay, 1000)
    pdf.drawImage(ImageReader(thumb), left * MM, (H - top - mh) * MM, mw * MM, mh * MM)

    numbers = {cell: i + 1 for i, cell in enumerate(pages)}
    for r in range(lay.s.rows):
        for c in range(lay.s.cols):
            tx, ty = c * lay.step_x, r * lay.step_y
            cw = lay.step_x if c < lay.s.cols - 1 else lay.tile_w
            ch = lay.step_y if r < lay.s.rows - 1 else lay.tile_h
            x, y, w, h = left + tx * k, top + ty * k, cw * k, ch * k
            pdf.setStrokeColorRGB(0.15, 0.15, 0.15)
            pdf.setLineWidth(0.5)
            pdf.rect(x * MM, (H - y - h) * MM, w * MM, h * MM)
            label = tile_name(r, c) + (f" ({numbers[(r, c)]})" if (r, c) in numbers else " (no)")
            size = max(3.0, min(10.0, w * MM / 5))
            tw = pdf.stringWidth(label, "Helvetica-Bold", size) + 4
            cx, cy = (x + w / 2) * MM, (H - y - h / 2) * MM
            pdf.setFillColorRGB(1, 1, 1)
            pdf.rect(cx - tw / 2, cy - size / 2 - 1, tw, size + 3, stroke=0, fill=1)
            pdf.setFillColorRGB(0, 0, 0)
            pdf.setFont("Helvetica-Bold", size)
            pdf.drawCentredString(cx, cy - size / 3, label)

    y = H - pad - 40 * base
    steps = ["1. Imprime al 100 % (\"Tamaño real\"). No uses \"Ajustar a la página\"."]
    if lay.s.mode == MODE_CUT:
        steps += ["2. Recorta el borde izquierdo (salvo columna 1) y el superior (salvo fila 1).",
                  "3. Monta de izquierda a derecha y de arriba abajo, pegando encima de la anterior."]
    elif lay.s.mode == MODE_FRAME:
        steps += ["2. No recortes: coloca las hojas según el mapa.",
                  "3. Alinea los bordes de las hojas completas."]
    else:
        steps += ["2. Imprime con la opción \"sin bordes\" de la impresora.",
                  "3. Monta según el mapa, respetando el solape."]
    for i, line in enumerate(steps):
        text(pad, y + i * 6 * base, line, 9.5)

    length = 100 if W - 2 * pad >= 100 else 50
    ry = H - pad - 8 * base
    pdf.setStrokeColorRGB(0, 0, 0)
    pdf.setLineWidth(0.8)
    pdf.line(pad * MM, (H - ry) * MM, (pad + length) * MM, (H - ry) * MM)
    for i in range(0, length + 1, 10):
        tick = 3 if i % 50 == 0 else 1.8
        pdf.line((pad + i) * MM, (H - ry) * MM, (pad + i) * MM, (H - ry + tick) * MM)
    text(pad, ry + 5 * base, f"Control de escala: esta línea debe medir exactamente {length} mm.", 8.5)
    pdf.showPage()


def export_pdf(path, original, s: Settings, progress=None, cancel=None):
    """Genera el PDF. Escribe en un temporal para no dejar archivos a medias."""
    img = process_image(original, s)
    lay = Layout(s, img.size)
    pages = lay.pages()
    if not pages:
        raise ValueError("No hay ninguna hoja para imprimir.")
    tmp = path + ".tmp"
    pdf = pdfcanvas.Canvas(tmp, pagesize=(lay.page_w * MM, lay.page_h * MM))
    pdf.setTitle("Póster en mosaico")
    # Pide al visor que no reescale al imprimir
    pdf.setViewerPreference("PrintScaling", "None")
    try:
        if s.guide == "Al principio":
            draw_guide_page(pdf, img, lay, pages)
        m, H = lay.margin, lay.page_h
        for number, (r, c) in enumerate(pages, 1):
            if cancel is not None and cancel.is_set():
                raise Cancelled
            if s.background.lower() != "#ffffff":
                pdf.setFillColor(s.background)
                pdf.rect(m * MM, m * MM, lay.tile_w * MM, lay.tile_h * MM, stroke=0, fill=1)
            tile = tile_bitmap(img, lay, r, c, s.dpi)
            if tile:
                part, x, y, w, h = tile
                if s.lossless:
                    reader = ImageReader(part)
                else:
                    buf = io.BytesIO()
                    part.save(buf, "JPEG", quality=int(s.quality), subsampling=0)
                    buf.seek(0)
                    reader = ImageReader(buf)
                pdf.drawImage(reader, (m + x) * MM, (H - m - y - h) * MM, w * MM, h * MM)
            lines, texts = page_marks(lay, r, c, number, len(pages))
            pdf.setStrokeColorRGB(0, 0, 0)
            pdf.setLineWidth(0.5)
            for x1, y1, x2, y2, dashed in lines:
                pdf.setDash([3, 2] if dashed else [])
                pdf.line(x1 * MM, (H - y1) * MM, x2 * MM, (H - y2) * MM)
            pdf.setDash([])
            pdf.setFillColorRGB(0.25, 0.25, 0.25)
            for x, y, value, size in texts:
                pdf.setFont("Helvetica", size * MM)
                pdf.drawCentredString(x * MM, (H - y) * MM - size * MM / 3, value)
            pdf.showPage()
            if progress:
                progress(number / len(pages))
        if s.guide == "Al final":
            draw_guide_page(pdf, img, lay, pages)
        pdf.save()
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    return len(pages)


def export_pngs(folder, original, s: Settings, progress=None, cancel=None):
    img = process_image(original, s)
    lay = Layout(s, img.size)
    pages = lay.pages()
    if not pages:
        raise ValueError("No hay ninguna hoja para imprimir.")
    for number, (r, c) in enumerate(pages, 1):
        if cancel is not None and cancel.is_set():
            raise Cancelled
        page = render_page(img, lay, r, c, number, len(pages), s.dpi)
        page.save(os.path.join(folder, f"hoja_{number:03d}_{tile_name(r, c)}.png"),
                  dpi=(s.dpi, s.dpi))
        if progress:
            progress(number / len(pages))
    return len(pages)


# ─────────────────────────────── Widgets propios ──────────────────────────────
class Stepper(ctk.CTkFrame):
    def __init__(self, master, label, command, low=1, high=30):
        super().__init__(master, fg_color="transparent")
        self.command, self.low, self.high = command, low, high
        ctk.CTkLabel(self, text=label, anchor="w").grid(row=0, column=0, columnspan=3, sticky="w")
        ctk.CTkButton(self, text="−", width=32, command=lambda: self._bump(-1)).grid(row=1, column=0)
        self.entry = ctk.CTkEntry(self, width=52, justify="center")
        self.entry.grid(row=1, column=1, padx=4)
        ctk.CTkButton(self, text="+", width=32, command=lambda: self._bump(1)).grid(row=1, column=2)
        self.entry.bind("<Return>", lambda e: self._typed())
        self.entry.bind("<FocusOut>", lambda e: self._typed())
        self.value = low

    def set(self, value):
        self.value = int(value)
        self.entry.delete(0, "end")
        self.entry.insert(0, str(self.value))

    def _bump(self, delta):
        self._apply(self.value + delta)

    def _typed(self):
        try:
            self._apply(int(self.entry.get()))
        except ValueError:
            self.set(self.value)

    def _apply(self, value):
        value = max(self.low, min(self.high, value))
        changed = value != self.value
        self.set(value)
        if changed:
            self.command(value)


class NumberEntry(ctk.CTkFrame):
    def __init__(self, master, label, command, low=0.0, high=10000.0):
        super().__init__(master, fg_color="transparent")
        self.command, self.low, self.high, self.value = command, low, high, low
        self.columnconfigure(0, weight=1)
        ctk.CTkLabel(self, text=label, anchor="w").grid(row=0, column=0, sticky="w")
        self.entry = ctk.CTkEntry(self, width=76, justify="right")
        self.entry.grid(row=0, column=1)
        self.entry.bind("<Return>", lambda e: self._typed())
        self.entry.bind("<FocusOut>", lambda e: self._typed())

    def set(self, value):
        self.value = float(value)
        self.entry.delete(0, "end")
        self.entry.insert(0, f"{self.value:g}")

    def _typed(self):
        try:
            value = float(self.entry.get().replace(",", "."))
            if not math.isfinite(value):
                raise ValueError
        except ValueError:
            self.set(self.value)
            return
        value = max(self.low, min(self.high, value))
        changed = abs(value - self.value) > 1e-9
        self.set(value)
        if changed:
            self.command(value)


class LabeledSlider(ctk.CTkFrame):
    def __init__(self, master, label, low, high, command, fmt="{:.0%}"):
        super().__init__(master, fg_color="transparent")
        self.command, self.fmt = command, fmt
        self.columnconfigure(0, weight=1)
        ctk.CTkLabel(self, text=label, anchor="w").grid(row=0, column=0, sticky="w")
        self.readout = ctk.CTkLabel(self, text="", anchor="e")
        self.readout.grid(row=0, column=1, sticky="e")
        self.slider = ctk.CTkSlider(self, from_=low, to=high, command=self._moved)
        self.slider.grid(row=1, column=0, columnspan=2, sticky="ew")

    def set(self, value):
        self.slider.set(value)
        self.readout.configure(text=self.fmt.format(value))

    def _moved(self, value):
        self.readout.configure(text=self.fmt.format(value))
        self.command(float(value))


# ───────────────────────────────── Aplicación ─────────────────────────────────
BaseClass = ctk.CTk
if TkinterDnD:
    class BaseClass(ctk.CTk, TkinterDnD.DnDWrapper):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            try:
                self.TkdndVersion = TkinterDnD._require(self)
            except (RuntimeError, tk.TclError):
                # Falla, p. ej., si la ruta de Python contiene llaves { }
                self.TkdndVersion = None


class PosterTilerApp(BaseClass):
    VIEWS = ("Póster", "Hojas", "En la pared")

    def __init__(self):
        super().__init__()
        self.title("PosterTiler")
        self.geometry("1320x820")
        self.minsize(1100, 640)

        self.s = Settings()
        self.original = None            # imagen a resolución completa
        self.proxy = None               # copia reducida para la vista previa
        self.processed = None
        self._proc_key = None
        self.image_path = ""
        self.widgets = {}               # nombre del ajuste -> función que refresca el control
        self.history = [asdict(self.s)]
        self.hindex = 0
        self._redraw_job = self._commit_job = None
        self.view_zoom, self.pan = 1.0, [0, 0]
        self.page_index = 0
        self.view_geom = None           # (origen_x, origen_y, píxeles por mm)
        self.drag = None
        self.events = queue.Queue()     # comunicación hilos -> interfaz
        self.busy = False
        self.cancel_event = threading.Event()
        self.unit = tk.StringVar(value="cm")
        self.show_grid = tk.BooleanVar(value=True)
        self.open_after = tk.BooleanVar(value=True)

        self.grid_columnconfigure(1, weight=1)
        self.grid_rowconfigure(1, weight=1)
        self._build_topbar()
        self._build_sidebar()
        self._build_preview()
        self._build_bottombar()
        self._bind_shortcuts()
        self._setup_dnd()
        self.sync_widgets()
        self.after(80, self._poll_events)

    # ── Construcción de la interfaz ──
    def _build_topbar(self):
        bar = ctk.CTkFrame(self, corner_radius=0)
        bar.grid(row=0, column=0, columnspan=2, sticky="ew")
        ctk.CTkLabel(bar, text="▦ PosterTiler", font=ctk.CTkFont(size=20, weight="bold")
                     ).pack(side="left", padx=14, pady=10)
        for text, cmd, width in (("Abrir imagen", self.open_dialog, 120),
                                 ("Pegar", self.paste_image, 70),
                                 ("Abrir proyecto", self.load_project, 120),
                                 ("Guardar proyecto", self.save_project, 130),
                                 ("↶", self.undo, 36), ("↷", self.redo, 36)):
            ctk.CTkButton(bar, text=text, width=width, command=cmd, fg_color="transparent",
                          border_width=1, text_color=("gray10", "gray90")
                          ).pack(side="left", padx=3)
        self.export_btn = ctk.CTkButton(bar, text="Exportar PDF", width=140, command=self.export_pdf_dialog,
                                        font=ctk.CTkFont(weight="bold"))
        self.export_btn.pack(side="right", padx=(4, 14))
        self.png_btn = ctk.CTkButton(bar, text="Exportar PNG", width=110, command=self.export_png_dialog)
        self.png_btn.pack(side="right", padx=4)
        theme = ctk.CTkOptionMenu(bar, values=["Sistema", "Claro", "Oscuro"], width=100,
                                  command=self._set_theme)
        theme.pack(side="right", padx=8)

    def _set_theme(self, name):
        ctk.set_appearance_mode({"Sistema": "system", "Claro": "light", "Oscuro": "dark"}[name])
        self.after(50, self.request_redraw)

    def _build_sidebar(self):
        self.tabs = ctk.CTkTabview(self, width=340)
        self.tabs.grid(row=1, column=0, rowspan=2, sticky="nsew", padx=(10, 5), pady=(4, 10))
        frames = []
        for name in ("Hojas", "Imagen", "Impresión", "Pared"):
            tab = self.tabs.add(name)
            frame = ctk.CTkScrollableFrame(tab, width=300)
            frame.pack(fill="both", expand=True)
            frames.append(frame)
        self._tab_sheets(frames[0])
        self._tab_image(frames[1])
        self._tab_print(frames[2])
        self._tab_wall(frames[3])

    def _title(self, parent, text):
        ctk.CTkLabel(parent, text=text.upper(), anchor="w", text_color=("gray35", "gray65"),
                     font=ctk.CTkFont(size=12, weight="bold")).pack(fill="x", pady=(14, 4))

    def _note(self, parent, text=""):
        label = ctk.CTkLabel(parent, text=text, anchor="w", justify="left", wraplength=290,
                             text_color=("gray35", "gray65"), font=ctk.CTkFont(size=12))
        label.pack(fill="x", pady=2)
        return label

    def _option(self, parent, key, values, label=None, after=None):
        if label:
            ctk.CTkLabel(parent, text=label, anchor="w").pack(fill="x")

        def changed(value):
            self.set_value(key, value)
            if after:
                after()
        menu = ctk.CTkOptionMenu(parent, values=values, command=changed)
        menu.pack(fill="x", pady=(0, 6))
        self.widgets[key] = menu.set
        return menu

    def _segment(self, parent, key, values):
        seg = ctk.CTkSegmentedButton(parent, values=values,
                                     command=lambda v: self.set_value(key, v))
        seg.pack(fill="x", pady=(0, 6))
        self.widgets[key] = seg.set

    def _check(self, parent, key, text):
        var = tk.BooleanVar()
        ctk.CTkCheckBox(parent, text=text, variable=var,
                        command=lambda: self.set_value(key, var.get())).pack(anchor="w", pady=4)
        self.widgets[key] = var.set

    def _number(self, parent, key, label, low, high):
        widget = NumberEntry(parent, label, lambda v: self.set_value(key, v), low, high)
        widget.pack(fill="x", pady=3)
        self.widgets[key] = widget.set

    def _slider(self, parent, key, label, low, high, fmt="{:.0%}", cast=float):
        widget = LabeledSlider(parent, label, low, high,
                               lambda v: self.set_value(key, cast(v)), fmt)
        widget.pack(fill="x", pady=3)
        self.widgets[key] = widget.set

    def _button(self, parent, text, command, **kw):
        button = ctk.CTkButton(parent, text=text, command=command, **kw)
        button.pack(fill="x", pady=3)
        return button

    def _button_row(self, parent, items):
        row = ctk.CTkFrame(parent, fg_color="transparent")
        row.pack(fill="x", pady=3)
        for i, (text, cmd) in enumerate(items):
            row.columnconfigure(i, weight=1)
            ctk.CTkButton(row, text=text, command=cmd, width=60).grid(row=0, column=i, sticky="ew", padx=2)

    def _tab_sheets(self, f):
        self._title(f, "Papel")
        self._option(f, "paper", list(PAPERS))
        self._number(f, "custom_w", "Ancho personalizado (mm)", 50, 2000)
        self._number(f, "custom_h", "Alto personalizado (mm)", 50, 2000)
        self._segment(f, "orientation", ["Vertical", "Horizontal"])
        self._title(f, "Cuadrícula")
        row = ctk.CTkFrame(f, fg_color="transparent")
        row.pack(fill="x")
        for i, (key, label) in enumerate((("cols", "Columnas"), ("rows", "Filas"))):
            row.columnconfigure(i, weight=1)
            stepper = Stepper(row, label, lambda v, k=key: self.set_grid(k, v))
            stepper.grid(row=0, column=i)
            self.widgets[key] = stepper.set
        self._button(f, "Ajustar filas a la proporción", self.match_rows)
        self._button(f, "Elegir la mejor orientación", self.best_orientation)
        self._title(f, "Por tamaño final")
        self._note(f, "Escribe cuánto debe medir la imagen y se calculan las hojas.")
        row = ctk.CTkFrame(f, fg_color="transparent")
        row.pack(fill="x", pady=3)
        self.target_value = ctk.CTkEntry(row, width=80, placeholder_text="100")
        self.target_value.pack(side="left")
        ctk.CTkLabel(row, text="cm de").pack(side="left", padx=6)
        self.target_side = ctk.CTkOptionMenu(row, values=["ancho", "alto"], width=90)
        self.target_side.pack(side="left")
        self.target_value.bind("<Return>", lambda e: self.apply_target_size())
        self._button(f, "Calcular hojas", self.apply_target_size)
        self._title(f, "Modo de montaje")
        self._option(f, "mode", [MODE_CUT, MODE_FRAME, MODE_BLEED])
        self.mode_note = self._note(f)
        self._number(f, "margin", "Margen de impresora (mm)", 0, 50)
        self._number(f, "overlap", "Solape para pegar (mm)", 0, 60)
        self._note(f, "Escribe el valor y pulsa Enter.")

    def _tab_image(self, f):
        self._title(f, "Origen")
        self._button(f, "Abrir archivo…", self.open_dialog)
        self._button(f, "Pegar del portapapeles", self.paste_image)
        self.url_entry = ctk.CTkEntry(f, placeholder_text="https://…/imagen.jpg")
        self.url_entry.pack(fill="x", pady=3)
        self._button(f, "Importar desde enlace directo", self.load_url)
        self.image_note = self._note(f, "Todavía no hay imagen.")
        self._title(f, "Colocación")
        self._segment(f, "fit", ["Ajustar", "Rellenar", "Estirar"])
        self._slider(f, "zoom", "Escala", 0.1, 4.0)
        self._button_row(f, [("Centrar", self.center_image), ("Restablecer", self.reset_placement)])
        self._button_row(f, [("⇤", lambda: self.align("left")), ("⇥", lambda: self.align("right")),
                             ("⤒", lambda: self.align("top")), ("⤓", lambda: self.align("bottom"))])
        self._button(f, "Color de fondo…", lambda: self.pick_color("background"))
        self._title(f, "Transformar")
        self._button_row(f, [("⟲ 90°", lambda: self.rotate(-90)), ("⟳ 90°", lambda: self.rotate(90))])
        self._check(f, "flip_h", "Espejo horizontal")
        self._check(f, "flip_v", "Espejo vertical")
        self._title(f, "Ajustes de color")
        self._check(f, "grayscale", "Blanco y negro (ahorra tinta de color)")
        for key, label in (("brightness", "Brillo"), ("contrast", "Contraste"),
                           ("saturation", "Saturación"), ("sharpness", "Nitidez")):
            self._slider(f, key, label, 0.0 if key != "brightness" else 0.3, 2.0)
        self._button(f, "Restablecer color", self.reset_color)

    def _tab_print(self, f):
        self._title(f, "Guías en las hojas")
        self._check(f, "cut_marks", "Marcas de corte")
        self._check(f, "glue_marks", "Marcas de solape (discontinuas)")
        self._check(f, "labels", "Etiqueta A1, B2… y número")
        self._note(f, "Las marcas necesitan 2 mm de margen como mínimo; las etiquetas, 4 mm.")
        self._title(f, "Páginas")
        self._option(f, "order", ["Por filas", "Por columnas"], "Orden")
        self._option(f, "guide", ["Al final", "Al principio", "No incluir"], "Guía de montaje")
        self._check(f, "skip_blank", "Omitir hojas en blanco")
        self._button_row(f, [("Incluir todas", self.include_all), ("Invertir", self.invert_selection)])
        self._note(f, "Clic en una hoja de la vista «Póster» para incluirla o excluirla.")
        self._title(f, "Calidad")
        ctk.CTkLabel(f, text="Resolución máxima (DPI)", anchor="w").pack(fill="x")
        dpi = ctk.CTkSegmentedButton(f, values=["150", "200", "300", "600"],
                                     command=lambda v: self.set_value("dpi", int(v)))
        dpi.pack(fill="x", pady=(0, 6))
        self.widgets["dpi"] = lambda v: dpi.set(str(v))
        self._slider(f, "quality", "Calidad JPEG", 60, 100, "{:.0f}", lambda v: int(round(v)))
        self._check(f, "lossless", "Sin pérdida (PDF mucho más pesado)")
        ctk.CTkCheckBox(f, text="Abrir el PDF al terminar", variable=self.open_after
                        ).pack(anchor="w", pady=4)

    def _tab_wall(self, f):
        self._title(f, "Simulación en la pared")
        self._note(f, "La figura mide 170 cm y sirve como referencia de escala.")
        self._number(f, "wall_w", "Ancho de pared (cm)", 50, 3000)
        self._number(f, "wall_h", "Alto de pared (cm)", 50, 1000)
        self._number(f, "poster_bottom", "Altura del borde inferior (cm)", 0, 900)
        self._slider(f, "poster_pos", "Posición horizontal", 0.0, 1.0)
        self._button(f, "Color de la pared…", lambda: self.pick_color("wall_color"))
        self._button(f, "Ver en la pared", lambda: self.set_view("En la pared"))

    def _build_preview(self):
        holder = ctk.CTkFrame(self)
        holder.grid(row=1, column=1, sticky="nsew", padx=(5, 10), pady=(10, 4))
        holder.grid_columnconfigure(0, weight=1)
        holder.grid_rowconfigure(1, weight=1)
        tools = ctk.CTkFrame(holder, fg_color="transparent")
        tools.grid(row=0, column=0, sticky="ew", padx=8, pady=6)
        self.view_selector = ctk.CTkSegmentedButton(tools, values=list(self.VIEWS),
                                                    command=lambda v: self.request_redraw())
        self.view_selector.set("Póster")
        self.view_selector.pack(side="left")
        ctk.CTkButton(tools, text="Encajar", width=70, command=self.fit_view).pack(side="left", padx=8)
        ctk.CTkCheckBox(tools, text="Cuadrícula y regla", variable=self.show_grid,
                        command=self.request_redraw).pack(side="left", padx=4)
        ctk.CTkOptionMenu(tools, values=list(UNITS), variable=self.unit, width=70,
                          command=lambda v: self.request_redraw()).pack(side="right")
        ctk.CTkButton(tools, text="▶", width=32, command=lambda: self.turn_page(1)).pack(side="right", padx=(2, 10))
        ctk.CTkButton(tools, text="◀", width=32, command=lambda: self.turn_page(-1)).pack(side="right")

        self.canvas = tk.Canvas(holder, highlightthickness=0, bd=0)
        self.canvas.grid(row=1, column=0, sticky="nsew", padx=8, pady=(0, 4))
        self.help_label = ctk.CTkLabel(holder, text="", font=ctk.CTkFont(size=12),
                                       text_color=("gray35", "gray65"))
        self.help_label.grid(row=2, column=0, pady=(0, 4))

        cv = self.canvas
        cv.bind("<Configure>", lambda e: self.request_redraw())
        cv.bind("<ButtonPress-1>", self.on_press)
        cv.bind("<B1-Motion>", self.on_drag)
        cv.bind("<ButtonRelease-1>", self.on_release)
        cv.bind("<MouseWheel>", self.on_wheel)
        cv.bind("<Button-4>", self.on_wheel)
        cv.bind("<Button-5>", self.on_wheel)
        mac = sys.platform == "darwin"
        for button in ((3,) if mac else (2,)):       # botón central: mover la vista
            cv.bind(f"<ButtonPress-{button}>", self.on_pan_start)
            cv.bind(f"<B{button}-Motion>", self.on_pan)
        cv.bind(f"<ButtonPress-{2 if mac else 3}>", self.on_context)

    def _build_bottombar(self):
        bar = ctk.CTkFrame(self)
        bar.grid(row=2, column=1, sticky="ew", padx=(5, 10), pady=(4, 10))
        bar.grid_columnconfigure(0, weight=1)
        self.summary = ctk.CTkLabel(bar, text="", anchor="w", justify="left")
        self.summary.grid(row=0, column=0, sticky="w", padx=12, pady=(8, 0))
        self.quality_label = ctk.CTkLabel(bar, text="", anchor="w", font=ctk.CTkFont(weight="bold"))
        self.quality_label.grid(row=1, column=0, sticky="w", padx=12)
        self.status = ctk.CTkLabel(bar, text="Abre una imagen para empezar.", anchor="w")
        self.status.grid(row=2, column=0, sticky="w", padx=12, pady=(0, 6))
        self.progress = ctk.CTkProgressBar(bar, width=180)
        self.progress.set(0)
        self.cancel_btn = ctk.CTkButton(bar, text="Cancelar", width=80,
                                        command=self.cancel_event.set)

    def _bind_shortcuts(self):
        mod = "Command" if sys.platform == "darwin" else "Control"
        shortcuts = {"o": self.open_dialog, "s": self.save_project, "e": self.export_pdf_dialog,
                     "z": self.undo, "y": self.redo}
        for key, action in shortcuts.items():
            self.bind_all(f"<{mod}-{key}>", lambda e, a=action: a())

        def paste(event):   # no interferir al pegar texto en un campo
            if not isinstance(event.widget, tk.Entry):
                self.paste_image()
        self.bind_all(f"<{mod}-v>", paste)

    def _setup_dnd(self):
        if not self.dnd_available():
            return

        def dropped(event):
            files = self.tk.splitlist(event.data)
            if files:
                self.load_path(files[0])
        self.canvas.drop_target_register(DND_FILES)
        self.canvas.dnd_bind("<<Drop>>", dropped)

    def dnd_available(self):
        return bool(getattr(self, "TkdndVersion", None))

    # ── Estado e historial ──
    def layout(self):
        size = None
        if self.original is not None:
            w, h = self.original.size
            size = (h, w) if self.s.rotation % 180 else (w, h)
        return Layout(self.s, size)

    def sync_widgets(self):
        for key, setter in self.widgets.items():
            setter(getattr(self.s, key))
        self.mode_note.configure(text=MODE_HELP[self.s.mode])
        self.request_redraw()

    def set_value(self, key, value):
        setattr(self.s, key, value)
        if key == "fit":
            self.s.zoom, self.s.off_x, self.s.off_y = 1.0, 0.0, 0.0
            self.widgets["zoom"](1.0)
        if key == "mode":
            self.mode_note.configure(text=MODE_HELP[value])
        self.changed()

    def set_grid(self, key, value):
        setattr(self.s, key, value)
        self.s.excluded = []        # las posiciones antiguas dejan de tener sentido
        self.changed()

    def changed(self):
        self.request_redraw()
        if self._commit_job:
            self.after_cancel(self._commit_job)
        self._commit_job = self.after(450, self.commit)

    def commit(self):
        if self._commit_job:
            self.after_cancel(self._commit_job)
            self._commit_job = None
        snap = json.loads(json.dumps(asdict(self.s)))
        if snap != self.history[self.hindex]:
            self.history = self.history[:self.hindex + 1] + [snap]
            self.history = self.history[-100:]
            self.hindex = len(self.history) - 1

    def _restore(self, index):
        self.hindex = index
        self.s = Settings.from_dict(json.loads(json.dumps(self.history[index])))
        self.sync_widgets()

    def undo(self):
        self.commit()
        if self.hindex > 0:
            self._restore(self.hindex - 1)

    def redo(self):
        self.commit()
        if self.hindex < len(self.history) - 1:
            self._restore(self.hindex + 1)

    # ── Carga de imágenes y proyectos ──
    def open_dialog(self):
        path = filedialog.askopenfilename(
            title="Abrir imagen",
            filetypes=[("Imágenes", "*.png *.jpg *.jpeg *.webp *.bmp *.gif *.tif *.tiff "
                                    "*.PNG *.JPG *.JPEG"), ("Todos", "*.*")])
        if path:
            self.load_path(path)

    def load_path(self, path, keep_settings=False):
        try:
            with Image.open(path) as raw:
                img = flatten(raw)
        except Exception as exc:
            messagebox.showerror("No se pudo abrir la imagen", str(exc))
            return False
        self.set_image(img, os.path.abspath(path), os.path.basename(path), keep_settings)
        return True

    def set_image(self, img, path, name, keep_settings=False):
        self.original, self.image_path = img, path
        self.proxy = img.copy()
        self.proxy.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
        self._proc_key = None
        if not keep_settings:
            self.s.excluded = []
            self.s.zoom, self.s.off_x, self.s.off_y, self.s.rotation = 1.0, 0.0, 0.0, 0
            if img.width > img.height:
                self.s.orientation = "Horizontal"
            else:
                self.s.orientation = "Vertical"
        self.history, self.hindex = [json.loads(json.dumps(asdict(self.s)))], 0
        self.image_note.configure(text=f"{name}\n{img.width} × {img.height} px")
        self.status.configure(text=f"Imagen cargada: {name}")
        self.view_zoom, self.pan, self.page_index = 1.0, [0, 0], 0
        self.sync_widgets()

    def paste_image(self):
        try:
            data = ImageGrab.grabclipboard()
        except Exception as exc:
            messagebox.showerror("Portapapeles", f"No se pudo leer el portapapeles.\n{exc}")
            return
        if isinstance(data, Image.Image):
            self.set_image(flatten(data), "", "imagen pegada")
        elif isinstance(data, list) and data:
            self.load_path(data[0])
        else:
            self.status.configure(text="El portapapeles no contiene ninguna imagen.")

    def load_url(self):
        url = self.url_entry.get().strip()
        if not url.lower().startswith(("http://", "https://")):
            messagebox.showwarning("Enlace", "Escribe un enlace que empiece por http:// o https://")
            return
        self.status.configure(text="Descargando imagen…")

        def worker():
            try:
                limit = 60 * 1024 * 1024
                request = urllib.request.Request(url, headers={"User-Agent": "PosterTiler/1.0"})
                with urllib.request.urlopen(request, timeout=30) as response:
                    data = response.read(limit + 1)
                if len(data) > limit:
                    raise ValueError("La imagen supera los 60 MB.")
                img = flatten(Image.open(io.BytesIO(data)))
                self.events.put(("image", img))
            except Exception as exc:
                self.events.put(("error", f"No se pudo importar el enlace:\n{exc}"))
        threading.Thread(target=worker, daemon=True).start()

    def save_project(self):
        path = filedialog.asksaveasfilename(defaultextension=".ptiler",
                                            filetypes=[("Proyecto PosterTiler", "*.ptiler")])
        if not path:
            return
        try:
            image_path = self.image_path
            if self.original is not None and not image_path:   # imagen pegada o de un enlace
                image_path = os.path.splitext(os.path.abspath(path))[0] + "_imagen.png"
                self.original.save(image_path)
                self.image_path = image_path
            with open(path, "w", encoding="utf-8") as fh:
                json.dump({"image": image_path, "settings": asdict(self.s)}, fh,
                          indent=2, ensure_ascii=False)
            self.status.configure(text=f"Proyecto guardado: {path}")
        except OSError as exc:
            messagebox.showerror("Guardar proyecto", str(exc))

    def load_project(self):
        path = filedialog.askopenfilename(filetypes=[("Proyecto PosterTiler", "*.ptiler")])
        if not path:
            return
        try:
            with open(path, encoding="utf-8") as fh:
                data = json.load(fh)
            settings = Settings.from_dict(data["settings"])
            Layout(settings, (100, 100))
            if settings.mode not in MODE_HELP:
                raise ValueError("Modo de montaje desconocido")
        except Exception as exc:
            messagebox.showerror("Proyecto no válido", str(exc))
            return
        self.s = settings
        image = data.get("image", "")
        if image and os.path.exists(image):
            self.load_path(image, keep_settings=True)
        else:
            if image:
                messagebox.showwarning("Imagen no encontrada",
                                       f"No se encuentra:\n{image}\nÁbrela de nuevo.")
            self.original = self.proxy = None
            self.image_path = ""
            self.history, self.hindex = [asdict(self.s)], 0
            self.sync_widgets()

    # ── Herramientas ──
    def need_image(self):
        if self.original is None:
            self.status.configure(text="Primero abre una imagen.")
            return True
        return False

    def match_rows(self):
        if self.need_image():
            return
        lay = self.layout()
        iw, ih = lay.img_size
        wanted = lay.width * ih / iw
        rows = max(1, min(30, round((wanted - lay.overlap) / lay.step_y)))
        self.s.zoom, self.s.off_x, self.s.off_y = 1.0, 0.0, 0.0
        self.set_grid("rows", rows)
        self.sync_widgets()

    def best_orientation(self):
        """Con las mismas filas y columnas, elige la que deja la imagen más grande."""
        if self.need_image():
            return
        size = self.layout().img_size
        self.s.zoom, self.s.off_x, self.s.off_y = 1.0, 0.0, 0.0

        def score(orientation):
            probe = Settings.from_dict({**asdict(self.s), "orientation": orientation, "fit": "Ajustar"})
            _, _, w, h = Layout(probe, size).img_rect
            return w * h
        self.s.orientation = max(("Vertical", "Horizontal"), key=score)
        self.sync_widgets()
        self.changed()

    def apply_target_size(self):
        if self.need_image():
            return
        try:
            target = float(self.target_value.get().replace(",", ".")) * 10
            if not 20 <= target <= 100000:
                raise ValueError
        except ValueError:
            self.status.configure(text="Escribe un tamaño válido en cm.")
            return
        iw, ih = self.layout().img_size
        if self.target_side.get() == "ancho":
            w, h = target, target * ih / iw
        else:
            w, h = target * iw / ih, target
        options = []
        for orientation in ("Vertical", "Horizontal"):
            probe = Settings.from_dict({**asdict(self.s), "orientation": orientation})
            lay = Layout(probe)
            cols = max(1, math.ceil((w - lay.overlap) / lay.step_x - 1e-6))
            rows = max(1, math.ceil((h - lay.overlap) / lay.step_y - 1e-6))
            options.append((rows * cols, orientation, rows, cols))
        _, orientation, rows, cols = min(options)
        if rows > 30 or cols > 30:
            self.status.configure(text="Ese tamaño necesita más de 30 filas o columnas.")
            return
        self.s.orientation, self.s.rows, self.s.cols = orientation, rows, cols
        self.s.fit, self.s.excluded = "Ajustar", []
        self.s.zoom, self.s.off_x, self.s.off_y = 1.0, 0.0, 0.0
        base_w = self.layout().img_rect[2]
        self.s.zoom = w / base_w
        self.align("left", redraw=False)     # anclar arriba a la izquierda ahorra recortes
        self.align("top", redraw=False)
        self.sync_widgets()
        self.changed()
        self.status.configure(text=f"Imagen de {w / 10:.1f} × {h / 10:.1f} cm en {rows * cols} hojas.")

    def align(self, side, redraw=True):
        if self.need_image():
            return
        lay = self.layout()
        _, _, w, h = lay.img_rect
        free_x, free_y = (lay.width - w) / 2 / lay.width, (lay.height - h) / 2 / lay.height
        if side == "left":
            self.s.off_x = -free_x
        elif side == "right":
            self.s.off_x = free_x
        elif side == "top":
            self.s.off_y = -free_y
        else:
            self.s.off_y = free_y
        if redraw:
            self.changed()

    def center_image(self):
        self.s.off_x = self.s.off_y = 0.0
        self.changed()

    def reset_placement(self):
        self.s.zoom, self.s.off_x, self.s.off_y = 1.0, 0.0, 0.0
        self.widgets["zoom"](1.0)
        self.changed()

    def reset_color(self):
        self.s.grayscale = False
        self.s.brightness = self.s.contrast = self.s.saturation = self.s.sharpness = 1.0
        self.sync_widgets()
        self.changed()

    def rotate(self, degrees):
        self.s.rotation = (self.s.rotation + degrees) % 360
        self.s.off_x = self.s.off_y = 0.0
        self.changed()

    def pick_color(self, key):
        color = colorchooser.askcolor(getattr(self.s, key), title="Elegir color")[1]
        if color:
            self.set_value(key, color)

    def include_all(self):
        self.s.excluded = []
        self.changed()

    def invert_selection(self):
        every = [f"{r},{c}" for r in range(self.s.rows) for c in range(self.s.cols)]
        self.s.excluded = [k for k in every if k not in self.s.excluded]
        self.changed()

    def toggle_tile(self, cell):
        key = f"{cell[0]},{cell[1]}"
        if key in self.s.excluded:
            self.s.excluded = [k for k in self.s.excluded if k != key]
        else:
            self.s.excluded = self.s.excluded + [key]
        self.changed()

    # ── Vista previa ──
    def set_view(self, name):
        self.view_selector.set(name)
        self.request_redraw()

    def fit_view(self):
        self.view_zoom, self.pan = 1.0, [0, 0]
        self.request_redraw()

    def turn_page(self, delta):
        if self.original is not None:
            self.page_index += delta
            self.set_view("Hojas")

    def request_redraw(self):
        if self._redraw_job is None:
            self._redraw_job = self.after(16, self.redraw)

    def preview_image(self):
        s = self.s
        key = (id(self.proxy), s.rotation, s.flip_h, s.flip_v, s.grayscale,
               s.brightness, s.contrast, s.saturation, s.sharpness)
        if key != self._proc_key:
            self.processed = process_image(self.proxy, s)
            self._proc_key = key
        return self.processed

    def redraw(self):
        self._redraw_job = None
        cv = self.canvas
        dark = ctk.get_appearance_mode() == "Dark"
        cv.configure(bg="#1e1f22" if dark else "#d9dce1")
        cv.delete("all")
        self.view_geom = None
        cw, ch = max(cv.winfo_width(), 50), max(cv.winfo_height(), 50)
        lay = self.layout()
        self.update_summary(lay)
        if self.original is None:
            hint = "Haz clic aquí para abrir una imagen"
            if self.dnd_available():
                hint += "\no arrastra un archivo"
            cv.create_text(cw / 2, ch / 2, text=hint, justify="center",
                           fill="#c8c8c8" if dark else "#444444", font=("Arial", 16))
            self.help_label.configure(text="")
            return
        view = self.view_selector.get()
        if view == "Póster":
            self.draw_poster_view(lay, cw, ch, dark)
            self.help_label.configure(
                text="Arrastrar: mover imagen · Rueda: escalar imagen · Ctrl+rueda: zoom de vista · "
                     "Clic: incluir/excluir hoja · Botón central: mover vista")
        elif view == "Hojas":
            self.draw_page_view(lay, cw, ch, dark)
            self.help_label.configure(text="Así se imprimirá cada hoja. Usa ◀ ▶ o la rueda.")
        else:
            self.draw_wall_view(lay, cw, ch)
            self.help_label.configure(text="Simulación a escala del cartel montado.")

    def draw_poster_view(self, lay, cw, ch, dark):
        cv = self.canvas
        pad = 46
        k = min((cw - 2 * pad) / lay.width, (ch - 2 * pad) / lay.height) * self.view_zoom
        k = max(k, 0.01)
        ox = (cw - lay.width * k) / 2 + self.pan[0]
        oy = (ch - lay.height * k) / 2 + self.pan[1]
        self.view_geom = (ox, oy, k)
        cv.create_rectangle(ox, oy, ox + lay.width * k, oy + lay.height * k,
                            fill=self.s.background, outline="")
        img = self.preview_image()
        x, y, w, h = lay.img_rect
        # Solo se redimensiona la parte visible, así el zoom no agota la memoria
        vx0, vy0 = max(ox, ox + x * k, 0), max(oy, oy + y * k, 0)
        vx1 = min(ox + lay.width * k, ox + (x + w) * k, cw)
        vy1 = min(oy + lay.height * k, oy + (y + h) * k, ch)
        if vx1 - vx0 >= 1 and vy1 - vy0 >= 1:
            sx, sy = img.width / (w * k), img.height / (h * k)
            left, top = ox + x * k, oy + y * k
            box = (max(0, (vx0 - left) * sx), max(0, (vy0 - top) * sy),
                   min(img.width, (vx1 - left) * sx), min(img.height, (vy1 - top) * sy))
            shown = img.resize((max(1, round(vx1 - vx0)), max(1, round(vy1 - vy0))),
                               Image.Resampling.BILINEAR, box=box)
            self._photo = ImageTk.PhotoImage(shown)
            cv.create_image(round(vx0), round(vy0), image=self._photo, anchor="nw")

        printed = {cell: i + 1 for i, cell in enumerate(lay.pages())}
        for r in range(self.s.rows):
            for c in range(self.s.cols):
                tx, ty, tw, th = lay.tile_rect(r, c)
                x0, y0, x1, y1 = ox + tx * k, oy + ty * k, ox + (tx + tw) * k, oy + (ty + th) * k
                excluded = lay.is_excluded(r, c)
                if (r, c) not in printed:
                    color = "#e5484d" if excluded else "#8b8d98"
                    cv.create_rectangle(x0, y0, x1, y1, fill="#555555", stipple="gray50", outline="")
                    cv.create_line(x0, y0, x1, y1, fill=color, width=2)
                    cv.create_line(x0, y1, x1, y0, fill=color, width=2)
                if self.show_grid.get():
                    cv.create_rectangle(x0, y0, x1, y1, outline="#0f9d6c", width=2,
                                        dash=(6, 4) if lay.overlap else None)
                if min(x1 - x0, y1 - y0) > 34:
                    label = tile_name(r, c)
                    label += f" · {printed[(r, c)]}" if (r, c) in printed else (
                        " · excluida" if excluded else " · en blanco")
                    item = cv.create_text(x0 + 8, y0 + 6, text=label, anchor="nw",
                                          fill="white", font=("Arial", 10, "bold"))
                    back = cv.create_rectangle(*self._grow(cv.bbox(item), 3),
                                               fill="#0b6e4f", outline="")
                    cv.tag_raise(item, back)
        if self.show_grid.get():
            self.draw_rulers(lay, ox, oy, k, "#dddddd" if dark else "#333333")

    @staticmethod
    def _grow(box, n):
        return box[0] - n, box[1] - n, box[2] + n, box[3] + n

    def draw_rulers(self, lay, ox, oy, k, color):
        cv, unit = self.canvas, self.unit.get()
        factor = UNITS[unit]
        span = max(lay.width, lay.height) / factor
        step = next((s for s in (1, 2, 5, 10, 20, 50, 100, 200, 500, 1000)
                     if s * factor * k >= 45), max(1, round(span / 5)))
        for horizontal, length in ((True, lay.width), (False, lay.height)):
            if horizontal:
                cv.create_line(ox, oy - 8, ox + length * k, oy - 8, fill=color)
            else:
                cv.create_line(ox - 8, oy, ox - 8, oy + length * k, fill=color)
            i = 0
            while i * step * factor <= length + 0.01:
                p = i * step * factor * k
                if horizontal:
                    cv.create_line(ox + p, oy - 13, ox + p, oy - 8, fill=color)
                    cv.create_text(ox + p, oy - 21, text=str(i * step), fill=color, font=("Arial", 9))
                else:
                    cv.create_line(ox - 13, oy + p, ox - 8, oy + p, fill=color)
                    cv.create_text(ox - 24, oy + p, text=str(i * step), fill=color, font=("Arial", 9))
                i += 1
        cv.create_text(ox - 24, oy - 21, text=unit, fill=color, font=("Arial", 9, "bold"))

    def draw_page_view(self, lay, cw, ch, dark):
        pages = lay.pages()
        text_color = "#eeeeee" if dark else "#222222"
        if not pages:
            self.canvas.create_text(cw / 2, ch / 2, text="No hay hojas para imprimir.", fill=text_color)
            return
        self.page_index %= len(pages)
        r, c = pages[self.page_index]
        dpi = max(12.0, min((cw - 40) / lay.page_w, (ch - 60) / lay.page_h) * 25.4)
        page = render_page(self.preview_image(), lay, r, c, self.page_index + 1, len(pages), dpi)
        self._photo = ImageTk.PhotoImage(page)
        self.canvas.create_image(cw / 2, ch / 2 + 10, image=self._photo)
        self.canvas.create_text(cw / 2, 14, fill=text_color, font=("Arial", 12, "bold"),
                                text=f"Hoja {self.page_index + 1} de {len(pages)} · {tile_name(r, c)}")

    def draw_wall_view(self, lay, cw, ch):
        cv, s = self.canvas, self.s
        floor_cm = 25
        person_space = 80
        k = min((cw - 40) / (s.wall_w + person_space), (ch - 60) / (s.wall_h + floor_cm))
        ox = (cw - (s.wall_w + person_space) * k) / 2
        top = (ch - (s.wall_h + floor_cm) * k) / 2
        base = top + s.wall_h * k
        cv.create_rectangle(ox, top, ox + (s.wall_w + person_space) * k, base,
                            fill=s.wall_color, outline="")
        cv.create_rectangle(ox, base, ox + (s.wall_w + person_space) * k, base + floor_cm * k,
                            fill="#9a7653", outline="")
        cv.create_rectangle(ox, base - 7 * k, ox + (s.wall_w + person_space) * k, base,
                            fill="#f7f5f0", outline="")
        pw, ph = (v / 10 for v in lay.physical_size())
        px = ox + max(0, s.wall_w - pw) * s.poster_pos * k + min(0, s.wall_w - pw) / 2 * k
        py = base - (s.poster_bottom + ph) * k
        poster = render_poster(self.preview_image(), lay, 900, show_excluded=False)
        if s.mode == MODE_FRAME:       # hojas completas con su borde blanco
            sheet = 900 / max(pw, ph)
            framed = Image.new("RGB", (max(1, round(pw * sheet)), max(1, round(ph * sheet))), s.wall_color)
            draw = ImageDraw.Draw(framed)
            mm_px = sheet / 10
            kp = poster.width / lay.width
            for r, c in lay.pages():
                x, y = c * lay.page_w * mm_px, r * lay.page_h * mm_px
                draw.rectangle([x, y, x + lay.page_w * mm_px - 1, y + lay.page_h * mm_px - 1],
                               fill="white", outline="#bbbbbb")
                tx, ty, tw, th = lay.tile_rect(r, c)
                part = poster.crop((round(tx * kp), round(ty * kp),
                                    round((tx + tw) * kp), round((ty + th) * kp)))
                size = (max(1, round(tw * mm_px)), max(1, round(th * mm_px)))
                framed.paste(part.resize(size), (round(x + lay.margin * mm_px),
                                                 round(y + lay.margin * mm_px)))
            poster = framed
        size = (max(1, min(4000, round(pw * k))), max(1, min(4000, round(ph * k))))
        self._photo = ImageTk.PhotoImage(poster.resize(size, Image.Resampling.LANCZOS))
        cv.create_image(round(px), round(py), image=self._photo, anchor="nw")
        # Silueta de 170 cm
        cx = ox + (s.wall_w + person_space / 2) * k
        figure = "#3f4650"

        def box(x0, y0, x1, y1):       # cm respecto al eje de la figura y al suelo
            return cx + x0 * k, base - y1 * k, cx + x1 * k, base - y0 * k
        cv.create_oval(*box(-11, 146, 11, 170), fill=figure, outline="")
        cv.create_rectangle(*box(-21, 82, 21, 143), fill=figure, outline="")
        cv.create_rectangle(*box(-17, 0, -3, 82), fill=figure, outline="")
        cv.create_rectangle(*box(3, 0, 17, 82), fill=figure, outline="")
        warn = ""
        if pw > s.wall_w or s.poster_bottom + ph > s.wall_h:
            warn = "  ·  ¡No cabe en la pared!"
        cv.create_text(cw / 2, max(12, top - 14), font=("Arial", 12, "bold"),
                       fill="#e5484d" if warn else "#777777",
                       text=f"Cartel {pw:.1f} × {ph:.1f} cm en pared de {s.wall_w:g} × {s.wall_h:g} cm{warn}")

    def update_summary(self, lay):
        pages = lay.pages()
        unit = self.unit.get()
        f = UNITS[unit]
        w, h = lay.physical_size()
        guide = " + guía" if self.s.guide != "No incluir" else ""
        self.summary.configure(
            text=f"Cartel: {w / f:.1f} × {h / f:.1f} {unit}   ·   {len(pages)} de "
                 f"{self.s.rows * self.s.cols} hojas {self.s.paper}{guide}   ·   "
                 f"hoja {lay.page_w:g} × {lay.page_h:g} mm")
        if self.original is None:
            self.quality_label.configure(text="")
            return
        dpi = lay.effective_dpi()
        if dpi >= 150:
            verdict, color = "excelente", "#1a9c5b"
        elif dpi >= 90:
            verdict, color = "aceptable (se ve bien a cierta distancia)", "#c98a04"
        else:
            verdict, color = "baja: se notarán los píxeles", "#e5484d"
        _, _, iw, ih = lay.img_rect
        self.quality_label.configure(
            text=f"Imagen: {iw / f:.1f} × {ih / f:.1f} {unit}  ·  {dpi:.0f} DPI reales, calidad {verdict}",
            text_color=color)

    # ── Ratón ──
    def tile_at(self, px, py):
        if not self.view_geom:
            return None
        ox, oy, k = self.view_geom
        x, y = (px - ox) / k, (py - oy) / k
        lay = self.layout()
        if not (0 <= x <= lay.width and 0 <= y <= lay.height):
            return None
        return (min(self.s.rows - 1, int(y // lay.step_y)),
                min(self.s.cols - 1, int(x // lay.step_x)))

    def on_press(self, event):
        self.canvas.focus_set()      # confirma lo que se estuviera escribiendo en un campo
        self.drag = (event.x, event.y, self.s.off_x, self.s.off_y, False)

    def on_drag(self, event):
        if not self.drag or not self.view_geom:
            return
        x, y, off_x, off_y, moved = self.drag
        dx, dy = event.x - x, event.y - y
        if moved or math.hypot(dx, dy) > 4:
            lay = self.layout()
            k = self.view_geom[2]
            self.s.off_x = off_x + dx / (lay.width * k)
            self.s.off_y = off_y + dy / (lay.height * k)
            self.drag = (x, y, off_x, off_y, True)
            self.changed()

    def on_release(self, event):
        drag, self.drag = self.drag, None
        if not drag or drag[4]:
            return
        if self.original is None:
            self.open_dialog()
            return
        cell = self.tile_at(event.x, event.y)
        if cell:
            self.toggle_tile(cell)

    def on_wheel(self, event):
        if self.original is None:
            return
        up = event.num == 4 or getattr(event, "delta", 0) > 0
        factor = 1.08 if up else 1 / 1.08
        view = self.view_selector.get()
        if view == "Hojas":
            self.turn_page(-1 if up else 1)
        elif view == "Póster":
            if event.state & 0x0004:                   # Ctrl: zoom de la vista
                self.view_zoom = max(0.3, min(8.0, self.view_zoom * factor))
                self.request_redraw()
            else:
                self.s.zoom = max(0.1, min(max(4.0, self.s.zoom), self.s.zoom * factor))
                self.widgets["zoom"](self.s.zoom)
                self.changed()

    def on_pan_start(self, event):
        self._pan_from = (event.x, event.y, *self.pan)

    def on_pan(self, event):
        x, y, px, py = self._pan_from
        self.pan = [px + event.x - x, py + event.y - y]
        self.request_redraw()

    def on_context(self, event):
        cell = self.tile_at(event.x, event.y)
        if cell is None or self.view_selector.get() != "Póster":
            return
        lay = self.layout()
        menu = tk.Menu(self, tearoff=0)
        name = tile_name(*cell)
        menu.add_command(label=f"{'Incluir' if lay.is_excluded(*cell) else 'Excluir'} {name}",
                         command=lambda: self.toggle_tile(cell))

        def show():
            pages = self.layout().pages()
            if cell in pages:
                self.page_index = pages.index(cell)
                self.set_view("Hojas")

        def only():
            self.s.excluded = [f"{r},{c}" for r in range(self.s.rows)
                               for c in range(self.s.cols) if (r, c) != cell]
            self.changed()
        menu.add_command(label=f"Ver hoja {name}", command=show)
        menu.add_command(label=f"Imprimir solo {name} (reimpresión)", command=only)
        menu.add_command(label="Incluir todas", command=self.include_all)
        try:
            menu.tk_popup(event.x_root, event.y_root)
        finally:
            menu.grab_release()

    # ── Exportación en segundo plano ──
    def export_pdf_dialog(self):
        if self.busy or self.need_image():
            return
        self.focus_set()
        self.update_idletasks()
        stem = os.path.splitext(os.path.basename(self.image_path))[0] or "poster"
        path = filedialog.asksaveasfilename(defaultextension=".pdf", filetypes=[("PDF", "*.pdf")],
                                            initialfile=f"{stem}_{self.s.cols}x{self.s.rows}.pdf")
        if path:
            self.run_export(export_pdf, path)

    def export_png_dialog(self):
        if self.busy or self.need_image():
            return
        folder = filedialog.askdirectory(title="Carpeta para las hojas PNG")
        if not folder:
            return
        if any(n.startswith("hoja_") and n.endswith(".png") for n in os.listdir(folder)):
            if not messagebox.askyesno("Archivos existentes",
                                       "La carpeta ya tiene hojas PNG. ¿Sobrescribir las coincidentes?"):
                return
        self.run_export(export_pngs, folder)

    def run_export(self, function, target):
        self.busy = True
        self.cancel_event.clear()
        for button in (self.export_btn, self.png_btn):
            button.configure(state="disabled")
        self.progress.set(0)
        self.progress.grid(row=0, column=1, rowspan=2, padx=8)
        self.cancel_btn.grid(row=0, column=2, rowspan=2, padx=(0, 10))
        self.status.configure(text="Exportando…")
        # Copias: así se puede seguir editando mientras se exporta
        settings = Settings.from_dict(json.loads(json.dumps(asdict(self.s))))
        original = self.original

        def worker():
            try:
                count = function(target, original, settings,
                                 lambda p: self.events.put(("progress", p)), self.cancel_event)
                self.events.put(("done", (count, target)))
            except Cancelled:
                self.events.put(("cancelled", None))
            except Exception as exc:
                self.events.put(("export_error", str(exc)))
        threading.Thread(target=worker, daemon=True).start()

    def _finish_export(self, message):
        self.busy = False
        self.progress.grid_remove()
        self.cancel_btn.grid_remove()
        for button in (self.export_btn, self.png_btn):
            button.configure(state="normal")
        self.status.configure(text=message)

    def _poll_events(self):
        try:
            while True:
                kind, data = self.events.get_nowait()
                if kind == "progress":
                    self.progress.set(data)
                elif kind == "image":
                    self.set_image(data, "", "imagen del enlace")
                elif kind == "error":
                    self.status.configure(text="Error al importar.")
                    messagebox.showerror("Error", data)
                elif kind == "cancelled":
                    self._finish_export("Exportación cancelada.")
                elif kind == "export_error":
                    self._finish_export("La exportación ha fallado.")
                    messagebox.showerror("Error al exportar", data)
                elif kind == "done":
                    count, target = data
                    self._finish_export(f"Listo: {count} hojas en {target}. Imprime al 100 %.")
                    if self.open_after.get() and target.lower().endswith(".pdf"):
                        self.open_file(target)
        except queue.Empty:
            pass
        self.after(80, self._poll_events)

    def open_file(self, path):
        try:
            if sys.platform.startswith("win"):
                os.startfile(path)
            else:
                subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", path])
        except OSError:
            self.status.configure(text=f"PDF guardado en {path}")


def main():
    ctk.set_appearance_mode("system")
    ctk.set_default_color_theme("green")
    app = PosterTilerApp()
    if len(sys.argv) > 1:
        app.after(200, lambda: app.load_path(sys.argv[1]))
    app.mainloop()


if __name__ == "__main__":
    main()
