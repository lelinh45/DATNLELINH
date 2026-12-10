# Convert DEFENSE_PREP.md -> DEFENSE_PREP.docx (headings, tables, code, lists, bold)
import re
from docx import Document
from docx.shared import Pt, RGBColor, Inches
from docx.enum.text import WD_ALIGN_PARAGRAPH

SRC = 'DEFENSE_PREP.md'
DST = 'DEFENSE_PREP.docx'

doc = Document()
# font mặc định
style = doc.styles['Normal']
style.font.name = 'Times New Roman'
style.font.size = Pt(12)

def add_runs(p, text):
    # bold **...** và `code`
    parts = re.split(r'(\*\*[^*]+\*\*|`[^`]+`)', text)
    for part in parts:
        if not part:
            continue
        if part.startswith('**') and part.endswith('**'):
            r = p.add_run(part[2:-2]); r.bold = True
        elif part.startswith('`') and part.endswith('`'):
            r = p.add_run(part[1:-1]); r.font.name = 'Consolas'; r.font.size = Pt(10)
        else:
            p.add_run(part)

lines = open(SRC, encoding='utf-8').read().splitlines()
i = 0
in_code = False
code_buf = []
while i < len(lines):
    line = lines[i]
    if line.strip().startswith('```'):
        if in_code:
            p = doc.add_paragraph()
            r = p.add_run('\n'.join(code_buf))
            r.font.name = 'Consolas'; r.font.size = Pt(9)
            p.paragraph_format.left_indent = Inches(0.3)
            code_buf = []; in_code = False
        else:
            in_code = True
        i += 1; continue
    if in_code:
        code_buf.append(line); i += 1; continue

    s = line.strip()
    # bảng markdown
    if s.startswith('|') and s.endswith('|'):
        tbl = []
        while i < len(lines) and lines[i].strip().startswith('|'):
            row = [c.strip() for c in lines[i].strip().strip('|').split('|')]
            if not all(re.fullmatch(r':?-{2,}:?', c) for c in row):
                tbl.append(row)
            i += 1
        if tbl:
            t = doc.add_table(rows=len(tbl), cols=len(tbl[0]))
            t.style = 'Table Grid'
            for ri, row in enumerate(tbl):
                for ci, cell in enumerate(row):
                    if ci < len(t.rows[ri].cells):
                        cp = t.rows[ri].cells[ci].paragraphs[0]
                        add_runs(cp, cell)
                        if ri == 0:
                            for r in cp.runs: r.bold = True
            doc.add_paragraph()
        continue

    if not s:
        i += 1; continue
    if s == '---':
        i += 1; continue
    if s.startswith('# '):
        h = doc.add_heading(s[2:], level=0); h.alignment = WD_ALIGN_PARAGRAPH.CENTER; i += 1; continue
    if s.startswith('## '):
        doc.add_heading(s[3:], level=1); i += 1; continue
    if s.startswith('### '):
        doc.add_heading(s[4:], level=2); i += 1; continue
    if s.startswith('> '):
        p = doc.add_paragraph()
        r = p.add_run(s[2:]); r.italic = True; r.font.color.rgb = RGBColor(0x55, 0x55, 0x55)
        i += 1; continue
    m = re.match(r'^(\d+)\.\s+(.*)', s)
    if m:
        p = doc.add_paragraph(style='List Number'); add_runs(p, m.group(2)); i += 1; continue
    if s.startswith('- ') or s.startswith('* '):
        p = doc.add_paragraph(style='List Bullet'); add_runs(p, s[2:]); i += 1; continue
    if s.startswith('  - ') or s.startswith('    - '):
        p = doc.add_paragraph(style='List Bullet 2'); add_runs(p, s.strip()[2:]); i += 1; continue

    p = doc.add_paragraph(); add_runs(p, s); i += 1

doc.save(DST)
print('saved', DST)
