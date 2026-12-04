"""代码沙箱 —— 在独立 K8s Job 里跑用户/模型给的代码（P3）。

**为什么不复用 `interpreter.run_python`**：那个沙箱是进程内的审计钩子（禁子进程、禁网、
禁 ctypes），够用来算个数、解析一段 JSON，但装不了依赖、跑不了构建、起不了测试，
「开发一个新工具」这类任务完全做不了。真正的隔离必须换一个执行环境。

**形态**：每次执行 → ConfigMap 装代码 + 一次性 Job 执行 + 收日志 + 立即删除。
刻意做成 Job 而不是常驻 Pod，是为了让「执行环境」跟着任务生灭，跑完连痕迹都不留。

安全边界（缺一不可，改动时逐条确认）：
1. **默认关闭**：`INFRAPILOT_SANDBOX_ENABLED=1` 才挂进工具面，否则模型看不到也调不到；
2. **强制审批**：risk=high + mutating=True，任何一次执行都要人工点通过；
3. **资源天花板**：CPU/内存 limit、`activeDeadlineSeconds`、`backoffLimit=0`（不重试）；
4. **不挂 SA token**：`automountServiceAccountToken=False`，容器内拿不到任何集群凭据；
5. **非 root**：`runAsNonRoot` + 固定 uid，根文件系统只读（脚本从只读 ConfigMap 来）；
6. **默认断网**：配套的 NetworkPolicy 拒绝沙箱 Pod 的所有出网（见 k8s-manifests）；
7. **工作区隔离**：代码走 ConfigMap 注入，不回挂业务持久卷，产出只从日志回收。

已知取舍：沙箱里拿不到会话工作区的文件（要挂同一块 PVC 才能共享），需要在沙箱内用的
输入请直接写进代码；产出以 stdout 为准，同时落一份日志到会话工作区便于下载。
"""

from __future__ import annotations

import asyncio
import os
import time
from typing import Any, Optional

from .. import workdir
from ..models import ToolDef, ToolExecutionResult

TOOLS: list[ToolDef] = [
    ToolDef(
        name="run",
        skill="sandbox",
        risk="high",
        mutating=True,
        description=(
            "在隔离的一次性容器里执行 Python 或 Shell 代码（无集群凭据、非 root、只读根盘，"
            "有 CPU/内存/时长上限），返回 stdout/stderr/退出码，并把完整日志写入会话工作区。"
            "适合：算数据、验证代码片段、跑一个小脚本、生成文件内容。"
            "不适合：访问集群资源（用 k8s/linux 技能）、需要出网下载依赖。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "code": {"type": "string", "description": "要执行的代码正文，上限 64KB"},
                "language": {
                    "type": "string",
                    "enum": ["python", "shell"],
                    "description": "python（默认）或 shell",
                },
                "timeout_seconds": {
                    "type": "number",
                    "description": "执行超时，默认 30 秒，上限 120 秒",
                },
                "title": {"type": "string", "description": "可选，给这次执行起个名字（用于日志文件名）"},
            },
            "required": ["code"],
            "additionalProperties": False,
        },
    ),
]

# 隔离实测结果：NetworkPolicy 是否真的生效取决于集群 CNI（k3s --docker 环境不生效），
# 所以不能靠「配置了就假设安全」，要在启动后真跑一次探针，把事实记下来。
_ISOLATION: dict[str, Any] = {
    "checked": False,
    "networkBlocked": None,
    "internetReachable": None,
    "checkedAt": None,
    "error": None,
    # 探针原始输出：结论对不上时唯一的排查依据，别只留一个布尔值
    "stdout": None,
}

# 探针要区分「策略拦住了」和「这里本来就没出网」：
# 连 1.1.1.1 失败可能只是集群无外网，连集群内 Service 失败才是策略真的生效。
# 所以主判据用 in-cluster 的 kubernetes Service（沙箱里既然没有 SA token，
# 能连上 API 端口本身就说明网络没被拦）。
_PROBE_CODE = """import os, socket

def probe(host, port, label):
    try:
        socket.create_connection((host, port), timeout=4)
        print(label + "-OPEN")
    except Exception:
        print(label + "-BLOCKED")

host = os.environ.get("KUBERNETES_SERVICE_HOST") or ""
port = int(os.environ.get("KUBERNETES_SERVICE_PORT") or "443")
if host:
    probe(host, port, "CLUSTER")
else:
    print("CLUSTER-UNKNOWN")
probe("1.1.1.1", 80, "INTERNET")
"""

