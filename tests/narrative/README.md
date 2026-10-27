# 叙事质量回归（M14 / T-M14-09）

真实 provider 跑固定剧本，产出**可复现的采样参数 + 半自动指标 + 待人工打分的表**。

## 为什么不进 `pnpm verify`

它要真实网关、要花钱、结果有随机性。CI 里跑这个会假红也会烧钱，所以它是
**人工发起的评估工具**，不是门禁。门禁里跑的是 `tests/golden`（确定性快照）。

## 用法

服务端需先启动，且 `data/config.yaml` 指向真实 provider（key 走 `AIDLE_LLM_KEY`）：

```bash
node tests/narrative/run.mjs --script lmop-trail --samples 1
node tests/narrative/run.mjs --script phandalin-town --samples 2
node tests/narrative/run.mjs --script lmop-trail --samples 1 --out 00.development/notes/我的评估.md
```

可选参数：`--module <module-id>`（默认 `lost-mine-of-phandelver-5e`）、
`--out <path>`（默认写到 `tests/narrative/reports/`）。

## 剧本格式

`scripts/*.jsonl`，一行一步：

```json
{"id":"t1","role":"ic","text":"我们上前查看那两匹死马。"}
```

写剧本的要点：

- 覆盖**该检定的动作**（搜索、潜行、说服、攻击）——不然测不出「KP 会不会代判」；
- 故意放一两次**等待类发言**（「等」「继续」）——测停滞推进；
- 故意放**重复发言**——测反模板化；
- 跨幕移动（从路上到镇上）——测幕推进与 `narrative` 指令。

## 半自动指标（机器算）

| 指标 | 含义 | 期望 |
|---|---|---|
| 检定触发轮次 | 有检定的轮 / 总轮 | 有对抗的轮次都该有 |
| 收尾逐字重复 | 相邻两段收尾完全相同 | **0** |
| 疑问式收尾占比 | 以「你想怎么做」收尾的比例 | 越低越好（≤0.3） |
| 状态板 version 前→后 | KP 有没有真的写状态板 | **必须增长**（G-M14） |
| facts 数 前→后 | 关键事实是否沉淀 | 增长 |
| 叙事进度 | KP 声明到哪一幕/节点 | 非 null 即说明有推进 |

## 人工评分（必须人来填）

报告里留了四行空表：引导质量、检定合理性、重复度、叙事漂移，各 1–5 分。

> **这不是形式主义**：G-M14 门禁写着「用户主观复评『引导是否足够』= 满意，
> 必须由用户确认，**不能由 AI 自评**」。这个问题的原始诉求就是「KP 带得够不够好」，
> 只有真的坐在桌边的人能回答。
