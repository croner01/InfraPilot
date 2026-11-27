// 节点卡片里的文字截断（纯函数）。
//
// 旧实现直接 `label.slice(0, 14)`，K8s 名字常以 `-` 分隔，砍在中间很难认；
// 这里按像素宽度折行（最多两行），尽量在 `-` `.` 之后断开，末尾补省略号。

/** 估算单字符宽度：全角按 1 个字号，半角按 0.56 个字号（对 Inter/系统字体足够准）。 */
export function charWidth(ch: string, fontSize: number): number {
  return /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? fontSize : fontSize * 0.56;
}

export function textWidth(text: string, fontSize: number): number {
  let w = 0;
  for (const ch of text) w += charWidth(ch, fontSize);
  return w;
}

/**
 * 折行：返回至多 `maxLines` 行，最后一行放不下时以 `…` 结尾。
 * 只在必要时才截断，短名字原样返回单行。
 */
export function wrapLabel(label: string, maxWidth: number, fontSize: number, maxLines = 2): string[] {
  const text = label.trim();
  if (textWidth(text, fontSize) <= maxWidth) return [text];

  const lines: string[] = [];
  let rest = text;
  for (let line = 0; line < maxLines; line += 1) {
    const isLast = line === maxLines - 1;
    let acc = "";
    let i = 0;
    while (i < rest.length) {
      const next = acc + rest[i];
      const limit = isLast ? maxWidth - textWidth("…", fontSize) : maxWidth;
      if (textWidth(next, fontSize) > limit) break;
      acc = next;
      i += 1;
    }
    if (i >= rest.length) {
      lines.push(rest);
      return lines;
    }
    if (isLast) {
      // 尽量在 - . _ / 之后断开，读起来更像一个完整 token
      const cut = Math.max(acc.lastIndexOf("-"), acc.lastIndexOf("."), acc.lastIndexOf("_"), acc.lastIndexOf("/"));
      const head = cut > 2 ? acc.slice(0, cut + 1) : acc;
      lines.push(`${head}…`);
      return lines;
    }
    const cut = Math.max(acc.lastIndexOf("-"), acc.lastIndexOf("."), acc.lastIndexOf("_"), acc.lastIndexOf("/"));
    const useCut = cut > 2;
    lines.push(useCut ? acc.slice(0, cut + 1) : acc);
    rest = rest.slice(useCut ? cut + 1 : i);
    if (!rest) return lines;
  }
  return lines;
}
