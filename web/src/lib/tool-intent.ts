/**
 * 工具调用的“人话”意图文案。
 *
 * 诊断会话里给用户看的是「在做什么」，不是函数名。这里只做展示层翻译：
 * 未覆盖的工具返回 null，界面继续用原始签名兜底，绝不猜一个像样的动词。
 */

const TOOL_INTENTS: Record<string, string> = {
  'k8s.list_pods': '查看 Pod 列表',
  'k8s.read_pod': '查看 Pod 详情',
  'k8s.get_pod_status': '查看 Pod 状态',
  'k8s.describe_pod': '查看 Pod 详情',
  'k8s.get_endpoints': '查看 Service 端点',
  'k8s.list_deployments': '查看 Deployment 列表',
  'k8s.list_nodes': '查看节点列表',
  'k8s.get_resource_metrics': '查看资源指标',
  'elk.search_logs': '检索日志',
  'k8s.list_events_for_pod': '查看 Pod 事件',
  'k8s.top_nodes': '查看节点负载',
  'k8s.top_pods': '查看 Pod 资源占用',
  'k8s.get_node': '查看节点状态',
  'k8s.get_deployment': '查看 Deployment',
  'k8s.read_pod_logs': '拉取 Pod 日志',
  'k8s.exec_pod_command': '在容器内执行命令',
  'k8s.patch_deployment_memory_limit': '调整内存 limit',
  'k8s.delete_pod': '重建 Pod',
  'linux.run_command': '在主机执行诊断命令',
  'linux.execute': '在主机执行命令',
  'linux.execute_on_host': '在主机执行命令',
  'linux.run': '在主机执行命令',
  'elk.search': '检索日志',
  'prom.prom_instant_query': '查询实时指标',
  'prom.prom_range_query': '查询指标趋势',
  'prom.prom_label_values': '查看指标标签',
  'trace.find_traces': '查找调用链',
  'trace.get_trace': '查看调用链详情',
  'trace.list_services': '查看服务列表',
  'trace.get_dependencies': '查看服务依赖',
  'openstack.openstack_request': '查询 OpenStack',
  'clickhouse.execute': '查询 ClickHouse',
  'knowledge.search_similar_cases': '检索相似案例',
  'knowledge.read_reference': '读取参考资料',
  'interpreter.run_python': '运行分析脚本',
  'topology.execute': '查询服务拓扑',
}

function splitTitle(title: string): { skill: string; tool: string } | null {
  const match = /^([\w-]+)\.([\w-]+)/.exec(title.trim())
  if (!match) return null
  return { skill: match[1], tool: match[2] }
}

/** 已知工具返回意图文案，未知工具返回 null（由界面回退到原始签名） */
export function intentForTitle(title: string): string | null {
  const parts = splitTitle(title)
  if (!parts) return null
  return TOOL_INTENTS[`${parts.skill}.${parts.tool}`] ?? null
}

/** 从 `k8s.list_pods()` 中取出工具名，用于折叠组的意图去重 */
export function toolNameFromTitle(title: string): string {
  const parts = splitTitle(title)
  return parts ? parts.tool : title
}
