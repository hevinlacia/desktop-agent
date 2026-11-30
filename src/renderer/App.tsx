import { useEffect } from "react";
import { MessageList } from "@/components/chat/MessageList";
import { InputBox } from "@/components/input/InputBox";
import { BootErrorBar } from "@/components/layout/BootErrorBar";
import { DiffDialog } from "@/components/layout/DiffDialog";
import { ExtensionUiDialog } from "@/components/layout/ExtensionUiDialog";
import { RequirementPanel } from "@/components/layout/RequirementPanel";
import { TitleBar } from "@/components/layout/TitleBar";
import { Sidebar } from "@/components/layout/Sidebar";
import {
  onAgentEvent,
  onBootError,
  onExternalAsk,
  onReset,
} from "@/services/agentClient";
import { useAgentStore } from "@/stores/useAgentStore";

export default function App() {
  const bootstrap = useAgentStore((s) => s.bootstrap);
  const applyEvent = useAgentStore((s) => s.applyEvent);
  const setBootError = useAgentStore((s) => s.setBootError);
  const diffView = useAgentStore((s) => s.diffView);
  const closeDiffView = useAgentStore((s) => s.closeDiffView);
  const restoreAfterRestart = useAgentStore((s) => s.restoreAfterRestart);
  const send = useAgentStore((s) => s.send);

  // 启动：拉一次会话状态 + 订阅事件流。
  useEffect(() => {
    void bootstrap();

    const disposers: Array<() => void> = [];
    let cancelled = false;

    // 监听是同步注册的，所以下面的取消函数可以直接收好。
    const track = (unlisten: () => void) => {
      if (cancelled) unlisten();
      else disposers.push(unlisten);
    };

    track(onAgentEvent(applyEvent));
    track(onBootError(setBootError));
    // Agent 重启后恢复现场（REQ-341）；托盘新建的会话（sessionFile 非空）只补登记，
    // 视图刷新靠 sessionReplaced 事件——此前这条路径会让渲染进程再建一个会话（REQ-344 ②）。
    track(
      onReset((payload) => {
        if (payload.sessionFile) {
          void useAgentStore.getState().registerSessionFile(payload.sessionFile);
        } else {
          void restoreAfterRestart();
        }
      }),
    );
    track(onExternalAsk((text) => void send(text)));

    return () => {
      cancelled = true;
      for (const d of disposers) d();
    };
  }, [bootstrap, applyEvent, setBootError, restoreAfterRestart, send]);

  return (
    <div className="app-shell relative">
      <TitleBar />
      <BootErrorBar />

      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <MessageList />
          <InputBox />
          {/* REQ-366：代码差异视图覆盖主对话区（不卸载对话流，滚动位置保留） */}
          {diffView && <DiffDialog key={diffView.reqId} reqId={diffView.reqId} title={diffView.title} onClose={closeDiffView} />}
        </div>
        {/* 右侧需求信息栏 */}
        <RequirementPanel />
      </div>

      <ExtensionUiDialog />
    </div>
  );
}
