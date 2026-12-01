/**
 * JSON 容错修复（T-M3-01，TDD §5.4「去注释/尾逗号修复」）。
 *
 * LLM 产出的指令 JSON 常见两类违规：`//` 与块注释（`/*` 开头）、尾逗号。
 * 修复必须字符串感知——注释符号与形如尾逗号的序列可能出现在字符串字面量内
 * （如 {"label": "翻查 // 书桌"}），盲目正则会误伤内容（TC-FR-05-002）。
 * 修复是尽力而为：不可修复的输入原样返回，由 JSON.parse 报 parse-error。
 */
export function repairJson(src: string): string {
  const out = stripCommentsAndTrailingCommas(src);
  return trimTrailingContent(out);
}

/**
 * 剥掉「合法 JSON 之后多出来的内容」（2026-11-03 真实模型实测）。
 *
 * **为什么需要这一层**：真实模型经常在一个指令块里写完 JSON 后**又补一段说明**
 * （或把两个 JSON 挤在一起）。`JSON.parse` 对这种输入报的是
 * `Unexpected non-whitespace character after JSON at position N (line 2 column 1)`
 * —— 这条报错的含义很明确：**前面已经是一个完整合法的 JSON 值，后面还有东西**。
 * 注释剥离修不了它（说明文字不是注释），尾逗号修复也修不了它 ⇒ 整块作废，
 * **同回合的指令一条都没执行**（叙事照常播出，但检定/伤害/状态全丢）。
 *
 * **只取第一个完整 JSON 值**：这正是「一个指令块 = 一个指令」的本意。
 * 若模型把两个 JSON 挤在一块（`{...}{...}`），取第一个既符合协议语义，
 * 也避免了「第二个块被静默丢掉且没人知道」。
 *
 * **边界**：找不到完整值时**原样返回**（交给 JSON.parse 报错并留档）——
 * 修复层不猜内容，也不静默产出半个 JSON。
 */
function trimTrailingContent(src: string): string {
  // 整串已经能解析 ⇒ 不动它（保证「合法 JSON 原样通过」这条幂等约定）
  try {
    JSON.parse(src);
    return src;
  } catch {
    // 继续走下面的「找第一个完整 JSON 值」
  }

  const end = endOfFirstJsonValue(src);
  if (end <= 0) return src;
  return src.slice(0, end);
}

/**
 * 找出 src 里**第一个完整 JSON 值**的结束位置（不含尾随空白）。
 *
 * 用「逐字符扫描 + 深度计数」而不是正则：JSON 里的字符串可能含 `{`/`}`/`[`/`]`
 * （如 label: "撬开锁扣}"），正则会在字符串内部误判边界。
 * 字符串感知是必须的——与本文件其余部分同口径。
 *
 * @returns 结束下标（不含）；找不到完整值时返回 -1
 */
function endOfFirstJsonValue(src: string): number {
  let i = 0;
  // 跳过前导空白
  while (i < src.length && /\s/.test(src[i] as string)) i += 1;

  let depth = 0;
  let inString = false;
  let started = false;

  for (; i < src.length; i += 1) {
    const ch = src[i] as string;

    if (inString) {
      if (ch === '\\') {
        i += 1; // 转义序列整体跳过（i += 1 后再 +1）
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') {
      inString = true;
      started = true;
      continue;
    }

    if (ch === '{' || ch === '[') {
      depth += 1;
      started = true;
      continue;
    }

    if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
      // depth < 0 ⇒ 多了收尾符，不是合法开头，直接放弃
      if (depth < 0) return -1;
      continue;
    }
  }

  // 没闭合 ⇒ 不是完整值
  void started;
  return -1;
}

/**
 * 剥掉注释与尾逗号（字符串感知）。
 *
 * 单独拆出来是因为 `trimTrailingContent` 要在**剥离之后**再取第一个 JSON 值
 * （先剥注释，块里的说明性注释才不会把 JSON 值截断在错误的位置）。
 */
function stripCommentsAndTrailingCommas(src: string): string {
  let out = '';
  let i = 0;
  let inString = false;

  while (i < src.length) {
    const ch = src[i] as string;

    if (inString) {
      out += ch;
      if (ch === '\\') {
        // 转义序列原样保留（含 \"，防止提前出串）
        if (i + 1 < src.length) out += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    // 行注释：吞到行尾（换行符本身保留）
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }

    // 块注释：吞到 */（未闭合则吞到末尾）
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i = Math.min(i + 2, src.length);
      continue;
    }

    // 尾逗号：后瞻跳过空白后为 } 或 ] 则丢弃
    if (ch === ',') {
      let j = i + 1;
      while (j < src.length && /\s/.test(src[j] as string)) j += 1;
      if (src[j] === '}' || src[j] === ']') {
        i += 1;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}
