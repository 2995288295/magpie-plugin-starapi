# Changelog

本项目的版本记录。格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

（暂无）

## [0.10.0] - 2026-12-03

### Changed

- 模型条目的 id 从 `gpt-6.2-astra · 企业稳定特价` 改成 `gpt-6.2-astra@enterprise_2`。
  中文分组名改走 `tag`（显示在模型负载旁，最多 16 字）。

  原因是 magpie 会把 id 当副标题原样打印：中文名写进 id，模型名就会在标题和副标题
  各出现一次。现在标题只有模型名，副标题只有路由用的 `模型@分组号`。

### Notes

- 老格式仍然认：`模型 · 中文说明`（0.9.0 及更早写的）和 `模型#g:分组号` 都会照常解析。
- 解析 `@` 时只认登录态里真有的分组号，模型名自带 `@`（比如 `org/model@beta`）不会被切错。

## [0.9.0] - 2026-12-03

### Added

- 上游报错翻成中文可执行建议。以前直接透传 `new_api_error`：

  ```json
  {"error":{"code":"model_not_found","message":"No available channel for model gpt-6.2-astra under group enterprise_2 (distributor)"}}
  ```

  现在：

  ```json
  {"error":{"message":"这个分组当前没有「gpt-6.2-astra」的渠道，换个分组试试","code":"model_not_found"}}
  ```

  覆盖：分组没权限、分组渠道中断（`lease_group_denied`）、分组无该模型渠道、
  余额不足、生图模型误用、429 限流、5xx。认不出来的原样放过 —— 猜错比不猜更烦人。
- 429 / 5xx 自动退避重试一次（听 `Retry-After`，没写就等 1 秒，最多 5 秒）。
  「自愈 key 之后又撞 503」这条路径现在也会翻译，以前直接把英文原样返回。

### Changed

- 模型列表按倍率从低到高排。以前 `enterprise_1`（×1）排最前，用户第一眼看到的是最贵那条；
  现在 ×0.18 的在最上面。

### Fixed

- 换分组重试时把 401/403 误当成「这组有渠道」（只该在 2xx 时判定）。

## [0.8.1] - 2026-12-03

### Changed

- 列模型时发现 key 失效，不再只是提示一句，而是**当场重建**，列表照常。
  重建后内存里的登录态一起换掉，同一个进程里后续请求不会再撞一次 401。
- 30 分钟内同一分组只修一次，修过的不重复修。

### Notes

- 仍然**不写回** `plugin-auth.json`：`client.auth.set` 是整体替换、不做合并，
  写漏一个字段（cookie、uid、groupKeys）就把登录态弄坏，为省一次重建冒这个险不值。
  代价是重启后第一次用到坏 key 的分组会再修一遍，几百毫秒。

## [0.8.0] - 2026-12-03

### Added

- 模型列表在线刷新（`/v1/models` 免费，10 分钟缓存，3 路并发）。
  之前每个分组的模型是登录那一刻的快照，站点上新模型永远看不到，除非重新登录；
  现在 10 分钟内自动跟上。
- key 失效当场发现：某个分组返回 401 时日志提示一句（60 秒冷却，不会刷屏），
  列表沿用上次的快照，不报错。

### Notes

- 刷新失败（限流、断网、返回空 body）一律退回登录时的快照，绝不让列表变空。
  这条是踩过的坑：`/v1/models` 在限流时会回空响应，当成「这个分组没有模型」会把整份列表刷掉。

## [0.7.5] - 2026-12-03

### Changed

- 列表排版改成「主标题 = 模型名，副标题 = 分组」，不再主副标题各说一遍同样的字。
- 分组说明压短：去掉结尾的「分组」（供应商本身就叫 Star API，没有信息量），
  长句只留第一段（「plus号池，价格便宜，但是容易拉闸」→「plus号池」），上限 16 字。
  现在的副标题：企业定制专用 / 企业稳定特价 / 企业高稳定性保障 / 高稳定官key / 企业DS官key / 企业DS性价比。

## [0.7.4] - 2026-12-03

### Changed

- 模型 id 改成可读的「模型 · 分组说明」，不再带 `#g:` 路由后缀——magpie 会把 id 当副标题显示，
  以前一行是 `gpt-6.2-astra#g:enterprise_2`，现在是 `gpt-6.2-astra · 企业稳定特价分组`。
  路由在 `loader.fetch` 里按说明字反查分组，长说明优先；老格式 `model#g:x` 仍然认。
- 实测 `gpt-6.2-astra · 企业高稳定性保障分组` 走通：HTTP 200，上游收到的模型名是干净的 `gpt-6.2-astra`。

## [0.7.3] - 2026-12-03

### Changed

