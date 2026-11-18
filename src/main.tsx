import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./styles.css";
import "./workspace.css";
import { installExternalLinkGuard } from "./lib/externalLinks";
import { applyPlatformAttribute } from "./lib/platform";

applyPlatformAttribute();
installExternalLinkGuard();

// 🔴 ErrorBoundary 必须在 StrictMode 外面一层：它兜的是"整棵树渲染失败"，
//    有了它，任何组件抛错都只会显示可读的错误页，而不是一片空白。
ReactDOM.createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <React.StrictMode>
      <App />
    </React.StrictMode>
  </ErrorBoundary>,
);
