# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.0.28] - 2026-12-21

### 新增

- 429 响应改为按上游业务码分类，不再看文案语言：`6004` 模型每日限额、`14003` 模型繁忙、`14012` 周期额度、`14018` 积分耗尽。带恢复时间的每日限额不再重试。
- 限额记录按「账号 × 模型」存放在该区域账号文件旁（`<ownPath>.limits.json`），重启后保留；设置页每个账号和输入框额度浮层都能在不切换账号的情况下查看，登出或删除账号时清除。上游没有官方每模型用量接口，从未被拒过的模型不显示用量。
- 「备选账号」白名单（默认关闭）与「限额时自动切换」开关：遇到每日限额、模型繁忙、周期额度或积分耗尽时，先在同一个请求内换到白名单中该模型仍可用的账号重发，全部失败才把错误交还给调用方。每个候选最多试一次，已经开始输出的流不再重放；成功后该账号成为当前选择，并在浮层里说明，不插入对话消息。
- 输入框积分胶囊改为细进度条：分母是该账号本地当天观测到的最高可花积分总量（签到加分会让进度条回涨），分子是实时可花积分；浮层显示「剩余 X / 总量 Y」。设置页提供三种显示档位：进度条（默认）、百分比、关闭。
- 带恢复时间的限额在浮层显示恢复倒计时进度条。
- 积分耗尽（`14018`）在读到可用余额或手动切到该账号时解除；模型繁忙（`14003`）在响应体缺少 `retry_after` 时按 30 秒计。

### 修复

- 断网启动后模型列表不再一直为空：账号列表每次都从磁盘读取，不再缓存为「确实没有账号」；设置卡片的「刷新」按钮会同时重拉模型目录与积分。
- 同一账号重新登录后不再残留旧 401：重新导入凭据会替换旧令牌，并清除吊销标记与旧积分错误。
- 「备选账号」开关重启后不再丢失（此前只写在内存里）。

### 变更

- 限额事实来自真实 429 响应体；原先的纯文字设置入口改为账号切换菜单与限额行。
- 测试：29 文件 / 227 项通过；两个 `tsc` 工程与 `tsdown` 构建均干净。

## [1.0.27] - 2026-12-20

### 修复

- 积分明细改为按到期时间从近到远排序，同一到期时间按剩余额度降序；快过期的积分不再被远期大额包压在底部。
- 声明兼容 DSH 0.3.0-rc.4 及 0.3.x，并同步所有 DSH peer 版本范围。

### 变更

- React peer 同时覆盖 React 18 与 React 19 运行时。

## [1.0.26] - 2026-11-29

### 修复

- 会话被上游吊销时显示吊销本身，不再转发网关的 401 HTML 页面。判据是 `www-authenticate` 里的 `invalid_token`，其次是响应体里的 `Session has been revoked`；拦截点在 `readEnvelope`（JSON 解析之前，所有读取路径共用）与 chat 流的失败分支（归类为 `session_dead`）。普通 token 过期仍由插件自行刷新。
- 被吊销的账号不再从后台发送签到与积分请求。`invalid_grant` 无法续上已吊销的会话，旧版本因此每个 tick 重复同一条 401。`sessionDead` 标记该账号，自动签到、签到状态轮询、积分快照三处跳过；卡片刷新、签到按钮、重新登录、以及 token 成功轮换都会清除标记。
- 积分行去掉已用完的包与已过 `expiresAt` 的包（到期时间由上游 `CycleEndTime` 换算）。
- 积分读取失败显示 `error.message` 而非 `String(error)`，错误行不再带 `Error: ` 前缀。
- 测试：21 文件 / 189 用例全绿；`tsc` 两个工程与 `tsdown` 构建干净。

### 变更

- 积分行按剩余额度降序，余额相同则快到期的在前，无到期时间的最后。
- 新增 `src/client/checkin-notice.ts`：浏览器半身每 5 分钟轮询 `/status`，对每条新的签到失败弹一条通知，按时间戳在 `localStorage` 去重，仅在真要弹出时申请权限。`/status` 每账号新增 `checkinError: { message, at }`。权限被拒或宿主无通知通道时回退为卡片显示。
- 已知上限不变：通知只是对既有结果的提醒，不改变签到与领取行为；被吊销的会话只能通过重新登录恢复。

