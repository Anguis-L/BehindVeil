# BehindVeil 接口契约说明（大白话版）

> 机器可读的正式契约在两份文件里：
>
> - `docs/openapi.yaml` —— **管理面 REST**（建房、房间、邀请码、会话、历史消息）
> - `docs/socketio-asyncapi.yaml` —— **房内实时事件**（进房、说话、开团、KP 预览）
>
> 本文只是给人看的导读，真正以那两份为准。

**最近更新：2026-10-31**（M25：短休/长休、升级写卡、名册同步进板、怪物特殊动作、魔法物品、战利品给与）

## 一句话：接口分成两条通道

| 通道 | 干什么 | 打个比方 |
|---|---|---|
| REST（HTTP 请求） | **开房间之前 / 房间之外**的事：建房、看房间列表、换邀请码、改设置、查会话、翻历史 | 像去前台办手续 |
| Socket.IO（长连接） | **进了房间之后**的事：进房、说话、开团、看 AI 怎么组装 prompt | 像进了包厢后大家一直在聊天 |

为什么分开：设计文档决议 D-03 定的。办手续用"问一句答一句"的 HTTP 就够了；聊天需要服务端随时推消息，只能用长连接。

## 现在到底能用什么

比上次好多了——**M1 已经落地，管理面这一组接口全都能跑**：

✅ 建房、房间列表、房间详情、重置邀请码、改房间设置
✅ 查房间的会话列表、结束会话、切换活跃会话
✅ 翻历史消息
✅ 房内：进房、说话（IC/OOC）、开团、KP 预览 prompt
✅ 卡库：上传 / 列出 / 删除角色卡（M5 前半）
✅ PC 声明：把玩家卡或速建表绑到成员，开团自动进状态板（M5）
✅ 模组：列出 / 装载 / 卸载模组包（M5 后半）
✅ 房内：状态板编辑（乐观锁）、生成快照、状态板广播（M5）
✅ PC 角色卡判别联合：COC7 / D&D 5e 两套字段体系，5e 速建表模板与状态板渲染（M8）
✅ AI 数值指令：`damage` / `heal` / `sanity` 服务端掷骰并自动写状态板（M8）
✅ Host 转让 / 副 Host：`POST /rooms/{id}/host-transfer`、`PUT /rooms/{id}/co-host`（M8）
✅ AI 叙事流 `narration:delta` / `narration:done`、`ai:invoke`（M3 已实装）
✅ 战术地图：建图 / 移动 / 揭示 / 传送 / 落标记 / 切图，令牌与尺格服务端算（M17）
✅ 战斗：KP 回合 / 攻击 / 动作 / 施法 / 条件 / 死亡豁免 / 协助急救 / 遭遇边界与先攻（M18–M23）
✅ **短休与长休**：`combat:short-rest` / `combat:long-rest`——生命骰、法术位重置、力竭、24 小时闸门全在服务端算（M25 / P0-1）
✅ **休息会复原怨灵生命汲取的「生命上限削减」**（原文 `lasts until the target finishes a long rest`；短休不清，M25 / P1-1）
✅ **升级写路径**：`POST .../level-up` 真的改 `level` / 熟练 / HP / 法术位（此前 `level` 全仓只读，LMoP 按幕升级全落空，M25 / P0-2）
✅ **名册同步进板**：`POST .../sync-to-board`——开团后才绑的卡能进状态板（M25 / P0-7）
✅ **怪物特殊动作**：毒息（30 尺锥 / DC 14 / 12d6 / 成功半伤 / 充能 5）、腐化凝视、眼波射线、生命汲取（含「降低生命上限，持续到长休」）（M25 / P1-1）
✅ **魔法物品真的改数值**：`+N` 武器同时加攻击与伤害、`+N` 护甲加 AC，卸下复原；**魔法武器穿透「非魔法攻击抗性」**（M25 / P1-2）
✅ **战利品给与**：Host 能在界面上把物品交给某个 PC（给与 / 取走 / 设为当前武器 / 穿上脱下）（M25 / P2-1）
✅ **怪物卡库全部可从界面使用**：44 张全局示例卡（LMoP 28/28 覆盖）+ **模组可自带 `monster-cards/`**（全新部署不会再「一只怪都放不出来」）；放桌时 HP 由服务端 CSPRNG 现掷（M25 / P0-3、P2-5）