_MAX_CODE_BYTES = 64 * 1024
_MAX_TIMEOUT = 120
_DEFAULT_TIMEOUT = 30
_POLL_INTERVAL = 1.5
_LABEL_SELECTOR = "infrapilot.io/sandbox=true"


def is_enabled() -> bool:
    return os.environ.get("INFRAPILOT_SANDBOX_ENABLED", "").strip().lower() in ("1", "true", "yes", "on")


def _namespace() -> str:
    return os.environ.get("INFRAPILOT_SANDBOX_NAMESPACE") or "infrapilot"


def _image() -> str:
    return os.environ.get("INFRAPILOT_SANDBOX_IMAGE", "").strip()


def _limits() -> tuple[str, str]:
    cpu = os.environ.get("INFRAPILOT_SANDBOX_CPU") or "500m"
    mem = os.environ.get("INFRAPILOT_SANDBOX_MEMORY") or "512Mi"
    return cpu, mem


def _slug(raw: str) -> str:
    keep = [c for c in str(raw or "") if c.isalnum() or c in ("-", "_")]
    return ("".join(keep) or "run")[:32]


def _clients() -> tuple[Any, Any]:
    """返回 (CoreV1Api, BatchV1Api)。配置加载复用 k8s_clusters 的探测顺序。"""
    from kubernetes import client as k8s_client

    from .. import k8s_clusters

    k8s_clusters.ensure_config()
    return k8s_client.CoreV1Api(), k8s_client.BatchV1Api()


def _build_job(name: str, language: str, deadline: int, session_id: Optional[str]) -> Any:
    from kubernetes import client as k8s_client

    cpu, mem = _limits()
    command = ["python3", "/work/script.py"] if language == "python" else ["/bin/sh", "/work/script.sh"]
    labels = {
        "app": "infrapilot-sandbox",
        "infrapilot.io/sandbox": "true",
        "infrapilot.io/job": name,
    }
    if session_id:
        labels["infrapilot.io/session"] = _slug(session_id)
    container = k8s_client.V1Container(
        name="runner",
        image=_image(),
        image_pull_policy="IfNotPresent",
        command=command,
        working_dir="/tmp",
        # 根文件系统只读：脚本在 /work（ConfigMap，只读），可写目录只有 emptyDir
        security_context=k8s_client.V1SecurityContext(
            run_as_non_root=True,
            run_as_user=65534,
            run_as_group=65534,
            allow_privilege_escalation=False,
            read_only_root_filesystem=True,
            capabilities=k8s_client.V1Capabilities(drop=["ALL"]),
        ),
        resources=k8s_client.V1ResourceRequirements(
            limits={"cpu": cpu, "memory": mem},
            requests={"cpu": "100m", "memory": "128Mi"},
        ),
        volume_mounts=[
            k8s_client.V1VolumeMount(name="script", mount_path="/work", read_only=True),
            k8s_client.V1VolumeMount(name="tmp", mount_path="/tmp"),
        ],
    )
    pod_spec = k8s_client.V1PodSpec(
        containers=[container],
        restart_policy="Never",
        # 容器内不注入服务账号令牌：沙箱里不能有任何集群凭据
        automount_service_account_token=False,
        active_deadline_seconds=deadline,
        volumes=[
            k8s_client.V1Volume(
                name="script",
                config_map=k8s_client.V1ConfigMapVolumeSource(name=name, default_mode=0o444),
            ),
            k8s_client.V1Volume(name="tmp", empty_dir=k8s_client.V1EmptyDirVolumeSource(size_limit="64Mi")),
        ],
    )
    return k8s_client.V1Job(
        api_version="batch/v1",
        kind="Job",
        metadata=k8s_client.V1ObjectMeta(name=name, labels=labels),
        spec=k8s_client.V1JobSpec(
            backoff_limit=0,  # 失败不重试：重跑同一份代码只会重复消耗资源
            active_deadline_seconds=deadline,
            ttl_seconds_after_finished=600,
            template=k8s_client.V1PodTemplateSpec(
                metadata=k8s_client.V1ObjectMeta(labels=labels),
                spec=pod_spec,
            ),
        ),
    )