## [1.0.25] - 2026-11-17

### 变更

- **模型目录不再只拉一次**。以前只在 shim 就绪时从 `GET /v3/config` 拉一次，之后目录只活在内存里：重启就空、上游新上或下架的模型永远看不到。现在快照落到 `$DSH_HOME/storages/dsh-workbuddy/catalog-{cn,global}.json`，启动先读快照（选择器不会空），后台每 24 小时自动重拉一次，并带 0–45 分钟的随机抖动，不撞固定整点。
- 卡片「刷新」现在同时强制重拉目录与刷新积分（以前只刷积分）；`/status` 每个区新增 `catalog: { fetchedAt, count, newIds }`。
- 上游新出现的模型在列表里标「新增」，标记保留到下一次目录刷新为止；上游已下架、但你在设置里禁用过的 id 在刷新时静默清掉并写一条日志，不留僵尸开关。
- 价格与余额保持一致：目录拉成功之后才刷积分，避免出现行上写着免费、余额却在减少的情况。
- 刷新失败不动现有目录，继续用上一份快照；上游新增的未知字段宽松忽略，不阻断解析。
- 测试：新增 `tests/catalog-freshness.spec.ts`（快照往返、坏文件、原子写、抖动区间、`newIds` 只留一代、快照回灌后免费范围仍只剩 `deepseek-v4.1-flash`），20 文件 / 174 全绿；`tsc` 两个工程与 `tsdown` 构建均干净。

### 修复

- **DSH 0.2.3+ 上带图请求整条会话报废：`Image request maxImageBytes must be a positive integer.`（`INVALID_ATTACHMENT_REF`）**。DSH 0.2.3 的 `ResolvedPiAiProviderProfile` 把 `requestImageBudgetCount` 列为必需字段，插件手工拼装的 profile 里没有它。`dsh-llm-pi-ai` 的 `resolveImageRequestBudget()` 用 `floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3` 分配每张图的字节预算，除数缺失让结果是 `NaN`；`Math.min(NaN, 1 MiB)` 仍是 `NaN`；上游自己的 `maxImageBytes < 1` 守卫也拦不住，因为任何与 `NaN` 的比较都是 `false`。检查发生在附件存储的 `validateTarget()` 里，早于模型调用，所以只要会话历史里有一张图，每一轮都失败。现在补上 `requestImageBudgetCount: 20`，并按 `ResolvedPiAiProviderProfile` 显式列出同样被漏掉的 `maxRequestImages: 50` 与 `imageOffloadCountQuantum: 10`。20 MiB 的请求级预算与 1 MiB 的每图上限不变，纯文本请求不受影响。
- **桌面端新版把 token 字段包进 `$wbEncrypted` 信封后，只读导入静默失败，卡片只显示「未登录」，说不出原因**。`parseWorkBuddyAuth` 只在 `accessToken` 是字符串时返回凭据，信封对象既不匹配也不报错，于是调用方拿到 `undefined`，走到和「没有任何人登录」一样的分支。现在新增 `encryptedWorkBuddyAuthFields()`：解析出信封里的字段名（`auth.accessToken`、`auth.refreshToken` 等），`doctor` 打印 `desktopAuthFile.encryptedFields` 与对应提示，卡片在未登录区域列出这些字段并指向「连接」。解密不做：信封指名的 AES 密钥只存在于桌面端主进程内存，读另一进程内存不进入本插件。
- 为什么图片这条类型检查没挡住：仓库仍对着 `dsh-llm-pi-ai@0.2.0-rc.2` 的类型做 `tsc`，那一版还没有这几个字段，而 profile 用 `as ResolvedPiAiProviderProfile` 断言，编译器无从发现。新增 `tests/adapter-image-budget.spec.ts` 从运行时把这条算式钉住：正确 profile 得到正的 safe integer（786 432），缺除数则得到 `NaN` 且 `NaN < 1` 为 `false`。
- 测试：新增信封字段识别、`desktopEncryptedFields()` 与图片字节预算用例，21 文件 / 179 全绿；`tsc` 两个工程与 `tsdown` 构建均干净。

