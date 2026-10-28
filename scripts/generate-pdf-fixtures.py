"""Create local, non-sensitive PDF fixtures for reading/annotation/OCR checks."""
from pathlib import Path
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.colors import HexColor
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "examples"
TMP = ROOT / "tmp/pdfs"
OUT.mkdir(exist_ok=True)
TMP.mkdir(parents=True, exist_ok=True)
FONT = "/Library/Fonts/Arial Unicode.ttf"
pdfmetrics.registerFont(TTFont("OneOmiSample", FONT))
QUOTE = "这个方法只适用于需求相对稳定的项目。需求频繁变化时，应该先缩短反馈周期，再决定是否采用。"


def wrap(text, width, measure):
    lines, current = [], ""
    for char in text:
        if current and measure(current + char) > width:
            lines.append(current)
            current = char
        else:
            current += char
    if current:
        lines.append(current)
    return lines


def text_page(pdf, number, title, content, size=A4):
    pdf.setPageSize(size)
    w, h = size
    pdf.setFillColor(HexColor("#f3f2ee"))
    pdf.rect(0, 0, w, h, fill=1, stroke=0)
    pdf.setFillColor(HexColor("#557743"))
    pdf.setFont("OneOmiSample", 10)
    pdf.drawString(50, h - 43, "OneOmi | PDF reading and thinking")
    pdf.setFillColor(HexColor("#30362e"))
    pdf.setFont("OneOmiSample", 25)
    pdf.drawString(50, h - 95, title)
    y = h - 145
    for paragraph in content:
        pdf.setFont("OneOmiSample", 14)
        for line in wrap(paragraph, w - 100, lambda s: pdfmetrics.stringWidth(s, "OneOmiSample", 14)):
            pdf.drawString(50, y, line)
            y -= 25
        y -= 17
    pdf.setFont("OneOmiSample", 10)
    pdf.setFillColor(HexColor("#777e71"))
    pdf.drawString(50, 38, "虚构测试材料，仅用于体验阅读功能。")
    pdf.drawRightString(w - 50, 38, f"PDF 第 {number} 页")
    pdf.showPage()


text_pdf = OUT / "PDF阅读与标注.pdf"
c = canvas.Canvas(str(text_pdf), pagesize=A4, invariant=1)
c.setTitle("OneOmi PDF 阅读、标注与 AI 体验")
text_page(c, 1, "第一页：读懂适用条件", [
    QUOTE,
    "选中上面的段落，可以划线、写标注、生成思考卡片，或点击“问这段”获取带出处的解释。",
    "可以提问：这个方法能直接用于所有项目吗？请解释关键前提。",
    "理解检查示例：这个方法适用于所有项目，需求越不稳定越应该直接采用。",
    "这份理解故意忽略了原文的限制。AI 应指出误读，并引用本页中的原文。",
])
text_page(c, 2, "第二页：同一句话，独立记录", [
    QUOTE,
    "这一页故意重复了第一页的句子。第二页创建的标注应留在第二页，不应出现在第一页。",
    "把本页的一段话保存为思考卡片，再从卡片返回原文，应该自动跳到 PDF 第 2 页。",
    "试试放大、缩小、适应宽度和关闭后重开。划线位置应该保持一致。",
])
text_page(c, 3, "第三页：横向页面与跨行选区", [
    "One document, different pages. Evidence belongs to its original page.",
    "这一页使用横向纸张。可以选择一段跨行的文字，观察标注是否仍然覆盖正确的文字区域，而不是只记住屏幕上的固定像素。",
    "保存一条笔记：为什么我认为这个结论成立？它依赖什么前提？还需要哪些证据？",
    "来源可定位，代表引用可以回查；它不代表作者的观点已经经过外部事实核验。",
], landscape(A4))
c.save()

scan_pdf = OUT / "PDF扫描识别.pdf"
c = canvas.Canvas(str(scan_pdf), pagesize=A4, invariant=1)
c.setTitle("OneOmi 本地 OCR 扫描页体验")
for number, heading, paragraphs in [
    (1, "扫描页：让图片里的文字可以阅读", [QUOTE, "这是一个只有图片、没有 PDF 文本层的页面。点击本地 OCR 后，应能选中文字、创建标注和思考卡片。", "识别文字可能有误，请对照图片核对，再交给 AI 分析。"]),
    (2, "第二张扫描页：保存自己的理解", ["A useful conclusion always has conditions.", "AI feedback and my understanding should be saved separately.", "阅读一段材料之后，先用自己的话解释，再检查有没有遗漏前提或把推断当成事实。"]),
]:
    img = Image.new("RGB", (1800, 2546), "white")
    draw = ImageDraw.Draw(img)
    title_font = ImageFont.truetype(FONT, 67)
    body_font = ImageFont.truetype(FONT, 47)
    foot_font = ImageFont.truetype(FONT, 32)
    y = 160
    for line in wrap(heading, 1500, lambda s: draw.textlength(s, font=title_font)):
        draw.text((140, y), line, font=title_font, fill="#263222")
        y += 96
    y += 120
    for paragraph in paragraphs:
        for line in wrap(paragraph, 1500, lambda s: draw.textlength(s, font=body_font)):
            draw.text((140, y), line, font=body_font, fill="#111111")
            y += 85
        y += 105
    draw.text((140, 2360), f"OneOmi OCR sample - Page {number}", font=foot_font, fill="#666666")
    image_path = TMP / f"scan-{number}.png"
    img.save(image_path)
    c.drawImage(str(image_path), 0, 0, width=A4[0], height=A4[1])
    c.showPage()
c.save()

text_reader = PdfReader(text_pdf)
scan_reader = PdfReader(scan_pdf)
assert len(text_reader.pages) == 3
assert all("这个方法" in text_reader.pages[i].extract_text() for i in [0, 1])
assert len(scan_reader.pages) == 2 and all(not p.extract_text().strip() for p in scan_reader.pages)
print(f"Text PDF: {text_pdf} (3 pages, text extraction verified)")
print(f"Scan PDF: {scan_pdf} (2 pages, no text layer verified)")