def _job_state(batch: Any, core: Any, name: str) -> tuple[str, Optional[str]]:
    """-> (状态, 失败原因)。状态取 pending / succeeded / failed。"""
    job = batch.read_namespaced_job_status(name, _namespace())
    status = job.status
    if status.succeeded:
        return "succeeded", None
    if status.failed:
        reason = None
        for cond in status.conditions or []:
            if cond.type == "Failed":
                reason = cond.reason or cond.message
        return "failed", reason
    # 超时被杀时 Job 可能还没标记 failed，先看 Pod 的 phase
    try:
        pods = core.list_namespaced_pod(_namespace(), label_selector=f"job-name={name}")
        for pod in pods.items:
            if pod.status and pod.status.phase in ("Failed", "Succeeded"):
                return ("failed" if pod.status.phase == "Failed" else "succeeded"), pod.status.reason
    except Exception:  # noqa: BLE001 - Pod 查询失败不该让整个等待流程炸掉
        pass
    return "running", None


def _collect_logs(core: Any, name: str) -> str:
    try:
        pods = core.list_namespaced_pod(_namespace(), label_selector=f"job-name={name}")
    except Exception as err:  # noqa: BLE001
        return f"(读取沙箱 Pod 失败: {err})"
    chunks: list[str] = []
    for pod in pods.items or []:
        try:
            chunks.append(core.read_namespaced_pod_log(pod.metadata.name, _namespace(), tail_lines=2000))
        except Exception as err:  # noqa: BLE001
            chunks.append(f"(读取 {pod.metadata.name} 日志失败: {err})")
    return "\n".join(chunk for chunk in chunks if chunk)


def _cleanup(batch: Any, core: Any, name: str) -> None:
    try:
        batch.delete_namespaced_job(name, _namespace(), propagation_policy="Background")
    except Exception:  # noqa: BLE001 - 清理失败不该覆盖真实执行结果
        pass
    try:
        core.delete_namespaced_config_map(name, _namespace())
    except Exception:  # noqa: BLE001
        pass


def _save_log(session_id: Optional[str], title: str, body: str) -> tuple[str, str]:
    """把完整日志落进会话工作区，返回 (相对路径, 绝对路径)。失败时返回空串，不影响结果。"""
    try:
        root = workdir.session_dir(session_id)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        target = root / f"sandbox-{stamp}-{_slug(title)}.log"
        target.write_text(body, encoding="utf-8")
        return str(target.relative_to(root)), str(target)
    except Exception:  # noqa: BLE001
        return "", ""


def _run_job_blocking(
    name: str,
    code: str,
    script_key: str,
    language: str,
    deadline: int,
    session_id: Optional[str],
) -> tuple[str, Optional[str], str]:
    """创建 ConfigMap/Job → 轮询到结束 → 收日志 → 清理。全程同步，由 to_thread 调用。"""
    from kubernetes import client as k8s_client

    core, batch = _clients()
    try:
        core.create_namespaced_config_map(
            _namespace(),
            k8s_client.V1ConfigMap(
                metadata=k8s_client.V1ObjectMeta(name=name, labels={"infrapilot.io/sandbox": "true"}),
                data={script_key: code},
            ),
        )
        batch.create_namespaced_job(_namespace(), _build_job(name, language, deadline, session_id))
    except Exception:
        _cleanup_or_ignore(name)
        raise

    state, reason = "running", None
    try:
        waited = 0.0
        while waited < deadline + 15:
            state, reason = _job_state(batch, core, name)
            if state in ("succeeded", "failed"):
                break
            time.sleep(_POLL_INTERVAL)
            waited += _POLL_INTERVAL
        logs = _collect_logs(core, name)
    finally:
        _cleanup(batch, core, name)
    return state, reason, logs