## [1.0.24] - 2026-11-14

### 修复

- **部分模型用默认推理档位时整批 400 `code 11133`，上下文压缩每次必挂**。上游目录里 `deepseek-v4.1-flash` 同时声明了两个互相矛盾的标记：`onlyReasoning: true` 表示这个模型只提供思考模式，`canDisableThinking: true` 表示思考可以关掉。插件当时的取值顺序先信了后者，把「关闭」这个档位翻译成一个真会发到上游的字符串 `off`。界面默认不选档位时 pi-ai 会把这个 `off` 直接写进请求体，上游不认这个值，于是回 400 `code 11133`；手动改成 `low`/`high` 走的是另一条取值分支，结果合法，所以只有默认路径会坏。压缩之所以每次必挂是同一个原因而不是第二个 bug：`dsh-compaction-basic` 组装摘要请求时不传 `reasoningEffort`，因此不管界面上选了什么档位，摘要请求都落在 `off` 上。现在 `onlyReasoning` 优先：这类模型不再对外暴露「关闭」档，默认请求不携带 `reasoning_effort`，由插件补上它自己的 `high`，推理通道照常开着。受影响模型：`deepseek-v4.1-flash`、`kimi-k2.8-preview`、`glm-5.3`、`glm-5.3-flash`、`gpt-6-astra`。
- 测试：新增「always-thinking 行不给 `off`」与压缩请求形状用例，19 文件 / 164 全绿；`tsc` 两个工程与 `tsdown` 构建均干净。

### 致谢

- 感谢 @DreamMoonCai 的 #5：把 `onlyReasoning` 提到 `canDisableThinking` 之前，并补上了压缩路径的用例。这是长期未定位的那批压缩 11133 的根因修法。

## [1.0.23] - 2026-10-30

### 修复

- **国际版也开始整批 400 `code 11128`「Illegal API invocation from an unapproved channel」**。同一个业务码有两套成因，靠 `msg` 分：国际区历史成因是 `request illegal`（缺 `X-Conversation-ID`/`-Request-ID`/`-Message-ID` 三件套，1.0.15 已补）；本次 msg 与国内**逐字相同**，说明国际网关自 2026-10-30 起启用了同一条内容级字面指纹检查。而 1.0.22 把结构层（换行打断）用 `regionOf(credential.domain) === 'cn'` 限死在国内，语义层只覆盖已登记的两条原文 ⇒ 国际区一旦出现未登记的过长字面串就照拦。现在结构层**两个区都跑**（它只移动空白字符，语义与字节数都不变），区域判断不再参与防护决策。
- README 排查表补上国际版两种 11128 的判别方式（看 `msg` 是 `request illegal` 还是 `Illegal API invocation...`）。

### 变更

- **支持 DSH 0.2.1-rc.5**：逐文件哈希比对 rc.3 ↔ rc.5，插件实际 import 的十个 `@deepseek-ai/dsh-*` 包（`dsh-llm`、`dsh-llm-pi-ai`、`dsh-system-prompt`、`dsh-file-reference`、`dsh-atomic-write`、`dsh-attachment`、`dsh-home-paths`、`dsh-host-webserver`、`dsh-settings`、`dsh-client-ui-primitives`）代码**逐字节相同**，唯二差异是各包 `package.json` 的 version/pin 与 `dsh-client-modules` 里一行构建 commit 号（`be72761` → `d4db512`）⇒ rc.5 是纯重发版，零 API 变化，插件无需改动。1.0.20 起的 peer 范围 `>=0.2.1-rc.1 <0.3.0-0` 已覆盖 rc.5，真机上不在 `compatibility.json` 豁免名单里也能装（靠范围本身过闸）。
- 测试：区域用例从「国际区只改写不打断」改为「两区都改写也打断」，19 文件 / 162 全绿；`tsc` 两个工程与 `tsdown` 构建均干净。
- 已知上限不变：无空格的长 ASCII 串（URL、base64、`a/b/c` 斜杠串）仍打不断。

## [1.0.22] - 2026-10-29

### 修复

