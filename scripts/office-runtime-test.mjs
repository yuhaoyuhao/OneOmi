// LibreOffice runtime acceptance test for the local Office preview backend.
// The fixtures are disposable and are generated outside the repository.
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync, strToU8 } from "fflate";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const staged = join(ROOT, "src-tauri/resources/office/LibreOffice.app/Contents/MacOS/soffice");
const configured = process.env.ONEOMI_OFFICE_BIN;

async function isFile(path) {
  try { await access(path, constants.X_OK); return true; } catch { return false; }
}

async function resolveSoffice() {
  for (const candidate of [configured, staged, "/Applications/LibreOffice.app/Contents/MacOS/soffice", "/Applications/LibreOfficeDev.app/Contents/MacOS/soffice"]) {
    if (candidate && await isFile(candidate)) return candidate;
  }
  const probe = await run("sh", ["-lc", "command -v soffice"], { timeoutMs: 5000 });
  const path = probe.stdout.trim().split(/\r?\n/).find(Boolean);
  if (path && await isFile(path)) return path;
  return null;
}

function run(command, args, { cwd, timeoutMs = 120000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    const timer = setTimeout(() => {
      if (process.platform !== "win32" && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
      }
      child.kill("SIGKILL");
      reject(new Error(`${command} 超时（${timeoutMs}ms）\n${stderr.slice(-2000)}`));
    }, timeoutMs);
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr });
    });
  });
}

function fileUrl(path) {
  return `file://${path.split("/").map((part, index) => index === 0 ? "" : encodeURIComponent(part)).join("/")}`;
}

function zipFixture(entries) {
  return zipSync(Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, strToU8(value)])));
}

const DOCX_ENTRIES = {
  "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
  "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
  "word/document.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>OneOmi DOCX fixture</w:t></w:r></w:p><w:p><w:r><w:t>Complete reading preview.</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`,
};

const PPTX_ENTRIES = {
  "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`,
  "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
  "ppt/presentation.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
  "ppt/_rels/presentation.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/></Relationships>`,
  "ppt/slideMasters/slideMaster1.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld name=""><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="1" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>`,
  "ppt/slideMasters/_rels/slideMaster1.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>`,
  "ppt/slideLayouts/slideLayout1.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
  "ppt/slides/slide1.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld name=""><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="TextBox"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="10000000" cy="2000000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2400"/><a:t>OneOmi PPTX fixture</a:t></a:r><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
  "ppt/slides/_rels/slide1.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
  "ppt/theme/theme1.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2><a:accent1><a:srgbClr val="4F81BD"/></a:accent1><a:accent2><a:srgbClr val="C0504D"/></a:accent2><a:accent3><a:srgbClr val="9BBB59"/></a:accent3><a:accent4><a:srgbClr val="8064A2"/></a:accent4><a:accent5><a:srgbClr val="4BACC6"/></a:accent5><a:accent6><a:srgbClr val="F79646"/></a:accent6><a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst/><a:lnStyleLst/><a:effectStyleLst/><a:bgFillStyleLst/></a:fmtScheme></a:themeElements></a:theme>`,
};

const PYTHON_XLSX = String.raw`
from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference
from pathlib import Path
import sys
target = Path(sys.argv[1])
book = Workbook()
visible = book.active
visible.title = "Visible"
visible.append(["Name", "Value", "Formula"])
visible.append(["alpha", 1, "=B2*2"])
visible.append(["beta", 2, "=B3*2"])
visible["Z1000"] = "outside-print-area"
visible.print_area = "A1:C3"
chart = BarChart()
chart.title = "Fixture chart"
chart.add_data(Reference(visible, min_col=2, min_row=1, max_row=3), titles_from_data=True)
visible.add_chart(chart, "E2")
hidden = book.create_sheet("Hidden")
hidden["A1"] = "hidden-value"
hidden["B1"] = "=40+2"
hidden.sheet_state = "hidden"
very_hidden = book.create_sheet("VeryHidden")
very_hidden["A1"] = "very-hidden-value"
very_hidden["B1"] = "=6*7"
very_hidden.sheet_state = "veryHidden"
book.calculation.fullCalcOnLoad = True
book.calculation.forceFullCalc = True
book.save(target)
`;

async function runOffice(soffice, input, output, filter, root) {
  await mkdir(output, { recursive: true });
  const profile = join(root, `profile-${Math.random().toString(36).slice(2)}`);
  await mkdir(profile, { recursive: true });
  const result = await run(soffice, [
    "--headless", "--invisible", "--nologo", "--nodefault", "--norestore", "--nolockcheck", "--nofirststartwizard",
    `-env:UserInstallation=${fileUrl(profile)}`,
    "--convert-to", filter, "--outdir", output, input,
  ]);
  if (result.code !== 0) throw new Error(`LibreOffice 转换失败：${input}\n${result.stderr.slice(-4000)}`);
  return result;
}

async function onePdf(soffice, input, filter, root, label) {
  const output = join(root, `pdf-${label}`);
  await runOffice(soffice, input, output, `pdf:${filter}`, root);
  const pdf = join(output, `${input.split("/").pop().replace(/\.[^.]+$/, "")}.pdf`);
  const bytes = await readFile(pdf);
  assert.equal(Buffer.from(bytes.subarray(0, 5)).toString(), "%PDF-", `${label} must have a PDF signature`);
  assert.ok(bytes.length > 512, `${label} PDF must not be empty`);
  return pdf;
}

