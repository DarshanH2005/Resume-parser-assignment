import ctypes
import json
import re
import sys
from io import BytesIO
from zipfile import ZipFile

from docx import Document
from docx.oxml.ns import qn
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from pypdf import PdfReader


def word_text(root, part):
    # Visit text once, including nested tables and drawing text boxes.
    pieces = []
    for node in root.iter():
        if node.tag == qn("w:t"):
            pieces.append(node.text or "")
        elif node.tag == qn("w:tab"):
            pieces.append("\t")
        elif node.tag == qn("w:p") and node.getparent().tag == qn("w:tc") and node.getparent().find(qn("w:p")) is node:
            pieces.append("\t")
        elif node.tag in (qn("w:p"), qn("w:br"), qn("w:tr")):
            pieces.append("\n")
        elif node.tag == qn("w:hyperlink"):
            rel = part.rels.get(node.get(qn("r:id")))
            if rel and rel.is_external and rel.reltype == RT.HYPERLINK:
                url = rel.target_ref
                label = "".join(t.text or "" for t in node.iter(qn("w:t")))
                if url.startswith(("https://", "http://", "mailto:")) and url.removeprefix("mailto:") != label:
                    pieces.append(f"{url} ")
    return "\n".join(line.strip() for line in "".join(pieces).splitlines() if line.strip())


def read_docx(data):
    with ZipFile(BytesIO(data)) as archive:
        if sum(entry.file_size for entry in archive.infolist()) > 100 * 1024 * 1024:
            raise ValueError("Unpacked document too large")
    doc = Document(BytesIO(data))
    parts = {RT.HEADER: [], RT.FOOTER: []}
    for rel in doc.part.rels.values():
        if rel.reltype in parts and not rel.is_external:
            part = rel.target_part
            text = word_text(part.element, part)
            if text and text not in parts[rel.reltype]:
                parts[rel.reltype].append(text)
    sections = [*parts[RT.HEADER], word_text(doc.element.body, doc.part), *parts[RT.FOOTER]]
    return "\n".join(filter(None, sections))


def column_text(page, original):
    # Only reorder when two populated columns have a persistent empty gutter.
    text = page.get_textpage()
    count = text.count_rects()
    if not 6 <= count <= 500:
        return original
    boxes = [text.get_rect(i) for i in range(count)]
    width = page.get_width()
    for fraction in (0.5, 0.4, 0.35, 0.6):
        split = width * fraction
        left = [box for box in boxes if box[2] < split - 4]
        right = [box for box in boxes if box[0] > split + 4]
        if min(len(left), len(right)) < 3 or len(left) + len(right) != count:
            continue
        if min(box[0] for box in right) > width * 0.7:
            continue
        ordered = []
        for column in (left, right):
            for box in sorted(column, key=lambda b: (-b[3], b[0])):
                ordered.append(text.get_text_bounded(*box).strip())
        candidate = "\n".join(ordered)
        if sorted("".join(candidate.split())) == sorted("".join(original.split())):
            return candidate
    return original


def symbol_ratings(text):
    # Require an explicit scale on the same line. Four solid stars alone have no denominator.
    for line in text.splitlines():
        match = re.fullmatch(r"(.{1,70}?)\s*[:–-]?\s*((?:[★☆●○■□█░]\s*){3,10})", line)
        if not match:
            continue
        label, marks = match.groups()
        marks = "".join(marks.split())
        for full, empty in ("★☆", "●○", "■□", "█░"):
            if re.fullmatch(full + "+" + empty + "+", marks):
                yield dict(skill=label.strip(), value=marks.count(full), scale=len(marks), source="symbols")


def pdf_bars(page):
    # A filled rectangle over a longer, differently coloured track with a left-hand label.
    import pypdfium2.raw as raw

    tracks = {}
    text = page.get_textpage()
    for number, obj in enumerate(page.get_objects(filter=[raw.FPDF_PAGEOBJ_PATH], max_depth=1)):
        if number >= 500:
            break
        x, y, right, top = obj.get_bounds()
        width, height = right - x, top - y
        if not (2 <= height <= 18 and width >= 5 and x > 0 and right <= page.get_width()):
            continue
        if raw.FPDFPath_CountSegments(obj) not in (4, 5):
            continue
        fill, stroke = ctypes.c_int(), ctypes.c_int()
        if not raw.FPDFPath_GetDrawMode(obj, fill, stroke) or not fill.value:
            continue
        channels = [ctypes.c_uint() for _ in range(4)]
        if not raw.FPDFPageObj_GetFillColor(obj, *channels):
            continue
        color = tuple(c.value for c in channels)
        key = (round(x, 1), round(y, 1), round(top, 1))
        previous = tracks.get(key)
        tracks[key] = width, color
        if not previous or previous[0] < max(40, 5 * height) or previous[1] == color or not color[3]:
            continue
        ratio = width / previous[0]
        if not 0.01 <= ratio <= 0.99:
            continue
        label = text.get_text_bounded(max(0, x - 150), y - 2, x, top + 2).strip().rstrip(":")
        if label and len(label) <= 70 and "\n" not in label:
            yield dict(skill=label, value=round(100 * ratio), scale=100, source="estimated bar")


def read_pdf(data, ratings=None):
    import pypdfium2 as pdfium

    reader = PdfReader(BytesIO(data))
    if reader.is_encrypted or len(reader.pages) > 100:
        raise ValueError("Encrypted or oversized PDF")
    pages = []
    with pdfium.PdfDocument(data) as pdf:
        for index, source in enumerate(reader.pages):
            page = pdf[index]
            try:
                text = source.extract_text().strip()
            except Exception:
                text = page.get_textpage().get_text_bounded().strip()
            if text:
                text = column_text(page, text)
                if ratings is not None:
                    try:
                        ratings.extend(pdf_bars(page))
                    except pdfium.PdfiumError:
                        # Optional graphics must not discard successfully extracted text.
                        pass
            pages.append(text)
            page.close()
    return "\n\n".join(filter(None, pages))


def extract_text(extension, data, ratings=None):
    if extension == ".pdf":
        return read_pdf(data, ratings)
    if extension == ".docx":
        return read_docx(data)
    raise ValueError("Unsupported document")


if __name__ == "__main__":
    try:
        ratings = [] if "--ratings" in sys.argv else None
        text = extract_text(sys.argv[1], sys.stdin.buffer.read(), ratings).replace("\0", "").strip()
        if not text:
            raise ValueError("No readable text")
    except Exception:
        sys.exit(2)
    if ratings is not None:
        ratings.extend(symbol_ratings(text))
        text = json.dumps({"text": text, "ratings": ratings}, ensure_ascii=False)
    sys.stdout.buffer.write(text.encode("utf-8"))