还没轮到的（按里程碑排队，不提前做）：

- 模组 zip 上传（multipart）—— 模组以目录形态放置，v1 用 `POST /modules { moduleId }` 校验装载

## 接口清单

### 管理面 REST（openapi.yaml）—— 全部 implemented

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/healthz` | 探活（唯一不用令牌的接口） |
| POST | `/rooms` | 建房，**响应里带一次性 hostToken** |
| GET | `/rooms` | 房间列表 |
| GET | `/rooms/{id}` | 房间详情 |
| DELETE | `/rooms/{id}` | **删除房间**（P2-31）：删掉整个 `data/rooms/{id}/`（房间文件 + 名册 + 全部会话的 messages/state/世界书/向量缓存）⇒ **204，不可恢复**（不备份）。`requireAdmin`。⚠️ 已知：`data/index/global.jsonl`（跨房间索引）**不随之清理**（派生数据、Windows 下句柄常开删不动；`/search` 可能命中已删房间的索引行，直到 `aidle-reindex` 全量重建）；`data/logs/audit-dice.jsonl`（骰子审计）**有意保留**。 |
| POST | `/rooms/{id}/invite-reset` | 重置 6 位邀请码 |
| PATCH | `/rooms/{id}/settings` | 改房间名 / 人数上限 / 默认会话设置 |
| PATCH | `/rooms/{id}/sessions/{sid}/settings` | 改当前会话的运行时设置（温度 / 裁剪窗 / 世界书预算 / **nat20Rule**） |
| GET | `/rooms/{id}/sessions` | 这个房间跑过哪些场次（连载团） |
| GET | `/rooms/{id}/sessions/{sid}/export` | 导出这一场的跑团日志（`format=md` 缺省 / `html`） |
| POST | `/rooms/{id}/sessions/{sid}/end` | 结束某一场 |
| PUT | `/rooms/{id}/active-session` | 切换当前活跃场次（接着上一场跑） |
| GET | `/rooms/{id}/messages` | 翻历史消息（`beforeSeq` 向前翻页）—— **玩家端点，免令牌** |
| GET | `/rooms/{id}/pcs` | 列出 PC 声明（M5）。每项带 **`derived`**（**服务端现算的只读派生值**，P2-26）：`derived.passivePerception` = **10 + 察觉修正**（只有 dnd5e 卡返回；COC7/generic 无此口径 ⇒ 不带该字段）。⚠️ 它**不进存档**、也**不是突袭判定**（`combat:start` 的 `surprise` 仍由 Host 手选，引擎有意不推导） |
| PUT | `/rooms/{id}/pcs/{memberId}` | 声明 / 覆盖 PC（cardId 或速建表 sheet 二选一，M5）。**开团后**：该成员已在当前会话里 → **409**（名册改动对本场角色无影响 = 静默无效）；还没进会话（中途加入者）与未开团照旧放行（M25 / P2-21） |
| DELETE | `/rooms/{id}/pcs/{memberId}` | 撤销 PC 声明（M5）。开团后对**已在会话里**的成员同样 **409**（同上，P2-21） |
| POST | `/rooms/{id}/pcs/{memberId}/level-up` | **升级写卡**：`{ toLevel? }`。等级/PB/HP/法术位全部服务端算（M25 / P0-2） |
| POST | `/rooms/{id}/pcs/{memberId}/sync-to-board` | **把名册里的角色同步进当前状态板**（中途加入的逃生门；已在板上回 409，M25 / P0-7） |
| GET | `/cards` | 卡库列表（摘要） |
| POST | `/cards` | 上传角色卡（PNG / JSON，走三步导入流） |
| GET | `/cards/{cardId}` | 取角色卡全文 |
| DELETE | `/cards/{cardId}` | 删除角色卡 |
| GET | `/modules` | 列出已装载模组（坏包跳过，M5） |
| GET | `/modules/samples` | 探测本机是否带内置示例剧本（`{ available: true }`；没有则 404 + E-MOD-01） |
| POST | `/modules/samples` | **一键装载内置示例剧本**（幂等：已存在的同名目录不覆盖；校验不过整目录回滚） |
| POST | `/modules` | 装载模组：`{ moduleId }`（data/modules 下目录名），校验 manifest+三件套（M5） |
| DELETE | `/modules/{moduleId}` | 卸载模组；活跃会话引用中回 409 + E-MOD-01（D-09，M5） |
| GET | `/llm` | 看当前接的是哪个模型（**只给「有没有密钥」，永不给明文**） |
| PATCH | `/llm` | **热更换模型 / 换密钥**：下一次 AI 调用即生效，不用重启；新配置不可用即回滚 |
| POST | `/llm/test` | 连通性自检：地址错 / 密钥错 / 网络不通，用人话告诉你 |
| POST | `/rooms/{id}/host-transfer` | Host 转让：`{ hostToken, toMemberId }`，旧 token 轮换失效（M8；鉴权用 hostToken，不用 X-Admin-Token） |
| PUT | `/rooms/{id}/co-host` | 设/撤副 Host：`{ hostToken, memberId \| null }`（M8；同上，hostToken 鉴权） |
| GET | `/rooms/{id}/worldbook` | 读房间世界书条目（M11 编辑器） |
| PUT | `/rooms/{id}/worldbook` | **全量保存**房间世界书（结构错误 400 且不落盘；语义隐患 200 + warnings，M11） |
| GET | `/modules/{id}/worldbook` | 读模组世界书（**只读**，模组包是外部资产；要改就复制到房间层，M11） |
| GET | `/search` | 跨房间消息检索：`?q=&roomId=&limit=`（M11；走 `data/index/global.jsonl`，结果含暗骰行） |
| GET | `/monster-cards` | 怪物卡库（**有效视图**：全局 ∪ 所有已装载模组；`?moduleRef=` 收窄。M15 / M25 改为有效视图） |
| POST | `/monster-cards` | 建一张怪物卡（43 个字段的模板，放桌时 HP 由服务端 CSPRNG 现掷） |
| GET | `/monster-cards/{cardId}` | 取一张怪物卡；走**同一个解析函数**，所以「列表里看得见的详情不 404」 |
| DELETE | `/monster-cards/{cardId}` | 删一张怪物卡（会同步移除板上的幽灵棋子） |
| POST | `/rooms/{id}/monsters` | 把怪物卡放上桌：`{ cardId, count }`；实例走 `copyCardFields` 全套（`type`/`actions`/`damageType`…） |

模组以目录形态放置（`data/modules/<id>/` + manifest + 三件套），zip 上传不在此列。

### 换模型这组端点（`/llm`）要说清楚的三件事

这三条不是实现细节，是安全口径，改代码时别退化：

1. **密钥永不出这台机器**：`GET /llm` 与 `PATCH /llm` 的响应里**没有明文 key**，只有 `hasApiKey`（有没有填）和 `apiKeyHint`（打码串，比如 `sk-a••••7f2c`，用来确认「我填的是不是这一把」）。页面改的 key **只活在服务进程内存里**：不写 `config.yaml`、不写日志、不进任何响应体（NFR-03）。
2. **重启就回落**：运行时改的配置只在内存里，重启后回落到 `data/config.yaml` + 环境变量 `AIDLE_LLM_KEY`。所以「网页里改完能用」不代表「重启后还在」——要长期生效请改配置文件。
3. **改坏了不会把 AI 弄瘫**：`PATCH /llm` 先拿新配置试装配，装不起来就**回滚并返回原因**，原来的适配器继续工作（宁可拒绝这次修改，也不静默降级）。另外 `POST /llm/test` 可以带一份**临时配置**先试通再保存——不通也回 200，因为「连不上」是配置问题不是请求错误，前端要显示原因而不是抛异常。
4. **这组端点是管理面**：设了 `AIDLE_ADMIN_TOKEN` 就得带 `X-Admin-Token` 头（和建房、改配置同一口径）。

### 玩家端点（免令牌，网页端在用）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/rooms/{id}/public` | 房间名 / 人数上限 / 当前活跃场次 —— **不含邀请码** |
| GET | `/rooms/{id}/messages` | 翻历史（暗骰与密语已被剔除） |
| GET | `/rooms/{id}/state` | 当前状态板（未开团为 `null`；之后靠 `state:broadcast` 增量维护，M5） |