async function csvExport(soffice, input, options, root, label) {
  const output = join(root, `csv-${label}`);
  const result = await runOffice(soffice, input, output, `csv:Text - txt - csv (StarCalc):${options}`, root);
  const files = (await readdir(output)).filter(name => name.endsWith(".csv")).sort();
  assert.equal(files.length, 3, `${label} must export visible, hidden, and veryHidden sheets; log: ${result.stdout}`);
  return { output, files, log: `${result.stdout}\n${result.stderr}` };
}

async function main() {
  const soffice = await resolveSoffice();
  if (!soffice) {
    console.log("office-runtime-test: SKIP (没有找到 soffice；设置 ONEOMI_OFFICE_BIN 后重试)");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "oneomi-office-runtime-"));
  const keepFixtures = process.env.ONEOMI_KEEP_FIXTURES === "1";
  try {
    const version = await run(soffice, ["--version"], { timeoutMs: 10000 });
    assert.equal(version.code, 0, `soffice --version failed: ${version.stderr}`);
    console.log(`LibreOffice: ${version.stdout.trim().split(/\r?\n/)[0]}`);

    // xlsx 夹具用 openpyxl 生成。缺依赖时必须在生成前说清楚，
    // 否则后面只会得到一句 "source file could not be loaded"。
    const openpyxl = await run("python3", ["-c", "import openpyxl"], { timeoutMs: 10000 });
    if (openpyxl.code !== 0) {
      console.log("office-runtime-test: SKIP (缺少 python3 openpyxl；安装：python3 -m pip install openpyxl)");
      return;
    }

    const docx = join(root, "sample.docx");
    const pptx = join(root, "sample.pptx");
    const xlsx = join(root, "sample.xlsx");
    await writeFile(docx, zipFixture(DOCX_ENTRIES));
    await writeFile(pptx, zipFixture(PPTX_ENTRIES));
    const generated = await run("python3", ["-c", PYTHON_XLSX, xlsx]);
    assert.equal(generated.code, 0, `生成 xlsx 夹具失败：${generated.stderr.slice(-2000)}`);
    assert.equal(Buffer.from((await readFile(xlsx)).subarray(0, 2)).toString(), "PK", "xlsx 夹具不是 ZIP 文件");

    const legacyDocDir = join(root, "legacy-doc");
    const legacyPptDir = join(root, "legacy-ppt");
    const legacyXlsDir = join(root, "legacy-xls");
    const legacyXlsmDir = join(root, "legacy-xlsm");
    await runOffice(soffice, docx, legacyDocDir, "doc:MS Word 97", root);
    await runOffice(soffice, pptx, legacyPptDir, "ppt:MS PowerPoint 97", root);
    await runOffice(soffice, xlsx, legacyXlsDir, "xls:MS Excel 97", root);
    await runOffice(soffice, xlsx, legacyXlsmDir, "xlsm:Calc MS Excel 2007 VBA XML", root);
    const fixtures = [
      [docx, "writer_pdf_Export", "docx"],
      [join(legacyDocDir, "sample.doc"), "writer_pdf_Export", "doc"],
      [pptx, "impress_pdf_Export", "pptx"],
      [join(legacyPptDir, "sample.ppt"), "impress_pdf_Export", "ppt"],
      [xlsx, "calc_pdf_Export", "xlsx"],
      [join(legacyXlsDir, "sample.xls"), "calc_pdf_Export", "xls"],
      [join(legacyXlsmDir, "sample.xlsm"), "calc_pdf_Export", "xlsm"],
    ];
    for (const [input, filter, label] of fixtures) {
      await access(input, constants.R_OK);
      await onePdf(soffice, input, filter, root, label);
      console.log(`  ✓ ${label} -> valid PDF`);
    }

    const valueOptions = "44,34,UTF8,1,,0,false,true,true,false,false,-1";
    const formulaOptions = "44,34,UTF8,1,,0,false,true,true,true,false,-1";
    const values = await csvExport(soffice, xlsx, valueOptions, root, "values");
    const formulas = await csvExport(soffice, xlsx, formulaOptions, root, "formulas");
    const visibleValues = await readFile(join(values.output, "sample-Visible.csv"), "utf8");
    const visibleFormulas = await readFile(join(formulas.output, "sample-Visible.csv"), "utf8");
    const hiddenValues = await readFile(join(values.output, "sample-Hidden.csv"), "utf8");
    const veryHiddenValues = await readFile(join(values.output, "sample-VeryHidden.csv"), "utf8");
    assert.match(visibleValues, /outside-print-area/, "CSV must include cells outside the print area");
    assert.match(visibleValues, /,2,4/, "CSV must contain calculated formula results");
    assert.match(visibleFormulas, /=B2\*2/, "formula CSV must contain formula text");
    assert.match(hiddenValues, /hidden-value/, "hidden sheet must be exported");
    assert.match(veryHiddenValues, /very-hidden-value/, "veryHidden sheet must be exported");
    console.log(`  ✓ xlsx -> ${values.files.length} sheets, complete values and formulas`);
    console.log("office-runtime-test: PASS");
  } finally {
    if (keepFixtures) {
      console.log(`office-runtime-test: fixtures kept at ${root}`);
    } else {
      await rm(root, { recursive: true, force: true });
    }
  }
}

main().catch(error => {
  console.error(`office-runtime-test: FAIL\n${error.stack || error}`);
  process.exitCode = 1;
});
