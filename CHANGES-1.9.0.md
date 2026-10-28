# OneOmi 1.9.0

阅读预览重构。Office 改由随包 LibreOffice 渲染，EPUB 从"只列条目"变成真正可读，PDF 支持密码与大文件；同时明确收缩内置预览范围，不再假装能打开所有格式。

本版基于 2026-10-23 的预览验收结果，验收记录见 [docs/preview-validation-2026-10-23.md](docs/preview-validation-2026-10-23.md)。

## Office：原生引擎分页预览

- DOC/DOCX、PPT/PPTX、XLS/XLSX/XLSM 交本机 LibreOffice 转成 PDF 后渲染，复用现有的目录、搜索、缩略图与缩放，不再是"抽文字 + 自绘"。
- 每次转换使用独立 profile，写入安全配置后不执行文档宏；输入输出都过路径校验。
- 表格另有「全部数据与公式」视图：读取全部工作表，包括隐藏表与打印区域外的单元格；数据按行列分页，搜索扫描当前工作表全部行列。
- 只读，不修改原文件。缺失字体、专有对象与不同 Office 引擎的排版可能和 Microsoft Office 不一致。
- 引擎查找顺序为 `ONEOMI_OFFICE_BIN` → 系统安装 → 随包运行时。打包前由 `scripts/prepare-office-runtime.mjs` 复制本机 LibreOffice.app，不联网下载。缺少引擎时界面明确说明，并提供重试与外部打开。

## EPUB：真正可读

- EPUB 2/3 支持正文、目录、章节跳转与跨章脚注、整书搜索、字体字号、阅读位置恢复。
- 按章节加载图片、字体与递归 CSS；支持标准 IDPF 字体混淆，Adobe 混淆字体提示后降级为系统字体，正文仍可读。
- DRM 保护文件不绕过，提示用户提供合法可读副本。
- 出版物脚本会被清除，阅读容器不具备同源权限。

## PDF

- 支持密码保护的 PDF：可输入、重试或取消；密码不落盘，切换文件后释放已解锁文档。
- 改为原生分段读取与流式哈希，不再把整份文件转成 Base64 传给前端。
- 验收覆盖 300MiB 级 PDF、扫描页 OCR、原生旋转与双页布局。

## 大文件与视频

- 文本与代码超过 64MiB 时按字节分页，保留编码边界；搜索范围明确标注为当前页。
- CSV/TSV 取消固定总行列上限，改为按行列分页。
- 视频改为本地范围流，不再整份读进内存。

## 内置预览范围收缩

这些格式曾经有预览，本版明确不再内置。它们现在统一给出说明页，而不是掉进 hex dump 或代码着色：

| 格式 | 现在 |
| --- | --- |
| GLB / GLTF / OBJ / STL | 用外部程序打开，或导出为 PLY |
| DWG / DXF | 导出 PDF 或 STEP |
| TAR / GZ / TGZ | 内置归档浏览只支持 ZIP |
| SKP / CDR / IGES | 说明页给出转存路径 |

保留的内置预览：PLY 网格（支持顶点色）、STEP/STP/BREP/BRP（OCCT 三角化）、ZIP 目录。

## 修复

- `.mkv` 之前只在 MediaViewer 的 MIME 表里，`classify` 漏了它，视频会落到二进制 hex dump。现在归到视频；若系统解码器放不出来，界面给说明与外部打开入口，而不是留一个不动的播放条。
- 页脚版本改为构建期从 `package.json` 注入（`__APP_VERSION__`），不再手写；此前页脚长期停在 "1.8"。
- 知识库夹具测试不再因缺少本机 native OCR 缓存而失败：扫描 PDF 的选区原文断言在无法判定时跳过，保留其余断言，不修改样例。

## 验证

- `tsc --noEmit`、`npm run build` 通过。
- `npm test` 全链通过（exit 0）。
- Rust 库测试 178 通过、0 失败、2 按原配置忽略。
- Office 七种格式、EPUB 2/3、密码 PDF、大文件与引导布局的原生走查结果见预览验收记录。
- 未做 Apple Developer ID 签名与公证；本版未重新打包 DMG，发布前需要重跑 `npm run tauri:build` 并核对包内 LibreOffice 运行时体积与签名。
