// Star API（飓星API）—— magpie 供应商插件
//
// 站点是 new-api 系面板（token.stellaisle.com），两套鉴权并存：
//
//   /v1/*    OpenAI 兼容的对话接口，用控制台里建的 API key（sk-…）鉴权
//   /api/*   面板接口，用浏览器会话 Cookie 或「访问令牌」，外加请求头
//            New-Api-User: <用户 id>
//
// 登录页挂着 Cloudflare Turnstile，账号密码没法程序化登录。所以给两种登录方式：
//   1. 浏览器登录：起一个一次性 Chrome，用户自己点登录，插件用 CDP 把 Cookie
//      和 localStorage 里的 uid 抓回来（签到只有这条路稳）。
//   2. 访问令牌：填 nap_… 令牌 + 用户 id。能看额度、拉模型；签到是否可用取决于
//      这枚令牌的权限范围，被拒时插件会直说。
//
// magpie 独有的三个钩子：
//   auth.usage       钱包余额（quota ÷ quota_per_unit）与累计消费
//   auth.checkin     面板的 /api/user/checkin（签到要「本月充值过」才解锁）
//   provider.models  按账号拉 /api/user/models，拿不到退回公开的 /api/pricing

import { captureLogin } from "./browser.mjs"

const PROVIDER = "starapi"
const SITE = "https://token.stellaisle.com"
const VERSION = "0.1.0"
const UA = `magpie-plugin-starapi/${VERSION}`
const LIMIT = { context: 200000, output: 32000 }

// 登录前先用这几个常见编码模型占位；登录后会被真实清单替换。
const SEED_MODELS = [
  "gpt-5.5",
  "gpt-5-codex",
  "claude-sonnet-4-5",
  "claude-opus-5",
  "gemini-3.1-pro-preview",
  "deepseek-v4.1-flash",
  "kimi-k3",
  "glm-5.3",
  "grok-4.5",
  "qwen3.8-max",
]

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function modelEntry(id, name) {
  return { id, name: name || id, limit: { ...LIMIT }, tool_call: true, reasoning: true }
}

// 稳定的设备指纹：面板的 X-Device-Id 只是让风控别把每个请求当成新设备。
async function deviceId(seed) {
  const text = `magpie-starapi:${String(seed ?? "")}`
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
    return [...new Uint8Array(buf).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")
  } catch {
    let h = 0
    for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) | 0
    return `magpie${(h >>> 0).toString(16)}`
  }
}

function credsOf(auth) {
  const meta = auth?.metadata ?? {}
  return {
    token: String(meta.accessToken ?? "").trim(),
    cookie: String(meta.cookie ?? "").trim(),
    uid: String(meta.uid ?? "").trim(),
    apiKey: String(auth?.key ?? "").trim(),
    email: String(meta.email ?? "").trim(),
    group: String(meta.group ?? "").trim(),
  }
}

// 面板只会给打码后的 key（yZ9e**********PcR9），这种串当然验不过去，
// 单独认一下才能给出「去控制台重新复制」这种有用的提示。
function looksMasked(key) {
  return /\*{2,}/.test(String(key ?? ""))
}

function originOf(options) {
  const raw = String(options?.siteUrl ?? SITE).trim().replace(/\/+$/, "")
  return raw || SITE
}

function apiBaseOf(options) {
  return String(options?.baseUrl ?? `${originOf(options)}/v1`).replace(/\/+$/, "")
}

// 面板调用。有 Cookie 用 Cookie（权限完整），否则用访问令牌。
async function panel(creds, path, { method = "GET", body, query, origin = SITE } = {}) {
  const url = new URL(path, origin)
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v))
    }
  }

  const headers = { "user-agent": UA, "x-device-id": await deviceId(creds.token || creds.cookie) }
  if (creds.cookie) headers.cookie = creds.cookie
  else if (creds.token) headers.authorization = `Bearer ${creds.token}`
  if (creds.uid) headers["new-api-user"] = creds.uid
  if (body !== undefined) headers["content-type"] = "application/json"

  let res
  try {
    res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  } catch (err) {
    return { ok: false, status: 0, data: null, code: "", message: `无法连接 ${url.host}：${err?.message ?? err}` }
  }

  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  // new-api 的业务错误常是 HTTP 200 + success:false，两个都要看。
  const ok = res.ok && json?.success !== false
  return {
    ok,
    status: res.status,
    data: json?.data ?? null,
    code: String(json?.code ?? ""),
    message: json?.message ?? (ok ? "" : `HTTP ${res.status}`),
  }
}