为什么要单独拆出来：管理端点 `GET /rooms/{id}` 的响应**带邀请码**。如果把它和玩家端点
共用一把门禁，那么「设了 `AIDLE_ADMIN_TOKEN` → 网页端（不携带该头）进房就 401」，
而「不设 → 邀请码对所有人公开」。拆开之后两头都落得下：管理端点要令牌，
玩家端点免令牌但只给玩家该看的东西。

### 房内实时事件（socketio-asyncapi.yaml）

客户端 → 服务端：

| 事件 | 干什么 | 状态 |
|---|---|---|
| `room:join` | 用邀请码 + 昵称进房；带 hostToken 就是主持人；带 lastSeq 可补断线时漏掉的消息 | ✅ 可用 |
| `msg:send` | 发 IC（入戏）/ OOC（侧栏，可对主持人说或私聊某人） | ✅ 可用 |
| `session:start` | 主持人开团（选模组 + 设参数） | ✅ 可用 |
| `kp:previewPrompt` | 主持人查看这次请求到底组装了什么 prompt | ✅ 可用（M2） |
| `dice:roll` | 掷骰（`1d100<=60`、`3d6kh2`）；暗骰自己与主持人可见 | ✅ 可用（M4） |
| `state:update` | 改状态板（带乐观锁版本号，冲突回 E-ST-01 并广播最新版） | ✅ 可用（M5） |
| `state:snapshot` | 打一张状态快照钉在 prompt 里；每 20 条消息会提醒 KP | ✅ 可用（M5） |
| `ai:invoke` | 主动召唤 KP 说话（每人每轮 1 次） | ✅ 可用（M3） |
| `map:create` / `map:move` / `map:reveal` / `map:travel` / `map:add-mark` / `map:switch` | 战术地图：建图 / 移动 / 揭示 / 传送 / 落标记 / 切图 | ✅ 可用（M17） |
| `combat:kp-turn` / `combat:attack` / `combat:action` / `combat:cast` | KP 回合决策 / 攻击 / 动作 / 施法（法术位、专注、抗性服务端算） | ✅ 可用（M18–M24） |
| `combat:condition` / `combat:death-save` / `combat:stabilize` | 施加或解除状态 / 死亡豁免 / 协助急救 | ✅ 可用（M19–M21） |
| `combat:start` / `combat:end` / `combat:roll-initiative` | 遭遇边界与掷先攻（**推进回合一律 Host 手动**） | ✅ 可用（M23） |
| `combat:short-rest` / `combat:long-rest` | **短休 / 长休**：生命骰、法术位重置、力竭、24 小时闸门全在服务端算 | ✅ 可用（M25 / P0-1） |
| `item:use` | **使用消耗品**（治疗药水 2d4+2）：骰子服务端掷、HP 服务端落板、数量服务端减 | ✅ 可用（M25 / P2-6） |

