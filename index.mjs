// ModelScope 魔搭（国内站 modelscope.cn / 国际站 modelscope.ai）for magpie / aiRouter.
//
// ── 这个插件做三件事 ──
//   签到   GET /api/v1/users/login/info 的副作用就是「网站签到」，服务端据此发放当日魔粒
//   额度   READ /openapi/v1/magicubes/balance + /transactions（只读，改上游状态的是签到）
//   转发   OpenAI 兼容推理端点，Bearer <ms- token>，模型目录实时拉
//
// ── 为什么签到是「读账单 → 触碰 → 再读账单」而不是「调一个签到接口」──
// ModelScope 的 OpenAPI 里**没有**签到端点。签到是 login/info 的副作用：
// 一次 GET 就算一次网站登录，当日额度随之发放（daily_active 200 魔粒 /
// aliyun_bindlogin 50 魔粒），一天只发一次。所以判定「今天到底签上了没有」
// 不能看那个 GET 的状态码（200 不代表今天新发了，可能昨天就发过了），
// 只能看魔粒账单在触碰前后有没有涨。这是本文件里最关键的一条：
// 不读账单就报 claimed，等于对着一个恒返回 200 的接口撒谎。
//
// ── 为什么不只信账单 ──
// 账单是异步落库的：网页手动签到后立刻查，可能还没有那一行。
// 所以触碰前还会读一次 earn/rules 的 daily_active.today_used（只读，
// 服务端当天口径）。两个源任一确认已领，就直接 already，不再触碰。
// 两个源都读不到时，才区分「请求失败」与「两页都没越过今天」，
// 并且识别 24h 冷却——昨天领过、今天还没到 24h 不是故障，重试也领不到。
//
// ── 为什么一个 provider 同时管两个站 ──
// 站点是 token 的属性，不是卡片的属性：一个 ms- token 只在它签发的那个站有效
// （实测，跨站一律 401）。让用户为同一个账号建两张卡是错的分类。
// 所以站点在每次调用时按 token 探测，探测结果记在凭据的 `site` 字段上，
// 重启后直接复用，不再先打一次 401。
//
// ── 转发为什么给 apiKey 而不自己写 fetch ──
// 推理是标准 OpenAI 兼容，没有任何需要改头改体的地方。宿主对
// `{ baseURL, apiKey }` 会补一个只加 Authorization 头的 fetch，
// 而出站校验、超时、限长仍留在宿主的 deliver 里 —— 自己实现 fetch
// 反而是把那些防护绕过去。

// ── 站点档案 ───────────────────────────────────────────────────────
// 两个站同后端、同路径、同 daily_active 规则，但账号与 token 各自独立。
const CN = {
  key: "cn",
  site: "https://modelscope.cn",
  inference: "https://api-inference.modelscope.cn/v1",
  label: "魔搭社区",
  where: "国内站",
}
const INTL = {
  key: "intl",
  site: "https://modelscope.ai",
  inference: "https://api-inference.modelscope.ai/v1",
  label: "魔搭社区（国际版）",
  where: "国际站",
}
const SITES = [CN, INTL]

const ID = "modelscope"
const NAME = "ModelScope 魔搭"

// 当日的魔粒发放规则。这类额度 24 小时过期，不累积。
const DAILY_RULES = ["daily_active", "aliyun_bindlogin"]

const LOGIN_INFO = "/api/v1/users/login/info"
const BALANCE = "/openapi/v1/magicubes/balance"
const TXNS = "/openapi/v1/magicubes/transactions"
// 第二个确认源：服务端口径的「今天已领几次」。账单是异步落库的，
// 手动在网页签到后紧接着查账单可能还没有那一行，而这里已经是 1。
const EARN_RULES = "/openapi/v1/magicubes/earn/rules"

// 签到走的是网站的会话，不是 OpenAPI：token 以 Cookie 的形态带上。
// 推理则走标准 Authorization: Bearer，两者不要混。
const SESSION_COOKIE = "m_session_id"

// 站点自己认的是浏览器 UA。裸 fetch 的 UA 实测会拿到不同答案。
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"

const TIMEOUT_MS = 8000
const MAX_BODY = 256 * 1024
// 服务端把 page_size 封在 50，要更多也只能拿到 50。
// 一页读满不代表「今天的记录不在这页」——别人手动签到后账单可能超过 50 行。
// 所以最多扫两页，并且扫到早于今天的记录就停（账单按时间倒序）。
const PAGE_SIZE = 50
const TXNS_PAGES = 2
// daily_active 的发放是 24h 冷却，不是按自然日重置：
// 昨天 23:50 领过，今天 00:10 仍领不到，这不是故障，不要触发重试。
const COOLDOWN_HOURS = 24
// 签到钩子的总预算，不是单个请求的。宿主给一轮签到 2 分钟，
// 一个慢账号不该把后面账号的时间吃掉。
const CHECKIN_BUDGET_MS = 25 * 1000
const USAGE_BUDGET_MS = 18 * 1000

const RISK = "可能触发了风控，请稍后重试或到网站手动签到"

