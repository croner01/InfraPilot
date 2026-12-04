import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import {
  createSession,
  cancelSession,
  addSessionAllowlist,
  fetchSessionAllowlist,
  removeSessionAllowlist,
  fetchSessionEvents,
  fetchSessionUsage,
  fetchLlmModels,
  listSkills,
  updateSessionPolicy,
  getSession,
  listSessions,
  sendMessage,
  fetchAlerts,
  syncAlerts,
  fetchServiceHealth,
  updateAlert,
  logout,
  clearAuthToken,
  getAuthToken,
  fetchMe,
  deleteSession,
  updateSessionTitle,
  decideApproval,
  deleteAttachment,
  sendMessageWithAttachments,
  uploadAttachments,
  wsUrl,
} from "./lib/api.js";
import type {
  LlmModelGroup,
  OnError,
  SessionAllowEntry,
  SessionAttachment,
  SkillPackageInfo,
} from "./lib/api.js";
import { ArtifactsPanel, AuditPanel, CapabilitiesPanel, MetricsPanel, PlanPanel, RemediationPanel } from "./components/panels/SessionPanels.js";
import { AppGallery, type AppTemplate } from "./components/AppGallery.js";
import { JumpToLatest } from "./components/conversation/JumpToLatest.js";
import { useStickToBottom } from "./lib/use-stick-to-bottom.js";
import { KnowledgePage } from "./components/KnowledgePage.js";
import { TopologyPage } from "./components/TopologyPage.js";
import { SettingsPage } from "./components/SettingsPage.js";
import { SkillsPage } from "./components/SkillsPage.js";
import { DataSourcesPage } from "./components/DataSourcesPage.js";
import { UsagePage } from "./components/UsagePage.js";
import type { AgentSession, SessionPolicy, TimelineEvent, Alert, ServiceHealth } from "./lib/types.js";
import "./styles/app.css";
import { TopBar } from "./components/console/TopBar.js";
import { SideNav } from "./components/console/SideNav.js";
import { SessionColumn } from "./components/console/SessionColumn.js";
import { Workspace } from "./components/console/Workspace.js";
import { RightPanel, defaultPanelForStatus, type PanelTab } from "./components/console/RightPanel.js";
import { ComposerOptions } from "./components/console/ComposerOptions.js";
import { AttachmentChips } from "./components/console/AttachmentChips.js";
import { ConclusionCard } from "./components/conclusion/ConclusionCard.js";
import { EvidenceList } from "./components/panels/EvidenceList.js";
import { AlertCenter } from "./components/alerts/AlertCenter.js";
import { LoginPage, UserMenu, loadStoredUser, clearStoredUser, type CurrentUser } from "./components/LoginPage.js";
import { Conversation } from "./components/conversation/Conversation.js";
import { ExecutionTrackPanel } from "./components/conversation/ExecutionTrackPanel.js";
import { EmptyWorkspace } from "./components/conversation/EmptyWorkspace.js";
import type { ViewKey } from "./lib/view.js";
import { progressFromEvents, resolveTrackMode } from "./lib/progress.js";
import { mergeTimeline } from "./lib/timeline.js";
import { pickApprovalTarget } from "./lib/approval-target.js";
import {
  RUNNING_SESSION_STATUSES,
  countPendingApprovals,
  sessionGroup,
  sessionIdLabel,
  sessionStateClass,
  sessionStateLabel,
} from "./lib/session-status.js";
import { copyText } from "./lib/clipboard.js";

const UI_STATE_KEY = "infrapilot.uiState";

interface PersistedUiState {
  currentId?: string | null;
  currentView?: ViewKey;
  rightTab?: PanelTab;
  rightPanelOpen?: boolean;
  sessionListOpen?: boolean;
  navCollapsed?: boolean;
}

/** 刷新后恢复上次打开的会话与面板状态（后端短暂 502 时也不至于「会话丢失」） */
function loadUiState(): PersistedUiState {
  try {
    const raw = localStorage.getItem(UI_STATE_KEY);
    return raw ? (JSON.parse(raw) as PersistedUiState) : {};
  } catch {
    return {};
  }
}

const DEFAULT_SESSION_POLICY: SessionPolicy = { approvalMode: "confirm", scope: "allow", model: null };

function formatTime(iso: string) {
  return new Date(iso).toLocaleString("zh-CN", { hour12: false });
}