async function publicStatus(origin) {
  try {
    const res = await fetch(`${origin}/api/status`, { headers: { "user-agent": UA } })
    if (!res.ok) return null
    return (await res.json())?.data ?? null
  } catch {
    return null
  }
}

// 公开的模型广场：拿不到账号级清单时用它兜底。
async function publicModels(origin) {
  try {
    const res = await fetch(`${origin}/api/pricing`, { headers: { "user-agent": UA } })
    if (!res.ok) return []
    const rows = (await res.json())?.data
    if (!Array.isArray(rows)) return []
    return rows
      .filter((r) => {
        const types = r?.supported_endpoint_types
        return !Array.isArray(types) || types.length === 0 || types.includes("openai") || types.includes("openai-response")
      })
      .map((r) => String(r.model_name ?? ""))
      .filter(Boolean)
  } catch {
    return []
  }
}

function money(quota, status) {
  const per = Number(status?.quota_per_unit) || 500000
  const rate = Number(status?.usd_exchange_rate) || 1
  return ((Number(quota) || 0) / per) * rate
}

function symbolOf(status) {
  if (status?.quota_display_type === "CNY") {
    const custom = String(status?.custom_currency_symbol ?? "").trim()
    return custom && custom !== "¤" ? custom : "¥"
  }
  return "$"
}

function fmtMoney(value, status) {
  const n = Number(value)
  if (!Number.isFinite(n)) return ""
  return `${symbolOf(status)}${n.toFixed(n >= 100 ? 0 : 2)}`
}



// 面板里的 key 不带 sk- 前缀

// 签到状态 → magpie 的 outcome（claimed/done/ineligible/inactive/captcha/failed）
function checkinState(data) {
  const d = data ?? {}
  const days = Array.isArray(d.days) ? d.days : []
  if (d.enabled === false) return { outcome: "inactive", message: "站点当前没有开启每日签到" }
  if (d.recharged === false) {
    return { outcome: "ineligible", message: "本月还没充值过，签到未解锁（充值任意金额即可）" }
  }
  if (d.checked_today === true) return { outcome: "done", message: `今天已签到，本月 ${days.length} 天` }
  return null
}

function claimMessage(data) {
  const cents = Number(data?.cents ?? 0)
  const got = cents > 0 ? `+${fmtMoney(cents / 100, { quota_display_type: "CNY" })}` : ""
  // 里程碑的字段是 days，老版本面板可能只有 required；awarded_at 非 0 表示已经领过。
  const extra = (Array.isArray(data?.milestones) ? data.milestones : [])
    .filter((m) => !Number(m?.awarded_at))
    .map((m) => `${Number(m?.days ?? m?.required ?? 0)} 天里程碑 ¥${((Number(m?.cents) || 0) / 100).toFixed(2)}`)
    .join("、")
  const parts = [got ? `签到成功，${got}` : "签到成功"]
  if (extra) parts.push(extra)
  return parts.join("；")
}

// 北京时间当天结束的时刻
function nextReset() {
  const now = Date.now()
  const cn = new Date(now + 8 * 3600 * 1000)
  const end = Date.UTC(cn.getUTCFullYear(), cn.getUTCMonth(), cn.getUTCDate() + 1, 0, 0, 0) - 8 * 3600 * 1000
  return new Date(end).toISOString()
}

