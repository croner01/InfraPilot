import { useEffect, useState } from "react";
import type { LlmModelGroup, SessionAllowEntry, SkillPackageInfo } from "../../lib/api.js";
import type { ApprovalMode, ExecutionScope, SessionPolicy, TaskMode } from "../../lib/types.js";

/**
 * 输入框下方的选项 pill —— 之前只是「说明标签」，点了不会有任何作用。
 * 现在每个 pill 都是真开关：
 *  - 模式：本会话按诊断协议还是通用任务协议回答（auto 由后端按消息判定）
 *  - 审批：变更类调用要多少人工确认（confirm / auto / strict）
 *  - 执行：变更类调用是否允许（allow / readonly 锁定）
 *  - 模型：本会话用哪个模型（覆盖系统默认，跟随会话持久化）
 *  - 技能：本会话显式指定哪些技能（非空则独占本轮选择，不再按消息自动召回）
 */

type PopKey = "mode" | "skills" | "approval" | "scope" | "model";

export const MODE_OPTIONS: { id: TaskMode; label: string; hint: string }[] = [
  { id: "auto", label: "自动", hint: "按消息判定：排查故障走诊断协议，写文档/方案走通用协议" },
  { id: "diagnosis", label: "诊断", hint: "强制 SRE 诊断协议：诊断计划 → 证据 → 根因结论" },
  { id: "general", label: "通用", hint: "强制通用任务协议：直接交付结果，不输出诊断报告段落" },
];

const MODE_LABEL: Record<TaskMode, string> = {
  auto: "自动",
  diagnosis: "诊断",
  general: "通用",
};

const MODE_DOT: Record<TaskMode, string> = {
  auto: "var(--text-tertiary)",
  diagnosis: "var(--warn)",
  general: "var(--accent-primary)",
};

export const APPROVAL_OPTIONS: { id: ApprovalMode; label: string; hint: string }[] = [
  { id: "confirm", label: "需确认", hint: "medium 及以上风险逐次人工确认（默认）" },
  { id: "auto", label: "自动放行", hint: "medium 自动批准；high / critical 仍需确认" },
  { id: "strict", label: "严格", hint: "连只读调用也要你先点头" },
];

export const SCOPE_OPTIONS: { id: ExecutionScope; label: string; hint: string }[] = [
  { id: "allow", label: "允许变更", hint: "只读调用自动执行；变更类按「审批」策略处理" },
  { id: "readonly", label: "只读锁定", hint: "拒绝一切变更类调用（生产巡检安全模式）" },
];

const APPROVAL_LABEL: Record<ApprovalMode, string> = {
  confirm: "需确认",
  auto: "自动放行",
  strict: "严格",
};

const APPROVAL_DOT: Record<ApprovalMode, string> = {
  confirm: "var(--warn)",
  auto: "var(--accent-primary)",
  strict: "var(--accent-danger)",
};

const SCOPE_LABEL: Record<ExecutionScope, string> = {
  allow: "允许变更",
  readonly: "只读锁定",
};

const SCOPE_DOT: Record<ExecutionScope, string> = {
  allow: "var(--success)",
  readonly: "var(--warn)",
};

export interface ComposerOptionsProps {
  policy: SessionPolicy;
  modelGroups: LlmModelGroup[];
  /** 系统设置里的默认模型：会话没选模型时展示它 */
  defaultModel: string;
  allowEntries: SessionAllowEntry[];
  /** 本会话显式指定的技能（pinnedSkills） */
  pinnedSkills: string[];
  /** 已启用的技能清单，由 App 统一拉取后传入，避免每个输入框各拉一次 */
  skillOptions: SkillPackageInfo[];
  disabled?: boolean;
  onPolicyChange: (patch: Partial<SessionPolicy>) => void;
  onSkillsChange: (next: string[]) => void;
  onRemoveAllow: (skill: string, tool: string) => void;
  onOpenModelSettings: () => void;
}