async def execute(tool: str, args: dict[str, Any]) -> ToolExecutionResult:
    start = time.time()

    def _fail(message: str) -> ToolExecutionResult:
        return ToolExecutionResult(success=False, error=message, durationMs=int((time.time() - start) * 1000))

    if tool != "run":
        return _fail(f"未知的sandbox工具: {tool}")
    if not is_enabled():
        return _fail("代码沙箱未启用：需要服务端设置 INFRAPILOT_SANDBOX_ENABLED=1（管理员开关）")
    image = _image()
    if not image:
        return _fail("代码沙箱镜像未配置：需要设置 INFRAPILOT_SANDBOX_IMAGE")

    code = str(args.get("code") or "")
    if not code.strip():
        return _fail("code 不能为空")
    if len(code.encode("utf-8")) > _MAX_CODE_BYTES:
        return _fail(f"代码超过 {_MAX_CODE_BYTES // 1024}KB 上限，请拆分后再执行")

    language = str(args.get("language") or "python").lower()
    if language not in ("python", "shell"):
        return _fail("language 只能是 python / shell")

    try:
        timeout = int(args.get("timeout_seconds") or _DEFAULT_TIMEOUT)
    except (TypeError, ValueError):
        timeout = _DEFAULT_TIMEOUT
    timeout = max(5, min(_MAX_TIMEOUT, timeout))
    deadline = timeout + 10  # 给调度与镜像启动留余量，真正的执行上限仍是 timeout

    title = str(args.get("title") or "run")
    from .. import session_ctx

    session_id = session_ctx.current_session_id()
    name = f"sbx-{_slug(session_id or 'anon')[:12]}-{int(time.time()) % 100000}"
    script_key = "script.py" if language == "python" else "script.sh"

    # K8s 客户端是同步阻塞的，轮询还要 sleep 到几十秒。直接在协程里跑会把整个事件循环
    # 卡住 —— 期间健康检查没响应，Pod 会被 liveness 探针重启，执行到一半的沙箱就断了。
    # 所以粗暴但正确：整段放到线程里跑。
    try:
        state, reason, logs = await asyncio.to_thread(
            _run_job_blocking, name, code, script_key, language, deadline, session_id
        )
    except Exception as err:  # noqa: BLE001 - 创建失败通常是没有 RBAC 或镜像拉不到
        return _fail(f"沙箱启动失败: {err}")

    rel_path, abs_path = _save_log(session_id, title, logs)
    success = state == "succeeded"
    error = None if success else (reason or f"沙箱执行未成功（状态: {state}），可能是超时（{timeout}s）或代码异常")
    data: dict[str, Any] = {
        "stdout": logs,
        "language": language,
        "state": state,
        "timeoutSeconds": timeout,
    }
    if abs_path:
        # artifacts 认 output_path，自动登记到会话产物，用户可直接下载
        data["output_path"] = abs_path
        data["path"] = rel_path
    return ToolExecutionResult(
        success=success,
        error=error,
        stdout=logs,
        data=data,
        durationMs=int((time.time() - start) * 1000),
    )


def isolation_status() -> dict[str, Any]:
    """启动探针记录的事实：沙箱能不能出网。None 表示还没测过。"""
    return dict(_ISOLATION)


async def probe_isolation() -> dict[str, Any]:
    """真跑一次沙箱，测「能不能连外网」。只在启用时由启动流程触发一次。

    这是唯一可信的判断方式：NetworkPolicy 写对了不代表 CNI 会执行它。
    """
    from ..util import now_iso

    if not is_enabled() or not _image():
        _ISOLATION.update({"checked": False, "error": "沙箱未启用或未配置镜像"})
        return isolation_status()
    try:
        result = await execute("run", {"code": _PROBE_CODE, "timeout_seconds": 20, "title": "isolation-probe"})
    except Exception as err:  # noqa: BLE001 - 探针失败不该影响服务
        _ISOLATION.update({"checked": True, "networkBlocked": None, "checkedAt": now_iso(), "error": str(err)})
        return isolation_status()

    stdout = result.stdout or ""
    # 主判据：集群内 Service 连不上 → 策略生效；连得上 → 策略没被执行。
    if "CLUSTER-BLOCKED" in stdout:
        blocked: Optional[bool] = True
    elif "CLUSTER-OPEN" in stdout:
        blocked = False
    else:
        blocked = None
    _ISOLATION.update(
        {
            "checked": True,
            "networkBlocked": blocked,
            "internetReachable": ("INTERNET-OPEN" in stdout) if "INTERNET-" in stdout else None,
            "checkedAt": now_iso(),
            "stdout": (stdout or "")[:2000],
            "error": None if result.success else (result.error or "探针执行失败"),
        }
    )
    return isolation_status()


def _cleanup_or_ignore(name: str) -> None:
    """启动半途失败时尽力清掉可能已创建的 ConfigMap。"""
    try:
        core, batch = _clients()
        _cleanup(batch, core, name)
    except Exception:  # noqa: BLE001
        pass
