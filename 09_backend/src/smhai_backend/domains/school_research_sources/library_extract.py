"""Bounded, text-only extraction subprocess for school library uploads."""

from __future__ import annotations

import logging
import re
import sys
import xml.etree.ElementTree as ET
from collections.abc import Iterator
from typing import BinaryIO
from zipfile import ZipFile

MAX_TEXT = 240_000
WORD_P = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}p"
WORD_T = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t"
_TRANSITIONAL = "http://schemas.openxmlformats.org/"
_STRICT = "http://purl.oclc.org/ooxml/"
_PACKAGE_RELS = "{http://schemas.openxmlformats.org/package/2006/relationships}"
_CONTENT_TYPES = "{http://schemas.openxmlformats.org/package/2006/content-types}"
_PRESENTATION_TYPE = (
    "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"
)
_SLIDE_TARGET = re.compile(r"(?:/ppt/)?slides/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.xml")
_SLIDE_PART_BYTES = 1_000_000
_SLIDE_ARCHIVE_BYTES = 8_000_000


def _slide_paragraphs(tree: ET.Element, p: str, a: str) -> Iterator[str]:
    for shape in tree:
        properties = shape.find(f"*/{p}cNvPr")
        if properties is not None and properties.get("hidden") in {"1", "true"}:
            continue
        if shape.tag == f"{p}grpSp":
            yield from _slide_paragraphs(shape, p, a)
        elif shape.tag in {f"{p}sp", f"{p}graphicFrame", f"{p}cxnSp"}:
            for paragraph in shape.iter(f"{a}p"):
                text = "".join(
                    (node.text or "") if node.tag == f"{a}t"
                    else "\n" if node.tag == f"{a}br" else ""
                    for node in paragraph.iter()
                ).strip()
                if text:
                    yield text


def _extract_presentation(content: BinaryIO) -> str:
    with ZipFile(content) as archive:
        names = archive.namelist()
        if (
            len(names) > 1500 or len(set(names)) != len(names)
            or any("vbaproject" in name.casefold() for name in names)
        ):
            raise ValueError("unsupported presentation package")
        remaining = _SLIDE_ARCHIVE_BYTES

        def read_xml(name: str) -> ET.Element:
            nonlocal remaining
            info = archive.getinfo(name)
            limit = min(remaining, _SLIDE_PART_BYTES)
            if info.file_size > limit:
                raise ValueError("presentation XML limit exceeded")
            with archive.open(info) as source:
                raw = source.read(limit + 1)
            remaining -= len(raw)
            if len(raw) > limit:
                raise ValueError("presentation XML limit exceeded")
            xml = raw.decode("utf-8-sig")
            if "<!DOCTYPE" in xml.upper() or "<!ENTITY" in xml.upper():
                raise ValueError("invalid presentation XML")
            return ET.fromstring(xml)

        types = read_xml("[Content_Types].xml")
        if not any(
            part.get("PartName") == "/ppt/presentation.xml"
            and part.get("ContentType") == _PRESENTATION_TYPE
            for part in types.findall(f"{_CONTENT_TYPES}Override")
        ):
            raise ValueError("not a PPTX presentation")
        presentation = read_xml("ppt/presentation.xml")
        dialect = next(
            ((prefix, version) for prefix, version in ((_TRANSITIONAL, "/2006"), (_STRICT, ""))
             if presentation.tag == f"{{{prefix}presentationml{version}/main}}presentation"),
            None,
        )
        if dialect is None:
            raise ValueError("invalid presentation")
        family, version = dialect
        p = f"{{{family}presentationml{version}/main}}"
        a = f"{{{family}drawingml{version}/main}}"
        rel_type = f"{family}officeDocument{version}/relationships"
        r = f"{{{rel_type}}}"
        ids = presentation.findall(f"{p}sldIdLst/{p}sldId")
        if not 1 <= len(ids) <= 120:
            raise ValueError("unsupported slide count")
        relationships = read_xml("ppt/_rels/presentation.xml.rels")
        lookup: dict[str, str] = {}
        for relation in relationships.findall(f"{_PACKAGE_RELS}Relationship"):
            if relation.get("Type") != f"{rel_type}/slide":
                continue
            key, target = relation.get("Id"), relation.get("Target", "")
            if (
                not key or key in lookup or relation.get("TargetMode") not in {None, "Internal"}
                or not _SLIDE_TARGET.fullmatch(target)
            ):
                raise ValueError("invalid slide relationship")
            lookup[key] = target.removeprefix("/") if target.startswith("/") else "ppt/" + target
        result: list[str] = []
        size = 0
        for number, entry in enumerate(ids, 1):
            slide = read_xml(lookup[entry.attrib[f"{r}id"]])
            if slide.tag != f"{p}sld":
                raise ValueError("invalid slide")
            if slide.get("show") in {"0", "false"}:
                continue
            tree = slide.find(f"{p}cSld/{p}spTree")
            if tree is None:
                continue
            body = "\n".join(_slide_paragraphs(tree, p, a))
            if body:
                section = f"第 {number} 张幻灯片\n{body}"
                size += len(section) + 2
                if size > MAX_TEXT:
                    raise ValueError("document text is too large")
                result.append(section)
        return "\n\n".join(result)