export function ComposerOptions({
  policy,
  modelGroups,
  defaultModel,
  allowEntries,
  pinnedSkills,
  skillOptions,
  disabled = false,
  onPolicyChange,
  onSkillsChange,
  onRemoveAllow,
  onOpenModelSettings,
}: ComposerOptionsProps) {
  const [open, setOpen] = useState<PopKey | null>(null);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(null);
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  const toggle = (key: PopKey) => setOpen((prev) => (prev === key ? null : key));
  const currentModel = policy.model || defaultModel;
  const modelExists = modelGroups.some((group) => group.models.some((m) => m.id === currentModel));

  const choose = (patch: Partial<SessionPolicy>) => {
    onPolicyChange(patch);
    setOpen(null);
  };

  // 点选不关弹层：指定技能通常是连点几个，关掉反而要重开
  const toggleSkill = (name: string) => {
    onSkillsChange(
      pinnedSkills.includes(name)
        ? pinnedSkills.filter((n) => n !== name)
        : [...pinnedSkills, name],
    );
  };

  return (
    <div className="composer__opts">
      <span className="composer__pill-wrap">
        <button
          type="button"
          className={open === "mode" ? "composer__pill composer__pill--open" : "composer__pill"}
          aria-expanded={open === "mode"}
          aria-haspopup="dialog"
          disabled={disabled}
          title="任务模式：按诊断协议排查，还是按通用协议交付内容"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => toggle("mode")}
        >
          <span className="composer__dot" style={{ background: MODE_DOT[policy.taskMode ?? "auto"] }} />
          模式 · {MODE_LABEL[policy.taskMode ?? "auto"]}
          <span className="composer__caret">▾</span>
        </button>
        {open === "mode" && (
          <div
            className="composer__pop"
            role="dialog"
            aria-label="任务模式"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="composer__pop-title">任务模式</div>
            {MODE_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                className={
                  (policy.taskMode ?? "auto") === option.id
                    ? "composer__option composer__option--active"
                    : "composer__option"
                }
                aria-pressed={(policy.taskMode ?? "auto") === option.id}
                onClick={() => choose({ taskMode: option.id })}
              >
                <span className="composer__option-title">
                  {option.label}
                  {(policy.taskMode ?? "auto") === option.id && (
                    <span className="composer__option-check">✓</span>
                  )}
                </span>
                <span className="composer__option-hint">{option.hint}</span>
              </button>
            ))}
            <p className="composer__pop-note">
              自动模式下由后端按消息判定；手动锁定后本会话不再自动切换。
            </p>
          </div>
        )}
      </span>

      <span className="composer__pill-wrap">
        <button
          type="button"
          className={open === "skills" ? "composer__pill composer__pill--open" : "composer__pill"}
          aria-expanded={open === "skills"}
          aria-haspopup="dialog"
          disabled={disabled}
          title="本会话指定技能：指定后不再按消息自动匹配"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => toggle("skills")}
        >
          <span
            className="composer__dot"
            style={{ background: pinnedSkills.length ? "var(--accent-primary)" : "var(--text-tertiary)" }}
          />
          技能 · {pinnedSkills.length ? `${pinnedSkills.length} 个` : "自动"}
          <span className="composer__caret">▾</span>
        </button>
        {open === "skills" && (
          <div
            className="composer__pop composer__pop--skills"
            role="dialog"
            aria-label="指定技能"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="composer__pop-title">本会话指定技能</div>
            <p className="composer__pop-note">
              指定后只用这些技能，不再按消息自动匹配；诊断方法论类（always-on）仍会保留，避免绕过安全边界。
            </p>
            {skillOptions.length === 0 && (
              <p className="composer__pop-empty">没有已启用的技能。可先到「技能管理」安装。</p>
            )}
            {skillOptions.map((skill) => {
              const active = pinnedSkills.includes(skill.name);
              return (
                <button
                  key={skill.name}
                  type="button"
                  className={active ? "composer__option composer__option--active" : "composer__option"}
                  aria-pressed={active}
                  onClick={() => toggleSkill(skill.name)}
                >
                  <span className="composer__option-title">
                    {skill.name}
                    {active && <span className="composer__option-check">✓</span>}
                  </span>
                  <span className="composer__option-hint">{skill.description}</span>
                </button>
              );
            })}
            {pinnedSkills.length > 0 && (
              <button type="button" className="composer__pop-foot" onClick={() => onSkillsChange([])}>
                清空，改为按消息自动匹配
              </button>
            )}
          </div>
        )}
      </span>

      <span className="composer__pill-wrap">
        <button
          type="button"
          className={open === "approval" ? "composer__pill composer__pill--open" : "composer__pill"}
          aria-expanded={open === "approval"}
          aria-haspopup="dialog"
          disabled={disabled}
          title="审批策略：变更类调用需要几个人点头"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => toggle("approval")}
        >
          <span className="composer__dot" style={{ background: APPROVAL_DOT[policy.approvalMode] }} />
          审批 · {APPROVAL_LABEL[policy.approvalMode]}
          <span className="composer__caret">▾</span>
        </button>
        {open === "approval" && (
          <div
            className="composer__pop"
            role="dialog"
            aria-label="审批策略"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="composer__pop-title">变更审批策略</div>
            {APPROVAL_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                className={
                  policy.approvalMode === option.id
                    ? "composer__option composer__option--active"
                    : "composer__option"
                }
                aria-pressed={policy.approvalMode === option.id}
                onClick={() => choose({ approvalMode: option.id })}
              >
                <span className="composer__option-title">
                  {option.label}
                  {policy.approvalMode === option.id && <span className="composer__option-check">✓</span>}
                </span>
                <span className="composer__option-hint">{option.hint}</span>
              </button>
            ))}
            <div className="composer__pop-title">
              本会话已放行（{allowEntries.length}）
            </div>
            {allowEntries.length === 0 ? (
              <p className="composer__pop-empty">
                暂无免审批技能。审批卡中点击「始终允许」可将该技能加入本会话白名单。
              </p>
            ) : (
              <ul className="composer__pop-list">
                {allowEntries.map((entry) => (
                  <li key={`${entry.skill}.${entry.tool}`}>
                    <code>
                      {entry.skill}.{entry.tool}
                    </code>
                    <button
                      type="button"
                      onClick={() => onRemoveAllow(entry.skill, entry.tool)}
                      title="移出本会话白名单"
                    >
                      移除
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </span>

      <span className="composer__pill-wrap">
        <button
          type="button"
          className={open === "scope" ? "composer__pill composer__pill--open" : "composer__pill"}
          aria-expanded={open === "scope"}
          aria-haspopup="dialog"
          disabled={disabled}
          title="执行范围：变更类调用是否允许"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => toggle("scope")}
        >
          <span className="composer__dot" style={{ background: SCOPE_DOT[policy.scope] }} />
          {SCOPE_LABEL[policy.scope]}
          <span className="composer__caret">▾</span>
        </button>
        {open === "scope" && (
          <div
            className="composer__pop"
            role="dialog"
            aria-label="执行范围"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="composer__pop-title">执行范围</div>
            {SCOPE_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                className={
                  policy.scope === option.id ? "composer__option composer__option--active" : "composer__option"
                }
                aria-pressed={policy.scope === option.id}
                onClick={() => choose({ scope: option.id })}
              >
                <span className="composer__option-title">
                  {option.label}
                  {policy.scope === option.id && <span className="composer__option-check">✓</span>}
                </span>
                <span className="composer__option-hint">{option.hint}</span>
              </button>
            ))}
            <p className="composer__pop-note">
              只读锁定只在 Agent 侧拦截变更：诊断证据照常采集，审计里会留下被拒绝的调用。
            </p>
          </div>
        )}
      </span>

      <span className="composer__pill-wrap">
        <button
          type="button"
          className={open === "model" ? "composer__pill composer__pill--open" : "composer__pill"}
          aria-expanded={open === "model"}
          aria-haspopup="dialog"
          disabled={disabled}
          title="本会话使用的模型"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => toggle("model")}
        >
          <span className="composer__dot" style={{ background: "var(--accent-primary)" }} />
          {currentModel}
          <span className="composer__caret">▾</span>
        </button>
        {open === "model" && (
          <div
            className="composer__pop composer__pop--models"
            role="dialog"
            aria-label="选择模型"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="composer__pop-title">本会话模型</div>
            {modelGroups.length === 0 && (
              <p className="composer__pop-empty">尚未配置可用模型。请先在系统设置里启用一个 Provider。</p>
            )}
            {modelGroups.map((group) => (
              <div key={group.providerId} className="composer__pop-group">
                <div className="composer__pop-group-title">
                  {group.providerName}
                  {group.isDefault && <span className="composer__pop-badge">默认</span>}
                </div>
                {group.models.map((model) => {
                  const active = currentModel === model.id;
                  return (
                    <button
                      key={model.id}
                      type="button"
                      className={active ? "composer__option composer__option--active" : "composer__option"}
                      aria-pressed={active}
                      onClick={() => choose({ model: model.id })}
                    >
                      <span className="composer__option-title">
                        {model.label}
                        {active && <span className="composer__option-check">✓</span>}
                      </span>
                      {model.hint && <span className="composer__option-hint">{model.hint}</span>}
                    </button>
                  );
                })}
              </div>
            ))}
            {policy.model && (
              <button type="button" className="composer__pop-foot" onClick={() => choose({ model: null })}>
                恢复跟随系统默认（{defaultModel}）
              </button>
            )}
            {!modelExists && policy.model && (
              <p className="composer__pop-empty">当前模型已不在可用清单里，下一条消息可能调用失败。</p>
            )}
            <button type="button" className="composer__pop-foot" onClick={onOpenModelSettings}>
              管理 Provider 与模型 →
            </button>
          </div>
        )}
      </span>

      <span className="composer__spacer" />
      <span className="composer__hint">Enter 发送 · Shift+Enter 换行</span>
    </div>
  );
}