- **国内版又整批 400 `code 11128`：1.0.18/1.0.19 的不换行空格分隔被网关静默吃掉了**。同一串 112 字符的最小触发指纹做四组对照：原文 400；空格换 U+00A0（即当时线上的防护）**仍 400**；换 U+200B **400**；换 `\n` **200**、换 `\t` **200**。结论是网关在匹配前做空白归一化（NBSP 当空格、ZWSP 直接剥掉），所以用「不可见空白」做反指纹必然被下一次升级清零。断点字符改为真实换行 `BOUNDARY_BREAK = '\n'`。
- **中文段落此前是零覆盖**。旧分隔只在 `char === ' '` 处动手，而真实国内 system（9414 字符）里有 2275 个汉字、只有 1071 个空格 ⇒ 可换点仅 144 个，中文长句等于没被处理，而网关匹配的正是逐字符字面串。现在按 Unicode 宽字符段（CJK/假名/韩文/全角）**插入**换行：触点在「前一个字符与当前字符都是宽字符、且当前字符不是行首标点」处，因此不会出现以 `，`/`。` 开头的行；插入而非替换，字符一个不动。
- **新增语义层 `src/fingerprints.ts`（表驱动窄改写），对空白归一化免疫**。改写的是词不是空白，所以网关即便继续归一化空白也拦不住；取代并删除了 `rewriteHarnessBanner` / `HARNESS_BANNER`——旧正则锚定句首 `You are an AI agent powered by DeepSeek Harness`，而当前 DSH 的首段已是 `You are a coding agent powered by the deepseek-v4.1-flash model.`，**旧正则在现版本上完全不命中，是死代码**。新表两条：`DeepSeek Harness` → `DSH`（任意位置、大小写不敏感）；112 字符的 `@` 引用串 → 同义改写。每条都带实测日期与证据（抄同网关先例 dsh-providers-hub 的「无证据不入表」），并有测试断言「必须有日期 note」「改写后不得再含登记串」。
- **出站入口审计**：全仓 `/v2/chat/completions` 只有两处——`chatStream`（全部真实流量，走完整管线）与 `probeEffort`（身体写死 `PROBE_PROMPT`，构造上安全）。后者补了文档闸门：以后谁往它的 body 加调用方文本，必须继承指纹义务并保持 body 固定。

### 变更

- 语义层**两个区都生效**（改写语义中性，不会误伤国际区）；结构层（换行打断）仍只在国内区启用，区域由凭据 domain 判定，非硬编码。
- 无命中时逐字节不变（先 `toLowerCase().includes` 预检），不破坏上游的前缀缓存；分隔器是幂等的不动点（跑两次结果相同）。
- 已知上限（如实记录）：无空格的长 ASCII 串（URL、base64、`a/b/c` 斜杠串）打不断，真实 system 里残留最长段 67 字符；换行层只在国内区。
- 离线验收（真实国内 system 9414 字符，走构建后的产物）：登记串命中 0/0、去掉空白后字符同序、无行首中文标点、不动点、最长连续段 1304 → 67、字符数 9414 → 9432（+0.19%）。测试 19 文件 / 163 全绿。

## [1.0.21] - 2026-10-28

### 修复

- **「刷新」按钮点了积分不动**。根因不在网络而在缓存：状态路由按账号缓存积分快照，TTL 就是设置页那两个刷新间隔（当前账号默认 **15 分钟**），而卡片上的「刷新」按钮与 60 秒轮询调的是**同一个 GET**——缓存还新鲜时，点击只能读回旧值。现在「刷新」带 `?refresh=1`：路由用这个参数绕过积分 TTL 真正回源（`refreshCreditSnapshots({force:true})`），轮询照旧走缓存；状态响应同时加 `Cache-Control: no-store`，避免浏览器把实时文档也缓存起来。
- **README 亮点第 3 条的措辞有歧义**：「教育公益版标记为不支持」被读成了「整个教育版不支持」。实际是**子功能**差异——上游对教育公益版按「企业账号」拒绝签到与成长任务（`daily-checkin` 返回 `400 code 10001`，成长接口 403），而登录、多账号、模型目录、聊天、余额全部照常。按用户给的措辞改为：账号条写「已支持接入教育公益版」，一键签到条**删掉那句否定**。

## [1.0.20] - 2026-10-28

### 变更