- 模型名改成「模型 · 分组中文说明」，倍率改用 magpie 自己的 `rate` 徽章，不再拼成一长串。
  站点在 `/api/user/self/groups` 里给每个分组写了很直白的说明，现在直接拿它当标签：
  `gpt-6.2-astra · 企业稳定特价分组`（`×0.18`）、`gpt-6.2-astra · 高稳定官key分组`（`×0.5`）。
  这些说明本身就是选型依据——`gpt-plus ×0.14` 写着「价格便宜，但是容易拉闸」，
  `gpt 官key ×0.6` 写着「上游宣称百分百稳定」，便宜和稳是两回事。
- 老登录态存的 `groupKeys` 里没有分组说明，列模型时会补拉一次（10 分钟缓存），不用重新登录。
- `rate` 为 0 时不写该字段（0 表示没有倍率，不是免费）。

## [0.7.2] - 2026-12-03

### Changed

- 插件图标换成中转站自己的矢量 logo（`https://token.stellaisle.com/logo.svg`，深蓝 `#0b1016` + 青色 `#00a79d`，自带暗色模式适配），文件存进仓库，不依赖网站可用性。

## [0.7.1] - 2026-12-03

### Changed

- 分发方式改为**只走 GitHub**：README 的安装命令换成 `magpie plugin add github:2995288295/magpie-plugin-starapi`，并说明 npm 上的 0.6.1 是历史版本、不同步。

## [0.7.0] - 2026-12-03

### Changed

- 公共接口（`/api/status`、`/api/pricing`、`/api/group-plaza`）统一走 5 分钟内存缓存，图片模型清单 10 分钟。反复打开模型选择框不再重复打站点——实测密集请求会直接拿到空 body（限流），少打几次比什么优化都实在。缓存到空值时只记 60 秒，避免一次抖动挂五分钟。
- 签到信息补全：用量面板不再只有一句「今日已签到」，改为「本月 N 天 · 累计 ¥x · 再签 N 天到 ¥y」。已领的里程碑不再提，全领完时会直说「里程碑已全部领完」，没有数据时不硬凑。

### Added

- GitHub Actions：push / PR 时在 Node 20 / 22 / 24 上跑测试。
- 新增 5 个测试：签到进度三种形态、空数据、公共接口缓存命中与失效。

## [0.6.2] - 2026-12-03

### Fixed

- 版本号从 `package.json` 单一读取，不再在 `index.mjs` 里手写。此前 UA 与 `x-magpie-plugin` 头一直上报 `starapi/0.1.0`，与 npm 上的版本号不一致，插件卡片因此显示 v0.1.0。
- 新增测试：`_internal.VERSION` 必须等于 `package.json.version`。

## [0.6.1] - 2026-12-03

### Changed

- 发布到 npm（`magpie-plugin-starapi`），`repository` 指向本仓库，magpie 从 npm 安装。0.6.0 与 0.6.1 内容相同，前者是在 2FA 启用前留下的版本，`latest` 已指向 0.6.1。

### Added

- `docs/registry-entry.json` 与 `scripts/registry-pr.mjs`：社区 registry 条目与提 PR 的脚本。

## [0.6.0] - 2026-12-03

### Changed

- 分组探测改为 3 路并发，23 个分组从 24.8 秒降到 9.3 秒；每个分组的临时 key 仍在 `finally` 里删除，失败也不会留在账号里。

### Added

- 用量面板多一条「每日签到」：已签到（带今日收益）/ 待签到 / 本月未充值未解锁 / 站点已关闭。

## [0.5.0] - 2026-12-03

### Added

- key 失效自愈：请求 401 时用 Cookie 自动重建该分组的 key 并重试一次，只有 Cookie 也失效才要求重新登录。重建结果在进程内缓存 30 分钟。

### Verified

- 真机验证：手动删掉 `magpie enterprise_2` 的 key → 请求 401 → 自动重建（新 id）→ 重发同一请求返回 **200**。

## [0.4.1] - 2026-12-03

### Fixed

- 生图模型（`gpt-image-2.5-flare` / `-sunburst`）不再出现在聊天模型列表里。它们声明了 `image-generation` 端点，拿去调 `/v1/chat/completions` 必然 400「This model is not supported on the Chat Completions endpoint」。模型数 46 → 42。

### Added

- 未指定分组时撞上 `503 model_not_found`，自动换其余分组的 key 再试一次，并记一条日志说明切到了哪组。

## [0.4.0] - 2026-12-03

登录改成「探测 → 开通」两段式，探测阶段建出来的 key 全部删除。

### Changed