// 面板接口只会给打码的 key（yZ9e**********PcR9），但 POST /api/token/{id}/key
// 能把整串读回来，前端的「复制」按钮走的就是它。所以建完 key 拿得到全文，
// 也就跟星驰的 ensureGroupKeys 一样能自动建。
//
// 麻烦在分组：建出来的 key 能不能真跑，取决于该分组的租约还活着没
// （活动租约过期后 chat 会回 lease_group_denied）。这没法事先判断，
// 只能建完打一次真实请求验一验，不通就删掉，别在账号里留垃圾。
async function createWorkingKey({ panel, fetchImpl = fetch, baseUrl, ua, group, probeModel }) {
  let target = String(group ?? "").trim()
  if (!target) {
    // 没指定就跟账号里最近用过的那把 key 同分组——它至少证明过自己能用。
    const list = await panel("/api/token/", { query: { p: 0, size: 100 } })
    const items = Array.isArray(list.data?.items) ? list.data.items : []
    const recent = items
      .filter((t) => t?.status === 1 && String(t?.group ?? ""))
      .sort((a, b) => Number(b?.accessed_time ?? 0) - Number(a?.accessed_time ?? 0))[0]
    target = String(recent?.group ?? "").trim()
  }
  if (!target) return { ok: false, error: "面板要求指定令牌分组，但账号里没有可参考的历史分组" }

  const created = await panel("/api/token/", {
    method: "POST",
    body: {
      name: "magpie",
      remain_quota: 0,
      expired_time: -1,
      unlimited_quota: true,
      model_limits_enabled: false,
      model_limits: "",
      allow_ips: "",
      group: target,
    },
  })
  if (!created.ok) {
    return { ok: false, error: `建 key 失败（分组 ${target}）：${created.message || `HTTP ${created.status}`}` }
  }
  const id = created.data?.id
  if (id === undefined) return { ok: false, error: "建 key 失败：面板没返回 id" }

  const revealed = await panel(`/api/token/${id}/key`, { method: "POST" })
  const raw = String(revealed.data?.key ?? "").trim()
  if (!revealed.ok || !raw || looksMasked(raw)) {
    await panel(`/api/token/${id}`, { method: "DELETE" })
    return { ok: false, error: "建 key 成功，但读不回明文（面板可能关了取 key 的接口）" }
  }

  const key = raw.startsWith("sk-") ? raw : `sk-${raw}`
  const probed = await probeKey({ fetchImpl, baseUrl, ua, key, model: probeModel })
  if (!probed.ok) {
    await panel(`/api/token/${id}`, { method: "DELETE" })
    return { ok: false, error: probed.error }
  }
  return { ok: true, key, group: target, id }
}

// 用一次真实的最小请求确认 key 能用；403/503 的 code 翻成人话。
async function probeKey({ fetchImpl = fetch, baseUrl, ua, key, model }) {
  const target = String(model ?? "").trim()
  if (!target) {
    // 没有可用模型名时退回 /v1/models，只能验到「key 本身有效」。
    const res = await fetchImpl(`${baseUrl}/models`, { headers: { authorization: `Bearer ${key}`, "user-agent": ua } })
    if (res.ok) return { ok: true }
    return { ok: false, error: `key 验不过（HTTP ${res.status}）：${(await res.text()).slice(0, 160)}` }
  }

  let res
  try {
    res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": ua },
      body: JSON.stringify({ model: target, max_tokens: 4, messages: [{ role: "user", content: "hi" }] }),
    })
  } catch (err) {
    return { ok: false, error: `连不上 ${baseUrl}：${err?.message ?? err}` }
  }
  if (res.ok) return { ok: true }

  const body = await res.text()
  let code = ""
  try {
    code = String(JSON.parse(body)?.error?.code ?? "")
  } catch {}

  if (code === "lease_group_denied") {
    return {
      ok: false,
      error: "刚建的 key 落在了一个租约已过期的分组上（lease_group_denied）。换一个分组重新登录，或直接粘一把在用的 key。",
    }
  }
  if (code === "model_not_found") {
    return { ok: false, error: `这个分组里没有 ${target}，换个分组重新登录` }
  }
  return { ok: false, error: `key 验不过（HTTP ${res.status}）：${body.slice(0, 160)}` }
}

// 分组广场：/api/group-plaza 匿名就能读，一次给出每个分组的价格倍率与模型清单。
// 这是唯一能拿到「分组 → 模型 → 倍率」三者的接口——/api/user/self/groups 只有名字和倍率，
// /api/models 只有 分组id → 模型，两边对不上号。
async function fetchPlaza(origin) {
  try {
    const res = await fetch(`${origin}/api/group-plaza`)
    if (!res.ok) return []
    const body = await res.json()
    const items = Array.isArray(body?.data?.items) ? body.data.items : []
    return items
      .map((it) => ({
        id: Number(it?.group_id),
        name: String(it?.name ?? "").trim(),
        ratio: Number(it?.ratio ?? 0),
        models: String(it?.models ?? "")
          .split(",")
          .map((m) => m.trim())
          .filter(Boolean),
      }))
      .filter((g) => g.name && g.models.length)
  } catch {
    return []
  }
}