- **peer 范围改成显式 `||` 分支，并补上 `engines.dsh`**。此前七处 `@deepseek-ai/dsh-*` 写的是 `^0.2.0-rc.2`：node-semver 只在「范围里某个比较符与该版本 `major.minor.patch` 元组一致、且自身带预发布标签」时才让预发布版本满足范围，而 `^0.2.0-rc.2` 的标签挂在 `0.2.0` 上，够不到 `0.2.1-rc.3`。DSH 自己的闸门用 `includePrerelease` 所以能过（真机 0.2.1-rc.3 已证实），但 **npm/pnpm 安装走普通 semver，会报 `ERESOLVE`**。现在统一写成 `>=0.2.0-rc.2 <0.2.1-0 || >=0.2.1-rc.1 <0.3.0-0`，实测两种模式判定完全一致，且仍然挡住 0.3 线。
- `package.json` 新增 `engines.dsh`，与上述 peer 范围**逐字相同**——插件市场左下角的兼容性角标读的就是这个字段（它读 npm 包的 manifest，不读仓库），两处不同写法会漂移，故用测试断言二者相等。

## [1.0.19] - 2026-10-28

### 修复

- **1.0.18 的指纹打断有个缺口：模型只要在回复里引用过 DSH 自己的提示词，下一轮就又会 400 `code 11128`**。实测网关的扫描范围是 `system` / `developer` / `assistant` 三个角色，**不扫** `user` 和 `tool`；而 1.0.18 只改写了 `system`，所以「助手把提示词原文引用一遍」这条极常见的路径会把被打断的子串重新带回来——此时 system 已经干净，仍被拒。现在 `assistant` 的正文也一并打断；`user` 与 `tool` 保持原样，因为那里是用户自己的文字与文件内容，混进不换行空格会被模型写回文件。

## [1.0.18] - 2026-10-27

### 修复

- **国内版又重新每个请求都 400 `code 11128`（渠道风控升级）**：国内网关不再只认那句身份横幅，改为按**字面连续子串**匹配 DSH 自己提示词里的原文（实测最小触发串是 `Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root` 这 111 个字符）。逐个改词是打不完的仗，所以改成**打断子串**：转发前把国内区域的 system 消息里每隔一段距离的一个空格换成不换行空格 U+00A0（`separateTokenBoundaries()`），任何连续子串都无法完整存活，而提示词文字、语义和字数都不变。只动 system 消息（即 DSH 自己的提示词），不碰工具结果和用户内容，避免 U+00A0 被写回文件；1.0.14 的横幅改写保留。
- **DSH 0.2.1 拒绝加载本插件**：`peerDependencies` 里七处 `@deepseek-ai/dsh-*` 原本钉死 `0.2.0-rc.2`，DSH 0.2.1 的兼容性检查因此判定不兼容并拒绝整行。改为 `^0.2.0-rc.2`（`^0.2.0-rc.2` 会钉住 minor，放行 0.2.x、仍挡住 0.3），并把 `@earendil-works/pi-ai` 放宽到 `^0.87.1 || ^1.1.0`（0.2.1 起 DSH 改用 pi-ai 1.x）。已在 0.2.1-rc.2 + pi-ai 1.1.0 的依赖组合下通过类型检查。

### 变更

- 移除对 `settings.register()` 的调用：dsh-settings 0.2.1 去掉该 API，改为从插件自己的 `Config` schema 生成配置表单，插件无需再注册。卡片配置仍写插件自己的文件。

## [1.0.17] - 2026-10-24

### 修复

- **教育公益版不显示徽标且积分为 0**：使用官方 `/console/accounts` 的 `type=ultimate` 映射教育公益版，并改用 `/v2/billing/meter/get-enterprise-user-usage` 读取企业/教育额度；个人版额度接口保持不变。

## [1.0.16] - 2026-10-24

### 新增

- 支持读取官方账号 `type` 字段，区分并显示国内版的「个人版」与「教育公益版」徽标。
- 教育公益版保留登录、账号管理、模型目录、余额和聊天功能，并隐藏/阻止不适用的签到与成长操作；个人版签到行为不变。
- 桌面端加密 auth 文件也可提供版型身份，且不会覆盖插件已保存的 token。

## [1.0.15] - 2026-10-22

