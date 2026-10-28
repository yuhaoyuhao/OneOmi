/** 顶层错误边界。
 *
 * 🔴 为什么必须有一层：React 里任何一个组件渲染抛错，整棵树会被卸载，
 *    用户看到的就是**一片空白**——既不知道出了什么事，也没法回到能用的状态，
 *    只能强退重开。这里把"白屏"换成"说清楚发生了什么 + 一键重来"。
 *
 *    只兜渲染期错误；事件回调里的异常本来就由各自的 catch 处理，
 *    也不该在这里被吞掉。
 */

import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { api } from "../lib/api";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
  info: string;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, info: "" };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const detail = `${error.message}\n${info.componentStack ?? ""}`.trim();
    this.setState({ info: detail });
    // 落一份本地日志：用户报「点哪儿白屏」时，这里能看到真实的组件栈。
    try {
      void api.writeDebugLog(`ui-crash: ${detail}`).catch(() => {});
    } catch { /* 非 Tauri 环境没有这个通道，忽略即可 */ }
  }

  render(): ReactNode {
    const { error, info } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="omi-crash" role="alert">
        <div className="omi-crash-card">
          <h2>界面出了点问题，已停止渲染</h2>
          <p className="omi-crash-hint">
            你的文件和数据没有被改动。重新载入后可以继续使用；如果反复出现，
            下面的原因可以拿去排查。
          </p>
          <pre className="omi-crash-detail">{info || error.message}</pre>
          <div className="omi-crash-actions">
            <button className="tb-btn primary" onClick={() => window.location.reload()}>重新载入</button>
            <button className="tb-btn" onClick={() => this.setState({ error: null, info: "" })}>再试一次</button>
          </div>
        </div>
      </div>
    );
  }
}