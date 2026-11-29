# 设计 token 清单

`src/styles.css` 是全局设计 token 的唯一数值来源。本文只记录 token 名称、用途、主题语义和保留的局部例外，避免复制会随源码变化的数值与引用计数。

全局 token 的定义区域见 [`src/styles.css` 的 `:root`](../src/styles.css#L16-L249)，主题覆盖见 [`src/styles.css` 的主题规则](../src/styles.css#L251-L303)。文档中的 token 名称由测试检查必须仍然存在于源码中。

## 规则

- 界面颜色沿用既有语义名（`--bg`、`--text`、`--accent` 等），随主题变化。
- 随主题变化的颜色，浅色基线定义在 `:root`，系统暗色和手动暗色分别覆盖；覆盖关系以源码为准。
- 不随主题变化的颜色（纸面、灯箱、PDF 浮层、聊天面板调色等）只在 `:root` 定义一次。
- 字号、间距、圆角 token 名里的数字表达设计尺度，具体值只查源码。
- 新增 token 前，先查本页是否已有同值同义的 token，并在源码定义区补充用途注释。

## 1. 颜色 · 界面

定义见 [`src/styles.css` 的界面颜色区](../src/styles.css#L19-L35)，主题覆盖见 [`src/styles.css` 的暗色覆盖](../src/styles.css#L251-L301)。

| token | 用途 |
|---|---|
| `--bg` | 主背景、主区、工具栏 |
| `--bg-sunken` | 凹陷背景、侧栏、标题栏、表头 |
| `--bg-raised` | 抬升背景、卡片、弹窗、按钮、文本域 |
| `--bg-hover` | 悬停底色 |
| `--bg-active` | 激活与按下底色 |
| `--border` | 常规描边与分隔线 |
| `--border-strong` | 强调描边与滚动条滑块 |
| `--text` | 正文文字 |
| `--text-dim` | 次要文字 |
| `--text-faint` | 弱文字、占位、图标 |
| `--accent` | 主按钮、选中态、链接 |
| `--accent-soft` | 选中项背景、徽标、聚焦环 |
| `--danger` | 危险与错误文字、边框 |
| `--on-accent` | 实心强调色按钮和深色浮层上的文字 |
| `--warn` | 警告与处理中状态文字 |

## 2. 颜色 · 不随主题变化

以下 token 只在 [`src/styles.css` 的通用颜色区](../src/styles.css#L56-L147)定义一次。

### 通用

| token | 用途 |
|---|---|
| `--black` | `color-mix()` 的混色基底与投影 |
| `--success` | 运行中与在线状态圆点 |
| `--warning` | 忙碌与暂停状态圆点 |

### 遮罩与浮层

| token | 用途 |
|---|---|
| `--scrim` | 通用模态遮罩 |
| `--scrim-agent` | Agent 设置弹窗遮罩 |
| `--scrim-command` | 命令面板遮罩 |
| `--scrim-shortcuts` | 快捷键弹窗遮罩 |
| `--overlay-chip` | 图片元信息小标签底色 |
| `--divider-neutral` | 气泡内附加信息分隔线 |

### 纸面

文档页面始终按白纸渲染，不随主题。

| token | 用途 |
|---|---|
| `--paper` | 文档页与 PDF 页面底色 |
| `--paper-text` | 文档页正文色 |
| `--paper-line` | 文档页表格线 |
| `--paper-code-bg` | 文档页代码块底色 |

### 高亮

| token | 用途 |
|---|---|
| `--highlight` | 搜索命中与批注高亮底色 |
| `--highlight-underline` | 批注下划线色 |
| `--highlight-edge` | PDF 搜索命中的底边线色 |
| `--mark-green` | 绿色批注 |
| `--mark-blue` | 蓝色批注 |
| `--mark-pink` | 粉色批注 |
| `--mark-purple` | 紫色批注 |

### 警示与类别

| token | 用途 |
|---|---|
| `--warn-border` | 缺失项与待处理项的边框色 |
| `--warn-icon` | 缺失项图标色 |
| `--warn-dot` | 聊天忙碌点与活动脉冲点 |
| `--warn-edge` | 阅读检查“缺失”左边线 |
| `--ok-edge` | 阅读检查“正确”左边线 |
| `--kind-body` | 命令面板“正文”类结果标识色 |
| `--kind-note` | 命令面板“笔记”类结果标识色 |

### 聊天面板调色

聊天面板用暖白、灰绿和主题色混合出纸感。以下 token 是组件内部的混色基底，定义仍集中在全局源码区域。

| token | 用途 |
|---|---|
| `--chat-base-paper` | 纸色混入的暖白 |
| `--chat-base-warm` | 暖区域混入的米色 |
| `--chat-base-ink` | 文字色混入的深绿 |
| `--chat-base-muted` | 次要文字混入的灰绿 |
| `--chat-base-green` | 强调绿混入的深绿 |
| `--chat-base-green-soft` | 淡绿底混入的浅绿 |
| `--chat-ink-accent` | 聊天文字强调色混入的绿 |
| `--chat-warm-fill` | 警示卡片混入的暖色填充 |
| `--chat-line-1` | 聊天面板边框混入的灰绿 |
| `--chat-line-2` | 聊天面板边框混入的灰绿 |
| `--chat-line-3` | 聊天面板边框混入的灰绿 |
| `--chat-line-4` | 聊天面板边框混入的灰绿 |
| `--chat-line-5` | 聊天面板边框混入的灰绿 |
| `--chat-line-6` | 聊天面板边框混入的灰绿 |
| `--chat-line-7` | 聊天面板边框混入的灰绿 |
| `--chat-line-8` | 聊天面板边框混入的灰绿 |
| `--chat-fill-1` | 聊天面板底色混入的浅灰绿 |
| `--chat-fill-2` | 聊天面板底色混入的浅灰绿 |
| `--chat-fill-3` | 聊天面板底色混入的浅灰绿 |
| `--chat-fill-4` | 聊天面板底色混入的浅灰绿 |
| `--chat-fill-5` | 聊天面板底色混入的浅灰绿 |
| `--chat-fill-6` | 聊天面板底色混入的浅灰绿 |

### 图片灯箱

灯箱始终为深色浮层。

| token | 用途 |
|---|---|
| `--lightbox-bg` | 灯箱背景 |
| `--lightbox-fg` | 灯箱主文字 |
| `--lightbox-dim` | 灯箱次要文字 |
| `--lightbox-faint` | 灯箱弱文字 |
| `--lightbox-line` | 灯箱分隔线 |
| `--lightbox-bar-bg` | 灯箱工具条底色 |
| `--lightbox-btn-bg` | 灯箱按钮底色 |
| `--lightbox-btn-hover` | 灯箱按钮悬停底色 |
| `--lightbox-error` | 灯箱错误文字 |

### PDF 浮层

PDF 页面上的浮层始终为浅色。

| token | 用途 |
|---|---|
| `--pdf-bar-text` | 扫描提示条文字 |
| `--pdf-bar-bg` | 扫描提示条底色 |
| `--pdf-bar-border` | 扫描提示条边框 |
| `--pdf-bar-dim` | 扫描提示条次要文字 |
| `--pdf-chip-text` | PDF 小标签文字 |
| `--pdf-chip-bg` | PDF 小标签底色 |
| `--pdf-chip-border` | PDF 小标签边框 |
| `--pdf-warn-text` | PDF 警示条文字 |
| `--pdf-warn-bg` | PDF 警示条底色 |
| `--pdf-warn-border` | PDF 警示条边框 |

### 代码着色

浅色定义在 `:root`，系统暗色覆盖在 `@media (prefers-color-scheme: dark)` 的代码着色规则中，手动 `data-theme` 不改变代码着色。

| token | 用途 |
|---|---|
| `--syntax-str` | 字符串 |
| `--syntax-num` | 数字 |
| `--syntax-bool` | 布尔与常量 |
| `--syntax-kw` | 关键字 |
| `--syntax-fn` | 函数与标签 |

## 3. 阴影

定义见 [`src/styles.css` 的阴影区](../src/styles.css#L37-L45)。`--shadow` 会随主题覆盖，其他 token 是跨组件或固定浮层的阴影。

| token | 用途 |
|---|---|
| `--shadow` | 通用弹层投影 |
| `--ring-accent` | 输入框与卡片的强调色聚焦环 |
| `--shadow-popover` | AI 选区操作浮层投影 |
| `--shadow-dialog` | Agent 设置弹窗投影 |
| `--shadow-dialog-layered` | 命令面板的双层投影 |
| `--shadow-chat` | 聊天面板的双层投影 |
| `--shadow-pdf-bar` | PDF 扫描提示条投影 |
| `--shadow-sticky-edge` | PDF 吸顶导航条的底边投影 |

组件内部的阴影变体、`inset` 底边线和含 `color-mix()` 的投影保留在各自选择器中。

## 4. 字号

定义见 [`src/styles.css` 的字号区](../src/styles.css#L149-L171)。

| token | 用途 |
|---|---|
| `--fs-8` | 界面字号 |
| `--fs-8-5` | 界面字号 |
| `--fs-9` | 界面字号 |
| `--fs-9-5` | 界面字号 |
| `--fs-10` | 界面字号 |
| `--fs-10-5` | 界面字号 |
| `--fs-10-8` | 界面字号 |
| `--fs-11` | 界面字号 |
| `--fs-11-5` | 界面字号 |
| `--fs-12` | 界面字号 |
| `--fs-12-5` | 界面字号 |
| `--fs-13` | 界面字号 |
| `--fs-13-5` | 界面字号 |
| `--fs-14` | 界面字号 |
| `--fs-15` | 界面字号 |
| `--fs-16` | 界面字号 |
| `--fs-17` | 界面字号 |
| `--fs-18` | 界面字号 |
| `--fs-20` | 界面字号 |
| `--fs-22` | 界面字号 |
| `--fs-23` | 界面字号 |
| `--fs-24` | 界面字号 |

低频局部整数、负值、`em` 字号和 `font:` 简写中的字号继续保留在源码中，不单独提升为全局 token。

## 5. 间距

定义见 [`src/styles.css` 的间距区](../src/styles.css#L173-L197)。这些 token 用于 `padding`、`margin`、`gap`、`row-gap` 和 `column-gap`。

| token | 用途 |
|---|---|
| `--space-1` | 内外边距与间隔 |
| `--space-2` | 内外边距与间隔 |
| `--space-3` | 内外边距与间隔 |
| `--space-4` | 内外边距与间隔 |
| `--space-5` | 内外边距与间隔 |
| `--space-6` | 内外边距与间隔 |
| `--space-7` | 内外边距与间隔 |
| `--space-8` | 内外边距与间隔 |
| `--space-9` | 内外边距与间隔 |
| `--space-10` | 内外边距与间隔 |
| `--space-11` | 内外边距与间隔 |
| `--space-12` | 内外边距与间隔 |
| `--space-13` | 内外边距与间隔 |
| `--space-14` | 内外边距与间隔 |
| `--space-15` | 内外边距与间隔 |
| `--space-16` | 内外边距与间隔 |
| `--space-17` | 内外边距与间隔 |
| `--space-18` | 内外边距与间隔 |
| `--space-20` | 内外边距与间隔 |
| `--space-22` | 内外边距与间隔 |
| `--space-24` | 内外边距与间隔 |
| `--space-26` | 内外边距与间隔 |
| `--space-28` | 内外边距与间隔 |
| `--space-30` | 内外边距与间隔 |

低频局部整数、负值、`em` 值和 `calc()`、`clamp()`、`min()` 中的值继续保留在源码中。

## 6. 圆角

定义见 [`src/styles.css` 的圆角区](../src/styles.css#L199-L212)。

| token | 用途 |
|---|---|
| `--radius-sm` | 小控件与徽标 |
| `--radius` | 输入框与卡片 |
| `--radius-2` | 小型圆角 |
| `--radius-3` | 小型圆角 |
| `--radius-5` | 控件圆角 |
| `--radius-6` | 控件与菜单圆角 |
| `--radius-8` | 卡片与面板圆角 |
| `--radius-9` | 面板圆角 |
| `--radius-10` | 引导与卡片圆角 |
| `--radius-11` | 面板圆角 |
| `--radius-12` | 对话框与卡片圆角 |
| `--radius-16` | 大型面板圆角 |
| `--radius-round` | 圆形控件、圆点与头像 |

组件内部的低频圆角保留在源码中。

## 7. 层级 z-index

定义见 [`src/styles.css` 的层级区](../src/styles.css#L214-L230)。这里只收拢跨组件的层级，组件内部的小层级保留在各自模块。

| token | 用途 |
|---|---|
| `--z-panel` | 聊天面板与 PDF 缩放条 |
| `--z-fab` | Agent 悬浮按钮 |
| `--z-float` | AI 选区操作浮层 |
| `--z-popover-reader` | 阅读设置气泡 |
| `--z-menu` | 标签页操作菜单 |
| `--z-popover` | 设置气泡与批注输入框 |
| `--z-overlay` | 拖放遮罩 |
| `--z-backdrop` | 想法卡片遮罩 |
| `--z-toast` | 全屏提示 |
| `--z-modal` | 通用模态 |
| `--z-reading-assistant` | 阅读助手面板 |
| `--z-resizer` | 阅读助手拖拽条 |
| `--z-knowledge` | 知识库遮罩 |
| `--z-dialog` | Agent 设置与快捷键弹窗 |
| `--z-command` | 命令面板 |
| `--z-lightbox` | 图片灯箱 |

## 8. 动效

定义见 [`src/styles.css` 的动效区](../src/styles.css#L232-L248)。

### 时长

| token | 用途 |
|---|---|
| `--dur-90` | 侧栏悬停反馈 |
| `--dur-100` | 侧栏条目背景与阴影过渡 |
| `--dur-120` | 边框、背景与轮廓线过渡 |
| `--dur-140` | 灯箱进入动画 |
| `--dur-200` | 进度条宽度过渡 |
| `--dur-220` | 全屏提示淡入淡出 |
| `--dur-700` | 加载转圈 |
| `--dur-1200` | 聊天活动点脉冲周期 |
| `--dur-1300` | 批注定位脉冲 |
| `--dur-1500` | PDF 搜索命中扫光 |

旧的秒单位已统一为毫秒 token。`prefers-reduced-motion` 中的极短时长保留为无障碍例外。

### 缓动

| token | 用途 |
|---|---|
| `--ease` | 默认缓动 |
| `--ease-out` | 减速缓动 |
| `--ease-in-out` | 往复缓动 |
| `--ease-linear` | 匀速动效 |

## 9. 其余全局 token

定义见 [`src/styles.css` 的布局与字体区](../src/styles.css#L47-L54)。

| token | 用途 |
|---|---|
| `--sidebar-w` | 侧栏宽度 |
| `--titlebar-h` | 标题栏高度 |
| `--mono` | 等宽字体族 |
| `--sans` | 无衬线字体族 |

组件内部的局部变量（`--chat-*`、`--omi-*`、`--lb-*` 在各自组件的选择器上定义，`--reader-*` 由 `src/lib/readerSettings.ts` 在运行时写入，`--scale-factor` 由 PDF 缩放写入）不属于全局 token。