### 修复

- **国际版每个请求都 400 `code 11128`**：国际网关现在要求 `X-Conversation-ID`、`X-Conversation-Request-ID`、`X-Conversation-Message-ID` 会话头三元组；插件为每次 chat 请求自动生成并补齐 32 位十六进制 ID。
- **插件面板首次打开默认显示国际版**：合并卡片现在固定从国内版开始，仍可手动切换到国际版。

## [1.0.14] - 2026-10-22

### 修复

- **国内版每个请求都 400 `code 11128`（渠道风控）**：国内网关会拒绝首条 system 消息以 `You are an AI agent powered by DeepSeek Harness` 开头的请求，判据锚定句首、大小写不敏感。`prepareChatBody()` 现在在转发前把该品牌词改写为 `DSH`，其余字符原样保留；未安装 `dsh-purge` 的环境此前会因此每个请求都被拒。README 的故障排查表同时给出 `includeHarnessIdentity: false` 的备用做法。

## [1.0.13] - 2026-10-18

### 修复

- **没选档位时正文仍漏 `<analysis>` / `<summary>` 标签**：1.0.10 只是让「上游只声明单个固定 `reasoning.effort`」的模型有了一个可选档位，但选择器没有默认值，于是 DSH 发出的请求不带 `reasoningEffort`；而没有档位时 pi-ai 只在 `thinkingLevelMap.off` 是字符串时才发 `reasoning_effort`，我们的 `off` 是 `null`，结果一个字段都不发，上游不建 `reasoning_content` 通道，模型只能把草稿写进正文。现在由 shim 兜底：`fixedEffortOf()` 按当前区域目录里该模型声明的固定 effort，`prepareChatBody()` 在请求本身没有 `reasoning_effort` 时补上；已显式选过档位的请求不受影响。

## [1.0.12] - 2026-10-18

### 修复

- **连登天数改为与官网 growth-center 同源**：1.0.11 显示的是上游 `streak_days`（活动期签到次数），与官网页面上的「本月已连登 N 天」不是同一个数。官网该数字来自 `GET /activity/growth/streak` 的 `streak.days`——**没有 `/v2` 前缀**（`/v2/activity/growth/streak` 返回 404，所以插件里那个读取函数一直拿到空值）。现在读这个端点，标签恢复为「连登 N 天」/「N-day streak」，仅在读取失败时退回 `streak_days`。

## [1.0.11] - 2026-10-18

### 修复

- **撤回 1.0.10 的「连续签到天数」重算**：1.0.10 用 `checkin_dates` 自行推算连续天数，凭空造出了第三个数字——上游 `streak_days` 是活动期签到次数，站点又显示自己的口径，三方对不上。现在如实显示上游 `streak_days`，并把标签从「连续签到 N 天」改为「本活动内签到 N 次」/「N check-ins this event」，不再声称连续。

## [1.0.10] - 2026-10-18

### 修复

- **正文偶现 `<analysis>` / `<summary>` 标签**：上游对一批模型（如国际版 `deepseek-v4.1-flash`、`balanced-model`、国内版 `hy3`、`deepseek-v4-pro`）只声明单个固定 `reasoning.effort`。插件此前把它当作「没有推理档位」，于是从不发送 `reasoning_effort`，上游便不建立 `reasoning_content` 通道，模型只能在正文里画推理草稿。现在这类模型以该固定档位声明推理能力并始终带上 `reasoning_effort`，同时不再进入推理探测队列。
- **「连续签到 N 天」把活动期累计天数当成连续天数**：上游 `streak_days` 统计的是活动窗口内的签到总次数（实测「11 次」里有两天没签）。改为按 `checkin_dates` 计算真正以今天（或昨天）为终点的连续天数，字段缺失时才退回原值。

### 新增

- **模型列表按实际可用性收敛**：上游目录不声明账号级可见性，付费档模型（国际版 `primary-model`、`gpt-5.5` 等）要到真实请求才返回 `is not allowed for user type`。现在首次遇到该错误就把模型从选择器隐藏（会话内记忆、刷新目录时重置），已选该模型的会话照常工作。

## [1.0.9] - 2026-10-09

### 变更

