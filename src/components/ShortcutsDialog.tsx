import { useRef } from "react";
import { useFocusTrap } from "../lib/useFocusTrap";
import { shortcutLabel } from "../lib/platform";
import "./shortcuts.css";

interface Props {
  onClose: () => void;
}

const SHORTCUTS: Array<{ group: string; items: Array<[string, string]> }> = [
  {
    group: "文件与工作台",
    items: [
      ["⌘ O", "打开文件"],
      ["⌘ ⇧ O", "打开文件夹"],
      ["⌘ N", "新建 Markdown"],
      ["⌘ W", "关闭当前标签"],
      ["⌘ ⇧ T", "重新打开关闭的标签"],
      ["⌘ B", "显示或隐藏左栏"],
      ["⌘ ⇧ B", "显示或隐藏右栏"],
    ],
  },
  {
    group: "查找与跳转",
    items: [
      ["⌘ K", "全局搜索"],
      ["⌘ 1", "切到文件（已在文件页时回到首页）"],
      ["⌘ 2", "切到我的笔记"],
      ["⌘ 3", "切到本地知识库"],
      ["⌘ 4", "切到今日复习"],
      ["Esc", "从知识库、笔记、复习回到文件"],
      ["⌘ ,", "外观与设置"],
    ],
  },
  {
    group: "阅读与 AI",
    items: [
      ["⌘ ⇧ F", "专注阅读"],
      ["⌘ ⇧ A", "AI 操作"],
      ["⌘ ↵", "发送 Agent 消息"],
      ["Esc", "退出全屏或关闭最上层面板"],
      ["⌘ /", "打开这份快捷键表"],
    ],
  },
];

export function ShortcutsDialog({ onClose }: Props) {
  const panelRef = useRef<HTMLElement>(null);
  useFocusTrap(panelRef, true, onClose);

  return (
    <div className="shortcuts-mask" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={panelRef} className="shortcuts-dialog" role="dialog" aria-modal="true" aria-label="快捷键" tabIndex={-1}>
        <header>
          <div><p>KEYBOARD</p><h1>快捷键</h1><span>不用离开键盘，也能完成阅读、搜索和 AI 任务。</span></div>
          <button type="button" onClick={onClose} aria-label="关闭快捷键">×</button>
        </header>
        <div className="shortcuts-grid">
          {SHORTCUTS.map((section) => (
            <section key={section.group}>
              <h2>{section.group}</h2>
              {section.items.map(([keys, label]) => (
                <div className="shortcut-row" key={label}>
                  <span>{label}</span>
                  <kbd>{shortcutLabel(keys)}</kbd>
                </div>
              ))}
            </section>
          ))}
        </div>
        <footer><span>菜单栏里也能找到同样的操作。</span><button type="button" onClick={onClose}>完成</button></footer>
      </section>
    </div>
  );
}