def extract(content: BinaryIO, suffix: str, wheel: str = "") -> str:
    if suffix == ".pdf":
        if content.read(5) != b"%PDF-":
            raise ValueError("invalid PDF signature")
        content.seek(0)
        if wheel:
            sys.path.insert(0, wheel)
        from pypdf import PdfReader

        reader = PdfReader(content, strict=True)
        if reader.is_encrypted or not 1 <= len(reader.pages) <= 300:
            raise ValueError("unsupported PDF")
        pages = []
        size = 0
        for page in reader.pages:
            text = page.extract_text() or ""
            size += len(text)
            if size > MAX_TEXT:
                raise ValueError("document text is too large")
            pages.append(text)
        result = "\n\n".join(pages)
    elif suffix == ".docx":
        with ZipFile(content) as archive:
            names = archive.namelist()
            if names.count("word/document.xml") != 1 or len(names) > 300:
                raise ValueError("invalid Word document")
            info = archive.getinfo("word/document.xml")
            if info.file_size > 4_000_000 or any("vbaproject" in name.lower() for name in names):
                raise ValueError("unsupported Word document")
            with archive.open(info) as source:
                xml = source.read(4_000_001).decode("utf-8-sig")
        if "<!DOCTYPE" in xml.upper() or "<!ENTITY" in xml.upper():
            raise ValueError("invalid Word XML")
        root = ET.fromstring(xml)
        result = "\n".join("".join(node.text or "" for node in para.iter(WORD_T)) for para in root.iter(WORD_P))
    elif suffix == ".pptx":
        result = _extract_presentation(content)
    elif suffix in {".txt", ".md"}:
        result = content.read(MAX_TEXT * 4 + 1).decode("utf-8-sig")
        if content.read(1):
            raise ValueError("document text is too large")
    else:
        raise ValueError("unsupported file type")
    result = re.sub(r"[^\S\n]+", " ", result.replace("\r\n", "\n").replace("\r", "\n"))
    result = re.sub(r"\n{3,}", "\n\n", result).strip()
    if "\0" in result or not 20 <= len(result) <= MAX_TEXT:
        raise ValueError("no usable text or document text is too large")
    return result


def main() -> int:
    if sys.platform != "win32":
        import resource

        resource.setrlimit(resource.RLIMIT_CPU, (20, 20))
        resource.setrlimit(resource.RLIMIT_AS, (512 * 1024**2, 512 * 1024**2))
    logging.disable(logging.CRITICAL)
    try:
        extracted = extract(sys.stdin.buffer, sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "")
    except ImportError:
        return 3
    except Exception:
        return 2
    sys.stdout.buffer.write(extracted.encode("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
