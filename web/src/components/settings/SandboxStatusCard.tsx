import { useCallback, useEffect, useState } from "react";
import { fetchSandboxStatus, probeSandbox, type SandboxStatus } from "../../lib/api.js";

type Notify = (msg: string, type?: "error" | "success") => void;

type Tone = "off" | "ok" | "danger" | "unknown";

interface Described {
  tone: Tone;
  state: string;
  hint: string;
}

/** 状态 → 文案。隔离结论只认实测值，没测出来就说没测出来。 */
export function describeSandbox(status: SandboxStatus | null): Described {
  if (!status) {
    return { tone: "unknown", state: "读取中…", hint: "正在获取沙箱状态。" };
  }
  if (!status.enabled) {
    return {
      tone: "off",
      state: "未启用",
      hint: "代码执行类工具（sandbox.run）不会出现在工具面；需要时用 INFRAPILOT_SANDBOX_ENABLED=1 打开。",
    };
  }
  if (status.networkBlocked === true) {
    return {
      tone: "ok",
      state: "已隔离",
      hint: "实测沙箱访问不到集群内 Service 与外网：代码在一次性 Job 里执行，跑完即删。",
    };
  }
  if (status.networkBlocked === false) {
    return {
      tone: "danger",
      state: "未隔离 · 可访问外网",
      hint: "当前集群的 CNI 不执行 NetworkPolicy，沙箱仍能出网。已用「无 ServiceAccount + 非 root + 只读根盘 + 资源上限 + 逐次审批」兜底，但这不等于网络隔离。",
    };
  }
  return {
    tone: "unknown",
    state: "未探测",
    hint: status.isolationError
      ? `隔离探测失败：${status.isolationError}`
      : "还没拿到隔离实测结果，可点右侧「重新探测」跑一次。",
  };
}

/**
 * 代码沙箱状态条（技能中心顶部）。
 *
 * 沙箱能用了但界面上看不见，等于用户不知道「代码执行」这条路到底通不通、
 * 有没有断网。这里把实测结论和兜底手段一并说清楚，避免把「有沙箱」
 * 误读成「沙箱是安全的」。
 */
export function SandboxStatusCard({ notify }: { notify: Notify }) {
  const [status, setStatus] = useState<SandboxStatus | null>(null);
  const [probing, setProbing] = useState(false);

  const load = useCallback(async () => {
    const res = await fetchSandboxStatus((err) => notify(err.message));
    if (res) setStatus(res);
  }, [notify]);

  useEffect(() => {
    void load();
  }, [load]);

  const probe = async () => {
    setProbing(true);
    const res = await probeSandbox((err) => notify(err.message));
    // probe 只回隔离字段（enabled/image/limits 在 /status 里），重新拉一次完整状态
    await load();
    setProbing(false);
    if (!res) return;
    if (res.networkBlocked === true) {
      notify("沙箱隔离已确认：无法访问集群内 Service 与外网", "success");
    } else if (res.networkBlocked === false) {
      notify("沙箱仍能访问外网：当前 CNI 未执行 NetworkPolicy", "error");
    } else {
      notify(res.isolationError ? `隔离探测失败：${res.isolationError}` : "隔离探测未得出结论", "error");
    }
  };

  const view = describeSandbox(status);
  const enabled = status?.enabled ?? false;

  return (
    <div className={`sandbox-card sandbox-card--${view.tone}`}>
      <div className="sandbox-card__head">
        <span className="sandbox-card__dot" aria-hidden />
        <strong className="sandbox-card__title">代码沙箱</strong>
        <span className="sandbox-card__state">{view.state}</span>
        <button
          type="button"
          className="btn btn--sm btn--secondary sandbox-card__probe"
          onClick={probe}
          disabled={!enabled || probing}
          title={enabled ? "真起一个 Job 探测能否出网，约十几秒" : "沙箱未启用，无法探测"}
        >
          {probing ? "探测中…" : "重新探测"}
        </button>
      </div>
      <p className="sandbox-card__hint">{view.hint}</p>
      {enabled && (
        <div className="sandbox-card__meta">
          <span>命名空间 {status?.namespace ?? "—"}</span>
          <span>
            上限 {status?.limits?.cpu ?? "—"} CPU / {status?.limits?.memory ?? "—"}
          </span>
          {status?.isolationCheckedAt && (
            <span>探测于 {status.isolationCheckedAt.replace("T", " ").slice(0, 19)}</span>
          )}
        </div>
      )}
    </div>
  );
}