- 浏览器登录先探测全部分组：每个分组建一把临时 key `magpie probe <分组>` 查 `/v1/models`，查完立即删除，探测完账号里 key 数量不变。
- 只有用户选定（或自动挑最便宜）的分组才建长驻 key。
- 登录输入框精简为两个：`要开通哪些分组`（逗号分隔，留空自动挑）与 `已有 API key`（填了跳过探测）。
- `probeKey` 默认走 `/v1/models`，不再默认发真实对话——对话才计费。

### Added

- README 新增「探测会不会花钱」一节，附实测数据。

### Verified

- 23 个分组探测耗时 24.8 秒，key 数 13 → 13，残留 probe key 0。
- 探测全程配额消耗为 0；真实对话 200 token 花费 0.0009~0.0059 元。



### 待验证
- 签到成功路径（`POST /api/user/checkin`）需账号当月充值后才能端到端验证
- 用一把真实可用的 `sk-` key 跑通对话，确认 `model_not_found` 之外的正常链路

## [0.3.0] - 2026-12-03

### 新增
- 按分组选模型：为账号每个分组各建一把 key，模型条目变成 `enterprise_2 ×0.18 · gpt-6-astra`
- 选中带分组后缀的模型时，`loader` 剥掉后缀并换成该分组的 key —— 真正按分组路由，不是标注
- 模块级 `provisionGroups` / `modelsOf`，登录时可用 `all` 触发开通；已有的 `magpie <分组>` key 会被复用

### 修复
- `panel()` 对空响应与网络错误做有限重试（站点密集请求后会返回空 body）
- 分组之间留 400ms 间隔，避免连打触发限流
- 跑不出模型的分组当场删掉刚建的 key，不在账号里留垃圾

### 实测结论
- 账号 23 个分组里只有 6 个真能跑出模型（enterprise_1..6），其余渠道全挂
- 分组绑在 key 上，`x-group` 请求头无效，只能靠换 key 实现分组路由
- 同一把默认 key 带不同后缀分别打 enterprise_3 与 enterprise_5，均返回 200

## [0.2.0] - 2026-12-03

### 新增
- 模型名标注所属分组与价格倍率，例如 `gpt-6.1-sol · 14组 最低×0.075`、`deepseek-tts · DeepSeek官K ×0.438`
- 数据源 `/api/group-plaza`：唯一同时给出「分组 / 模型 / 倍率」的接口；另三个接口各缺一环
- 一个模型跨多分组时只标组数与最低倍率（实测 `gpt-6-astra` 横跨 14 组、倍率差 6 倍）
- 新增 7 个单测（共 26 个）

### 说明
- 分组创建 key 时定死，`x-group` 请求头实测无效，所以标注只能看、不能用来切换计费分组
- 账号里 key 的分组（`cg_46` / `gpt会员分组` / `套餐专用分组`）与广场售卖分组（`大肥鱼` / `不降智高缓` / …）完全不重叠，故不标注「当前分组」
- 全部 161 个模型中只有 29 个在广场上有分组，其余 132 个选中很可能 `model_not_found`

## [0.1.1] - 2026-12-03

### 修复
- **插件加载即崩溃**：`createWorkingKey` / `probeKey` 曾被写成 `export async function`，而 magpie 会把入口文件的每个导出函数都当作插件钩子调用一次，于是加载时以 `panel is not a function` 失败。改为模块内函数，只通过 `_internal` 暴露给测试。入口现在只导出 `_internal`、`StarApiPlugin`、`default`。

### 说明
- 本地单测覆盖不到这个坑：测试走 `_internal` 取值，不会触发「导出即入口」那条路径。验证插件能否加载必须真的 `magpie plugin add`。


## [0.1.0] - 2026-12-02

首个版本。

### 新增
- `starapi` 供应商，`@ai-sdk/openai-compatible` 协议，对话走 `https://token.stellaisle.com/v1`
- 浏览器登录：起一次性 Chrome + 手写 CDP，抓会话 Cookie 与 `localStorage.uid`
- API key 登录：跳过面板，仅对话
- 自动建 key：`POST /api/token/` 建 → `POST /api/token/{id}/key` 取明文 → 真实请求验证 → 失败即删
- 额度读取：钱包余额、赠金余额（带到期时间）、累计消费与请求次数
- 每日签到：未解锁 / 已签到 / 可领取 / 领取成功分别归类，北京时间零点重置
- 模型自动发现：`/api/user/models` 优先，空则退回 `/api/pricing`
- 19 个离线单测，覆盖金额换算、签到归类、key 创建与清理

### 已知问题
- 面板接口返回的 key 全部打码，只能靠 `POST /api/token/{id}/key` 取明文
- 分组是租约制的：`lease_group_denied`（租约过期）与 `model_not_found`（分组无此模型）只能建完实测
- `/api/user/models` 对部分账号返回 `data: null`，此时模型清单来自全站 `/api/pricing`，可能偏宽