// 把「模型 → 所在分组」整理成索引，并压成一句能塞进模型名的话。
//
// 实测 gpt-6-astra 一个模型就横跨 14 个分组、倍率 0.075~0.45 差 6 倍，
// 全铺开会把选择框撑成小作文，所以多个分组时只留「几个组、最低多少」。
function groupIndex(groups) {
  const byModel = new Map()
  for (const g of groups) {
    for (const m of g.models) {
      if (!byModel.has(m)) byModel.set(m, [])
      byModel.get(m).push(g)
    }
  }
  return byModel
}

function annotate(name, groups) {
  if (!groups || groups.length === 0) return name
  const ratios = groups.map((g) => g.ratio).filter((r) => Number.isFinite(r) && r > 0)
  const cheapest = ratios.length ? Math.min(...ratios) : null
  if (groups.length === 1) {
    const only = groups[0]
    return cheapest === null ? `${name} · ${only.name}` : `${name} · ${only.name} ×${trimRatio(cheapest)}`
  }
  // 多分组：只说规模与最低倍率，细节去 /api/group-plaza 看
  const tail = cheapest === null ? "" : ` 最低×${trimRatio(cheapest)}`
  return `${name} · ${groups.length}组${tail}`
}

// 0.075 保留三位，0.45 保留两位，去掉多余的 0
function trimRatio(r) {
  const s = r.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")
  return s
}

// 用打码规则（前4 + ** + 后4，实测明文 MyuxYlnB…DLp7 → Myux**********DLp7）
// 认出列表里哪把是当前 key，从而知道它绑的分组。
//
// 目前 provider.models 没用到它：实测账号里 key 的分组（cg_46 / gpt会员分组 /
// 套餐专用分组）与分组广场售卖的分组完全是两套命名，对不上，打勾会是个假的 ✓。
// 留着是因为「判断这把 key 属于哪个分组」本身是该知道的，只是不该拿来标注售价。
function matchMaskedKey(keys, plainKey) {
  const raw = String(plainKey ?? "").replace(/^sk-/, "")
  if (raw.length < 12) return null
  const prefix = raw.slice(0, 4)
  const suffix = raw.slice(-4)
  for (const k of keys) {
    const masked = String(k?.key ?? "")
    if (!masked.includes("**")) continue
    if (masked.startsWith(prefix) && masked.endsWith(suffix)) return k
  }
  return null
}

export const _internal = {
  modelEntry,
  fetchPlaza,
  groupIndex,
  annotate,
  trimRatio,
  matchMaskedKey,
  deviceId,
  credsOf,
  panel,
  publicModels,
  money,
  symbolOf,
  fmtMoney,
  checkinState,
  looksMasked,
  createWorkingKey,
  probeKey,
  claimMessage,
  nextReset,
}

// ---------------------------------------------------------------------------
// 插件
// ---------------------------------------------------------------------------

