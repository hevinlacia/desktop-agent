/**
 * 窗口控制：无边框窗口的显示 / 最小化 / 最大化 / 关闭。
 *
 * 没有形态切换（悬浮窗已移除）、没有托盘：关窗 = 退出应用，
 * 退出流程在 index.ts 的 will-quit 里等 Agent 收尾（会话落盘）。
 */
import { BrowserWindow, shell } from "electron";
import path from "node:path";
import { getConfig, saveConfig } from "./config";
import { isWebUrl } from "./externalUrl";
import { MIN_WINDOW } from "../shared/config";
import { WINDOW_MAXIMIZED_CHANNEL } from "../shared/bridge";

let win: BrowserWindow | null = null;

export function mainWindow(): BrowserWindow | null {
  return win;
}

export function createMainWindow(): BrowserWindow {
  const cfg = getConfig();
  win = new BrowserWindow({
    width: cfg.fullWidth,
    height: cfg.fullHeight,
    minWidth: MIN_WINDOW.width,
    minHeight: MIN_WINDOW.height,
    show: false,
    // 透明 + 无边框：四个角是真透明，圆角由渲染进程的 .app-shell 画。
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: true,
    resizable: true,
    title: "Desktop Agent",
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 自检模式用离屏渲染：窗口被别的窗口盖住时合成器不再发帧回调，
      // 正常模式下 Chromium 会停在旧画面上，capturePage 拿不到最新帧。离屏渲染自己出帧，不依赖窗口在最前。
      offscreen: isSelfTest(),
    },
  });
  win.setMenu(null);

  // 回复里的链接来自模型输出，不可信：一律交给系统浏览器，应用窗口自己不导航、不开新窗口。
  // 窗口带着 preload 暴露的接口，跳到外部页面等于把这些接口交给别人。
  const openInBrowser = (url: string) => {
    if (isWebUrl(url)) void shell.openExternal(url);
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    openInBrowser(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    event.preventDefault();
    openInBrowser(url);
  });

  // 用户可能用窗口管理器的快捷键最大化 / 还原，以窗口的真实状态为准并记住这个偏好：
  // 下次启动恢复成用户最后的选择。
  win.on("maximize", syncMaximized);
  win.on("unmaximize", syncMaximized);

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    void win.loadURL(devUrl);
    // 开发态用 F12 开关 DevTools。注意：开着 DevTools 时窗口不会透明。
    win.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "F12") {
        event.preventDefault();
        win?.webContents.toggleDevTools();
      }
    });
  } else {
    void win.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
  return win;
}

/** 把窗口的真实最大化状态记进配置并通知渲染进程。 */
function syncMaximized(): void {
  const w = live();
  if (!w) return;
  const maximized = w.isMaximized();
  if (getConfig().fullMaximized !== maximized) {
    try {
      saveConfig({ ...getConfig(), fullMaximized: maximized });
    } catch (err) {
      // 写不进去只影响下次启动的样子，不值得打断用户。
      console.error("保存窗口最大化偏好失败：", err);
    }
  }
  w.webContents.send(WINDOW_MAXIMIZED_CHANNEL, maximized);
}

export function isMaximized(): boolean {
  const w = live();
  return !!w && w.isMaximized();
}

/** 最大化 / 还原窗口。 */
export function toggleMaximize(): void {
  const w = live();
  if (!w) return;
  if (w.isMaximized()) w.unmaximize();
  else w.maximize();
}

/** 显示并聚焦窗口；按记住的偏好恢复最大化。 */
export function showWindow(): void {
  if (!win) return;
  win.show();
  win.focus();
  if (!win.isMaximized() && getConfig().fullMaximized) win.maximize();
}

export function hideWindow(): void {
  win?.hide();
}

export function minimizeWindow(): void {
  live()?.minimize();
}

/** 关闭窗口。没有托盘和 close 拦截：这就是退出应用的入口之一。 */
export function closeWindow(): void {
  win?.close();
}

/** 全局快捷键 / 二次启动的开关：可见且有焦点就藏；不可见就唤起；否则只抢焦点。 */
export function toggleWindow(): void {
  if (!win) return;
  if (win.isVisible() && win.isFocused()) {
    win.hide();
    return;
  }
  if (!win.isVisible()) {
    showWindow();
    return;
  }
  win.focus();
}

/** 配置里的窗口尺寸改了：非最大化状态下按新尺寸应用。 */
export function applyWindowSize(): void {
  const w = live();
  if (!w || w.isMaximized()) return;
  const cfg = getConfig();
  w.setSize(cfg.fullWidth, cfg.fullHeight, true);
}

/** 返回可用的窗口引用。用返回值而不是布尔函数，类型收窄才生效。 */
function live(): BrowserWindow | null {
  return win && !win.isDestroyed() ? win : null;
}

function isSelfTest(): boolean {
  return Boolean(process.env.DESKTOP_AGENT_SELFTEST);
}