> **M25 的两条休息事件为什么重要**：在此之前 `Resource.resetOn` 只是「给主持人看的标签」，
> 服务端**不做任何自动重置**——法术位花完就没了，而 LMoP 五幕里玩家必然要休息。
> 现在短休花生命骰回血（`max(1, 1d{职业骰}+体质)`）、长休回满 HP + 重置法术位 + 力竭 −1，
> 并靠时间戳拒绝「24 小时内第二次长休」（**不引入任何定时器**）。
>
> **`item:use` 为什么走 Socket 而不是 REST**：这条链路要房间串行队列 + 服务端掷骰落审计 +
> `state:broadcast` + system 播报，只有网关里有（HTTP 管理面只写盘、不广播）。payload 里
> **没有任何数值**——治疗量由 `rollDice(createCsprngRandom())` 掷出并落审计流水；
> 权限是**角色本人 或 Host/副 Host**（0 血昏迷时普通玩家本人不能喝，得由 Host 灌药）。

服务端 → 客户端：

| 事件 | 内容 | 状态 |
|---|---|---|
| `msg:broadcast` | 所有消息的统一出口（暗骰只发给主持人和掷骰的人） | ✅ 可用 |
| `kp:promptPreview` | prompt 组装全过程：token 数、命中了哪些世界书条目 | ✅ 可用（M2） |
| `error:app` | 业务错误码 | ✅ 可用 |
| `narration:delta` / `narration:done` | AI 讲故事的流式片段 / 讲完了 | ✅ 可用（M3） |
| `state:broadcast` | 状态板变了（含乐观锁冲突后的最新版对齐） | ✅ 可用（M5） |

