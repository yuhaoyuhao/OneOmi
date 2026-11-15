# OneOmi 图标 · B 选区

正式图标采用 B 版。纸白底上的深色文档保留折角，一条翡翠绿的选区越过纸边，表示把选中的原文交给 Agent。选区加宽以适应 Dock 和标题栏的小尺寸；底板只留一层浅倒角。

- [用户选择与初稿](../design-demos/direction-approved.md)
- 矢量源稿：[oneomi-icon-selection.svg](oneomi-icon-selection.svg)，1024 × 1024，透明外边距。
- 应用内标题栏和 favicon 共用 [128 px PNG](../public/oneomi-icon.png)。Tauri 使用 [macOS ICNS](../src-tauri/icons/icon.icns) 和 `src-tauri/icons/` 下的 PNG。
- 当前导出：用 `rsvg-convert` 将 SVG 渲染到 1024 px，再用 Lanczos 缩放生成各尺寸 PNG。ICNS 收录 16、32、128、256、512 点的标准与 Retina PNG。

## 历史版本：D 深色金属

用户在四版设计中选择 D：深灰金属底板、银色立体书页、内侧绿色玻璃细节。

- 生成方式：内置 imagegen；未使用外部 API/CLI 生成图片。
- 原始素材：[oneomi-icon-metal.png](oneomi-icon-metal.png)，透明背景。
- 应用图标由本地 Tauri icon 工具转换成 ICNS 和各尺寸 PNG，不改变设计。
- 应用内使用 `public/oneomi-icon.png`，macOS 使用 `src-tauri/icons/icon.icns`。

最终生成提示词：

> Create one finished macOS desktop app icon for OneOmi, a premium local document reader and thinking workspace. Direction D: dark graphite and precision metal. Square 1024x1024 composition, transparent outside the icon. Front-facing dark graphite rounded-square tile with softly curved machined metal edges and a subtle charcoal ceramic face. A centered sculptural silver-titanium open book made from two broad folded metallic sheets, angled inner edges form a subtle oval opening like O, with very restrained emerald glass inlay along the inner fold. The book is geometric, confident and minimal, occupying about 58% of tile; no tiny details. Visible metal thickness, brushed finish, soft reflected studio lighting upper left, beautiful dark ambient occlusion, crisp highlights but no sci-fi glow. Tile fills 88% of canvas, balanced transparent padding, no harsh cast shadow. High quality tactile 3D render, legible at 32px, native macOS icon feel. Visually distinct from bright blue glass and ivory paper icons. No text, no letters, no numbers, no watermark, no decorative stars, no extra elements or background scene.