export const StarApiPlugin = async (input, options = {}) => {
  const origin = originOf(options)
  const baseUrl = apiBaseOf(options)

  // 面板里的 key 永远读不回明文（列表和创建响应都是 yZ9e**********PcR9 这种打码串），
  // 所以插件不建 key、不复用 key，只把用户自己粘进来的那把验一下。
  async function checkKey(key) {
    const trimmed = String(key ?? "").trim().replace(/^Bearer\s+/i, "")
    if (!trimmed) return { ok: false, error: "缺少 API key" }
    if (looksMasked(trimmed)) {
      return { ok: false, error: "这把 key 是打码的（中间带 *），控制台只显示一次完整值，请重新复制" }
    }
    let res
    try {
      res = await fetch(`${baseUrl}/models`, { headers: { authorization: `Bearer ${trimmed}`, "user-agent": UA } })
    } catch (err) {
      return { ok: false, error: `连不上 ${baseUrl}：${err?.message ?? err}` }
    }
    if (res.ok) return { ok: true, key: trimmed }
    const body = (await res.text()).slice(0, 160)
    return { ok: false, error: `这把 key 用不了（HTTP ${res.status}）：${body}` }
  }

  // 浏览器登录成功后收尾：用 Cookie 认账号；没给 key 就自己建一把并验通。
  async function finishWithBrowser({ cookie, uid, email }, explicitKey, { group, probeModel } = {}) {
    const creds = { cookie, uid }
    const me = await panel(creds, "/api/user/self", { origin })
    if (!me.ok) {
      return { type: "failed", error: `登录态校验失败：${me.message || `HTTP ${me.status}`}` }
    }
    const user = me.data ?? {}

    let key = String(explicitKey ?? "").trim()
    let group_ = String(user.group ?? "").trim()
    if (!key) {
      const made = await createWorkingKey({
        panel: (path, opts) => panel(creds, path, { ...opts, origin }),
        baseUrl,
        ua: UA,
        group,
        probeModel,
      })
      if (!made.ok) return { type: "failed", error: `没有可用的 key：${made.error}` }
      key = made.key
      group_ = made.group
    }

    return {
      type: "success",
      key,
      accountId: String(user.email ?? user.username ?? email ?? uid),
      metadata: {
        cookie,
        uid: String(user.id ?? uid ?? ""),
        email: String(user.email ?? user.username ?? email ?? ""),
        group: group_,
      },
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "Star API 飓星",
        npm: "@ai-sdk/openai-compatible",
        api: baseUrl,
        models: Object.fromEntries(SEED_MODELS.map((id) => [id, modelEntry(id)])),
      }
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          // 最省事：只粘一把在用的 key，跑对话。
          type: "api",
          label: "API key（仅对话）",
          placeholder: "sk-…",
          async authorize(key) {
            const checked = await checkKey(key)
            if (!checked.ok) return { type: "failed", error: checked.error }
            return { type: "success", key: checked.key }
          },
        },
        {
          // 浏览器登录：默认不给 key，插件自己建一把并验通；
          // 分组也能指定，因为「建在哪」决定这把 key 能不能真跑。
          type: "api",
          label: "浏览器登录（额度 · 每日签到 · 自动建 key）",
          prompts: [
            {
              type: "text",
              key: "group",
              message: "令牌分组（留空则跟账号里最近用过的那把 key 走同一分组）",
              placeholder: "例如 gpt 稳定分组",
            },
            {
              type: "password",
              key: "apiKey",
              message: "已有 API key（留空则自动新建一把）",
              placeholder: "sk-…",
            },
          ],
          async authorize(inputs, ctx) {
            const explicit = String(inputs?.apiKey ?? "").trim()
            if (explicit) {
              const checked = await checkKey(explicit)
              if (!checked.ok) return { type: "failed", error: checked.error }
            }

            const res = await captureLogin({
              origin,
              signal: ctx?.signal,
              log: input?.magpie?.log,
              verify: async (candidate) => {
                const r = await panel(candidate, "/api/user/self", { origin })
                if (!r.ok) return false
                const user = r.data ?? {}
                return { uid: user.id, email: user.email ?? user.username ?? "" }
              },
            })
            if (!res.ok) return { type: "failed", error: res.error }

            const group = String(inputs?.group ?? "").trim()
            return finishWithBrowser(
              { cookie: res.cookie, uid: res.uid, email: res.email },
              explicit,
              { group, probeModel: options?.probeModel },
            )
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        const creds = credsOf(auth)
        if (!creds.apiKey) return {}
        return {
          baseURL: baseUrl,
          apiKey: creds.apiKey,
          async fetch(request, init) {
            const headers = new Headers(init?.headers)
            headers.set("x-magpie-plugin", `starapi/${VERSION}`)
            const res = await fetch(request, { ...init, headers })
            if (res.status !== 401) return res
            // 401 才可能是 key 失效；403 在 new-api 里通常是「这个模型这组不可用」。
            const body = await res.clone().text()
            const err = new Error(`Star API 拒绝了这把 key：${body.slice(0, 200) || "HTTP 401"}`)
            err.signIn = "expired"
            throw err
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        const creds = credsOf(auth)
        if (!creds.token && !creds.cookie) {
          return { error: "该账号只有 API key，读不到额度；用浏览器登录或访问令牌可以看到", windows: [] }
        }
        const [self, status] = await Promise.all([panel(creds, "/api/user/self", { origin }), publicStatus(origin)])
        if (!self.ok) {
          return { error: `读取账号信息失败：${self.message || `HTTP ${self.status}`}`, windows: [] }
        }
        const u = self.data ?? {}
        const remaining = money(u.quota, status)
        const used = money(u.used_quota, status)
        const requests = Number(u.request_count ?? 0)

        const windows = [
          { name: "钱包余额", balance: remaining, unit: symbolOf(status), aside: true },
          { name: "累计消费", display: `${fmtMoney(used, status)}${requests ? ` · ${requests} 次请求` : ""}` },
        ]

        const bonus = money(u.bonus_quota, status)
        if (bonus > 0) {
          const until = Number(u.bonus_expires_at ?? 0)
          windows.push({
            name: "赠金余额",
            balance: bonus,
            unit: symbolOf(status),
            aside: true,
            ...(until > 0 ? { runsOutAt: new Date(until * 1000).toISOString() } : {}),
          })
        }

        const out = {
          user: creds.email || String(u.username ?? ""),
          plan: creds.group || String(u.group ?? "") || null,
          windows,
        }
        if (Number.isFinite(remaining)) out.balance = fmtMoney(remaining, status)
        return out
      },

      async checkin(getAuth) {
        const auth = await getAuth()
        const creds = credsOf(auth)
        if (!creds.token && !creds.cookie) {
          return { outcome: "ineligible", message: "该账号只有 API key，没有登录态，无法自动签到" }
        }
        if (!creds.uid) return { outcome: "failed", message: "账号缺少用户 ID，请重新登录" }

        const state = await panel(creds, "/api/user/checkin", { origin })
        if (!state.ok) {
          if (state.code === "ACCESS_TOKEN_ROUTE_DENIED") {
            return {
              outcome: "ineligible",
              message: "这枚访问令牌的权限范围不含签到；改用浏览器登录（magpie plugin login starapi）",
            }
          }
          if (state.code === "AUTH_SESSION_REQUIRED") {
            return { outcome: "ineligible", message: "该接口只认浏览器会话，请用浏览器登录" }
          }
          if (state.status === 401) {
            return { outcome: "failed", message: "登录态已失效，请重新登录（magpie plugin login starapi）" }
          }
          return { outcome: "failed", message: `读取签到状态失败：${state.message || `HTTP ${state.status}`}` }
        }

        const settled = checkinState(state.data)
        if (settled) return { ...settled, until: nextReset() }

        const claim = await panel(creds, "/api/user/checkin", { method: "POST", body: {}, origin })
        if (!claim.ok) {
          const why = claim.message || `HTTP ${claim.status}`
          // 状态接口说能签、提交时才被拦，多半是「本月未充值」这一类规则。
          if (/top up|recharge/i.test(why)) {
            return { outcome: "ineligible", message: "本月还没充值过，签到未解锁（充值任意金额即可）" }
          }
          return { outcome: "failed", message: `签到失败：${why}` }
        }

        const cents = Number(claim.data?.cents ?? 0)
        return {
          outcome: "claimed",
          ...(cents > 0 ? { credit: cents / 100 } : {}),
          streak: Array.isArray(claim.data?.month?.days) ? claim.data.month.days.length : undefined,
          until: nextReset(),
          message: claimMessage(claim.data),
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const creds = credsOf(auth)
        const list = []
        if (creds.token || creds.cookie) {
          const mine = await panel(creds, "/api/user/models", { origin })
          if (mine.ok && Array.isArray(mine.data)) list.push(...mine.data.map(String))
        }
        if (list.length === 0) list.push(...(await publicModels(origin)))
        if (list.length === 0) return provider.models

        // 分组广场给的是「分组 → 模型 → 倍率」。注意它只覆盖在售的几十个模型，
        // 而 /api/pricing 是全站目录（一百多个），两者不是一回事：没在广场里的
        // 模型通常说明当前没有分组在卖，仍然列出来，但不加后缀。
        const groups = await fetchPlaza(origin)
        const index = groupIndex(groups)

        const entries = [...new Set(list)].map((id) => {
          const gs = index.get(id) ?? []
          return { id, name: annotate(id, gs) }
        })

        return Object.fromEntries(
          entries.map(({ id, name }) => [id, modelEntry(id, name)]),
        )
      },
    },
  }
}

export default StarApiPlugin