- 两版 README 的三张界面截图换回未经压缩的原图（`docs/card-accounts.png` / `docs/card-models.png` / `docs/model-picker.png`，共约 2.5 MB），细节清晰度恢复；npm 包体积随之增大。

## [1.0.8] - 2026-10-09

### 变更

- 两版 README 的五条亮点按用户措辞重写：**登录**（「免桌面端登录」，桌面 App 凭据仍可只读导入）、**账号**（补上余额预警与账号备注）、**一键签到**（「提供自动签到，默认关闭」）、**设备隔离**（各自的凭据、模型目录、余额相互隔离；切换账号不影响在途请求）、**开箱即用**（安装启用即可用，无需额外配置，现已支持 0.2.0-rc.2 桌面端）。

## [1.0.7] - 2026-10-09

### 变更

- 两版 README：新增三张界面截图（账号与余额、模型范围与开关、模型选择器），放在「快速开始」上方，资源位于 `docs/`。
- 亮点第 3 条由「国内一键」改名为「一键签到」，内容不变。
- 亮点第 4、5 条重写，换成更有特色的两条：**两个区域彼此独立**（各自的凭据、各自的模型目录、各自的余额；某区域目录为空就保持为空，绝不借用另一区域的名单；切换账号不影响在途请求）与**不碰你的桌面端**（桌面端登录态只读、从不回写；插件只保存自己 OAuth 得到的区域凭据副本，「断开」只删这些副本）。原先的「实时价格」与「Provider」不再列为亮点。
- 删除两版 README 的「模型与价格」整节（接口实现未变）。
- npm 包 `files` 加入 `docs`，使 tarball 里的 README 图片可用。

## [1.0.6] - 2026-10-09

### 修复

- 国际版重新列出 `deepseek-v4.1-flash`（`x0.00`）。1.0.5 删除本地兜底名单后，国际版改由 `/v2/enterprises/personal/models` 取目录，而该接口是一份**残缺视图**——它不返回 `deepseek-v4.1-flash`，还把 `hy4-preview` 报成 `x0.00`（促销态）。现在国际版与国际版 App 读同一个接口 `GET https://www.workbuddy.ai/v3/config`，该方法还一并带回 `gpt-6-astra`、`glm-5.3-flash`、`kimi-k2.8-preview`。旧的 `/v2/enterprises/personal/models` 保留为兜底路径，仅当 `/v3/config` 不可用时才使用。

## [1.0.5] - 2026-10-09

### 变更

- **删除本地价格表，两区域一律以各自实时目录为准。** 此前插件内置一份价格与免费名单（`src/product-config.ts`），并在国际版里覆盖目录返回的 `credits`。现在这份表已整体移除：模型是否存在、上下文与推理档、`credits` 价格全部照搬该区域目录，产品上新或调价即时生效，不再等插件发版。国内版此前已是实时权威，本次与国际版统一。
- 相应地，未拿到区域目录前列表为空是刻意行为——一个区域不会借用另一个区域的模型清单（原国际版的本地兜底三模型已不存在）。
- `credits` 是叠加限时活动折扣后的展示价：`hy4-preview` 活动期内显示 `x0.00`、活动外为 `x0.29`，插件不再自行从严判定，直接照搬上游当前公布值。
- 配置项 `productConfigFile` / 环境变量 `DSH_WORKBUDDY_PRODUCT_CONFIG` 移除；`doctor` 不再输出产品配置来源，改为提示「价格实时读取自各区域目录」。
- 两版 README：副标题改为「无需下载 WorkBuddy 桌面端」，「免费模型」章节改写为「模型与价格」，说明实时目录与限时活动折扣；亮点第 3/4/5 条重写（国内一键签到/猫猫旅行/成长任务、实时价格、Provider 按登录出现）。

## [1.0.4] - 2026-10-09

### 修复

- 未登录时「模型」设置页不再出现 WorkBuddy Provider。此前 Provider 与目录条目在启动时无条件注册，模型页会列出一个没有凭据、无法使用的路由；现在按区域凭据决定注册与注销：登录该区域后才出现，断开或移除最后一个账号后随之消失。两半（adapter 与目录条目）同进同退，避免出现「列出但不可用」的半注册状态。

### 变更

