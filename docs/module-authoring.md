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
  battlemaps.json    # 可选：模组自带的战术地图预设
  monster-cards/     # 可选：模组自带的怪物卡（每张一文件）
    goblin.json
    young-green-dragon.json
```

`manifest.id` 必须等于目录名。装载 = 校验通过，没有「导入」动作。

### 可选的 `monster-cards/` 目录（M25 / P2-5）

**为什么需要它**：运行期卡库 `data/monster-cards/` **不在版本库里**（`data/` 整个被 gitignore）。
模组如果不自带怪物卡，别人 clone 下来装好模组后**卡库是空的**——Host 打开战术地图只会看到
「卡库还没有怪物卡」，**一只怪都放不出来**，模组里的所有战斗都无法开始。
所以只要你的模组有战斗，就应该把用到的怪物卡放进来。

**契约**：

- 每张卡**一个文件**，文件名即 `cardId`（`goblin.json` → `cardId: "goblin"`），
  与全局卡库 `data/monster-cards/` **同一套 schema**（校验路径也同一条，不存在第二种形状）。
- **层与优先级**：卡库是「全局卡库（可写）∪ 模组层（只读）」的**有效视图**，
  规则与世界书一致——**同 `cardId` 时全局层赢**（全局层是本地的、更具体的覆盖，
  你为自家桌改过的「地精」不会因为模组重新同步而被顶掉）；
  多个模组撞同一个 `cardId` 时，按 **`moduleId` 字典序**取靠前者（确定性规则，非随机）。
- **容忍失败**：目录不存在、单张卡 JSON 坏、schema 不过 → **跳过那一张、不抛错**
  （可选目录缺失本来就是正常形态，不该让整个模组装不上）。
- **不升 `MODULE_API_VERSION`**：这是**可选新增**，与 `extensions.aidle.narrative`、
  `battlemaps.json` 同口径。升版会让存量模组被拒载。
- `GET /monster-cards` 缺省返回**全局 ∪ 所有已装载模组**；`?moduleRef=<id>` 只做收窄。
  `POST /rooms/:roomId/monsters` 走**同一个解析函数**，所以「列表里看得见的，一定放得下」。

**给 LMoP 的示范**：`lost-mine-of-phandelver-5e/monster-cards/` 放了 28 张
（`content-inventory.md` §4 里标为 LMoP 使用的那 28 种）；那 16 张 5e2024 变体
（`goblin-boss`、`bugbear-warrior` 等）属于别处用途，**没有**塞进模组。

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
- [ ] **如果模组里有战斗：`monster-cards/` 放进去了吗？** 运行期卡库不在版本库里，
  不自带的话玩家那边**一只怪都放不出来**（这是分发层面最容易被漏掉的一条）
- [ ] `monster-cards/` 里每张卡的 `cardId`（= 文件名）与 `manifest`/叙事里引用的名字对得上
