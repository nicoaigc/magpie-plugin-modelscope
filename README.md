# modelscope — ModelScope 魔搭

ModelScope（国内站 `modelscope.cn` / 国际站 `modelscope.ai`）的运行时插件：
**每日签到领魔粒 + 余额查询 + OpenAI 兼容推理转发**。

一个 provider 同时服务两个站 —— 站点是 token 的属性，不是卡片的属性。

## 两种装法

### 喜鹊（magpie / OpenCode）

本仓库同时是一个 npm 包，包名 `@nicoaigc/opencode-modelscope-auth`。
`opencode.mjs` 给 OpenCode 1.x / magpie 插件宿主，`opencode2.mjs`（`exports["."]`）
给 OpenCode 2.x。按宿主通常的插件安装方式指向本包即可。

**注意**：OpenCode 2.x 的适配层没有位置承载 magpie 特有的 `usage` 与
`checkin` 钩子——签到和余额查询在 2.x 侧不会被调用，转发照常。
需要签到请在 magpie 1.x 宿主或 aiRouter 里装。

### aiRouter

把 `index.mjs`（以及 `manifest.json`）放进宿主的运行时插件目录，id 为 `modelscope`：

```
plugins/runtime/modelscope/
├── index.mjs
└── manifest.json
```

在 aiRouter 里可直接安装：

```
pnpm plugin:install <本仓库路径> --id modelscope
```

或在管理面「插件管理 → 安装插件 → 手动上传 .mjs」上传 `index.mjs`。
清单里 `runtime.sha256` 钉死了入口文件的哈希；改过 `index.mjs` 必须同步重算，
否则加载器会以 `sha256_mismatch` 拒绝加载。

装完**启用**，再登录：只需一个 ModelScope 访问令牌（`ms-` 开头），
在 <https://modelscope.cn/my/myaccesstoken> 创建。
国内站与国际站的令牌各自独立，一个令牌只在它签发的站有效。

## 三件事分别怎么做

| 能力 | 上游 | 说明 |
|---|---|---|
| 签到 | `GET /api/v1/users/login/info` | 这个 GET 的**副作用**就是网站签到 |
| 余额 | `GET /openapi/v1/magicubes/balance` | 只读 |
| 转发 | `https://api-inference.modelscope.cn/v1` | 标准 OpenAI 兼容，`Bearer <token>` |

### 签到为什么不是调一个接口

ModelScope 的 OpenAPI **没有**签到端点。签到是 `login/info` 的副作用：
一次 GET 算一次网站登录，服务端据此发放当日魔粒
（`daily_active` 200 / `aliyun_bindlogin` 50），一天只发一次。

所以判定「今天到底签上了没有」不能看那个 GET 的状态码 —— 它恒返回 200，
昨天签过今天再打也是 200。只能看账单在触碰前后有没有涨：

```
① 读今天的账单 → daily_active 已在里面？ → 已签过，返回 already，不再触碰
② 不在 → GET login/info（这才是签到）
③ 再读账单 → 与 ① 的差值 = 这次真正领到的魔粒
```

**跳过 ③ 直接报 claimed，等于对着一个恒返回 200 的接口撒谎。**

### 已经签过就不再触碰

宿主在没看到 claimed 时会每半小时重问一次。若每次重问都去碰
`login/info`，一个早上就能碰十几次 —— 在网站看起来就是签了十几次，
属于异常行为。所以 `already` 分支只读一次账单就返回。

## 纪律（这些不是可选的美化）

- **不谎报**：账单读不完整 → `failed`（宿主会重试），不报 `claimed`。
- **不把「读不懂」读成「余额 0」**：`available_balance` 缺失即报错。
- **不让风控变成「稍后重试」**：403 明确提示可能是风控，建议手动签到；
  让人对着封禁一直重试只会加深封禁。
- **`total_amount` 不是 `amount`**：读错字段不会报错，只会让每行都算成 0，
  于是签到永远报「账单无新增」—— 这是本文件里最隐蔽的一个坑。
- **账单参数是 `?page=1`**：写成 `page_number` 服务端会忽略并回第一页。
- **金额按 `type === "EARN"` 过滤**：账单里还有 `SPEND_CONFIRM`（消费）
  与到期行，混进去会把花掉的也算成领到的。

## 出站域名

```
modelscope.cn  modelscope.ai
api-inference.modelscope.cn  api-inference.modelscope.ai
```

## 与 `magpie-plugin-msmoli` 的关系

社区包 `magpie-plugin-msmoli` 只做签到与余额，**没有 `loader()`**，
因此在 aiRouter 里转发不了任何请求（`prepareRuntimeDispatcher` 会返回
`loader_returned_no_fetch`）。本插件在它的思路上补齐了转发，
并按 aiRouter 的运行时插件契约（`ModelscopeAuthPlugin` 命名导出）重写。

签到链路的防护逻辑（先读基线、账单差值、不重复触碰）来自该包的实践；
如果它后续更新了上游字段，本文件需要跟着核对。

## 模型清单为什么写死在 `config()` 里

报错 `plugin_models_unavailable` 时，问题不在上游，在这里：

```
this is a plugin account: its catalog comes from the plugin's own model list,
not from a `/v1/models` request.
```

aiRouter 的目录刷新对**插件账号**不走 `/v1/models` —— 它只调 `config({ provider })`
并读 `provider[id].models`。插件不声明 `models`，刷新就报上面那句，界面一个模型都看不到。

原因是插件账户的 `base_url` 往往是站点地址而不是 API 端点，拿它拼 `/v1/models`
必然 404。所以清单只能由插件自己给。

### 36 个模型（2026-11 实拉）

id 必须带组织前缀，`Qwen/Qwen3.8-Flash-Next` 不能简写成 `Qwen3.8-Flash-Next`：

```
$ curl .../v1/chat/completions -d '{"model":"Kimi-K3.1-Pro",...}'
{"error":{"message":"Invalid model id: Kimi-K3.1-Pro"}}

$ curl .../v1/chat/completions -d '{"model":"moonshotai/Kimi-K3.1-Pro",...}'
{"error":{"message":"Authentication failed, ..."}}
```

后者越过模型校验、只在认证处失败，说明 id 形态对了。

两个图像编辑模型（`Qwen/Qwen-Image-Edit`、`MusePublic/Qwen-Image-Edit`）
不在清单里：它们不走 chat/completions。

### 没有 `limit` 和 `capabilities`，是有意的

`/v1/models` 只回裸 id，模型详情接口 `/api/v1/models/<id>` 也没有结构化的
上下文窗口字段。编一个数字会**骗过 agent 的提示尺寸** —— 它按编的上限塞历史，
真的超了才 400，那次调用已经花掉了。

同理不乱标 `attachment: true`：哪些模型真支持图片输入得逐个实测，
乱标会让 UI 放行上传，再由上游 400 拒掉。

能从权威来源拿到这些数字时再补 `limit: { context, output }`。
