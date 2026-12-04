import { useEffect } from "react";
import { MessageList } from "@/components/chat/MessageList";
import { ForkBar } from "@/components/chat/ForkBar";
import { InputBox } from "@/components/input/InputBox";
import { SuperGroupStatusBar } from "@/components/layout/SuperGroupStatusBar";
import { BootErrorBar } from "@/components/layout/BootErrorBar";
import { DiffDialog } from "@/components/layout/DiffDialog";
import { RequirementReviewDialog, RequirementReleaseDialog } from "@/components/layout/RequirementInfoDialogs";
import { HistoryDialog } from "@/components/layout/HistoryDialog";
import { ProjectRequirementsDialog } from "@/components/layout/ProjectRequirementsDialog";
import { SubagentView } from "@/components/chat/SubagentView";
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
  const reqView = useAgentStore((s) => s.reqView);
  const historyView = useAgentStore((s) => s.historyView);
  const subagentView = useAgentStore((s) => s.subagentView);
  const forkOpen = useAgentStore((s) => s.fork?.open ?? false);
  const closeReqView = useAgentStore((s) => s.closeReqView);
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
          {/* REQ-445：Fork 提问时顶部挂一条状态条（对话区内容已整体换成 fork 会话） */}
          {forkOpen && <ForkBar />}
          <MessageList />
          {/* REQ-443 P2：super agent 会话顶部挂「分组状态」条（纯查询，不烧模型） */}
          <SuperGroupStatusBar />
          <InputBox />
          {/* REQ-366/371：需求视图（差异/审查/上线）覆盖主对话区（不卸载对话流，滚动位置保留） */}
          {reqView && (reqView.kind === "diff" ? (
            <DiffDialog key={reqView.reqId} reqId={reqView.reqId} title={reqView.title} onClose={closeReqView} />
          ) : reqView.kind === "review" ? (
            <RequirementReviewDialog key={reqView.reqId} reqId={reqView.reqId} title={reqView.title} onClose={closeReqView} />
          ) : (
            <RequirementReleaseDialog key={reqView.reqId} reqId={reqView.reqId} title={reqView.title} onClose={closeReqView} />
          ))}
          {/* REQ-375：历史会话选择器覆盖主对话区（跨分组浏览 + 按所属分组恢复） */}
          {historyView && <HistoryDialog />}
          {/* REQ-460：项目需求列表（分组头的「项目需求」按钮）覆盖主对话区 */}
          <ProjectRequirementsDialog />
          {/* REQ-397：子 agent 对话覆盖主区（只读），Esc/「返回主对话」关闭，宿主会话不切 */}
          {subagentView && <SubagentView />}
          {/* REQ-422：扩展对话框（含 ask_user 提问）挂在对话列内 —— 遮罩只盖对话区，
              侧栏/标题栏照常可点，用户可以先切会话干活、回来再答 */}
          <ExtensionUiDialog />
        </div>
        {/* 右侧需求信息栏 */}
        <RequirementPanel />
      </div>

    </div>
  );
}
