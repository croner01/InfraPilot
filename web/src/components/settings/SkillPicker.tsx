import { useEffect, useState } from "react";
import { listSkills, type SkillPackageInfo } from "../../lib/api.js";

type Notify = (msg: string, type?: "error" | "success") => void;

interface SkillPickerProps {
  value: string[];
  onChange: (next: string[]) => void;
  notify: Notify;
}

/**
 * 定时任务的技能选择器。
 *
 * 不选 = 走自动召回（和对话里一样，按 prompt 字面相似度挑技能）；
 * 选了 = 这些技能在该任务的每次执行中独占本轮选择，不会被自动召回冲掉。
 * 这解决了「任务明明配了技能却像没配」的老问题（后端此前存了字段但没人读）。
 */
export function SkillPicker({ value, onChange, notify }: SkillPickerProps) {
  const [skills, setSkills] = useState<SkillPackageInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    listSkills((err) => notify(err.message))
      .then((res) => {
        if (res) setSkills(res.skills.filter((s) => s.enabled));
      })
      .finally(() => setLoading(false));
  }, [notify]);

  const toggle = (name: string) => {
    onChange(value.includes(name) ? value.filter((n) => n !== name) : [...value, name]);
  };

  const summary =
    value.length === 0 ? "不指定（按指令自动匹配技能）" : `已指定 ${value.length} 个：${value.join("、")}`;

  return (
    <div className="field">
      <span className="field__label">技能</span>
      <div className="skill-picker">
        <button type="button" className="btn btn--sm btn--secondary" onClick={() => setOpen((v) => !v)}>
          {open ? "收起技能列表" : "选择技能"}
        </button>
        <span className="skill-picker__summary">{summary}</span>
      </div>
      {open && (
        <div className="skill-picker__list">
          {loading && <div className="settings-hint">加载技能…</div>}
          {!loading && skills.length === 0 && (
            <div className="settings-hint">还没有已启用的技能：先到「技能管理」安装并启用。</div>
          )}
          {skills.map((s) => (
            <label key={s.name} className="checkbox skill-picker__item" title={s.description}>
              <input type="checkbox" checked={value.includes(s.name)} onChange={() => toggle(s.name)} />
              <span>{s.name}</span>
            </label>
          ))}
          {value.length > 0 && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => onChange([])}>
              清空，改为自动匹配
            </button>
          )}
        </div>
      )}
    </div>
  );
}
