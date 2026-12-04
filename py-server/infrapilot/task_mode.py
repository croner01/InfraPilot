"""任务模式判定 —— 决定本轮用「诊断协议」还是「通用任务协议」。

背景：产品最初只做故障诊断，系统提示词把角色、输出格式、终态全部钉死在 SRE 报告上。
用户拿它写文档/方案时，模型仍被要求输出【诊断计划】【反证检查】【根因分析结论】，
最后因为解析不到结论标记而落成 `closed`（显示「未出结论」）—— 看起来像失败。

判定策略（纯规则，不额外调 LLM：多一次模型调用就多一份延迟与不确定）：
1. 交付物动作优先：出现「整理成 / 写一份 / 导出 / 生成一份 / .docx」这类**明确要产出文件或文稿**
   的动词短语，直接判 general —— 哪怕句子里同时出现 pod / 日志（那是素材，不是要排查的对象）。
2. 诊断词优先于弱通用词：「pod 一直重启」判 diagnosis，不会被「文档」这类词抢走。
3. 无任何信号时沿用会话已判定的模式（同一会话内不来回跳）；再没有就按 diagnosis 兜底，
   保证升级后老会话、以及无法识别的短消息行为与之前完全一致。
4. 手动覆盖：`SessionPolicy.taskMode` 显式设为 diagnosis/general 时以它为准；
   环境变量 `INFRAPILOT_TASK_MODE=diagnosis-only` 是发布灰度开关（等价于回到 P0 之前的行为）。
"""

from __future__ import annotations

import os
from typing import Literal, Optional

TaskMode = Literal["diagnosis", "general"]

MODE_AUTO = "auto"

# 显式「要一份成品」的动作短语：命中即判 general（优先级高于诊断词）
_GENERAL_ACTIONS: tuple[str, ...] = (
    "写成",
    "写一份",
    "写一个文档",
    "写个",
    "写一段",
    "帮我写",
    "起草",
    "整理成",
    "汇总成",
    "总结成",
    "生成一份",
    "生成一个文档",
    "形成一份",
    "出一份",
    "做成一份",
    "导出",
    "转成",
    "翻译成",
    "润色",
    "排版",
    "写周报",
    "写日报",
    "写月报",
    ".docx",
    "word 文档",
    "word文档",
    "docx",
    "xlsx",
    "excel 表格",
    "ppt",
)

# 弱通用词：只在没有任何诊断词时生效
_GENERAL_WORDS: tuple[str, ...] = (
    "文档",
    "报告",
    "文稿",
    "说明书",
    "操作手册",
    "周报",
    "日报",
    "月报",
    "方案书",
    "代码",
    "脚本",
    "单元测试",
    "重构",
    "函数实现",
)

# 诊断词：出现即认为用户在处理线上问题（不追求穷举，只求常见问法不漏）
_DIAGNOSIS_WORDS: tuple[str, ...] = (
    "pod",
    "k8s",
    "kube",
    "kubernetes",
    "容器",
    "集群",
    "节点",
    "命名空间",
    "namespace",
    "deployment",
    "daemonset",
    "statefulset",
    "ingress",
    "svc",
    "告警",
    "重启",
    "崩溃",
    "crashloop",
    "oom",
    "oomkill",
    "内存溢出",
    "驱逐",
    "evicted",
    "探针",
    "健康检查",
    "事件",
    "日志",
    "根因",
    "排查",
    "诊断",
    "故障",
    "异常",
    "超时",
    "5xx",
    "502",
    "503",
    "504",
    "延迟",
    "丢包",
    "虚机",
    "虚拟机",
    "nova",
    "neutron",
    "ceph",
    "rbd",
    "磁盘",
    "pvc",
    "存储卷",
    "镜像",
    "rollout",
    "副本",
    "服务不可用",
    "etcd",
    "apiserver",
    "prometheus",
    "cpu 使用率",
    "内存占用",
)

# 追问：这类消息本身没有主题，重算相似度会把上一轮的领域技能全部丢掉
_FOLLOWUP_PATTERNS: tuple[str, ...] = (
    "继续",
    "接着",
    "然后呢",
    "还有呢",
    "展开",
    "详细说",
    "再说说",
    "往下",
    "下一步",
    "go on",
)

_FOLLOWUP_MAX_CHARS = 16
_FOLLOWUP_BARE_MAX_CHARS = 4


def _norm(text: str) -> str:
    return " ".join((text or "").lower().split())


def _contains_any(text: str, words: tuple[str, ...]) -> bool:
    return any(w in text for w in words)


def _count_hits(text: str, words: tuple[str, ...]) -> int:
    return sum(1 for w in words if w in text)


def classify(message: str) -> Optional[TaskMode]:
    """只根据消息内容判定；无明确信号时返回 None（由调用方决定沿用还是兜底）。"""
    text = _norm(message)
    if not text:
        return None
    # 1) 要成品的动作最明确，压过同时出现的诊断词
    if _contains_any(text, _GENERAL_ACTIONS):
        return "general"
    diagnosis = _count_hits(text, _DIAGNOSIS_WORDS)
    general = _count_hits(text, _GENERAL_WORDS)
    if diagnosis and diagnosis >= general:
        return "diagnosis"
    if general:
        return "general"
    return None


def is_followup(message: str) -> bool:
    """是否为「没有新主题的追问」，用于技能继承。"""
    text = _norm(message)
    if not text:
        return True
    if len(text) <= _FOLLOWUP_BARE_MAX_CHARS:
        return True
    return len(text) <= _FOLLOWUP_MAX_CHARS and _contains_any(text, _FOLLOWUP_PATTERNS)


def _env_forced_mode() -> Optional[TaskMode]:
    raw = (os.environ.get("INFRAPILOT_TASK_MODE") or "").strip().lower()
    if raw in ("diagnosis-only", "diagnosis_only", "diagnosis"):
        return "diagnosis"
    if raw == "general":
        return "general"
    return None


def resolve(session, message: str = "") -> TaskMode:
    """本轮生效模式：环境开关 > 会话手动覆盖 > 消息判定 > 会话粘性 > 兜底 diagnosis。"""
    forced = _env_forced_mode()
    if forced:
        return forced

    policy_mode = getattr(getattr(session, "policy", None), "taskMode", MODE_AUTO)
    if policy_mode in ("diagnosis", "general"):
        return policy_mode  # type: ignore[return-value]

    decided = classify(message)
    if decided:
        return decided
    previous = getattr(session, "resolvedTaskMode", None)
    if previous in ("diagnosis", "general"):
        return previous  # type: ignore[return-value]
    return "diagnosis"


def current(session) -> TaskMode:
    """已判定会话当前模式（不看新消息）—— 循环内部用，避免每轮重新猜。"""
    forced = _env_forced_mode()
    if forced:
        return forced
    policy_mode = getattr(getattr(session, "policy", None), "taskMode", MODE_AUTO)
    if policy_mode in ("diagnosis", "general"):
        return policy_mode  # type: ignore[return-value]
    previous = getattr(session, "resolvedTaskMode", None)
    if previous in ("diagnosis", "general"):
        return previous  # type: ignore[return-value]
    return "diagnosis"


def label(mode: str) -> str:
    return "通用任务" if mode == "general" else "故障诊断"
