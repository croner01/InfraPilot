/** 文件类展示的纯函数：大小格式化、附件角标。单独放这里便于直接测。 */

/** 小于 100 保留一位小数，但去掉 ".0"：12.4 MB 有信息量，30.0 MB 只是噪音。 */
function trim(n: number): string {
  if (n >= 100) return String(Math.round(n));
  return n.toFixed(1).replace(/\.0$/, "");
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${trim(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${trim(mb)} MB`;
  return `${trim(mb / 1024)} GB`;
}

const BY_EXT: Record<string, string> = {
  pcap: "PCAP",
  pcapng: "PCAP",
  cap: "PCAP",
  doc: "DOC",
  docx: "DOC",
  pdf: "PDF",
  xls: "XLS",
  xlsx: "XLS",
  xlsm: "XLS",
  csv: "CSV",
  tsv: "CSV",
  zip: "ZIP",
  tar: "TAR",
  gz: "GZ",
  md: "MD",
  log: "LOG",
  json: "JSON",
  yaml: "YAML",
  yml: "YAML",
  xml: "XML",
  txt: "TXT",
};

const BY_KIND: Record<string, string> = {
  capture: "PCAP",
  table: "XLS",
  document: "DOC",
  text: "TXT",
  image: "IMG",
  archive: "ZIP",
  binary: "BIN",
};

/** 角标文字：先看扩展名（更具体），再退回类型。 */
export function attachmentBadge(name: string, kind: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (ext && BY_EXT[ext]) return BY_EXT[ext];
  return BY_KIND[kind] ?? "FILE";
}