## 上次那四个待拍板的问题，已经定了

1. **主持人身份怎么认** → 建房时**一次性下发 `hostToken`**，进房时带上它就被认定为主持人。这个令牌只在建房那一次响应里出现，之后再也要不到（丢了只能重建房间）。主持人断线重连同样得出示，防止别人冒领。
2. **管理面要不要鉴权** → 设环境变量 `AIDLE_ADMIN_TOKEN` 后，管理类接口都要带 `X-Admin-Token` 头；**不设就全部放行**（零配置，靠网络边界保护），启动日志会打一条告警提醒。
   **2026-09-26 修订**：原方案里「网页端一旦设置就进房失败」是缺陷，已按代码审查做**路由分离**——玩家端点（`GET /rooms/{id}/public`、`GET /rooms/{id}/messages`）免令牌，管理端点才要令牌。现在这个开关既能给浏览器用，也能给运维脚本用。
3. **模组卸载冲突** → 新增错误码 `E-MOD-01`「模组使用中，无法卸载」。
4. **历史消息走哪条路** → 走 REST `GET /rooms/{id}/messages`；Socket 只负责补断线期间漏掉的那几段。

顺带还新增了一个错误码 `E-SRV-01`「服务器开小差了，请稍后重试」——写盘失败时用，那条消息不会广播出去（落盘失败就不算数）。

## 三个 curl 示例（这些现在真能跑）

```bash
# 1. 探活
curl http://127.0.0.1:8787/healthz
# {"ok":true,"name":"BehindVeil-server","protocol":"0.0.0"}

# 2. 建房（记下 hostToken，只出现这一次）
curl -X POST http://127.0.0.1:8787/rooms \
  -H 'content-type: application/json' \
  -d '{"name":"疯狂山脉·第一夜","memberLimit":6}'
# 201 → {"id":"V1StGXR8_Z5j","name":"疯狂山脉·第一夜","inviteCode":"A7K2Q9",
#        "activeSessionId":null,"memberLimit":6,
#        "createdAt":"2026-09-25T10:15:30.000Z","hostToken":"ht_9f2c1a7b3e5d"}

# 3. 翻历史消息（最新 50 条，降序）
curl 'http://127.0.0.1:8787/rooms/V1StGXR8_Z5j/messages?limit=50'

# 4. 结束当前这一场
curl -X POST http://127.0.0.1:8787/rooms/V1StGXR8_Z5j/sessions/s_01J9Z8Y7X6/end
```

## 几个容易踩的坑

- **历史消息是倒序的**（最新在前），跟断线补发的顺序相反，前端要自己反转一下。
- **暗骰不进历史**：隐藏骰子 `/messages` 一律不返回（防泄露），只能从实时流里看——断线补发同样不给旁人补暗骰（`lastSeq` 是客户端给的，服务端按身份过滤）。
- **每颗骰子都有审计号**：服务端先写 `data/logs/audit-dice.jsonl`（fsync）再广播，所以「已广播的骰子一定有流水号」。想验算就跑一下复现校验器（见下文）。
- **发送限速** 10 条 / 30 秒 / 人，超了回"发送太频繁"。
- **非法 payload 会被直接断连**，而不是回个错误码——这是防伪造事件的设计，调试时别以为是 bug。
- **结束会话后房内不能发言**，得重新开团或把活跃会话切回旧场次。
- **网页里改的模型配置重启即失效**：`PATCH /llm` 改的 key 只活内存（这是有意的安全设计）。要长期生效就改 `data/config.yaml` + 环境变量 `AIDLE_LLM_KEY`，再重启。
- **示例剧本装载是幂等的**：`POST /modules/samples` 不会覆盖 `data/modules/` 下已存在的同名目录（你可能改过它的世界书，覆盖等于静默毁数据）。想重置就先删目录再装。
- **AI 回合永远会给回音**：玩家发言后，AI 回合即使整轮没产生的可见叙事（模型空回包 / 指令块被拒 / AI 未接入 / 回合内部错误），服务端也会落一条提示并给 `narration:done` 收尾信号。前端不该出现「消息发出去、界面一直转圈」的死等状态——真出现就是 bug，不是设计如此。