export default function App() {
  const [storedUi] = useState<PersistedUiState>(loadUiState);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(storedUi.currentId ?? null);
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [input, setInput] = useState("");
  // 待发送附件：只放「本轮还没发出去」的文件，发完即清空（文件仍留在会话里）
  const [pendingFiles, setPendingFiles] = useState<SessionAttachment[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState<string[]>([]);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [connected, setConnected] = useState(false);
  // 落地页改为「应用广场」：新用户先看到可选的诊断场景，而不是空白的告警列表
  const [currentView, setCurrentView] = useState<ViewKey>(storedUi.currentView ?? "gallery");
  const [settingsSection, setSettingsSection] = useState<string | null>(null);
  const [toasts, setToasts] = useState<{ id: string; message: string; type: "error" | "success" }[]>([]);
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(() => loadStoredUser());

  // 启动校验登录态：localStorage 的 currentUser 只是界面标记，真正决定权限的是 token。
  // 二者一旦脱钩（token 过期/被 401 清掉）会出现「界面已登录、接口 401」的假登录态，
  // 这里用 GET /auth/me 复核一次，失败就清干净回到登录页。
  useEffect(() => {
    if (!loadStoredUser()) return;
    if (!getAuthToken()) {
      clearStoredUser();
      setCurrentUser(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const res = await fetchMe();
      if (!cancelled && !res) {
        clearStoredUser();
        setCurrentUser(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const wsRef = useRef<WebSocket | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const currentSession = sessions.find((s) => s.id === currentId);

  const RUNNING_STATUSES = new Set(['intake', 'planning', 'executing', 'awaiting_approval', 'reflecting', 'remediating']);
  const STATUS_MESSAGE: Record<string, string> = {
    intake: '正在接收问题…',
    planning: '正在分析问题并制定诊断计划…',
    executing: '正在执行诊断步骤…',
    awaiting_approval: '等待审批…',
    reflecting: '正在综合分析证据…',
    remediating: '正在执行修复…',
  };
  // 僵尸会话（状态还写着执行中，但后端已无活动轮次且长时间无事件）不再当作「在跑」：
  // 否则输入框与「思考中」暗示任务还在推进，用户只能干等。
  const sessionStalled = !!currentSession?.stalled;
  const liveRunning = !!currentSession && RUNNING_STATUSES.has(currentSession.status);
  // 刚建出来的会话状态就是 intake，但一轮都还没跑过。这种「空会话」如果按 running 处理，
  // 输入框会被锁成「停止执行」，连发送按钮都没有 —— 新建会话后只能靠回车盲发。
  // 以「有没有出现过用户消息」作为轮次是否真的开始的判据。
  const turnStarted = events.some((e) => e.type === "user_message");
  const running = liveRunning && !sessionStalled && turnStarted;
  const statusMessage = currentSession ? STATUS_MESSAGE[currentSession.status] : undefined;
  // 进度取「事件流 / 会话状态」中更靠后的阶段：事件实时到达，状态可能滞后一轮刷新
  const sessionProgress = progressFromEvents(
    events,
    currentSession?.status,
    resolveTrackMode(currentSession),
  );
  // 正文跟随最新：贴底时随内容高度自动跟随；用户上滑则暂停并累计新内容条数
  // 计数口径排除流式增量（一个 token 一条事件会把「N 条新内容」冲成几百），只数「块」
  const chatActivity = useMemo(
    () => events.reduce((count, event) => (event.type === "assistant_delta" ? count : count + 1), 0),
    [events],
  );
  const {
    scrollRef: chatScrollRef,
    contentRef: chatContentRef,
    stuck: chatStuck,
    newCount: chatNewCount,
    handleScroll: handleChatScroll,
    scrollToLatest,
  } = useStickToBottom({ activity: chatActivity, resetKey: currentId });

  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [alertsLoading, setAlertsLoading] = useState(true);
  const [alertsError, setAlertsError] = useState<string | null>(null);
  const [services, setServices] = useState<ServiceHealth[]>([]);
  const [servicesLoading, setServicesLoading] = useState(true);
  const [servicesError, setServicesError] = useState<string | null>(null);
  const [servicesSource, setServicesSource] = useState<string>("none");

  // 先展示本地已有的告警，再同步 Prometheus 真实 firing 告警；同步变更有更新时再刷新一次
  const refreshAlerts = useCallback(async () => {
    setAlertsLoading(true);
    const initial = await fetchAlerts((err) => {
      setAlertsError(err.message);
      setAlertsLoading(false);
    });
    if (initial) {
      setAlerts(initial.alerts);
      setAlertsError(null);
    }
    setAlertsLoading(false);
    const synced = await syncAlerts().catch(() => undefined);
    if (synced?.ok && (synced.created > 0 || synced.resolved > 0)) {
      const refreshed = await fetchAlerts();
      if (refreshed) setAlerts(refreshed.alerts);
    }
  }, []);

  useEffect(() => {
    void refreshAlerts();
  }, [refreshAlerts]);

  const refreshServiceHealth = useCallback(async () => {
    setServicesLoading(true);
    const res = await fetchServiceHealth((err) => {
      setServicesError(err.message);
      setServicesLoading(false);
    });
    if (res) {
      setServices(res.services ?? []);
      setServicesSource(res.source);
      setServicesError(res.error ?? null);
    }
    setServicesLoading(false);
  }, []);

  useEffect(() => {
    if (currentView !== "alerts") return;
    void refreshServiceHealth();
  }, [currentView, refreshServiceHealth]);

  const notify = useCallback((message: string, type: "error" | "success" = "error") => {
    const id = Math.random().toString(36).slice(2);
    setToasts((prev) => [...prev, { id, message, type }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 4000);
  }, []);

  const loadAllSessions = useCallback(async (onError?: OnError) => {
    const rows = await listSessions(onError);
    if (!rows) return undefined;
    return (await Promise.all(
      rows.map(async (r) => {
        const s = await getSession(r.id);
        return s || { ...r, plan: [], evidence: [], pendingToolCalls: [], executedToolCalls: [], iteration: 0, maxIterations: 20 };
      })
    )) as AgentSession[];
  }, []);

  const refreshSessions = useCallback(async () => {
    const full = await loadAllSessions((err) => notify(err.message));
    if (full) setSessions(full);
  }, [loadAllSessions, notify]);

  // Load sessions on mount：后端 Recreate 滚动重启期间会短暂 502，做有限重试而非直接丢掉会话
  useEffect(() => {
    let cancelled = false;
    const attempt = async (n: number) => {
      const full = await loadAllSessions(() => {});
      if (cancelled) return;
      if (!full && n < 4) {
        setTimeout(() => { void attempt(n + 1); }, 1200 * (n + 1));
        return;
      }
      if (full) setSessions(full);
      else notify("后端暂时不可用，会话列表加载失败，请稍后重试");
    };
    void attempt(0);
    return () => { cancelled = true; };
  }, [loadAllSessions, notify]);

  // WebSocket connection
  useEffect(() => {
    if (!currentId) return;
    if (wsRef.current) {
      wsRef.current.close();
    }
    setLoading(true);
    const ws = new WebSocket(wsUrl(currentId));
    wsRef.current = ws;

    ws.onopen = () => {
      setConnected(true);
      setLoading(false);
    };
    ws.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data) as TimelineEvent;
        // 切换会话时旧连接可能仍有迟到事件，按 sessionId 丢弃，避免串场
        if (data.sessionId && data.sessionId !== currentId) return;
        setEvents((prev) => [...prev, data]);
        if (["status", "done", "error", "rca_conclusion", "approval_request", "approval_expired", "plan_update", "remediation_plan"].includes(data.type)) {
          refreshSessions();
        }
      } catch {
        // ignore non-json
      }
    };
    ws.onclose = () => {
      setConnected(false);
    };
    ws.onerror = () => {
      notify("WebSocket 连接异常");
      setConnected(false);
    };

    return () => {
      ws.close();
      wsRef.current = null;
    };
  }, [currentId, notify, refreshSessions]);

  // 滚动跟随由 useStickToBottom 负责：内容高度变化（流式/卡片展开）即时贴底，
  // 用户上滑则暂停跟随，右下角浮出「回到最新」。此处不再手写 scrollTo。

  // 恢复上次打开的会话：刷新后重新拉取详情与时间线
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current || !currentId) return;
    restoredRef.current = true;
    let cancelled = false;
    void (async () => {
      const [s, evts] = await Promise.all([getSession(currentId), fetchSessionEvents(currentId)]);
      if (cancelled) return;
      if (s) setSessions((prev) => prev.map((x) => (x.id === s.id ? s : x)));
      if (evts) setEvents((prev) => mergeTimeline(evts, prev, currentId));
    })();
    return () => { cancelled = true; };
  }, [currentId]);

  // 会话已不存在（被删除）时清理选择，避免停留在空白页
  useEffect(() => {
    if (!currentId || sessions.length === 0) return;
    if (!sessions.some((s) => s.id === currentId)) setCurrentId(null);
  }, [sessions, currentId]);

  const handleCreate = async () => {
    const s = await createSession("新的故障排查会话", (err) => notify(err.message));
    if (!s) return;
    await refreshSessions();
    setEvents([]);
    setCurrentId(s.id);
  };

  /** 应用广场：用场景模板直接开一次会话（模板只提供 prompt，技能仍由后端按 query 召回） */
  const handleLaunchTemplate = async (template: AppTemplate) => {
    const s = await createSession(template.name, (err) => notify(err.message));
    if (!s) return;
    await sendMessage(s.id, template.prompt, (err) => notify(err.message));
    setEvents([]);
    setCurrentView("sessions");
    setCurrentId(s.id);
    await refreshSessions();
  };

  /** 应用广场自由提问：用输入内容直接开一次会话（标题由后端按首问命名） */
  const handleAskText = async (text: string) => {
    const s = await createSession("新的故障排查会话", (err) => notify(err.message));
    if (!s) return;
    await sendMessage(s.id, text, (err) => notify(err.message));
    setEvents([]);
    setCurrentView("sessions");
    setCurrentId(s.id);
    await refreshSessions();
  };

  const handleSelect = async (id: string) => {
    setCurrentId(id);
    // 先清空，避免历史事件返回前串显上一个会话的内容
    setEvents([]);
    // 打开会话时右栏落回该状态最该看的面板（等待审批 → 修复方案，其余 → 追踪）
    setRightTab(defaultPanelForStatus(sessions.find((s) => s.id === id)?.status));
    const [s, events] = await Promise.all([
      getSession(id),
      fetchSessionEvents(id, (err) => notify(err.message)),
    ]);
    if (s) {
      setSessions((prev) => prev.map((x) => (x.id === id ? s : x)));
    }
    if (events) {
      // 拉取期间 WebSocket 可能已推来新事件，合并而不是覆盖
      setEvents((prev) => mergeTimeline(events, prev, id));
    }
  };

  const handleDelete = async (id: string) => {
    if (!confirm("确定要删除该会话吗？此操作不可恢复，会删除会话、时间线、审批与审计记录。")) return;
    await deleteSession(id, (err) => notify(err.message));
    await refreshSessions();
    if (currentId === id) setCurrentId(null);
  };

  const handleTitleSave = async (id: string, title: string) => {
    await updateSessionTitle(id, title, (err) => notify(err.message));
    await refreshSessions();
  };

  // 切会话就清空待发送附件：附件挂在某个会话下，带到另一个会话只会让人误会
  useEffect(() => {
    setPendingFiles([]);
    setUploadingFiles([]);
    setUploadError(null);
    setDragActive(false);
  }, [currentId]);

  const handleFiles = async (files: FileList | File[] | null) => {
    if (!currentId) {
      notify("请先新建或选择一个会话，再上传附件");
      return;
    }
    const list = Array.from(files ?? []).filter((f) => f.size > 0);
    if (list.length === 0) return;

    setUploadError(null);
    setUploadingFiles(list.map((f) => f.name));
    const res = await uploadAttachments(currentId, list, (err) => setUploadError(err.message));
    setUploadingFiles([]);
    if (!res) return;

    if (res.errors.length > 0) {
      setUploadError(res.errors.map((e) => `${e.name}：${e.error}`).join("；"));
    }
    setPendingFiles((prev) => {
      const seen = new Set(prev.map((f) => f.id));
      return [...prev, ...res.attachments.filter((a) => !seen.has(a.id))];
    });
  };

  const handleRemoveFile = (id: string) => {
    if (!currentId) return;
    // 乐观移除：文件已经传上去了，先让界面干净，服务端失败再提示
    setPendingFiles((prev) => prev.filter((f) => f.id !== id));
    void deleteAttachment(currentId, id, (err) => notify(err.message));
  };

  // 发送闸门用 ref 而不是 loading state：state 更新是异步的，
  // 回车 + 点按钮连击时两次调用都会读到「还没 loading」，把同一条消息发两轮。
  const sendingRef = useRef(false);

  const handleSend = async () => {
    if (!currentId || (!input.trim() && pendingFiles.length === 0) || sendingRef.current) return;
    sendingRef.current = true;
    const text = input.trim();
    const sentFiles = pendingFiles;
    const attachmentIds = sentFiles.map((f) => f.id);
    // 先清空再 await：即使有第二次触发，也拿不到同一段文本
    setInput("");
    setPendingFiles([]);
    setLoading(true);
    try {
      await sendMessageWithAttachments(currentId, text, attachmentIds, (err) => {
        notify(err.message);
        // 发送失败把附件退回输入区，别逼用户重传
        setPendingFiles(sentFiles);
      });
    } finally {
      sendingRef.current = false;
      setLoading(false);
    }
    // 后端会用首个问题给占位标题命名，这里立即拉一次会话，顶栏/清单同步显示真实标题
    void refreshSessions();
  };

  /** 停止执行：真正打断后端进行中的 Agent 轮次（LLM 流式 / 工具调用），而不只是改状态。 */
  const handleStop = async () => {
    if (!currentId || stopping) return;
    setStopping(true);
    const res = await cancelSession(currentId, (err) => notify(err.message));
    setStopping(false);
    if (!res) return;
    // 乐观更新：立刻收起「思考中」，再拉取服务端权威状态与时间线
    if (res.changed) {
      setSessions((prev) => prev.map((s) => (s.id === currentId ? { ...s, status: "closed" as const } : s)));
    }
    const [s, evts] = await Promise.all([getSession(currentId), fetchSessionEvents(currentId)]);
    if (s) setSessions((prev) => prev.map((x) => (x.id === s.id ? s : x)));
    if (evts) setEvents(evts);
    if (!res.changed) notify("任务已经结束，无需中断");
    else if (res.interrupted) notify("已中断当前任务", "success");
    else notify("已停止当前任务", "success");
  };

  const handleApprove = async (approvalId: string, approved: boolean) => {
    // 用户隔离演示：viewer 角色无审批权限（后端 RBAC 上线后由服务端强制校验）
    if (currentUser?.role === "viewer") {
      notify("当前角色为只读观察，无审批权限", "error");
      return;
    }
    const decidedBy = currentUser?.username ?? "demo-user";
    const res = await decideApproval(approvalId, approved, decidedBy, (err) => notify(err.message));
    if (!res) return;
    if (res.pending) {
      // 双人审批：票数未凑齐，会话继续等待，提示还差几位
      const need = (res.requiredApprovals ?? 2) - (res.approvedVotes ?? 1);
      notify(`已记录你的批准（${res.approvedVotes}/${res.requiredApprovals}），还需 ${need} 位审批人确认`, "success");
    } else if (res.decision === "rejected") {
      // 否决即收尾：后端会把会话拉回终态并作废未决调用
      notify(approved ? "会话已结束，该审批已自动作废（变更未执行）" : "已拒绝，本次变更未执行", "success");
    }
    // 决策后必须重新拉会话：顶栏「待审批」与会话状态都来自这份数据。
    // 之前只在双人审批半票时刷新，于是「拒绝」之后顶栏会一直挂着 1 待审批。
    void refreshSessions();
    if (currentId) {
      const [fresh, evts] = await Promise.all([getSession(currentId), fetchSessionEvents(currentId)]);
      if (fresh) setSessions((prev) => prev.map((x) => (x.id === fresh.id ? fresh : x)));
      if (evts) setEvents((prev) => mergeTimeline(evts, prev, currentId));
    }
  };

  /** 「始终允许」：会话级免审批白名单（仅 medium 风险，写入后端并全程审计）。 */
  const [sessionAllowlist, setSessionAllowlist] = useState<Set<string>>(new Set());
  const [allowEntries, setAllowEntries] = useState<SessionAllowEntry[]>([]);
  // 底部三个 pill 的真状态：策略以服务端为准（会话级的），模型清单来自 Provider 配置
  const [policy, setPolicy] = useState<SessionPolicy>(DEFAULT_SESSION_POLICY);
  const [modelGroups, setModelGroups] = useState<LlmModelGroup[]>([]);
  const [defaultModel, setDefaultModel] = useState("deepseek-v4-flash");
  // 会话级指定技能：空数组 = 按消息自动匹配
  const [pinnedSkills, setPinnedSkills] = useState<string[]>([]);
  const [skillOptions, setSkillOptions] = useState<SkillPackageInfo[]>([]);

  const applyAllowlist = useCallback((entries: SessionAllowEntry[]) => {
    setAllowEntries(entries);
    setSessionAllowlist(new Set(entries.map((e) => `${e.skill}.${e.tool}`)));
  }, []);

  useEffect(() => {
    if (!currentId) {
      applyAllowlist([]);
      return;
    }
    fetchSessionAllowlist(currentId).then((res) => {
      if (res) applyAllowlist(res.allowlist);
    });
  }, [currentId, applyAllowlist]);

  // 技能清单只拉一次：输入框的技能弹层与技能选择器共用这份数据
  useEffect(() => {
    void listSkills().then((res) => {
      if (res) setSkillOptions(res.skills.filter((s) => s.enabled));
    });
  }, []);

  // 可选模型清单：只含已启用 Provider，默认 Provider 排最前
  useEffect(() => {
    void fetchLlmModels().then((res) => {
      if (!res) return;
      setModelGroups(res.groups);
      const preferred = (res.groups.find((g) => g.isDefault) ?? res.groups[0])?.models[0]?.id;
      if (preferred) setDefaultModel(preferred);
    });
  }, []);

  // 切换会话时同步服务端策略，避免把上一条会话的模型 / 审批力度带过去
  useEffect(() => {
    setPolicy({
      approvalMode: currentSession?.policy?.approvalMode ?? "confirm",
      scope: currentSession?.policy?.scope ?? "allow",
      model: currentSession?.policy?.model ?? null,
      // 之前漏了 taskMode：切会话后模式 pill 永远显示「自动」，
      // 哪怕这个会话已经手动锁成「通用」或「诊断」。
      taskMode: currentSession?.policy?.taskMode ?? "auto",
    });
    setPinnedSkills(currentSession?.pinnedSkills ?? []);
  }, [
    currentSession?.id,
    currentSession?.policy?.approvalMode,
    currentSession?.policy?.scope,
    currentSession?.policy?.model,
    currentSession?.policy?.taskMode,
    currentSession?.pinnedSkills?.join(","),
  ]);

  /** 策略变更：先乐观更新 pill，服务端拒绝（或离线）则回滚，不留下「看起来生效」的假象。 */
  const handlePolicyChange = async (patch: Partial<SessionPolicy>) => {
    const previous = policy;
    setPolicy({ ...policy, ...patch });
    if (!currentId) return;
    const res = await updateSessionPolicy(currentId, patch, (err) => notify(err.message));
    if (!res) {
      setPolicy(previous);
      return;
    }
    setPolicy(res.policy);
    setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
    if (patch.approvalMode) {
      notify(
        patch.approvalMode === "auto"
          ? "已切换为自动放行：medium 风险变更不再逐条打断（high / critical 仍需确认）"
          : patch.approvalMode === "strict"
            ? "已切换为严格模式：连只读调用也需要你确认"
            : "已切换为需确认：变更类调用逐条人工审批",
        "success",
      );
    } else if (patch.scope) {
      notify(
        patch.scope === "readonly"
          ? "已锁定只读：Agent 仍会采集证据，但一切变更类调用都会被拒绝"
          : "已允许变更：变更类调用按当前审批策略处理",
        "success",
      );
    } else if (patch.model !== undefined) {
      notify(patch.model ? `本会话模型已切换为 ${patch.model}` : "已恢复跟随系统默认模型", "success");
    }
  };

  /** 指定 / 取消指定技能：与服务端 pinnedSkills 同步，失败回滚到点击前的选择。 */
  const handleSkillsChange = async (next: string[]) => {
    const previous = pinnedSkills;
    setPinnedSkills(next);
    if (!currentId) return;
    const res = await updateSessionPolicy(currentId, { skills: next }, (err) => notify(err.message));
    if (!res) {
      setPinnedSkills(previous);
      return;
    }
    setPinnedSkills(res.pinnedSkills);
    setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
    notify(
      res.pinnedSkills.length
        ? `本会话已指定 ${res.pinnedSkills.length} 个技能：${res.pinnedSkills.join("、")}`
        : "已取消指定，恢复按消息自动匹配技能",
      "success",
    );
  };

  const handleAlwaysAllow = async (skill: string, tool: string) => {
    if (!currentId) return;
    const res = await addSessionAllowlist(currentId, skill, tool, (err) => notify(err.message));
    if (!res) return;
    applyAllowlist(res.allowlist);
    notify(`本会话内 ${skill}.${tool} 后续调用免审批（当前 ${res.allowlist.length} 项）`, "success");
  };

  const handleRemoveAllow = async (skill: string, tool: string) => {
    if (!currentId) return;
    const res = await removeSessionAllowlist(currentId, skill, tool, (err) => notify(err.message));
    if (!res) return;
    applyAllowlist(res.allowlist);
    notify(`已移除免审批：${skill}.${tool}`, "success");
  };

  const filteredSessions = sessions.filter((s) =>
    s.title.toLowerCase().includes(search.toLowerCase()) ||
    s.status.toLowerCase().includes(search.toLowerCase())
  );

  // 终态（有结论 / 被中断）统一进「已结束」，段内按更新时间倒序；只有真正在跑的（含等待审批）算「进行中」
  const activeSessions = filteredSessions.filter((s) => sessionGroup(s.status) === "active");
  const endedSessions = filteredSessions
    .filter((s) => sessionGroup(s.status) === "ended")
    .sort((a, b) => (a.updatedAt === b.updatedAt ? 0 : a.updatedAt < b.updatedAt ? 1 : -1));

  // 只数「还在等待审批」的会话：已结论/已关闭的会话即使残留 pendingToolCalls
  // 也不该继续冒红点（那张审批卡点了也恢复不了执行，后端会直接拒掉）。
  const pendingApprovals = countPendingApprovals(sessions);

  /**
   * 每条审批的最终结论（approvalId → approved/rejected）。
   * 卡片上的本地 `voted` 只管「我点过了」，说不出是批准还是拒绝；拒绝后若还写着
   * 「已提交，正在执行并回读验证」就是错的。这里从事件流取服务端结论。
   */
  const approvalDecisions = useMemo(() => {
    const decisions = new Map<string, "approved" | "rejected">();
    for (const event of events) {
      if (event.type !== "approval_vote") continue;
      const payload = event.payload || {};
      const approvalId = String(payload.approvalId ?? "");
      const decision = payload.decision;
      if (!approvalId || (decision !== "approved" && decision !== "rejected")) continue;
      decisions.set(approvalId, decision);
    }
    return decisions;
  }, [events]);

  /**
   * 顶栏「待审批」：切到会话页并打开一条待审批会话。
   * 当前会话本身待审批则原地不动，否则打开最近更新的那条（见 pickApprovalTarget）。
   */
  const handleOpenApprovals = () => {
    setCurrentView("sessions");
    // 会话清单被搜索词或折叠藏住时，用户看不到跳到了哪条，先复位
    setSearch("");
    setSessionListOpen(true);
    const target = pickApprovalTarget(sessions, currentId);
    if (!target) return;
    if (target.id === currentId) {
      setRightTab(defaultPanelForStatus(target.status));
    } else {
      void handleSelect(target.id);
    }
  };

  const activeAlerts = alerts.filter((alert) => alert.status === "firing").length;

  const handleInvestigateAlert = async (alertId: string) => {
    const alert = alerts.find((a) => a.id === alertId);
    if (!alert) return;
    // 用会话/消息 API 注入告警上下文，并把新会话关联回告警（PATCH /api/alerts/:id）
    setCurrentView("sessions");
    const s = await createSession(`诊断: ${alert.title}`, (err) => notify(err.message), alert.service);
    if (!s) return;
    await refreshSessions();
    setEvents([]);
    setCurrentId(s.id);
    const context = [
      `【告警上下文】${alert.title}`,
      `- 级别: ${alert.severity.toUpperCase()} · 状态: ${alert.status}`,
      `- 服务/对象: ${alert.service}`,
      `- 来源: ${alert.source}`,
      alert.count && alert.count > 1 ? `- 累计触发: ${alert.count} 次` : "",
      alert.labels ? `- 标签: ${Object.entries(alert.labels).map(([k, v]) => `${k}=${v}`).join(", ")}` : "",
      alert.annotations?.description ? `- 描述: ${alert.annotations.description}` : "",
      "",
      "请开始诊断：先确认现象（Pod 状态 / 事件 / 日志），再采集证据并给出根因假设。变更类操作请走审批流程。",
    ].filter(Boolean).join("\n");
    setLoading(true);
    await sendMessage(s.id, context, (err) => notify(err.message));
    setLoading(false);
    // 关联告警与会话，并置为「诊断中」（AlertList 据此展示「查看会话」）
    const linked = await updateAlert(alertId, { status: "diagnosing", sessionId: s.id }, (err) => notify(err.message));
    if (linked) setAlerts((prev) => prev.map((a) => (a.id === alertId ? { ...a, ...linked.alert } : a)));
  };

  /** 标记确认/解决：调用 PATCH /api/alerts/:id（后端统一返回 camelCase Alert） */
  const patchAlertStatus = async (alertId: string, status: "acknowledged" | "resolved") => {
    const res = await updateAlert(alertId, { status }, (err) => notify(err.message));
    if (!res) return;
    setAlerts((prev) => prev.map((a) => (a.id === alertId ? { ...a, ...res.alert } : a)));
    notify(status === "acknowledged" ? "告警已确认" : "告警已解决", "success");
  };

  const handleAcknowledgeAlert = (alertId: string) => {
    void patchAlertStatus(alertId, "acknowledged");
  };

  const handleResolveAlert = (alertId: string) => {
    void patchAlertStatus(alertId, "resolved");
  };

  const handleOpenAlertSession = (sessionId: string) => {
    setCurrentView("sessions");
    handleSelect(sessionId);
  };

  /** 顶栏「活跃告警」：进告警中心并直接落到「待处理」（口径与顶栏数字一致：status === firing） */
  const handleOpenActiveAlerts = () => {
    setAlertStatusFilter("firing");
    setCurrentView("alerts");
  };

  /** 左侧导航：进告警中心时从「全部」开始，不沿用顶栏入口带来的筛选 */
  const handleNavigate = (view: ViewKey) => {
    if (view === "alerts") setAlertStatusFilter("all");
    setCurrentView(view);
  };

  /** 拓扑节点「一键诊断」：建会话并注入节点上下文 */
  const handleDiagnoseObject = async (ns: string, name: string, kind: string) => {
    setCurrentView("sessions");
    const s = await createSession(`诊断: ${ns}/${name}`, (err) => notify(err.message), `${kind} ${ns}/${name}`);
    if (!s) return;
    await refreshSessions();
    setEvents([]);
    setCurrentId(s.id);
    setLoading(true);
    await sendMessage(
      s.id,
      `【拓扑节点】${kind} ${ns}/${name}\n请先确认该对象的状态、副本与最近事件，再结合日志/指标定位根因。变更类操作请走审批流程。`,
      (err) => notify(err.message),
    );
    setLoading(false);
  };

  /** 服务健康卡片「一键诊断」：建会话并注入 Deployment 上下文 */
  const handleDiagnoseService = async (service: ServiceHealth) => {
    const target = service.namespace ? `${service.namespace}/${service.name}` : service.name;
    setCurrentView("sessions");
    const s = await createSession(`诊断: ${target}`, (err) => notify(err.message), target);
    if (!s) return;
    await refreshSessions();
    setEvents([]);
    setCurrentId(s.id);
    setLoading(true);
    await sendMessage(
      s.id,
      [
        `【服务健康】${target}`,
        `- 健康状态: ${service.status}`,
        `- ${service.metricLabel}: ${service.metricValue}`,
        service.meta ? `- 概览: ${service.meta}` : "",
        "",
        "请开始诊断：先确认该 Deployment 的期望/可用副本与最近事件，再拉取 Pod 日志与指标，给出根因假设。变更类操作请走审批流程。",
      ].filter(Boolean).join("\n"),
      (err) => notify(err.message),
    );
    setLoading(false);
  };

  const [rightTab, setRightTab] = useState<PanelTab>(storedUi.rightTab ?? "track");
  const [sessionListOpen, setSessionListOpen] = useState(storedUi.sessionListOpen ?? true);
  // 窄屏（<1280）默认收起导航：三个固定列同时展开时对话区只剩一半宽
  const [navCollapsed, setNavCollapsed] = useState(
    storedUi.navCollapsed ?? (typeof window !== 'undefined' && window.innerWidth < 1280),
  );
  const [rightPanelOpen, setRightPanelOpen] = useState(storedUi.rightPanelOpen ?? true);
  const [highlightEvidenceId, setHighlightEvidenceId] = useState<string | null>(null);
  // 告警中心的状态筛选由这里持有：顶栏「活跃告警」要落到「待处理」，左侧导航进入则从「全部」开始
  const [alertStatusFilter, setAlertStatusFilter] = useState<Alert["status"] | "all">("all");

  // 持久化 UI 状态（会话选择 / 视图 / 右栏），刷新后原样恢复
  useEffect(() => {
    try {
      localStorage.setItem(
        UI_STATE_KEY,
        JSON.stringify({
          currentId,
          currentView,
          rightTab,
          rightPanelOpen,
          sessionListOpen,
          navCollapsed,
        }),
      );
    } catch {
      // localStorage 不可用时忽略（隐私模式等）
    }
  }, [currentId, currentView, rightTab, rightPanelOpen, sessionListOpen, navCollapsed]);

  const handleCitationClick = (evidenceId: string) => {
    setHighlightEvidenceId(evidenceId);
    setRightTab("evidence");
  };

  // 过程摘要里的证据入口：没带 id 时定位到第一条，保证点了就有反馈
  const handleOpenEvidence = (evidenceId?: string) => {
    const target = evidenceId ?? currentSession?.evidence[0]?.id;
    if (target) setHighlightEvidenceId(target);
    setRightTab("evidence");
  };

  // 结论已前置到正文开头，右栏的「查看结论」要回到那张卡，而不是滚到最底部
  const handleOpenConclusion = () => {
    const card = document.querySelector(".conclusion-card");
    if (card) {
      card.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    scrollToLatest();
  };

  const handleOpenRemediation = () => {
    setRightPanelOpen(true);
    setRightTab("remediation");
  };

  // 认证门禁（前端演示版）：未登录先展示登录页
  if (!currentUser) {
    return (
      <LoginPage
        onLogin={(u) => {
          localStorage.setItem("infrapilot.currentUser", JSON.stringify(u));
          setCurrentUser(u);
          notify(`欢迎，${u.displayName}（${u.role}）`, "success");
        }}
      />
    );
  }

  return (
    <div className="app">
      <TopBar
        connected={connected}
        pendingApprovals={pendingApprovals}
        activeAlerts={activeAlerts}
        onOpenApprovals={handleOpenApprovals}
        onOpenAlerts={handleOpenActiveAlerts}
        onNewSession={() => {
          setCurrentView("sessions");
          handleCreate();
        }}
        userMenu={
          currentUser && (
            <UserMenu
              user={currentUser}
              onLogout={() => {
                void logout();
                clearAuthToken();
                clearStoredUser();
                setCurrentUser(null);
                notify("已退出登录");
              }}
            />
          )
        }
      />
      <div className="app__body">
        <SideNav
          activeView={currentView}
          alertCount={activeAlerts}
          onNavigate={handleNavigate}
          collapsed={navCollapsed}
          onToggle={setNavCollapsed}
        />
        {currentView === "sessions" && (
          <SessionColumn
            activeSessions={activeSessions}
            endedSessions={endedSessions}
            currentId={currentId}
            search={search}
            onSearch={setSearch}
            onSelect={handleSelect}
            onDelete={handleDelete}
            onTitleSave={handleTitleSave}
            onNew={handleCreate}
            onCollapse={() => setSessionListOpen(false)}
            onExpand={() => setSessionListOpen(true)}
            collapsed={!sessionListOpen}
          />
        )}
        <Workspace>
          {currentView === "gallery" && <AppGallery onLaunch={handleLaunchTemplate} onAsk={handleAskText} />}
          {currentView === "alerts" && (
            <AlertCenter
              alerts={alerts}
              statusFilter={alertStatusFilter}
              onStatusFilterChange={setAlertStatusFilter}
              loading={alertsLoading}
              error={alertsError}
              services={services}
              servicesLoading={servicesLoading}
              servicesError={servicesError}
              servicesSource={servicesSource}
              onInvestigate={handleInvestigateAlert}
              onDiagnoseService={handleDiagnoseService}
              onAcknowledge={handleAcknowledgeAlert}
              onResolve={handleResolveAlert}
              onOpenSession={handleOpenAlertSession}
            />
          )}
          {currentView === "sessions" &&
            (currentSession ? (
              <>
                <SessionHeader
                  session={currentSession}
                  onTitleSave={handleTitleSave}
                  onDelete={handleDelete}
                  sessionListOpen={sessionListOpen}
                  onToggleSessionList={() => setSessionListOpen((v) => !v)}
                  rightPanelOpen={rightPanelOpen}
                  onToggleRightPanel={() => setRightPanelOpen((v) => !v)}
                />
                {/* 卡住时把原因摆到明面上：后端还有没有活动轮次、多久没动、失败原因是什么。
                    收尾之后 lastError 仍留着，所以「已关闭」也继续解释，而不是把原因一起关掉。 */}
                {(currentSession.stalled ||
                  (currentSession.status === "closed" && currentSession.lastError)) && (
                  <div className="session-bar__stall" role="status">
                    <span className="session-bar__stall-dot" aria-hidden />
                    <span
                      className="session-bar__stall-text"
                      title={currentSession.lastError ?? undefined}
                    >
                      {currentSession.stalled ? "任务已停止响应：后端已无活动轮次" : "本轮异常结束"}
                      {currentSession.lastEventAt
                        ? ` · 最后活动 ${new Date(currentSession.lastEventAt).toLocaleTimeString("zh-CN", {
                            hour12: false,
                          })}`
                        : ""}
                      {typeof currentSession.idleSeconds === "number" && currentSession.idleSeconds >= 60
                        ? `（${Math.floor(currentSession.idleSeconds / 60)} 分钟前）`
                        : ""}
                      {currentSession.lastError ? ` · ${currentSession.lastError}` : ""}
                    </span>
                    {currentSession.stalled && (
                      <button
                        type="button"
                        className="session-bar__stall-btn"
                        disabled={stopping}
                        onClick={() => void handleStop()}
                      >
                        {stopping ? "正在结束…" : "结束会话"}
                      </button>
                    )}
                  </div>
                )}
                <div className="main__content main__content--chat">
                  <Conversation
                    sessionId={currentId ?? undefined}
                    events={events}
                    loading={loading && events.length === 0}
                    running={running}
                    statusMessage={statusMessage}
                    progress={sessionProgress}
                    conclusion={
                      currentSession.rootCause ? (
                        <ConclusionCard
                          rootCause={currentSession.rootCause}
                          remediation={currentSession.remediation}
                          sessionStatus={currentSession.status}
                          onCitationClick={handleCitationClick}
                          onOpenRemediation={handleOpenRemediation}
                        />
                      ) : null
                    }
                    onEvidenceClick={handleOpenEvidence}
                    renderSpecial={(event) => (
                      <EventCard
                        event={event}
                        onApprove={handleApprove}
                        onAlwaysAllow={handleAlwaysAllow}
                        allowlist={sessionAllowlist}
                        decision={approvalDecisions.get(String(event.payload?.approvalId ?? ""))}
                      />
                    )}
                    chatEndRef={chatEndRef}
                    scrollRef={chatScrollRef}
                    contentRef={chatContentRef}
                    onScroll={handleChatScroll}
                    followStuck={chatStuck}
                  />
                  {!chatStuck && <JumpToLatest newCount={chatNewCount} onClick={scrollToLatest} />}
                </div>
                <div
                  className={dragActive ? "composer composer--drag" : "composer"}
                  onDragOver={(e) => {
                    if (e.dataTransfer.types.includes("Files")) {
                      e.preventDefault();
                      setDragActive(true);
                    }
                  }}
                  onDragLeave={() => setDragActive(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragActive(false);
                    void handleFiles(e.dataTransfer.files);
                  }}
                >
                    <AttachmentChips
                      files={pendingFiles}
                      uploading={uploadingFiles}
                      error={uploadError}
                      onRemove={handleRemoveFile}
                    />
                    <div className="composer__row">
                      <button
                        type="button"
                        className="composer__attach"
                        title="添加附件（也可拖拽文件到输入区，或直接粘贴）"
                        aria-label="添加附件"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={!currentId || uploadingFiles.length > 0}
                      >
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
                          <path
                            d="M21 12.5 12.5 21a5 5 0 0 1-7-7l8-8a3.5 3.5 0 0 1 5 5l-8 8a2 2 0 0 1-3-3l7-7"
                            stroke="currentColor"
                            strokeWidth="1.7"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </button>
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        hidden
                        onChange={(e) => {
                          void handleFiles(e.target.files);
                          // 清空 value：连续选同一个文件也要能触发变更
                          e.target.value = "";
                        }}
                      />
                      <input
                        className="composer__input"
                        placeholder={
                          running
                            ? "任务执行中，输入内容可实时引导智能体（回车追加）…"
                            : pendingFiles.length > 0
                              ? "说说这些附件要处理什么，直接回车发送…"
                              : "继续追问，或让我整理变更单…（可拖拽/粘贴文件）"
                        }
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        onPaste={(e) => {
                          const files = Array.from(e.clipboardData.files ?? []);
                          if (files.length > 0) {
                            e.preventDefault();
                            void handleFiles(files);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            handleSend();
                          }
                        }}
                        disabled={loading}
                      />
                      {running ? (
                        <button
                          type="button"
                          className="composer__stop"
                          title={stopping ? "正在中断…" : "停止执行"}
                          aria-label="停止执行"
                          disabled={stopping}
                          onClick={() => void handleStop()}
                        >
                          <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden>
                            <rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" />
                          </svg>
                        </button>
                      ) : (
                        <button
                          className="composer__send"
                          onClick={handleSend}
                          disabled={(!input.trim() && pendingFiles.length === 0) || loading || uploadingFiles.length > 0}
                        >
                          发送
                        </button>
                      )}
                    </div>
                    <ComposerOptions
                      policy={policy}
                      modelGroups={modelGroups}
                      defaultModel={defaultModel}
                      allowEntries={allowEntries}
                      pinnedSkills={pinnedSkills}
                      skillOptions={skillOptions}
                      onPolicyChange={handlePolicyChange}
                      onSkillsChange={handleSkillsChange}
                      onRemoveAllow={handleRemoveAllow}
                      onOpenModelSettings={() => {
                        setSettingsSection("llm-providers");
                        setCurrentView("settings");
                      }}
                    />
                </div>
              </>
            ) : (
              <EmptyWorkspace onNewSession={handleCreate} onOpenGallery={() => setCurrentView("gallery")} />
            ))}
          {currentView === "knowledge" && <KnowledgePage notify={notify} />}
          {currentView === "topology" && <TopologyPage notify={notify} onDiagnose={handleDiagnoseObject} />}
          {currentView === "settings" && (
            <SettingsPage
              notify={notify}
              requestedSection={settingsSection}
              onSectionConsumed={() => setSettingsSection(null)}
            />
          )}
          {currentView === "skills" && <SkillsPage notify={notify} />}
          {currentView === "usage" && <UsagePage notify={notify} />}
          {currentView === "datasources" && (
            <DataSourcesPage
              notify={notify}
              onOpenSettings={(section) => {
                setSettingsSection(section);
                setCurrentView("settings");
              }}
            />
          )}
        </Workspace>
        {currentView === "sessions" && currentSession && (
          <RightPanel
            activeTab={rightTab}
            onTabChange={setRightTab}
            collapsed={!rightPanelOpen}
            onToggleCollapse={() => setRightPanelOpen((v) => !v)}
            counts={{
              evidence: currentSession.evidence.length,
              audit: currentSession.executedToolCalls.length,
              plan: currentSession.plan.length,
              remediation: currentSession.remediation?.steps.length,
              capabilities: currentSession.activeSkills?.length,
            }}
            track={
              <ExecutionTrackPanel
                events={events}
                running={liveRunning}
                session={currentSession}
                progress={sessionProgress}
                onOpenConclusion={handleOpenConclusion}
                onAbort={handleStop}
                aborting={stopping}
                onCitationClick={handleCitationClick}
              />
            }
            evidence={<EvidenceList evidence={currentSession.evidence} highlightId={highlightEvidenceId} />}
            audit={<AuditPanel session={currentSession} events={events} />}
            plan={<PlanPanel session={currentSession} onCitationClick={handleCitationClick} />}
            remediation={<RemediationPanel remediation={currentSession.remediation} status={currentSession.status} />}
            artifacts={<ArtifactsPanel sessionId={currentSession.id} />}
            metrics={<MetricsPanel session={currentSession} />}
            capabilities={<CapabilitiesPanel session={currentSession} allowlist={sessionAllowlist} />}
          />
        )}
      </div>
      <div className="toast-stack">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast--${t.type}`}>
            {t.message}
          </div>
        ))}
      </div>
    </div>
  );
}

function SessionHeader({
  session,
  onTitleSave,
  onDelete,
  sessionListOpen,
  onToggleSessionList,
  rightPanelOpen,
  onToggleRightPanel,
}: {
  session: AgentSession;
  onTitleSave: (id: string, title: string) => void;
  onDelete: (id: string) => void;
  sessionListOpen: boolean;
  onToggleSessionList: () => void;
  rightPanelOpen: boolean;
  onToggleRightPanel: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(session.title);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const copyTimer = useRef<number | undefined>(undefined);
  const [usage, setUsage] = useState<{ totalTokens: number; cost: number } | null>(null);

  useEffect(() => {
    let active = true;
    fetchSessionUsage(session.id).then((res) => {
      if (active && res) setUsage({ totalTokens: res.totalTokens, cost: res.cost });
    });
    return () => {
      active = false;
    };
  }, [session.id]);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const copyId = async () => {
    const ok = await copyText(session.id);
    setCopyState(ok ? "copied" : "failed");
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyState("idle"), 1600);
  };

  const skills = Array.from(new Set(session.executedToolCalls.map((call) => call.skill).filter(Boolean)));

  return (
    <div className="session-bar">
      <button
        type="button"
        className="session-bar__btn session-bar__btn--icon"
        onClick={onToggleSessionList}
        title={sessionListOpen ? "折叠会话列表" : "展开会话列表"}
        aria-label="折叠或展开会话列表"
      >
        ☰
      </button>
      <div className="session-bar__lead">
        {editing ? (
          <input
            className="session-bar__title-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => {
              setEditing(false);
              onTitleSave(session.id, title);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                setEditing(false);
                onTitleSave(session.id, title);
              }
            }}
            autoFocus
          />
        ) : (
          <h1 className="session-bar__title" onClick={() => setEditing(true)} title="点击编辑标题">
            {session.title}
          </h1>
        )}
        <span className={`session-bar__status ui-status ${sessionStateClass(session)}`}>
          {RUNNING_SESSION_STATUSES.has(session.status) && !session.stalled && (
            <span className="session-bar__pulse" />
          )}
          {sessionStateLabel(session)}
        </span>
        {skills.length > 0 && (
          <span className="session-bar__tags" title="本会话已调用的技能">
            {skills.slice(0, 4).map((skill) => (
              <span key={skill} className="session-bar__tag">
                {skill}
              </span>
            ))}
          </span>
        )}
        {session.incidentSummary && (
          <span className="session-bar__summary" title={session.incidentSummary}>
            {session.incidentSummary}
          </span>
        )}
      </div>

      <div className="session-bar__stats" title={`累计成本 $${usage ? usage.cost.toFixed(4) : "—"}`}>
        <span className="session-bar__stat">
          <b>{session.iteration}</b>
          <span>迭代</span>
        </span>
        <span className="session-bar__stat">
          <b>{session.evidence.length}</b>
          <span>证据</span>
        </span>
        <span className="session-bar__stat">
          <b>{session.executedToolCalls.length}</b>
          <span>工具</span>
        </span>
        <span className="session-bar__stat">
          <b>{usage ? (usage.totalTokens >= 1000 ? `${(usage.totalTokens / 1000).toFixed(1)}k` : usage.totalTokens) : "—"}</b>
          <span>tokens</span>
        </span>
      </div>

      <div className="session-bar__actions">
        <button
          type="button"
          className="session-bar__btn"
          onClick={onToggleRightPanel}
          title={rightPanelOpen ? "折叠执行跟踪" : "展开执行跟踪"}
        >
          {rightPanelOpen ? "跟踪 \u25b8" : "跟踪 \u25c2"}
        </button>
        <button
          type="button"
          className={`session-bar__btn session-bar__btn--id${copyState === "failed" ? " session-bar__btn--failed" : ""}`}
          onClick={copyId}
          title={`复制会话 ID：${session.id}`}
          aria-label={`会话 ID ${session.id}（点击复制）`}
        >
          {copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败" : sessionIdLabel(session.id)}
        </button>
        <button
          type="button"
          className="session-bar__btn session-bar__btn--danger"
          onClick={() => onDelete(session.id)}
          title="删除会话"
          aria-label="删除会话"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6" />
          </svg>
        </button>
      </div>
    </div>
  );
}

function EventCard({
  event,
  onApprove,
  onAlwaysAllow,
  allowlist,
  decision,
}: {
  event: TimelineEvent;
  onApprove: (id: string, approved: boolean) => void;
  onAlwaysAllow: (skill: string, tool: string) => void;
  allowlist: Set<string>;
  /** 该审批的最终结论（事件流里的 approval_vote）；未定案时为空 */
  decision?: "approved" | "rejected";
}) {
  const p = event.payload || {};

  switch (event.type) {
    case "approval_request":
      return (
        <ApprovalCard
          skill={p.skill}
          tool={p.tool}
          args={p.args}
          risk={p.risk}
          diffPreview={p.diffPreview}
          approvalId={p.approvalId}
          requestedAt={event.timestamp}
          requiredApprovals={p.requiredApprovals}
          approvedVotes={p.approvedVotes}
          expiresAt={p.expiresAt}
          decided={decision}
          onApprove={() => onApprove(p.approvalId, true)}
          onReject={() => onApprove(p.approvalId, false)}
          onAlwaysAllow={() => onAlwaysAllow(p.skill, p.tool)}
          allowed={allowlist.has(`${p.skill}.${p.tool}`)}
        />
      );
    case "approval_expired":
      return (
        <div className="timeline-item timeline-item--status">
          <div className="timeline-item__icon">⌛</div>
          <div className="timeline-item__body">
            <div className="timeline-item__title">审批超时</div>
            <div className="timeline-item__text">
              {p.skill}.{p.tool} 超过有效期仍未处理，已自动拒绝执行；如需继续请重新发起。
            </div>
          </div>
          <div className="timeline-item__time">{formatTime(event.timestamp)}</div>
        </div>
      );
    case "approval_vote":
      return (
        <div className="timeline-item timeline-item--status">
          <div className="timeline-item__icon">{p.decision === "rejected" ? "⛔" : "🖊"}</div>
          <div className="timeline-item__body">
            <div className="timeline-item__title">审批投票</div>
            <div className="timeline-item__text">
              {p.approvedBy} {p.decision === "rejected" ? "拒绝" : "批准"} ·{" "}
              {p.decision === "pending"
                ? `已批准 ${p.approvedVotes}/${p.requiredApprovals}，等待下一位审批人`
                : p.decision === "rejected"
                  ? "一票否决，操作已终止"
                  : "票数已满足，操作放行"}
            </div>
          </div>
          <div className="timeline-item__time">{formatTime(event.timestamp)}</div>
        </div>
      );
    case "approval_decision":
      return (
        <div className="timeline-item timeline-item--status">
          <div className="timeline-item__icon">{p.decision === "approved" ? "✅" : "❌"}</div>
          <div className="timeline-item__body">
            <div className="timeline-item__title">审批决策</div>
            <div className="timeline-item__text">
              {p.decision === "approved" ? "已批准" : "已拒绝"} {p.approvedBy ? `(${p.approvedBy})` : ""}
            </div>
          </div>
          <div className="timeline-item__time">{formatTime(event.timestamp)}</div>
        </div>
      );
    case "remediation_plan":
      return null; // 结论面板中已展示修复方案，避免重复
    case "rca_conclusion":
      return null; // 由悬浮结论面板展示，避免重复与样式孤儿
    case "knowledge_case_added":
      return (
        <div className="timeline-item timeline-item--knowledge">
          <div className="timeline-item__icon">📚</div>
          <div className="timeline-item__body">
            <div className="timeline-item__title">知识库沉淀</div>
            <div className="timeline-item__text">{p.title || "已自动保存相似案例"}</div>
          </div>
          <div className="timeline-item__time">{formatTime(event.timestamp)}</div>
        </div>
      );
    case "error":
      return (
        <div className="timeline-item timeline-item--error">
          <div className="timeline-item__icon">⚠</div>
          <div className="timeline-item__body">
            <div className="timeline-item__title">运行错误</div>
            <div className="timeline-item__text">{p.message || JSON.stringify(p)}</div>
          </div>
          <div className="timeline-item__time">{formatTime(event.timestamp)}</div>
        </div>
      );
    case "done":
      return (
        <div className="timeline-item timeline-item--done">
          <div className="timeline-item__icon">🏁</div>
          <div className="timeline-item__body">
            <div className="timeline-item__title">会话结束</div>
            <div className="timeline-item__text">本轮任务已完成</div>
          </div>
          <div className="timeline-item__time">{formatTime(event.timestamp)}</div>
        </div>
      );
    case "checkpoint_saved":
    case "runner_resumed":
      return null; // internal events, skip visual noise
    default:
      return (
        <div className="timeline-item timeline-item--muted">
          <div className="timeline-item__icon">•</div>
          <div className="timeline-item__body">
            <div className="timeline-item__title">{event.type}</div>
            <pre className="timeline-item__code timeline-item__code--compact">{JSON.stringify(p, null, 2)}</pre>
          </div>
          <div className="timeline-item__time">{formatTime(event.timestamp)}</div>
        </div>
      );
  }
}

function ApprovalCard({
  skill,
  tool,
  args,
  risk,
  diffPreview,
  approvalId,
  requestedAt,
  requiredApprovals,
  approvedVotes,
  expiresAt,
  decided,
  onApprove,
  onReject,
  onAlwaysAllow,
  allowed,
}: {
  skill: string;
  tool: string;
  args: Record<string, unknown>;
  risk: any;
  diffPreview?: string;
  approvalId?: string;
  requestedAt?: string;
  requiredApprovals?: number;
  approvedVotes?: number;
  expiresAt?: string;
  /** 服务端已定案的结论（来自 approval_vote 事件）；未定案时为 undefined */
  decided?: "approved" | "rejected";
  onApprove: () => void;
  onReject: () => void;
  onAlwaysAllow: () => void;
  allowed?: boolean;
}) {
  const elapsed = useApprovalElapsed(requestedAt);
  // 记录「我投了什么」而不只是「我投过」：拒绝之后还写「正在执行并回读验证」是错的
  const [localVote, setLocalVote] = useState<"approved" | "rejected" | null>(null);
  const required = requiredApprovals ?? 1;
  const twoPerson = required > 1;
  const votes = approvedVotes ?? 0;
  const expiresIn = useRemainingSeconds(expiresAt);
  // 超过有效期后后端会自动拒绝，按钮置灰避免用户白点
  const expired = expiresIn !== null && expiresIn <= 0;
  // 服务端结论优先：另一个审批人否决后，我这边也会立刻变成「已拒绝」
  const settled = decided ?? localVote;

  const submit = (approve: boolean) => {
    setLocalVote(approve ? "approved" : "rejected");
    if (approve) onApprove();
    else onReject();
  };

  const hint = (() => {
    if (settled === "rejected") return "已拒绝，本次变更未执行";
    if (settled === "approved") {
      return twoPerson ? "已记录你的批准，等待另一位审批人确认" : "已提交，正在执行并回读验证";
    }
    if (twoPerson) return `critical 级操作：需 ${required} 名不同审批人分别批准，任一拒绝立即终止`;
    return "批准后自动执行并回读验证";
  })();

  return (
    <div className={`approval-card${settled === "rejected" ? " approval-card--rejected" : ""}`}>
      <div className="approval-card__header">
        <span className="approval-card__icon">{settled === "rejected" ? "⛔" : "🔒"}</span>
        <span className="approval-card__title">
          {settled === "rejected"
            ? "已否决 — 变更未执行"
            : twoPerson
              ? "需要双人确认 — 高危变更待两名审批人批准"
              : "需要人工确认 — 变更类操作待审批"}
        </span>
        <span className={`risk-badge risk-badge--${risk?.level}`}>{risk?.level}</span>
        {twoPerson && (
          <span className="approval-card__quorum" title="需不同审批人分别批准，同一人重复批准不计票">
            {votes}/{required} 已批准
          </span>
        )}
        {/* 已定案的审批不再「等待」：计时器停在这里只会误导人以为还轮到自己处理 */}
        {requestedAt && settled === null && (
          <span className="approval-card__timer">已等待 {elapsed} 秒</span>
        )}
        {expiresIn !== null && settled === null && (
          <span className={`approval-card__timer${expired ? " approval-card__timer--expired" : ""}`}>
            {expired ? "已超时" : `剩余 ${formatRemaining(expiresIn)}`}
          </span>
        )}
      </div>
      <div className="approval-card__body">
        <div className="approval-card__tool">
          {skill}.{tool}()
        </div>
        {approvalId && <div className="approval-card__call-id">call_id: {approvalId}</div>}
        <div className="approval-card__reason">{risk?.reason}</div>
        {diffPreview && (
          <div className="approval-card__diff">
            <div className="approval-card__diff-title">变更预览</div>
            <pre>{diffPreview}</pre>
          </div>
        )}
        {args && Object.keys(args).length > 0 && (
          <pre className="approval-card__args">{JSON.stringify(args, null, 2)}</pre>
        )}
      </div>
      <div className="approval-card__actions">
        <span className="approval-card__hint">{hint}</span>
        <span className="composer__spacer" />
        <button className="btn btn--danger" onClick={() => submit(false)} disabled={settled !== null || expired}>
          拒绝
        </button>
        <button className="btn btn--approve" onClick={() => submit(true)} disabled={settled !== null || expired}>
          {settled === "rejected"
            ? "已拒绝"
            : settled === "approved"
              ? "已提交"
              : twoPerson
                ? `批准（${votes + 1}/${required}）`
                : "批准执行"}
        </button>
        {risk?.level === "medium" && (
          <button
            className="btn btn--sm approval-card__always"
            onClick={onAlwaysAllow}
            // 审批已定案（尤其被否决后会话已收尾）时再放行没有意义，别给一个点了没用的按钮
            disabled={allowed || settled !== null}
            title="本会话内该工具后续调用免审批（仅 medium 风险）"
          >
            {allowed ? "已在白名单" : "始终允许"}
          </button>
        )}
      </div>
    </div>
  );
}

/** 审批卡「已等待 N 秒」实时计时（对齐原型 approval__timer） */
/** 审批剩余有效期（秒），null 表示后端未给过期时间 */
function useRemainingSeconds(expiresAt?: string): number | null {
  const calc = () =>
    expiresAt ? Math.round((new Date(expiresAt).getTime() - Date.now()) / 1000) : null;
  const [left, setLeft] = useState<number | null>(calc);
  useEffect(() => {
    if (!expiresAt) return;
    setLeft(calc);
    const timer = setInterval(() => setLeft(calc), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  return left;
}

/** 秒 -> 人类可读的剩余时长（超过 1 分钟只说分钟，便于一眼扫过） */
function formatRemaining(seconds: number): string {
  if (seconds >= 60) {
    const minutes = Math.ceil(seconds / 60);
    return `${minutes} 分钟`;
  }
  return `${Math.max(0, seconds)} 秒`;
}

function useApprovalElapsed(requestedAt?: string): number {
  const calc = () => (requestedAt ? Math.max(0, Math.round((Date.now() - new Date(requestedAt).getTime()) / 1000)) : 0);
  const [elapsed, setElapsed] = useState(calc);
  useEffect(() => {
    if (!requestedAt) return;
    setElapsed(calc);
    const timer = setInterval(() => setElapsed(calc), 1000);
    return () => clearInterval(timer);
  }, [requestedAt]);
  return elapsed;
}
