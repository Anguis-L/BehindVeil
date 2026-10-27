# 模组作者指南

> 写给**做模组包**的人：什么字段真的会进 LLM 的 prompt，什么字段只是摆设。
>
> 这份文档的存在理由是一次真实的坑（E-12/E-13）：作者在模组包里写了
> `data.scenario` 和 `init-state.opening`，跑起来发现 KP 完全没反应——
> 因为管线从来没读那两个字段。**写了不等于生效**，所以这里逐条标注。

## 1. 模组包结构

```
data/modules/<module-id>/
  manifest.json      # 元信息 + 指向三件套
  kp-card.json       # chara_card_v3，KP 的人格与规则
  worldbook.json     # 关键词触发的设定条目
  init-state.json    # 开场场景、已确立事实、开场引导
  assets/            # 可选：地图与角色图
    assets.json
```

`manifest.id` 必须等于目录名。装载 = 校验通过，没有「导入」动作。

## 2. KP 卡：哪些字段进 prompt

| 字段 | 进 prompt | 说明 |
|---|---|---|
| `data.description` | ✅ | **KP 人格的唯一来源**，认真写 |
| `data.scenario` | ❌ | 不消费。场景请写 `init-state.scene` |
| `data.first_mes` | ❌ | 仅前端展示开场，不进 KP 上下文 |
| `data.mes_example` | ❌ | 不消费。要教格式请靠 `extensions.aidle.narrative.duties` |
| `data.character_book` | ❌ | 卡内嵌世界书不消费，请用独立 `worldbook.json` |
| `extensions.aidle.rulebook` | ✅ | 决定规则速查与判定（coc7 / dnd5e / generic） |
| `extensions.aidle.genericRule` | ✅ | generic 专用判定配置 |
| `extensions.aidle.narrative` | ✅ | M14 叙事引导，见下节 |

## 3. 叙事引导（`extensions.aidle.narrative`）

可选字段。**不填 = 行为等同 v3.0**（KP 只靠最近几条消息推进）。填了之后，
每轮会注入「当前幕 + 当前节点 + 目标 + 剩余节点 + 建议检定」。

```jsonc
{
  "duties": ["每幕至少推进一个节点"],          // 行为约束，逐条注入
  "acts": [                                    // 幕，按推进顺序
    { "id": "act-1", "title": "第一幕·地精之箭",
      "goal": "让队伍发现雇主被劫", "exitCriteria": "救出西尔达" }
  ],
  "beats": [                                   // 节点，挂在幕下
    { "id": "b-ambush", "actId": "act-1",
      "title": "路上的死马", "goal": "让玩家发现埋伏",
      "triggerHints": ["查看死马"],            // 何时算进入本节点
      "checkHints": ["察觉埋伏"],              // 这里该请求什么检定
      "onEnterHint": "先给画面，别急着开打",
      "adviseCheck": true }
  ],
  "styleGuards": { "forbidOptionListEnding": true, "repeatWindow": 3 },
  "opening": "开场先让每位玩家介绍角色，然后…"
}
```

要点：

- **`beats[].actId` 必须指向存在的 act**，装载校验会拒（这是最常见的笔误）。
- **只注入当前幕与当前节点**，不会把整份 acts/beats 倒进 prompt。所以节点写得细
  不会撑爆上下文，但 `goal` 要一句话说清。
- `checkHints` 写「何时该检定 + 检定什么」，**不要写 DC 结论**——DC 由 KP 按情境定，
  数值永远由服务端掷。
- 一份只写 `acts` 不写 `beats` 的模组也能用（只有幕级引导）。

### 谁推进幕/节点

**KP 自己声明**（通过 `narrative` 指令带 `actId`/`beatId`），服务端记账，
Host 可在控制台看到并可一键回滚最近一次。不需要你在模组里写任何推进逻辑。

## 4. 世界书：两类召回

条目默认靠**关键词**命中（扫最近 `scanDepth` 条消息）。M14 起多了一条轴：

```jsonc
{
  "uid": 7,
  "key": ["账本"],
  "content": "巴瑟恩货栈的账本记录了…",
  "extensions": {
    "kpOnly": true,          // 模组真相：注入 KP，不出现在玩家可见输出
    "acts": ["act-2"],       // 进入这些幕/节点就主动注入，不依赖关键词
    "guide": true            // 引导型：KP 应据此设计可玩场面，而非念资料
  }
}
```

什么时候用 `acts`：**条件是「玩家走到某处才该知道」的条目**。这类条目靠关键词
召回经常漏（玩家不会凭空说出还没见过的名词）。标注归属幕后，进入那一幕即注入。

## 5. init-state：开场

| 字段 | 效果 |
|---|---|
| `scene.name/time/publicDesc` | 注入状态板，玩家与 KP 都看得到 |
| `facts[]` | 已确立事实，注入 system，**不受历史裁剪影响** |
| `opening` | 开场引导。M14 起自动并入 `narrative.opening` 并在会话未进幕时注入 |

`facts` 是这个系统里唯一的**永久记忆**：历史窗口（默认 40 条）会滚出去，facts 不会。
把「必须记住的关键线索」写进 facts 或让 KP 用 `narrative` 指令追加。

## 6. 自检清单

投稿前对一遍：

- [ ] `manifest.id` 与目录名一致
- [ ] KP 卡 `description` 写得像在交代一个人怎么带团，而不是形容词堆砌
- [ ] `narrative.beats[].actId` 全部指向存在的 act
- [ ] 每幕至少一个 beat 带 `checkHints`
- [ ] 条件型世界书条目标了 `acts`
- [ ] `init-state.facts` 至少 3 条，且是「已经发生的事」而不是设定说明
- [ ] `init-state.opening` 写清「从哪里开始、先给玩家什么画面」