## 掷骰这条线是怎么保证「不作弊」的

玩家在输入框敲 `.r 1d100<=60`（暗骰敲 `.rh 1d100`），发生的事只有服务端说了算：

1. 前端只把骰式原样发上来，自己不算数；
2. 服务端用 CSPRNG 掷骰，**先**把「骰式 + 原始骰值 + 结果」写进 `data/logs/audit-dice.jsonl`（落盘后才继续），**再**广播给大家；
3. 每条消息里都带审计流水号（`#000123`），同一次掷骰所有人看到的号一致；
4. 事后可以拿流水验算：`node packages/server/dist/tools/audit-replay.js [文件路径]`
   会按「表达式 + 原始骰值」把每一条重算一遍，对不上就报出来（退出码 1）。

注意验算的是「算得对不对」，不是「能不能再摇出一模一样的点数」——CSPRNG 没有种子，本来就不该能重摇。

## 规则书：一房一套（COC7 / D&D 5e / generic）

- 规则书由**开团时选的模组**决定（KP 卡的 `extensions.aidle.rulebook` 优先，没有就用模组 manifest 里写的），写进会话的 `rulebook` 字段。缺省 `coc7`，老数据不受影响。
- **一房一规则书**：房里已经有活跃会话时，换一套规则书的模组开团会被拒绝（`E-MOD-01`），活跃会话保持不变。换同规则书的模组不受影响（连载团照常复播）。
- 判定差别：COC7 是 `1d100<=技能值` 六档判定表；5e 是 `1d20+修正>=DC`（攻击目标写成 AC），并按会话设置 `nat20Rule` 判 nat20 必中 / nat1 必失——**判的是 d20 面值**，加了修正到 25 不算 nat20。
  `nat20Rule` 默认 `attack_only`（官方口径，只有攻击骰算），KP 控制台可切 `all_d20`（桌面房规）。
- 优劣势：骰式末尾写 `adv` / `dis`（如 `.r 1d20+5>=13 adv`），服务端展开成 `2d20kh1` / `2d20kl1` 再掷，流水里记的就是展开后的骰式。

## 规则书 generic：KP 自定义判定表（M13）

- 第三套规则书**不绑定任何商业规则**：骰型、比较方向、判定种类、成功档表、对抗平局口径全部写在 KP 卡 `extensions.aidle.genericRule`（骰型 `dice` 如 `"2d6"`、方向 `op`、种类 `kinds`、档表 `grades`、对抗平局 `opposedTie`），开团时装载编译并**快照进会话**——重启后无卡也能判，改卡不影响进行中的团。
- 档表 `when` 只允许比较 `raw`（主骰面值）/ `total`（加总）与数字，`&&`/`||` 连接（如 `raw>=20`、`total>=10 && raw>=8`）；按序首个命中改判结果。文法刻意受限且手写解析——不引 eval / 表达式库，坏配置开团即拒（`E-MOD-01`）。
- AI 检定指令**必须带 `dc`**（generic 没有官方缺省目标值可推，KP 不给就让 AI 重问，服务端不发明数值）；玩家手骰照常写 `2d6+1>=7`，判定走会话配置。判定记录带档表快照，审计复现照常可用。
- 内置原创示例模组「灰岬灯塔夜班」（`examples/modules/greycape-generic/`）：2d6+修正、`>=7` 三档判定（6 以下失手 / 7-9 成功有代价 / 10 起大成），机制与文本全原创。

## 角色卡：一套契约两种规则书（M8）