// ── 模型清单 ────────────────────────────────────────────────────────
/**
 * 静态模型表（2026-11 由 `GET /v1/models` 实拉，36 个对话模型）。
 *
 * ── 为什么必须写在这里，而不是靠 /v1/models 现拉 ──
 * 本网关的目录刷新对**插件账号**不走 `/v1/models`：它只调用插件的
 * `config({ provider })` 并读 `provider[id].models`（见
 * `packages/catalog/src/plugin-models.ts`）。插件不声明 models 时，
 * 刷新直接报 `plugin_models_unavailable`，界面上一个模型都没有。
 * 原因是插件账户的 `base_url` 往往是站点地址而非 API 端点，拿它拼
 * `/v1/models` 必然 404 —— 所以清单只能由插件自己给。
 *
 * ── 为什么没有 `limit`（上下文 / 输出上限）──
 * ModelScope 的 `/v1/models` 只回裸 id，模型详情接口
 * （`/api/v1/models/<id>`）也没有结构化的上下文窗口字段。
 * 编一个数字会**骗过 agent 的提示尺寸**：它会按编的上限去塞历史，
 * 真的超了才 400，而那时已经花掉一次调用。
 * 所以这里只声明 id 与显示名，上限留给上游自己报错。
 * 哪天能从权威来源拿到，再补 `limit: { context, output }`。
 *
 * ── 为什么不声明 capabilities ──
 * 同理：哪些模型真支持图片输入，得逐个实测才作数。
 * 乱标 `attachment: true` 会让 UI 允许上传图片，然后由上游 400 拒掉。
 */
const MODEL_IDS = [
  "deepseek-ai/DeepSeek-V4-Flash-0731",
  "deepseek-ai/DeepSeek-V4-Pro",
  "deepseek-ai/DeepSeek-V4-Pro-0813",
  "deepseek-ai/DeepSeek-V4.1-Flash",
  "deepseek-ai/DeepSeek-V4.1-Flash-1017",
  "early-access/EA-29B-A4B",
  "MedAIBase/AntAngelMed",
  "meituan-longcat/LongCat-Flash-Lite",
  "MiniMax/MiniMax-M1-80k",
  "MiniMax/MiniMax-M3",
  "mistralai/Mistral-Large-Instruct-2407",
  "moonshotai/Kimi-K3.1-Pro",
  "nex-agi/Nex-N2.5-mini",
  "nex-agi/Nex-N2.5-Pro",
  "opencompass/CompassJudger-1-32B-Instruct",
  "OpenGVLab/InternVL3_5-241B-A28B",
  "PaddlePaddle/ERNIE-4.5-0.3B-PT",
  "PaddlePaddle/ERNIE-4.5-21B-A3B-PT",
  "PaddlePaddle/ERNIE-4.5-300B-A47B-PT",
  "PaddlePaddle/ERNIE-4.5-VL-28B-A3B-PT",
  "Qwen/Qwen3.5-122B-A10B",
  "Qwen/Qwen3.5-27B",
  "Qwen/Qwen3.5-35B-A3B",
  "Qwen/Qwen3.5-397B-A17B",
  "Qwen/Qwen3.8-27B",
  "Qwen/Qwen3.8-Flash-Next",
  "Shanghai_AI_Laboratory/Intern-S1",
  "Shanghai_AI_Laboratory/Intern-S1-mini",
  "Shanghai_AI_Laboratory/Intern-S2-Preview",
  "stepfun-ai/Step-3.5-Flash",
  "stepfun-ai/Step-3.7-Flash",
  "stepfun-ai/Step-5-Preview",
  "XGenerationLab/XiYanSQL-QwenCoder-32B-2412",
  "XGenerationLab/XiYanSQL-QwenCoder-32B-2504",
  "ZhipuAI/GLM-4.7-Flash",
  "ZhipuAI/GLM-5.2",
]

/** `Qwen/Qwen3.8-Flash-Next` 的显示名去掉组织前缀，卡片上不重复一遍厂商。 */
function displayNameOf(id) {
  const bare = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id
  return bare || id
}

/** 一个模型的 config 条目。只给名字 —— 理由见 MODEL_IDS 的注释。 */
function configModelOf(id) {
  return { name: displayNameOf(id) }
}

// ── token 的取用 ───────────────────────────────────────────────────
// 能发出去的值：可见 ASCII。否则它会带着换行/空格进 fetch 的报错信息里，
// 而宿主会把那条信息原样显示出来 —— token 就此泄露到日志和截图上。
const SENDABLE = /^[\x21-\x7e]+$/

const rawKey = (auth) =>
  auth?.type === "api" && typeof auth.key === "string" ? auth.key.trim() : ""

const tokenOf = (auth) => {
  const k = rawKey(auth)
  return k && SENDABLE.test(k) ? k : ""
}

// 有 key 但不可用，与「压根没登录」是两件事：前者让用户去改 token，
// 后者让用户去登录，指错地方等于没指。
const unusableKey = (auth) => {
  if (auth?.type !== "api") return false
  const k = rawKey(auth)
  return k !== "" && !SENDABLE.test(k)
}

// ── 小工具 ─────────────────────────────────────────────────────────
// 账单金额可能是小数，保留两位。实测是整数魔粒，
// 但银两的分层是 0.5/1/2，求和后会冒出 0.30000000000000004。
const yin = (n) => Math.round(n * 100) / 100

const fmt = (n) => new Intl.NumberFormat("en-US").format(n)