- 未登录提示去掉「桌面 App 不是必须的」，只保留「点击『连接』通过 WorkBuddy 网站登录。」
- 两版 README 改为居中标题 + 徽标（许可证、DSH 版本、Provider 数、默认免费、零运行时依赖），删除「本插件独立于其它 WorkBuddy 插件」句、`## 和其他 WorkBuddy 插件的关系`、`## 已知限制` 与架构参考一行。

## [1.0.3] - 2026-10-09

### 修复

- 修复点击「连接」后浏览器打开的登录链接丢失 `state` 参数、站点报「登录链接不完整」的问题。Windows 下改用 `rundll32.exe url.dll,FileProtocolHandler`，不再经 `cmd /c start`——`cmd.exe` 会把 URL 里的 `&` 当成命令分隔符，把 `&state=…` 截断。
- 修复已登录一个区域后另一个区域点不动的问题。此前所选区域未登录时会强制回落到「已登录的区域」，导致第二个区域永远无法添加；现在所选 tab 始终生效，仅在首次发现已登录区域时做一次性预选。
- 移除与「连接」功能重复的「打开登录页」按钮（同一链接、同一动作，且两个标签页会争抢一次性 login state）。

### 变更

- Provider 显示名改为 **WorkBuddy 国际版** / **WorkBuddy 国内版**。
- 默认 README 改为英文：`README.md` 为英文，中文移至 `README.zh.md`。

## [1.0.2] - 2026-10-09

### 修复

- 未登录界面新增国内/国际区域切换，修复此前只能发起国内登录、国际版没有入口的问题。
- 点击「连接」不再重复打开登录页：此前宿主与页面各开一个标签页，两者争夺同一个一次性登录 state，先打开的成功、后打开的提示「登录链接不完整」。现在只由宿主打开，页面保留「打开登录页」作为兜底链接。

## [1.0.1] - 2026-10-09

### 修复

- 统一设置卡片与主机控制路由使用的安全请求头，修复点击“连接”等操作时被错误拒绝的问题。

## [1.0.0] - 2026-10-09

首个独立版本，以 `dsh-workbuddy` 名称发布并使用独立标识。

### 新增

- 双区域 Provider：`workbuddy-ai`（国际，显示为 **WorkBuddy**）与 `workbuddy-cn`（国内，显示为 **WorkBuddy 国内**）
- 按区域浏览器 OAuth 登录（`auth/state` → `authUrl` → 轮询 `auth/token`），凭据只写插件自己的副本
- 只读导入桌面 App 凭据（`workbuddy-desktop-ai.info` / `workbuddy-desktop.info`）
- 区域隔离的多账号列表、显式切换、剩余积分显示与连通性测试
- 国内区域可选自动签到（默认关闭，仅对勾选账号生效）
- 免费模型名单以应用下发产品配置为准，缺失时回退到内置名单
- 设置卡片：连接/断开、账号管理、`免费模型 / 全部模型` 范围切换、刷新间隔
- 命令行：`login` / `status` / `doctor` / `logout`（`status`、`doctor` 支持 `--json`）
- 双语 README（[English](./README.md) / [中文](./README.zh.md)）与 CI 工作流

### 标识（与 `dsh-connect-workbuddy` 完全隔离）

| 项 | 值 |
|---|---|
| Provider | `workbuddy-ai` / `workbuddy-cn` |
| 凭据文件 | `.workbuddy-ai-auth.json` / `.workbuddy-cn-auth.json` |
| 心跳文件 | `.workbuddy-ai-host-heartbeat.json` |
| 设置文件 | `.workbuddy-ai-settings.json` |
| 探测缓存 | `.workbuddy-ai-probe.json` |
| 环境变量 | `DSH_WORKBUDDY_AUTH_FILE` / `DSH_WORKBUDDY_CN_AUTH_FILE` / `DSH_WORKBUDDY_PRODUCT_CONFIG` |
| 控制头 | `X-WorkBuddy-Control-Key` |

### 适配

- 对齐 DSH `0.2.0-rc.2`：所有 `@deepseek-ai/dsh-*` peer 依赖精确锁定 `0.2.0-rc.2`，`@earendil-works/pi-ai` 为 `^0.87.1`