- `PCSheet` 是按 `rulebook` 字段的判别联合：COC7 卡（str…san/skills）与 5e 卡（六维 abilities / 熟练加值 / AC / HP max+current / 熟练技能与豁免）。**旧数据不用迁移**：没有 `rulebook` 字段的存量卡和 state.json 一律按 coc7 解析。
- 技能取值永远服务端现算：COC7 查 `skills[名]`；5e = `floor((属性−10)/2) + (熟练 ? 熟练加值 : 0)`，AI 和客户端都只传名字不传数值。中文/英文技能名都认（「察觉」= perception），且**中英文互通**：卡里写 `巧手`、AI 问 `sleightofhand` 也是同一个技能（两边都归一到规范键再比，M25 / P0-10）。
- **5e 的技能名必须是 2024 版的 18 个**：官方中文名（特技 / 驯兽 / 奥秘 / 运动 / 欺瞒 / 历史 / 洞悉 / 威吓 / 调查 / 医药 / 自然 / 察觉 / 表演 / 游说 / 宗教 / 巧手 / 隐匿 / 求生）或英文 id（`sleightofhand` 等，写法不限大小写与空格）。旧译名 `杂技` / `洞察` / `说服` / `生存` / `医疗` 作为**别名**仍然认，但**写错的名字会被拒绝**（`PUT /rooms/{id}/pcs/{memberId}`、`POST /pc-cards` 回 `E-CARD-01` / `E-PC-01`，文案含那个名字与建议写法，例如 `戏法` → 巧手），**不会再静默当成「没有这个熟练项」**。注：`戏法` 不是技能——它是 cantrip 的说法（法术环阶 0）。
- 卡库面板有 COC7 / D&D 5e 两份速建表模板，粘贴 JSON 改数值即可声明。界面「选择玩家卡」读的是**卡库**（`data/cards/`，chara_card_v3 + `extensions.aidle.pcSheet`）；`examples/pc-cards/` 那套 PC 卡库要用 `scripts/export-pc-cards-to-library.mjs` 导出成卡库卡才能在里面选到（两者由用例守同步）。

## AI 数值指令：伤害 / 治疗 / 理智（M8）

KP 的 AI 在 ```aidle 指令块里除了 `check` 还可以请求三种数值效果，面值全部由服务端掷骰：

```jsonc
{ "op": "damage", "target": "pc:alice", "expr": "1d8+2", "label": "哥布林弯刀" }
{ "op": "heal",   "target": "pc:alice", "expr": "2d4+2" }
{ "op": "sanity", "target": "pc:alice", "loss": "1d6" }   // loss 缺省查 COC7 房规损失表
```

处理链统一是：strictObject 校验（夹带 `result`/`total`/`hp` 等数值字段直接拒绝，E-AI-01）→ 服务端 CSPRNG 掷骰（先落审计流水）→ 骰子卡广播 → 引擎写状态板（HP/SAN clamp 到合法区间）→ `state:broadcast`。规则书防呆：COC 卡收到 damage/heal、5e 卡收到 sanity 都会被拒（E-AI-01），不掷骰。

## Host 转让 / 副 Host（M8）

- **转让**：`POST /rooms/{id}/host-transfer`，当前 Host 出示 hostToken 指定一名**在线**成员。转让后 members.json 角色换位、hostToken 立即轮换（旧的作废）、房间 `hostAuth` 标为 `member`——新 Host 以后凭成员身份（memberId）重连即可，不需要 token。原 Host 即刻降为玩家。
- **副 Host**：`PUT /rooms/{id}/co-host` 指定一名在线成员（`memberId: null` 撤销）。副 Host 与 Host 同享**快照 + 状态编辑**权限，Host 掉线也能代行；不发新 token。
- 未转让的房间维持 v1 口径：Host 重连必须出示 hostToken，防 memberId 冒领。

## 怎么读这两份文件

不用装任何东西，挑一个顺手的：

1. 打开 <https://editor.swagger.io>，把 YAML 贴进去，右侧出可交互文档（AsyncAPI 用 <https://studio.asyncapi.com>）。
2. VS Code 装 `OpenAPI (Swagger) Editor` 或 `42Crunch` 插件，本地打开即有补全和校验。
3. 命令行：`npx @redocly/cli lint docs/openapi.yaml`。
