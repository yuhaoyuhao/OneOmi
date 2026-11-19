// 2.0 G1：分屏对照时，同一个窗口里有两个阅读视图。
//
// 阅读进度、阅读位置、双语对照、工具栏转发的「查找 / 目录」命令都按文件路径
// 或全局事件工作，只能属于一个视图。分屏右边的视图是「副视图」：只读、只看，
// 不写这些状态，免得两个视图互相覆盖（例如同一篇文档开两处时，续读位置被
// 右边的位置改掉）。

import { createContext, useContext } from "react";

export type ViewerRole = "primary" | "secondary";

export const ViewerRoleContext = createContext<ViewerRole>("primary");

export function useSecondaryViewer(): boolean {
  return useContext(ViewerRoleContext) === "secondary";
}
