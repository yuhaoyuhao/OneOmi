/** Agent 通道轮询 —— 前端这一侧的实现。
 *
 * 🔴 与 CLI 侧的约定（见 src-tauri/src/agent.rs）：
 *   每 700ms 问一次后端"有没有新请求"，拿到就执行并回写结果。
 *   为什么是轮询而不是 socket：文件是唯一通道，轮询是它的自然形态，
 *   且不需要额外端口——对"用户主动把 agent 接进自己电脑"这个前提来说，
 *   少一个监听端口就少一个攻击面。
 *
 * 快照里给 agent 的是**状态**而不是 DOM：它需要知道"现在能点什么、
 * 当前是第几页、这块区域的真实样式是什么"，而不是一堆 CSS 选择器。
 */

import { useCallback, useLayoutEffect, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { agentToken } from "./agentHost";
import { scrollMotion } from "./motion";
import type { ControlSnapshot, ViewerKind } from "../lib/types";

export interface ControlInfo {
  role: string;
  label?: string;
  value?: string;
  enabled?: boolean;
  onAct?: (v?: string) => void | Promise<unknown>;
}

export interface UiControl extends ControlInfo {
  id: string;
}

export interface UiContext {
  path: string | null;
  kind: ViewerKind | null;
  page: number;
  pageCount: number;
  loading: boolean;
  selection: string | null;
  viewer3d: any;
  menus: Array<{ id: string; label: string; enabled?: boolean }>;
  /**
   * 当前界面真正可操作的控件。🔴 这份清单就是 snapshot.controls 的全部来源：
   *   它空着的话，agent 看到的界面里一个能按的东西都没有，click/fill 永远失败。
   */
  controls?: UiControl[];
  /** Resolve after the host has committed the state change caused by an action. */
  waitForContextCommit?: () => Promise<void>;
  setContext: (patch: Partial<UiContext>) => void;
}

const POLL_MS = 700;

/** 控件清单：前端把自己"能操作的东西"显式登记，agent 才能操作。 */
const controls = new Map<string, ControlInfo>();

export function registerControl(id: string, info: ControlInfo) {
  controls.set(id, info);
  return () => { controls.delete(id); };
}

export function useAgentChannel(ctx: UiContext, agentOnline: boolean) {
  const [busy, setBusy] = useState(false);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const onlineRef = useRef(agentOnline);
  onlineRef.current = agentOnline;

  /**
   * 🔴 把 ctx.controls 同步进登记表。
   *   这条同步是 snapshot.controls 唯一的来源：以前 registerControl 全仓
   *   没有任何调用方，清单恒为空，agent 看到的是「界面里没有可点的控件」，
   *   click/fill 也只会一直报「没有编号为 X 的控件」。
   *   onAct 走 ctxRef 转发，所以 App 每次渲染新建的对象字面量不会打断控件。
   *   注销与登记之间没有 await，不会出现「控件瞬间消失」的窗口。
   */
  const registeredRef = useRef(new Map<string, () => void>());
  useLayoutEffect(() => {
    const desired = new Map<string, ControlInfo>();
    for (const control of ctxRef.current.controls ?? []) desired.set(control.id, control);
    for (const [id, off] of Array.from(registeredRef.current)) {
      if (desired.has(id)) continue;
      off();
      registeredRef.current.delete(id);
    }
    for (const [id, info] of desired) {
      registeredRef.current.get(id)?.();
      registeredRef.current.set(id, registerControl(id, info));
    }
  });

  const handle = useCallback(async (req: any, resultPath: string) => {
    const token = agentToken();
    const c = ctxRef.current;
    const reply = async (patch: Partial<ControlSnapshot>) => {
      const current = ctxRef.current;
      const snap: ControlSnapshot = {
        id: req.id,
        ok: true,
        context: {
          path: current.path,
          kind: current.kind,
          page: current.page || null,
          pageCount: current.pageCount || null,
          loading: current.loading,
          selection: current.selection,
        },
        controls: Array.from(controls.entries()).map(([id, info]) => ({
          id, role: info.role, label: info.label, value: info.value, enabled: info.enabled ?? true,
        })),
        viewer: current.viewer3d ? { ...current.viewer3d.camera, ...current.viewer3d.stats } : null,
        menus: current.menus,
        agentOnline: onlineRef.current,
        at: new Date().toISOString(),
        ...patch,
      };
      await api.replyControl(snap);
      void resultPath;
    };
    const fail = async (msg: string) => {
      await api.replyControl({
        id: req.id, ok: false, error: msg,
        context: { path: null, kind: null },
        at: new Date().toISOString(),
      });
    };

    try {
      switch (req.op) {
        case "snapshot": {
          if (req.png && c.viewer3d?.screenshot) {
            // 3D/CAD：WebGL 画面可以直接导出，精确且无需录屏权限
            await reply({ image: c.viewer3d.screenshot() });
          } else if (req.png) {
            // 文档类：走系统截屏。🔴 这需要「屏幕录制」权限，
            // 拿不到时要说清楚，而不是回一个空图让 agent 以为画面是白的。
            try {
              const r = await api.captureWindow(null);
              await reply({ image: r.image });
            } catch (e: any) {
              await fail(
                `截图失败：${String(e?.message ?? e)}
` +
                "若是权限问题，请到「系统设置 → 隐私与安全性 → 屏幕录制」允许 OneOomi。",
              );
            }
          } else {
            await reply({});
          }
          break;
        }
        case "open": {
          if (!req.path) return fail("open 缺少 path");
          const ok = await (window as any).__oneomiOpen?.(req.path, token);
          return ok ? reply({}) : fail(`无法打开 ${req.path}`);
        }
        case "click": {
          const hit = controls.get(req.target ?? "");
          if (!hit) return fail(`没有编号为 ${req.target} 的控件`);
          if (hit.enabled === false) return fail(`控件 ${req.target} 当前不可用`);
          if (hit.role === "input" || hit.role === "textarea") {
            return fail(`控件 ${req.target} 需要使用 fill 操作`);
          }
          const result = await hit.onAct?.();
          if (result === false) return fail(`控件 ${req.target} 未完成或已取消`);
          await ctxRef.current.waitForContextCommit?.();
          await reply({});
          break;
        }
        case "fill": {
          const hit = controls.get(req.target ?? "");
          if (!hit) return fail(`没有编号为 ${req.target} 的控件`);
          if (hit.enabled === false) return fail(`控件 ${req.target} 当前不可用`);
          if (hit.role !== "input" && hit.role !== "textarea") {
            return fail(`控件 ${req.target} 不接受 fill 操作`);
          }
          const result = await hit.onAct?.(req.value ?? "");
          if (result === false) return fail(`控件 ${req.target} 未完成或已取消`);
          await ctxRef.current.waitForContextCommit?.();
          await reply({});
          break;
        }
        case "press": {
          window.dispatchEvent(new KeyboardEvent("keydown", {
            key: req.key ?? "", bubbles: true, cancelable: true,
          }));
          await reply({});
          break;
        }
        case "scroll": {
          const wrap = document.querySelector(".viewer-wrap") as HTMLElement | null;
          if (wrap) wrap.scrollBy({ top: req.amount ?? 320, behavior: scrollMotion() });
          await reply({});
          break;
        }
        case "viewer": {
          const v = req.viewer ?? { action: "fit" };
          c.viewer3d?.apply?.(v.action, v);
          await reply({});
          break;
        }
        case "goto": {
          const p = req.page ?? 1;
          await Promise.resolve((window as any).__oneomiGoto?.(p, agentToken()));
          await ctxRef.current.waitForContextCommit?.();
          await reply({});
          break;
        }
        default:
          return fail(`不支持的操作：${req.op}`);
      }
    } catch (e: any) {
      await fail(String(e?.message ?? e));
    }
  }, []);

  // 主轮询循环
  useEffect(() => {
    let dead = false;
    // 🔴 互斥锁，不是 busyRef 那个「状态镜像」。
    //    busyRef 只在 setBusy 之后才更新，而 setState 是异步的 —— 两个 tick
    //    可以在同一毫秒里都读到 busyRef=false，于是**同时消费同一个请求**。
    //    复数写操作（fill/press）会因此被执行两次。
    //    用同步的 ref 立刻置位，才是真正的互斥。
    let running = false;

    const tick = async () => {
      if (dead || running) return;
      running = true;
      try {
        // 1) 应用请求（convert / goto）
        const app = await api.takeAppRequest();
        if (app.request && !dead) {
          setBusy(true);
          const req = app.request;
          const ok = (await (window as any).__oneomiAppRequest?.(req, agentToken())) ?? false;
          await api.replyApp({
            id: req.id, at: req.at, atUnix: req.atUnix, ok,
            detail: ok ? "已完成" : "OneOmi 没有执行这个请求（见调试日志）",
          });
          setBusy(false);
        }

        // 2) 控制通道
        const ctl = await api.takeControlRequest();
        if (ctl.request && !dead) {
          setBusy(true);
          await handle(ctl.request.request, ctl.request.resultPath);
          setBusy(false);
        }
      } catch {
        /* 通道抖动不该影响使用 */
      } finally {
        // 🔴 无论成功失败都要放锁，否则一次异常会让通道永久卡死
        running = false;
      }
    };
    const h = setInterval(tick, POLL_MS);
    tick();
    return () => { dead = true; clearInterval(h); };
  }, [handle]);

  return busy;
}