// 北京的今天。签到按北京时间切日，不是按宿主机器的时区 ——
// 一台 UTC 的机器在 16:00 UTC 就已经是北京的第二天了。
function todayCN(now = Date.now()) {
  const d = new Date(now + 8 * 3600 * 1000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(
    d.getUTCDate(),
  ).padStart(2, "0")}`
}

// ── 一个带预算的 JSON 请求 ──────────────────────────────────────────
// 预算贯穿整条链：DNS、连接、响应头、读 body 都在同一个 deadline 下。
// 只给单请求设超时是不够的 —— 读者读到一半停住，钩子照样超预算。
async function json(profile, token, path, deadline, { method = "GET", body } = {}) {
  const left = deadline - Date.now()
  if (left <= 0) throw failure("timeout", "读取超时")

  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(new Error("timeout")), Math.min(TIMEOUT_MS, left))
  const aborted = new Promise((_, reject) => {
    ctl.signal.addEventListener("abort", () => reject(ctl.signal.reason), { once: true })
  })
  aborted.catch(() => {})

  const headers = {
    Cookie: `${SESSION_COOKIE}=${token}`,
    Authorization: `Bearer ${token}`,
    "User-Agent": UA,
    Referer: profile.site + "/",
    Accept: "application/json",
  }
  if (body !== undefined) headers["Content-Type"] = "application/json"

  let res
  try {
    res = await Promise.race([
      aborted,
      fetch(profile.site + path, {
        method,
        // 每一跳重定向都拒绝：离开 origin 的重定向会把会话 cookie 带出去。
        redirect: "error",
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: ctl.signal,
      }),
    ])
    const text = await Promise.race([aborted, readBounded(res)])
    let parsed = null
    try {
      parsed = text ? JSON.parse(text) : {}
    } catch {
      parsed = null
    }
    // 空 body 不是一个回答：中间盒的裸 401 说的是「路径不对」，
    // 不是「站点拒绝了 token」。把它读成 {} 会在风控被误判为登出。
    return { res, body: parsed, ok: parsed !== null }
  } catch (e) {
    if (res) {
      try {
        await res.body?.cancel?.()
      } catch {}
      try {
        ctl.abort(new Error("read abandoned"))
      } catch {}
    }
    throw e instanceof Failure ? e : failure("network", saidFailure(e, ctl))
  } finally {
    clearTimeout(timer)
  }
}

// readBounded 读响应文本，超过上限就拒。
// 上游的错页、代理的 HTML 不该把宿主的内存吃掉。
async function readBounded(res) {
  const declared = Number(res.headers?.get?.("content-length") ?? NaN)
  if (Number.isFinite(declared) && declared > MAX_BODY) throw failure("too_large", "响应过大")
  if (!res.body) {
    const text = await res.text()
    // byteLength 而不是 length：256 KiB 的中文算成 85K 个 UTF-16 单元，
    // 会让三分之一兆的响应从上限底下溜过去。
    if (new TextEncoder().encode(text).byteLength > MAX_BODY) throw failure("too_large", "响应过大")
    return text
  }
  const reader = res.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BODY) throw failure("too_large", "响应过大")
      chunks.push(value)
    }
  } finally {
    reader.releaseLock?.()
  }
  const all = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    all.set(c, at)
    at += c.byteLength
  }
  return new TextDecoder().decode(all)
}

// ── 错误 ────────────────────────────────────────────────────────────
// 用带 kind 的异常而不是裸 Error：调用点要按「token 失效」与「网络抖」
// 分别给出不同的下一步（重新登录 vs 稍后重试）。
class Failure extends Error {
  constructor(kind, message) {
    super(message)
    this.kind = kind
  }
}

function failure(kind, message) {
  return new Failure(kind, message)
}

const deadToken = (where) => failure("expired", `${where}的访问令牌已失效，请重新登录`)

// signedOut 判断一个异常是不是「token 被拒」。
const signedOut = (e) => e instanceof Failure && e.kind === "expired"

function saidFailure(e, ctl) {
  if (ctl?.signal?.aborted) return "请求超时或已中断，稍后自动重试"
  if (e instanceof Failure) return e.message
  const m = String(e?.message ?? e)
  if (/abort|timeout/i.test(m)) return "请求超时，稍后自动重试"
  if (/redirect/i.test(m)) return "站点返回了跨域重定向，已拒绝"
  return `网络请求失败（${m.slice(0, 80)}）`
}

// gate 把「HTTP 状态 + 业务码」翻成一个决定。
// 401 是 token 被拒；403 通常是风控（账号可能是好的，只是这次请求被拒）。
function gate(profile, res, body, soft) {
  if (res.status === 401) throw deadToken(profile.where)
  if (res.status === 403) throw failure("risk", RISK)
  if (res.status === 429) throw failure("rate", "请求过于频繁，稍后自动重试")
  if (res.status >= 500) throw failure("upstream", "站点暂时不可用，稍后自动重试")
  if (res.status >= 400) {
    const msg = body?.Message || body?.message || body?.error?.message || `HTTP ${res.status}`
    throw failure("http", String(msg).slice(0, 120))
  }
  // 业务层的失败码：ModelScope 把 "Success": false 放在 200 里
  if (body && body.Success === false) {
    throw failure("api", String(body.Message || "站点拒绝了这个请求").slice(0, 120))
  }
  if (body && body.success === false && res.status === 200) {
    throw failure("api", String(body.message || "站点拒绝了这个请求").slice(0, 120))
  }
  return body
}

// ── 站点探测 ───────────────────────────────────────────────────────
// 记下每个 token 属于哪个站，省掉「先打国内站吃一次 401」。
// 与 names 一样按 token 缓存且限长：宿主是长活进程，token 会来来去去。
const sites = new Map()
const names = new Map()
const CACHE_MAX = 64

function remember(map, token, value) {
  map.delete(token)
  map.set(token, value)
  while (map.size > CACHE_MAX) map.delete(map.keys().next().value)
}

// probeSite 找出 token 属于哪个站，并顺手确认它还有效。
// 刚被 401 的站不重试 —— 那就是我们正在排除的那一个。
function orderSites(token, declined) {
  const known = sites.get(token)
  const out = []
  if (known) out.push(known)
  for (const p of SITES) if (!out.includes(p) && p !== declined) out.push(p)
  return out
}

// ── 签到 ────────────────────────────────────────────────────────────
/**
 * 领当日魔粒。
 *
 * 步骤是「读基线 → 触碰 → 读增量」，因为 login/info 恒返回 200：
 *   ① 读今天的账单，看 daily_active 是不是已经在里面 → 在就是已经签过
 *   ② 不在，则 GET login/info（这是签到本身）
 *   ③ 再读账单，对比 ①② 的差值 → 差值是这次真正领到的魔粒
 *
 * 为什么不能跳过 ③ 直接报 claimed：服务端在风控、重复发放、
 * 或当日规则变更时都会让那个 GET 返回 200 却不发魔粒。
 * 只有账单涨了，才叫「签到了」。
 */
async function claim(profile, token, deadline) {
  const before = await ledger(profile, token, deadline)
  const claimed = before.rows.some((r) => ruleOf(r) === "daily_active")

  // 第二个确认源：earn/rules 的 today_used 是服务端口径的「今天已领几次」。
  // 账单异步落库，手动在网页签到后紧接着查账单可能还没有那一行 ——
  // 这正是「其实已领、插件却报 failed 并准备再碰一次」的窗口。
  // 读失败只当没有证据，绝不猜「今天没领」。
  // 账单已经确认就不必再问 rules —— 每个请求都占 25s 的总预算。
  const used = claimed ? 0 : await ruleUsed(profile, token, deadline)
  const granted = used > 0

  // 账单读不完整时不能证明「今天没发」：缺的那一行可能就在读失败的那页上。
  // 两个源都没确认就返回 failed（宿主会重试），比谎报 claimed 安全；
  // 更不能再碰 login/info —— 那会把读不到的记录算成自己的增量。
  // 「请求失败」与「两页都满」分开说：前者重试可能成功，后者多半还是一样。
  if (!before.complete && !claimed && !granted) {
    return {
      outcome: "failed",
      message: before.error
        ? `账单读取失败（${before.error}），今日是否发放待确认，稍后自动重试`
        : "今日账单超过两页，无法确认是否已发放，稍后自动重试",
    }
  }

  // 今天没领到，但 24h 内有 daily_active 到账、且今天已有别的流水：
  // 说明会话是活的，只是还没过冷却期。这不叫失败，重试也领不到。
  if (!claimed && !granted && before.cooldown) {
    return { outcome: "ineligible", message: before.cooldown.message }
  }

  // 已经签过：不再触碰 login/info。每一次触碰都是一次新的签到记录，
  // 早上被问十几次就等于签了十几次 —— 上游会当成异常行为。
  if (claimed || granted) {
    const known = names.get(token)
    if (known !== undefined) {
      return { outcome: "already", ...(known ? { user: known } : {}) }
    }
    // 只有 rules 确认、账单还没落库：服务端已经发过，不需要再碰登录接口。
    // 那次触碰唯一的作用是取昵称，却会留下一条新的签到记录 —— 不值。
    if (granted && !claimed) return { outcome: "already" }
    // 账单里已有奖励；这次读只为卡片上的昵称。
    // 它失败不该把这一天变成 failed —— 那会让宿主半小时重试一次，
    // 而重试又要触碰 login/info，为一个已经签到的日子反复签。
    let name = ""
    try {
      const r = await json(profile, token, LOGIN_INFO, deadline)
      gate(profile, r.res, r.body)
      name = nameOf(r.body, token)
      remember(names, token, name)
    } catch {}
    return { outcome: "already", ...(name ? { user: name } : {}) }
  }

  // 真正的签到：触碰 login/info。
  const touch = await json(profile, token, LOGIN_INFO, deadline)
  gate(profile, touch.res, touch.body)
  const name = nameOf(touch.body, token)
  if (name) remember(names, token, name)

  // 基线在这里才取：already 分支不需要它，而 amountOf 在字段读不懂时
  // 会抛 —— 放在前面会让一个只读昵称的路径也可能失败。
  const beforeByRule = byRule(before.rows)

  // 再读账单，差值才是这次领到的。
  const after = await ledger(profile, token, deadline)
  const gained = []
  const afterByRule = byRule(after.rows)
  for (const [rule, sum] of afterByRule) {
    // 跨天不能相减：00:00:xx 落到新的一天，页面上昨天的 50 会让差值为负。
    const base = after.day === before.day ? (beforeByRule.get(rule) ?? 0) : 0
    const gain = yin(sum - base)
    if (gain > 0) gained.push({ rule, gain, title: titleOf(after.rows, rule) })
  }

  const credit = gained.reduce((n, g) => n + g.gain, 0)
  const daily = gained.find((g) => g.rule === "daily_active")

  if (credit <= 0) {
    // 触碰成功但账单没涨。
    //
    // 这里回 `already` 而不是 `failed`，是一条有意的取舍：
    // `failed` 会让宿主每半小时重试一次，而每次重试都要再触碰
    // login/info —— 为一个当天已经触碰过的日子反复签到，
    // 正是上游判定异常行为的模式。`already` 的语义是「今天不用再签了」，
    // 这在本例里是**真的**（今天确实碰过了），只是没拿到魔粒。
    // 所以措辞必须诚实：不说「已领取」，说清「账单无新增」。
    return {
      outcome: after.complete ? "already" : "failed",
      message: after.complete
        ? "已签到，但账单无新增（今日可能已领过，或站点未发放）"
        : after.error
          ? `已触碰签到，但回读账单失败（${after.error}），稍后自动重试`
          : "已触碰签到，回读账单超过两页，无法确认，稍后自动重试",
      ...(name ? { user: name } : {}),
    }
  }

  return {
    outcome: "claimed",
    credit,
    ...(name ? { user: name } : {}),
    ...(daily?.title || gained[0]?.title
      ? { message: `${daily?.title ?? gained[0].title} +${daily?.gain ?? gained[0].gain}` }
      : { message: `+${credit} 魔粒` }),
  }
}

// ── 账单 ────────────────────────────────────────────────────────────
const ruleOf = (r) => (typeof r?.rule_key === "string" ? r.rule_key : "")
// 金额字段是 `total_amount`（服务端的聚合行用它），不是 `amount`。
// 读错字段的后果不是报错，而是每行都算成 0 —— 于是「账单没涨」、
// 签到永远报 already，而额度其实领到了。这是本文件里最隐蔽的一个错。
const amountOf = (r) => {
  const raw = r?.total_amount
  if (raw === undefined || raw === null || raw === "") {
    throw failure("shape", "账单格式不认识：没有 total_amount")
  }
  if (typeof raw !== "number" && typeof raw !== "string") {
    throw failure("shape", "账单格式不认识：total_amount 不是数字")
  }
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isFinite(n * 100)) {
    throw failure("shape", "账单格式不认识：total_amount 不是数字")
  }
  return n
}
const titleOf = (rows, rule) =>
  rows.find((r) => ruleOf(r) === rule && typeof r?.title === "string" && r.title.trim())?.title

function byRule(rows) {
  const m = new Map()
  for (const r of rows) {
    const k = ruleOf(r)
    if (!k) continue
    m.set(k, (m.get(k) ?? 0) + amountOf(r))
  }
  return m
}

/**
 * 读今天的魔粒账单。
 *
 * `complete` 是「能不能断言今天没发」的可信度标记：
 *   · 扫到早于今天的记录 → 倒序列表已越过今日窗口，完整
 *   · 一页没读满 → 后面没有更多记录，完整
 *   · 两页都满且还没越过今日 → 不完整（今天的记录可能在更后面的页）
 *   · 请求失败 → 不完整，并带上 error 让上面的提示区分原因
 *
 * 顺手记下扫描窗口里最近一次 daily_active 到账，用于识别 24h 冷却。
 */
async function ledger(profile, token, deadline) {
  const today = todayCN()
  const rows = []
  let complete = false
  let error = ""
  let lastDaily = null

  for (let page = 1; page <= TXNS_PAGES; page += 1) {
    let raw
    try {
      // 参数名是 `page`，不是 `page_number`：写错了服务端会忽略并回第一页，
      // 于是「翻页」永远拿到同一页，而结果是看起来正常的 —— 这种错最难查。
      const r = await json(
        profile,
        token,
        `${TXNS}?type=EARN&page=${page}&page_size=${PAGE_SIZE}`,
        deadline,
      )
      gate(profile, r.res, r.body)
      raw = recordsOf(r.body)
    } catch (e) {
      // 401 要往上抛：那是 token 失效，不是「今天没发」。
      if (signedOut(e)) throw e
      // 风控与格式错要往上抛，不能被读成「账单不完整」——
      // 后者的提示是「稍后自动重试」，而风控让人一直重试只会加深封禁。
      if (e instanceof Failure && (e.kind === "risk" || e.kind === "shape")) throw e
      error = saidFailure(e)
      break
    }

    let pastToday = false
    for (const rec of raw) {
      // 只认 type === "EARN"：账单里还有 SPEND_CONFIRM（消费）与到期行，
      // 把非 EARN 行算进「今天领到了多少」会把花掉的也算成领到的。
      if (rec?.type !== "EARN") continue
      const day = dayOf(rec)
      if (day && day < today) pastToday = true
      if (day === today) rows.push(rec)
      if (ruleOf(rec) === "daily_active" && day && day <= today && !lastDaily) {
        lastDaily = { day, ms: createdMs(rec), raw: rec }
      }
    }

    // 倒序：越过今天，今天的行已经收齐，不用再翻。
    if (pastToday) {
      complete = true
      break
    }
    if (raw.length < PAGE_SIZE) {
      complete = true
      break
    }
  }

  const cooldown = cooldownOf(today, rows, lastDaily)
  return {
    day: today,
    rows,
    complete,
    ...(error ? { error } : {}),
    ...(cooldown ? { cooldown } : {}),
  }
}

/**
 * earn/rules 的 daily_active.today_used 作为第二个确认源。
 *
 * 只读，不会触发签到。返回 null 表示「没有证据」——调用方必须继续走
 * 原来的保守路径；只有 401 往外抛，让 checkin 的站点探测换站重试。
 */
async function ruleUsed(profile, token, deadline) {
  try {
    const r = await json(profile, token, EARN_RULES, deadline)
    gate(profile, r.res, r.body)
    const list = r.body?.data ?? r.body?.Data
    if (!Array.isArray(list)) return null
    const rule = list.find((x) => x?.rule_key === "daily_active")
    if (!rule) return null
    const n = Number(rule.today_used)
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch (e) {
    // 连 risk / 格式错也吞：它只是辅助证据，账单那条路已经走通，
    // 不该让一个附带接口的失败把整次签到翻成 failed。
    if (signedOut(e)) throw e
    return null
  }
}

/**
 * 从 gmt_created 取绝对毫秒。上游写的是北京时间墙钟，
 * 按 UTC 组装这些分量才得到正确的绝对时刻（宿主机可能是 UTC）。
 * 只有日期（没有时分）时按当天 00:00 处理，交给调用方保守判定。
 */
function createdMs(row) {
  const d = row?.gmt_created ?? row?.date ?? row?.created_at ?? row?.create_time
  if (typeof d !== "string" || !d) return null
  const m = d.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/)
  if (!m) return null
  const [, y, mo, day, hh = "00", mi = "00", ss = "00"] = m
  return Date.UTC(Number(y), Number(mo) - 1, Number(day), Number(hh), Number(mi), Number(ss))
}

/**
 * 24h 冷却识别。今天没有任何 EARN 流水时不判 ——
 * 那更像是会话失效，而不是「今天来过但还没到冷却结束」。
 */
function cooldownOf(today, rows, lastDaily) {
  if (!lastDaily || rows.length === 0 || lastDaily.day === today) return null
  const raw = typeof lastDaily.raw?.gmt_created === "string" ? lastDaily.raw.gmt_created : ""
  const hasTime = raw.length > 10 && raw.includes(":")
  let elapsedH

  if (hasTime && lastDaily.ms !== null) {
    elapsedH = (Date.now() - lastDaily.ms) / 3600000
    if (elapsedH < 0 || elapsedH >= COOLDOWN_HOURS) return null
  } else {
    // 只有日期：上次到账是昨天就先算冷却（宁可绿卡一次）；
    // 再往前就不算，避免真的漏签被永久归成冷却。
    if (lastDaily.day < todayCN(Date.now() - 86400000)) return null
    elapsedH = COOLDOWN_HOURS - 1
  }

  const etaH = Math.max(0, COOLDOWN_HOURS - elapsedH)
  const eta = etaH >= 0.1 ? `约 ${etaH.toFixed(1)} 小时后可领` : "下次运行即可领取"
  return { message: `今日魔粒仍在 24 小时冷却期内（上次到账 ${lastDaily.day}），${eta}` }
}

/**
 * 账单条目。
 *
 * `records` 缺失、为 null、或不是列表，都当「读不到」而不是空账单 ——
 * 把不认识的形状读成 [] 会让签到逻辑断言「今天没发」，
 * 而那是一个我们并没有证据的结论。
 */
function recordsOf(body) {
  const data = body?.data ?? body?.Data
  if (!data || typeof data !== "object") return []
  const records = data.records
  if (records === undefined || records === null) return []
  if (!Array.isArray(records)) throw failure("shape", "账单格式不认识：records 不是列表")
  return records
}

// dayOf 取一条账单记录归属的北京日期。
// 上游的字段是 `gmt_created`；date/created_at 是防御性兜底。
function dayOf(row) {
  const d = row?.gmt_created ?? row?.date ?? row?.created_at ?? row?.create_time
  if (typeof d === "string") {
    const m = d.match(/^(\d{4})-(\d{2})-(\d{2})/)
    if (m) return `${m[1]}-${m[2]}-${m[3]}`
    const t = Date.parse(d)
    if (!Number.isNaN(t)) return todayCN(t)
    return ""
  }
  if (typeof d === "number" && Number.isFinite(d)) {
    return todayCN(d > 1e12 ? d : d * 1000)
  }
  return ""
}

// nameOf 从 login/info 的回答里取昵称。
// 它会被写进凭据的卡片上，所以：必须是字符串、去掉首尾空白、
// 且绝不能是 token 本身（否则 token 就印在界面上了）。
function nameOf(body, token) {
  const me = body?.Data ?? body?.data ?? {}
  const pick = (v) => (typeof v === "string" && v.trim() ? v.trim() : "")
  const raw = pick(me.NickName) || pick(me.Name) || pick(me.nickname) || pick(me.name) || pick(me.Username)
  if (!raw) return ""
  const cut = raw.slice(0, 40)
  if (cut.includes(token) || raw.includes(token)) return ""
  return cut
}

// ── 余额 ────────────────────────────────────────────────────────────
async function balanceOf(profile, token, deadline) {
  const r = await json(profile, token, BALANCE, deadline)
  gate(profile, r.res, r.body)
  const d = r.body?.data ?? r.body?.Data
  // 「读不懂」不能读成「余额 0」：卡片会显示「0 魔粒可用」，
  // 那是一个明确且错误的结论。字段缺失就报错，让人知道是解析问题。
  if (!d || typeof d !== "object") throw failure("shape", "余额查询失败：响应里没有 data")
  const raw = d.available_balance
  if (typeof raw !== "number" && typeof raw !== "string") {
    throw failure("shape", "余额查询失败：响应里没有 available_balance")
  }
  const n = Number(raw)
  if (!Number.isFinite(n)) throw failure("shape", "余额查询失败：available_balance 不是数字")
  return {
    // 余额不是负债：服务端的冲正会让它变成负数，而「-5 魔粒」没法显示。
    available: Math.max(0, yin(n)),
  }
}

// ── 插件默认导出 ────────────────────────────────────────────────────
export async function ModelscopeAuthPlugin(input) {
  // 宿主把它的数据目录交进来（magpie 的 settings.Dir()），
  // 插件不落地任何自己的文件：凭据由宿主的 client.auth 管。
  const client = input?.client

  return {
    /**
     * 转发声明。
     *
     * 模型清单不写死：ModelScope 的 /v1/models 是公开的（不带 token 也 200），
     * 所以宿主拉目录时能直接拿到真实列表，写死一份只会慢慢过期。
     * 这里只声明 baseURL 与 npm 适配器 —— 宿主据此走 OpenAI Chat 协议。
     */
    config: async (config) => {
      config.provider ??= {}
      const was = config.provider[ID] ?? {}
      config.provider[ID] = {
        name: NAME,
        npm: "@ai-sdk/openai-compatible",
        api: CN.inference,
        ...was,
        /**
         * 模型清单必须在这里给出（见 MODEL_IDS 的注释）：
         * 网关的目录刷新只读这一格，没有它就直接报
         * `plugin_models_unavailable`，一个模型都看不到。
         *
         * `was.models` 放在后面：宿主 / 用户已经覆盖过的条目优先，
         * 与 catpaw / astudio 同一写法（重装插件不该把用户改过的配置清掉）。
         */
        models: {
          ...Object.fromEntries(MODEL_IDS.map((id) => [id, configModelOf(id)])),
          ...(was.models ?? {}),
        },
        // 两个站共用一个 provider，国际站的账号靠凭据上的 site 决定
        // 实际打到哪个 host（见 loader）。这里给国内站做缺省值。
      }
    },

    auth: {
      provider: ID,

      /**
       * 只声明 api 一种登录方式。
       *
       * 不声明 prompts：宿主对 api 类型本来就会自己弹一个 key 输入框，
       * 令牌直接存成 key。声明了反而会把它同时写进 metadata，
       * 同一个 token 在磁盘上存两份。
       */
      /**
       * 只声明 api 一种登录方式：ModelScope 的访问令牌是静态的，
       * 没有 OAuth 授权码流程可走。
       *
       * ── 为什么必须自带 prompts + authorize ──
       * magpie 宿主对 `api` 类型的 method 会自己弹一个 key 输入框，
       * 插件只写 `{ type: "api" }` 就能拿到 key。**本网关不是这样**：
       * `LoginSessionManager.start` 对每个 method 都要求
       * `authorize()` 是个函数，缺了直接回
       * `login method exposes no authorize()` —— 症状就是点了登录没反应。
       * 所以这里按本网关的契约补全：prompts 声明要问什么，
       * authorize 把用户填的值原样交回去。
       *
       * ── 为什么不也声明 prompts 之外的提示字段 ──
       * prompts 里的 validate 是"前端放过、插件拒绝"的漂移源。
       * 这里只做最小校验（非空、长度、字符集），其余交给第一次
       * usage / checkin 的真实 401 —— 那才是权威的判定。
       */
      methods: [
        {
          type: "api",
          label: "ModelScope 访问令牌（ms-… ，国内站或国际站）",
          prompts: [
            {
              type: "password",
              key: "token",
              message: "访问令牌（ms- 开头，在 modelscope.cn/my/myaccesstoken 创建）",
              placeholder: "ms-…",
              validate: (v) =>
                !v || !String(v).trim()
                  ? "必填"
                  : !SENDABLE.test(String(v).trim())
                    ? "令牌只能包含可见 ASCII 字符，请检查是否粘进了空格或换行"
                    : undefined,
            },
            {
              // 站点是 token 的属性，不是要用户选的选项。
              // 但探测要多花一次 401 往返，所以允许知情者直接指定；
              // 留空则按国内站优先自动探测。
              type: "select",
              key: "site",
              message: "令牌属于哪个站（不确定就留空，会自动探测）",
              options: [
                { label: "自动探测", value: "" },
                { label: "国内站 modelscope.cn", value: "cn" },
                { label: "国际站 modelscope.ai", value: "intl" },
              ],
            },
          ],
          async authorize(inputs) {
            const token = String(inputs?.token ?? "").trim()
            if (!token) return { type: "failed", error: "访问令牌必填" }
            if (!SENDABLE.test(token)) {
              return {
                type: "failed",
                error: "令牌只能包含可见 ASCII 字符，请检查是否粘进了空格或换行",
              }
            }
            // 4096 是宿主的通用上限，这里提前挡掉一个明显异常的长值。
            if (token.length > 4096) return { type: "failed", error: "令牌异常地长，请检查" }

            const picked = String(inputs?.site ?? "").trim()
            const site = picked === "cn" || picked === "intl" ? picked : undefined

            /**
             * 直接返回 success：`api` 型没有中间态可等。
             *
             * `accountId` 用令牌尾 6 位做展示名 —— 它必须能区分多个账号，
             * 又不能把令牌本身印在界面上。真实昵称会在第一次
             * usage / checkin 时从 login/info 拿到并回写。
             */
            return {
              type: "success",
              key: token,
              accountId: `ms-…${token.slice(-6)}`,
              ...(site ? { site } : {}),
              metadata: { source: "paste", ...(site ? { site } : {}) },
            }
          },
        },
      ],

      /**
       * 额度查询（只读）。
       *
       * 严格只读：不补签、不触碰 login/info。宿主会周期性调用它，
       * 而每一次触碰都是一次签到记录 —— 在「查额度」里签到等于
       * 让用户看着卡片就把今天的额度领了，且无法解释为什么会这样。
       */
      async usage(getAuth) {
        const deadline = Date.now() + USAGE_BUDGET_MS
        const auth = await getAuth()
        const token = tokenOf(auth)
        if (!token) {
          throw new Error(
            unusableKey(auth)
              ? "令牌内容无法识别（含空格、换行或非 ASCII 字符），请重新登录"
              : "还没有连接 ModelScope",
          )
        }

        const kept = profileForSite(auth?.site)
        const order = orderSites(token, null)
        if (kept && !sites.has(token)) remember(sites, token, kept)

        let lastErr = null
        for (const profile of order) {
          try {
            const bal = await balanceOf(profile, token, deadline)
            remember(sites, token, profile)
            return {
              user: names.get(token) || "",
              balance: `${fmt(bal.available)} 魔粒`,
              windows: [
                {
                  name: "魔粒",
                  balance: bal.available,
                  unit: "魔粒",
                  display: `${fmt(bal.available)} 魔粒`,
                },
              ],
            }
          } catch (e) {
            if (signedOut(e)) {
              lastErr = e
              continue
            }
            throw e
          }
        }
        // 两个站都拒：不问「是哪个站拒的」，那句话会误导人去改另一个站的令牌。
        throw failure("expired", "国内站与国际站都拒绝了这个令牌，请重新登录")
      },

      /**
       * 每日签到。
       *
       * 宿主每半小时问一次（失败时），成功当天就不再问。所以这里必须
       * 幂等：已经签过就答 already，绝不为了「看起来有动静」再触一次。
       */
      async checkin(getAuth) {
        const deadline = Date.now() + CHECKIN_BUDGET_MS
        let auth
        try {
          auth = await getAuth()
        } catch (e) {
          return {
            outcome: "failed",
            message: saidFailure(e, null),
            ...(signedOut(e) ? { signIn: "expired" } : {}),
          }
        }

        const token = tokenOf(auth)
        if (!token) {
          return {
            outcome: "failed",
            message: unusableKey(auth)
              ? "令牌内容无法识别（含空格、换行或非 ASCII 字符），请重新登录"
              : "没有登录信息，请先登录",
          }
        }

        const kept = profileForSite(auth?.site)
        if (kept && !sites.has(token)) remember(sites, token, kept)

        let lastErr = null
        for (const profile of orderSites(token, null)) {
          try {
            const out = await claim(profile, token, deadline)
            remember(sites, token, profile)
            return out
          } catch (e) {
            // 这个站不认这个 token：换另一个站再试。
            if (signedOut(e)) {
              lastErr = e
              continue
            }
            return {
              outcome: "failed",
              message: saidFailure(e, null),
              ...(signedOut(e) ? { signIn: "expired" } : {}),
            }
          }
        }

        // 两个站都不认：token 真的是坏的，或者站点都挂了。
        // 不说「国际站的令牌已失效」那种话 —— 那是其中一个站的说辞，
        // 会把人指去改另一个站的令牌。
        return {
          outcome: "failed",
          message: signedOut(lastErr)
            ? "国内站与国际站都拒绝了这个令牌，请重新登录"
            : (lastErr?.message ?? "两个站点都无法访问，稍后自动重试"),
          ...(signedOut(lastErr) ? { signIn: "expired" } : {}),
        }
      },

      /**
       * 转发：交出 baseURL + apiKey，让宿主补 Authorization 头。
       *
       * 站点由 token 决定，所以这里的 baseURL 不能写死成国内站 ——
       * 国际站的 token 打到国内站的推理端点会 401，
       * 而那个 401 看起来像「token 无效」，排查会一路查到账号上。
       */
      async loader(getAuth) {
        const auth = await getAuth()
        const token = tokenOf(auth)
        if (!token) return {}

        const kept = profileForSite(auth?.site)
        const known = kept ?? sites.get(token) ?? CN
        return { baseURL: known.inference, apiKey: token }
      },
    },
  }
}

// profileForSite 把凭据上存的站点值还原成档案。
// 任何别的值（旧版本字段、手改过的文件）都忽略 —— 宁可重新探测，
// 也不要拿一个不认识的字符串去拼 host。
function profileForSite(v) {
  if (typeof v !== "string") return undefined
  return SITES.find((p) => p.key === v || p.site === v)
}

// 同时给一个 default：宿主优先认 `{Camel}AuthPlugin` 精确命名，
// 但 OpenCode 那边认 default，两边都能加载。
export default ModelscopeAuthPlugin

// 给宿主的测试与调试用的纯函数（不导出会被当成插件工厂）
export const _internal = {
  todayCN,
  tokenOf,
  unusableKey,
  byRule,
  dayOf,
  nameOf,
  claim,
  ledger,
  ruleUsed,
  createdMs,
  cooldownOf,
  balanceOf,
  profileForSite,
  CN,
  INTL,
  SITES,
}
