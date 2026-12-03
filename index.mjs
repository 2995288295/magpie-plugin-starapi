import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join, dirname } from "node:path"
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
// 版本号只从 package.json 读一处，避免和 npm 上发布的版本对不上。
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version ?? "0.0.0"
  } catch {
    return "0.0.0"
  }
})()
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

function modelEntry(id, name, rate, tag) {
  const out = { id, name: name || id, limit: { ...LIMIT }, tool_call: true, reasoning: true }
  // 倍率交给 magpie 自己的 rate 徽章，不再拼进名字里——0 表示没有倍率，不是免费。
  const n = Number(rate)
  if (Number.isFinite(n) && n > 0) out.rate = n
  // 分组说明放 tag（模型负载旁，最多 16 字），不再塞进 id：
  // id 会被当副标题原样打出来，塞进去模型名就重复一次。
  const t = String(tag ?? "").trim().slice(0, 16)
  if (t) out.tag = t
  return out
}

// 分组的中文说明。/api/user/self/groups 的 desc 比名字有用得多：
// enterprise_2 → "企业稳定特价分组"、gpt-plus → "plus号池，价格便宜，但是容易拉闸"。
// 站点自己写得很直白，直接拿来当标签；没有 desc 才退回名字。
// 站点这 23 个分组的说明（取自 /api/user/self/groups 的 desc，人工压成一行）。
// 面板一时连不上时（例如 IP 被风控临时禁掉、或老登录态没存 desc）就按这张表显示中文，
// 免得列表里冒出一排 enterprise_2 —— 那串东西对用户没有任何意义。
const GROUP_LABELS = {
  enterprise_1: "企业定制专用",
  enterprise_2: "企业稳定特价",
  enterprise_3: "企业高稳定性保障",
  enterprise_4: "高稳定官key",
  enterprise_5: "企业DS官key",
  enterprise_6: "企业DS性价比",
  "Claude kiro 正价": "高智力高缓存",
  "Claude kiro 正价渠道-备用": "高智力备用",
  "DeepSeek特价": "DeepSeek特价",
  "GPT Pro尊享": "Pro 专属资源池",
  "claude max": "CCMax 满血号池",
  gemini: "gemini",
  "gpt pro特惠分组": "pro特惠",
  "gpt 官key": "官key 不降智",
  "gpt 稳定分组": "team+pro 混合",
  "gpt-plus": "plus号池",
  "grok分组": "grok",
  "grok分组（特惠）": "grok特惠",
  "【阿里云】国模分组": "阿里云国模",
  "企业定制套餐分组": "企业套餐",
  "国模特价": "国模特价",
  "套餐专用分组": "套餐专用",
  "生图分组": "生图",
}

function groupLabel(g) {
  const desc = String(g?.desc ?? "").replace(/\s+/g, " ").trim()
  const name = String(g?.name ?? "").trim()
  let label = desc || GROUP_LABELS[name] || name
  // 说明是一整句时只留第一段：「plus号池，价格便宜，但是容易拉闸」→「plus号池」。
  // 副标题要能一行读完，长句留给 README。
  if (desc) {
    const head = label.split(/[，。；,;]/)[0].trim()
    if (head.length >= 3) label = head
  }
  // 供应商本身就叫 Star API，「分组」二字没有信息量，去掉省地方。
  label = label.replace(/分组$/, "").trim()
  return label.length > 16 ? `${label.slice(0, 16)}…` : label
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
    // 按分组开通时存下来的 [{ gid, name, ratio, key, models }]
    groupKeys: Array.isArray(meta.groupKeys) ? meta.groupKeys : [],
  }
}

// 面板只会给打码后的 key（yZ9e**********PcR9），这种串当然验不过去，
// 单独认一下才能给出「去控制台重新复制」这种有用的提示。
// new-api 的 key 存的是裸串，OpenAI 客户端要 sk- 前缀。
function withPrefix(key) {
  const raw = String(key ?? "").trim()
  return raw.startsWith("sk-") ? raw : `sk-${raw}`
}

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

  // 面板在密集请求后会短暂返回空 body（实测连发几十个建 key 请求后就是这样），
  // 所以对「空响应」与网络错误做有限重试；业务错误（success:false）不重试。
  let res
  let text = ""
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 800 * attempt))
    try {
      res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
      text = await res.text()
    } catch (err) {
      if (attempt === 2) {
        return { ok: false, status: 0, data: null, code: "", message: `无法连接 ${url.host}：${err?.message ?? err}` }
      }
      continue
    }
    if (text.trim()) break
  }
  if (!text.trim()) {
    return { ok: false, status: res?.status ?? 0, data: null, code: "", message: "面板返回了空响应（可能是请求过快被限流，稍后再试）" }
  }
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

// 公共接口（/api/status、/api/pricing、/api/group-plaza）不用登录，
// 但光是打开一次模型选择框就会被问好几遍。统一缓存住：
// 站点对密集请求会直接返空 body（今天已经踩过一次），少打几次最实在。
const memoCache = new Map()

async function memo(key, ttlMs, fn, { emptyTtlMs = 60_000 } = {}) {
  const hit = memoCache.get(key)
  if (hit && Date.now() - hit.at < hit.ttl) return hit.value
  const value = await fn()
  const empty =
    value == null ||
    (Array.isArray(value) && value.length === 0) ||
    (value instanceof Set && value.size === 0)
  // 拿空了只缓存一分钟：可能只是被限流或站点抖动，别让一次失败挂五分钟
  memoCache.set(key, { at: Date.now(), value, ttl: empty ? emptyTtlMs : ttlMs })
  return value
}

function clearMemos() {
  memoCache.clear()
}

async function publicStatus(origin) {
  return memo(`status:${origin}`, 300_000, async () => {
    try {
      const res = await fetch(`${origin}/api/status`, { headers: { "user-agent": UA } })
      if (!res.ok) return null
      return (await res.json())?.data ?? null
    } catch {
      return null
    }
  })
}

// 公开的模型广场：拿不到账号级清单时用它兜底。
async function publicModels(origin) {
  return memo(`models:${origin}`, 300_000, () => readPublicModels(origin))
}

async function readPublicModels(origin) {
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

// 哪些模型不能拿来聊天。
//
// /v1/models 会把这些也列出来（它们声明了 image-generation 端点），
// 但拿去调 /v1/chat/completions 必然 400：
//   "This model is not supported on the Chat Completions endpoint"
// 所以列模型时要把它们剔掉——列出来只会让人点出一个错。
//
// /api/pricing 公共可读且免费，缓存 10 分钟，避免每次列模型都多打一次请求。
// 分组名 → 站点写的中文说明（"enterprise_2" → "企业稳定特价分组"）。
// 只在老登录态缺 desc 时补拉；需要登录态，登录失败就返回空表，显示退回分组名。
async function groupDescriptions(creds, origin) {
  const key = `groupDesc:${origin}:${creds.uid ?? ""}`
  return memo(key, 600_000, async () => {
    const map = new Map()
    try {
      const res = await panel(creds, "/api/user/self/groups", { origin })
      const data = res?.data
      if (data && typeof data === "object") {
        for (const [name, info] of Object.entries(data)) {
          const desc = String(info?.desc ?? "").trim()
          if (desc) map.set(name, desc)
        }
      }
    } catch {
      // 读不到就当没有说明，不影响列模型
    }
    return map
  })
}

async function imageOnlyModels(origin) {
  return memo(`imageOnly:${origin}`, 600_000, () => readImageOnly(origin))
}

async function readImageOnly(origin) {
  try {
    const res = await fetch(`${origin}/api/pricing`, { headers: { "user-agent": UA } })
    if (!res.ok) return null
    const rows = (await res.json())?.data
    if (!Array.isArray(rows)) return null
    const set = new Set(
      rows
        .filter((r) => Array.isArray(r?.supported_endpoint_types) && r.supported_endpoint_types.includes("image-generation"))
        .map((r) => String(r.model_name ?? ""))
        .filter(Boolean),
    )
    return set
  } catch {
    // 拿不到就不过滤——宁可多列，也不要凭猜测删掉用户能用的模型
    return null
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

// 签到进度压成一句话：本月签了几天、一共领了多少、离下一个里程碑还差几天。
// 面板返回的 days / lifetime_cents / milestones 一直有用，以前只显示了一句「已签到」。
function checkinSummary(data) {
  const d = data ?? {}
  const days = Array.isArray(d.days) ? d.days : []
  const count = days.length
  const lifetime = Number(d.lifetime_cents ?? 0) / 100

  const parts = []
  if (count > 0) parts.push(`本月 ${count} 天`)
  if (lifetime > 0) parts.push(`累计 ¥${lifetime.toFixed(2)}`)

  const next = (Array.isArray(d.milestones) ? d.milestones : [])
    .map((m) => ({ days: Number(m?.days ?? m?.required ?? 0), cents: Number(m?.cents ?? 0), awarded: Number(m?.awarded_at) }))
    .filter((m) => m.days > 0 && !m.awarded)
    .sort((a, b) => a.days - b.days)[0]

  if (next) {
    const left = next.days - count
    const reward = `¥${(next.cents / 100).toFixed(2)}`
    parts.push(left > 0 ? `再签 ${left} 天到 ${reward}` : `${next.days} 天里程碑待领 ${reward}`)
  } else if (count > 0) {
    parts.push("里程碑已全部领完")
  }

  return parts.join(" · ")
}

// 签到状态 → magpie 的 outcome（claimed/done/ineligible/inactive/captcha/failed）
function checkinState(data) {
  const d = data ?? {}
  const days = Array.isArray(d.days) ? d.days : []
  if (d.enabled === false) return { outcome: "inactive", message: "站点当前没有开启每日签到" }
  if (d.recharged === false) {
    return { outcome: "ineligible", message: "本月还没充值过，签到未解锁（充值任意金额即可）" }
  }
  if (d.checked_today === true) {
    const detail = checkinSummary(d)
    return { outcome: "done", message: detail ? `今天已签到 · ${detail}` : `今天已签到，本月 ${days.length} 天` }
  }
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
    await panel(`/api/token/${id}/`, { method: "DELETE" })
    return { ok: false, error: "建 key 成功，但读不回明文（面板可能关了取 key 的接口）" }
  }

  const key = withPrefix(raw)
  const probed = await probeKey({ fetchImpl, baseUrl, ua, key, model: probeModel })
  if (!probed.ok) {
    await panel(`/api/token/${id}/`, { method: "DELETE" })
    return { ok: false, error: probed.error }
  }
  return { ok: true, key, group: target, id }
}

// 用一次真实的最小请求确认 key 能用；403/503 的 code 翻成人话。
// 验一把 key 能不能用。
//
// 默认只查 /v1/models——实测这条路径 0 消耗，所以才敢在探测时反复调。
// 传了 model 才会发真实对话，那一步是要花钱的（实测 200 token 约 0.001~0.006 元），
// 所以只留给「明确知道自己在付钱验一次」的场景，探测分组绝不走这条路。
async function probeKey({ fetchImpl = fetch, baseUrl, ua, key, model }) {
  const target = String(model ?? "").trim()
  if (!target) {
    let res
    try {
      res = await fetchImpl(`${baseUrl}/models`, { headers: { authorization: `Bearer ${key}`, "user-agent": ua } })
    } catch (err) {
      return { ok: false, error: `连不上 ${baseUrl}：${err?.message ?? err}` }
    }
    if (!res.ok) return { ok: false, error: `key 验不过（HTTP ${res.status}）：${(await res.text()).slice(0, 160)}` }
    const body = await res.json().catch(() => null)
    const count = Array.isArray(body?.data) ? body.data.length : 0
    if (count === 0) {
      return { ok: false, error: "这把 key 所在的分组当前没有可用模型，换一把或换个分组" }
    }
    return { ok: true, models: count }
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
  return memo(`plaza:${origin}`, 300_000, () => readPlaza(origin))
}

async function readPlaza(origin) {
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
// 模型条目 id 带分组后缀：`gpt-6-astra#12`。magpie 把这个 id 原样发回来，
// 我们在 fetch 里剥掉后缀、换成该分组那把 key，就能做到「选了哪个分组就走哪个分组」。
const GROUP_SEP = "#g:"

// 这些状态说明「这组没渠道 / 没权限 / 被限流 / 上游挂了」，换一组还有救。
// 400（请求本身错）、401（登录态）、402（余额）换组也没用，直接给用户看。
const SWITCHABLE_STATUS = new Set([403, 404, 409, 429, 500, 502, 503, 504])

// 生图模型混在聊天列表里会被当文本模型用，调下去只会 400。
// 正常靠 /api/pricing 的 supported_endpoint_types 判断，但那个接口连不上时
// （限流、IP 被风控禁掉）过滤会静默失效，所以站点已知的两个写死兜底。
const IMAGE_ONLY_FALLBACK = new Set(["gpt-image-2.5-flare", "gpt-image-2.5-sunburst"])

function splitModelId(id) {
  const raw = String(id ?? "")
  const at = raw.lastIndexOf(GROUP_SEP)
  if (at <= 0 || at === raw.length - 1) return { model: raw, gid: "" }
  const gid = raw.slice(at + GROUP_SEP.length)
  // 只认我们自己加的前缀，绝不猜：模型名里本来就可能有 #，靠猜会切错。
  if (!gid) return { model: raw, gid: "" }
  return { model: raw.slice(0, at), gid }
}

function joinModelId(model, gid) {
  return gid ? `${model}${GROUP_SEP}${gid}` : model
}

// 模型 id 同时是要显示给用户的副标题，所以写成「模型 · 分组说明」这种能看的样子：
// `gpt-6.2-astra · 企业稳定特价分组`。分隔符用 " · "，模型名里不会有它。
const LABEL_SEP = " · "
const AT_SEP = "@"

// id 必须同时带模型名和分组（magpie 按 id 路由），但 id 会被当副标题原样显示。
// 所以只留最短的分组号：gpt-6.2-astra@enterprise_2。
// 中文分组名走 tag，界面在负载旁边显示，不再重复模型名。
function modelIdFor(model, gid) {
  return gid ? `${model}${AT_SEP}${gid}` : model
}

// 从 `模型@分组号` 里拆开。只认 groupKeys 里真有的分组号，模型名里自带 @ 也不会切错。
function parseAtModelId(id, groupKeys) {
  const raw = String(id ?? "")
  const at = raw.lastIndexOf(AT_SEP)
  if (at <= 0 || at === raw.length - 1) return null
  const model = raw.slice(0, at)
  const gid = raw.slice(at + AT_SEP.length)
  const hit = (Array.isArray(groupKeys) ? groupKeys : []).find(
    (g) => String(g?.gid ?? g?.name ?? "") === gid,
  )
  return hit ? { model, gid } : null
}

// label → 分组。列表和路由两边必须用同一套说明字，否则解析不出来。
function labelMapOf(groupKeys, descMap) {
  const map = new Map()
  for (const g of Array.isArray(groupKeys) ? groupKeys : []) {
    const label = groupLabel({ name: g.name, desc: g.desc || descMap?.get?.(g.name) || "" })
    if (label && !map.has(label)) map.set(label, g)
  }
  return map
}

// 从「模型 · 分组说明」里拆出模型名与分组。长说明优先，避免前缀互相吞掉。
function parseModelId(id, labelMap) {
  const raw = String(id ?? "")
  const labels = [...(labelMap?.keys?.() ?? [])].sort((a, b) => b.length - a.length)
  for (const label of labels) {
    const suffix = `${LABEL_SEP}${label}`
    if (raw.endsWith(suffix) && raw.length > suffix.length) {
      const g = labelMap.get(label)
      return { model: raw.slice(0, -suffix.length), gid: String(g?.gid ?? g?.name ?? "") }
    }
  }
  // 老登录态存下的选择可能还是 `model#g:x` 这种，兼容一下。
  return splitModelId(raw)
}

// 从账号里挑出这把模型该用的 key：有 gid 就用对应分组，没有就用默认那把。
function keyForModel(groupKeys, gid, fallback) {
  const list = Array.isArray(groupKeys) ? groupKeys : []
  if (gid) {
    const hit = list.find((g) => String(g.gid) === String(gid))
    if (hit?.key) return hit.key
  }
  return fallback
}

// 一个模型可能好几个分组都有。倍率越低越便宜、也越容易断，所以按倍率升序排：
// 先试最省的，跑不通再往上走。都没记录时退回全部分组（涨价的最后才试）。
function groupsForModel(model, groupKeys, limit = 4) {
  const sorted = [...groupKeys].sort((a, b) => (Number(a.ratio) || 1e9) - (Number(b.ratio) || 1e9))
  const hit = sorted.filter((g) => Array.isArray(g.models) && g.models.includes(model))
  return (hit.length > 0 ? hit : sorted).slice(0, limit)
}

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

// 给每个「能跑出模型」的分组各留一把 key，并把该分组的模型清单记下来。
//
// 为什么要真的建 key：分组绑在 key 上，请求改不了（实测 x-group 无效）。所以
// 「选某个分组」这个动作必须落到「用那把属于该分组的 key」上。
//
// 为什么建完要问 /v1/models：只有问 key 自己才知道该分组现在有哪些模型。
// 分组名一样不代表模型集一样——实测 enterprise_2 有 13 个、enterprise_3 只有 5 个、
// gpt 稳定分组当时是 0 个（分组还在，渠道全挂）。
//
// 空模型的分组立刻删 key，不在账号里留垃圾；取名带 "magpie " 前缀，方便用户认出来。
async function modelsOf(key, fetchImpl, baseUrl, ua) {
  try {
    const res = await fetchImpl(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${key}`, "user-agent": ua },
    })
    if (!res.ok) return []
    const body = await res.json().catch(() => null)
    return Array.isArray(body?.data) ? body.data.map((m) => String(m?.id ?? "")).filter(Boolean) : []
  } catch {
    return []
  }
}

// 和 modelsOf 的区别：能分清「这个分组真的没有模型」和「这次没查成」。
// 前者是站点侧的事实，后者只说明网络/限流抖动——刷新列表时这两种必须区别对待，
// 否则一次限流就会把整份列表刷空（踩过）。
async function probeModels(key, fetchImpl, baseUrl, ua) {
  try {
    // 这个站的 /v1/models 实测会飘：同一把 key 连续请求可能是 1.2s / 17.6s / 30s+。
    // 查模型列表是「点开选择框」的路径，不能陪着上游卡住，所以给个硬超时。
    const res = await fetchImpl(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${key}`, "user-agent": ua },
      signal: AbortSignal.timeout(8_000),
    })
    if (res.status === 401) return { ok: false, dead: true, models: [] }
    if (!res.ok) return { ok: false, dead: false, models: [] }
    const body = await res.json().catch(() => null)
    const models = Array.isArray(body?.data) ? body.data.map((m) => String(m?.id ?? "")).filter(Boolean) : []
    return { ok: models.length > 0, dead: false, models }
  } catch {
    return { ok: false, dead: false, models: [] }
  }
}

// 上游报错翻译成人话。
//
// 站点全是英文的 new_api_error，用户看到 "No available channel for model X
// under group Y (distributor)" 只会一头雾水。这里把它翻成「该怎么办」，
// 认不出来的原样放过 —— 猜错比不猜更烦人。
function codeOf(text) {
  const m = /"code"\s*:\s*"([^"]{0,60})"/.exec(String(text ?? ""))
  return m ? m[1] : ""
}

function explainUpstream(status, text) {
  const raw = String(text ?? "")
  const code = codeOf(raw)
  const low = raw.toLowerCase()

  if (status === 429 || low.includes("rate limit") || code === "rate_limit_exceeded") {
    return "调用太快被限流了，等几秒再试"
  }
  if (low.includes("lease_group_denied")) {
    return "这个分组的渠道当前中断了，换个分组试试（分组倍率越低越容易断）"
  }
  if (/无权访问\s*[^\s"]+\s*分组/.test(raw)) {
    const m = /无权访问\s*([^\s"]+)\s*分组/.exec(raw)
    return `你的账号没有「${m[1]}」分组的权限，去面板开通，或换个分组`
  }
  if (code === "model_not_found" || low.includes("no available channel")) {
    const m = /model\s+([^\s]+)\s+under/i.exec(raw)
    return `这个分组当前没有${m ? `「${m[1]}」` : "这个模型"}的渠道，换个分组试试`
  }
  if (low.includes("invalid token") || low.includes("令牌无效")) {
    return "这把 API key 无效或已被删除"
  }
  if (low.includes("insufficient") || low.includes("额度不足") || low.includes("余额不足") || low.includes("quota is not enough")) {
    return "余额不够了，去面板充值后再试"
  }
  if (low.includes("not supported on the chat completions") || low.includes("image-generation")) {
    return "这是生图模型，不能用来聊天"
  }
  if (status === 402) return "账户余额不足，去面板充值后再试"
  if (status === 413) return "这次请求太大了（上下文或附件），精简一下再试"
  if (status >= 500 && !code) return "上游网关出错了，稍后重试"
  return ""
}

// 429/5xx 退避多久再试：优先听 Retry-After，没写就等 1 秒，最多 5 秒。
function retryDelayMs(res) {
  const raw = Number(res?.headers?.get?.("retry-after"))
  if (Number.isFinite(raw) && raw > 0) return Math.min(raw * 1000, 5000)
  return 1000
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 列模型时发现 key 失效：当场重建一把，并把内存里的登录态一起改掉。
// 不写回 plugin-auth.json —— client.auth.set 是整体替换，写漏一个字段就把登录态弄坏，
// 为省一次重建冒这个险不值。30 分钟内同一分组只修一次。
const healingNow = new Set()

// 哪个模型最近真的跑通过。/v1/models 只说明「这个分组配了这个模型」，
// 渠道挂没挂只有真发一次才知道（实测 gpt-6-luna 在 enterprise_1 就是配了但没渠道）。
// 所以记下最近的成功/失败，列表把活着的那批往前排：点开选择框第一个就能用。
const modelHealth = new Map()
const HEALTH_KEEP = 6 * 60 * 60_000
// 存在 cache 里而不是配置里：这是「最近跑通没」的临时判断，丢了最多是排序差一点，
// 不值得写进登录态；但也不能只放内存——喜鹊重启一次就全忘了。
const HEALTH_FILE = join(homedir(), ".cache", "magpie-plugin-starapi", "health.json")
// 进程退出前把没落盘的排序记录写掉：一次性脚本跑完就退，等不到防抖。
process.once("exit", () => {
  try {
    if (healthSaveTimer) saveHealth()
  } catch {}
})
let healthLoaded = false
let healthSaveTimer = null

function loadHealth() {
  if (healthLoaded) return
  healthLoaded = true
  try {
    const raw = JSON.parse(readFileSync(HEALTH_FILE, "utf8"))
    const now = Date.now()
    for (const [k, v] of Object.entries(raw ?? {})) {
      if (!v || typeof v !== "object") continue
      const ok = Number(v.ok ?? 0)
      const fail = Number(v.fail ?? 0)
      if (Math.max(ok, fail) < now - HEALTH_KEEP) continue
      modelHealth.set(k, { ok, fail })
    }
  } catch {
    // 没有这个文件是正常情况
  }
}

function saveHealth() {
  if (healthSaveTimer) {
    clearTimeout(healthSaveTimer)
    healthSaveTimer = null
  }
  if (process.env.STARAPI_NO_HEALTH_CACHE) return
  try {
    mkdirSync(dirname(HEALTH_FILE), { recursive: true })
    const now = Date.now()
    const out = {}
    let n = 0
    for (const [k, v] of modelHealth) {
      if (Math.max(Number(v.ok ?? 0), Number(v.fail ?? 0)) < now - HEALTH_KEEP) continue
      out[k] = v
      if (++n >= 200) break
    }
    writeFileSync(HEALTH_FILE, JSON.stringify(out))
  } catch {
    // 写不进去就算了，排序退化成按倍率
  }
}

function healthKey(uid, model) {
  return `${String(uid ?? "")}:${String(model ?? "")}`
}

function noteModelHealth(uid, model, ok) {
  loadHealth()
  const model_ = String(model ?? "").trim()
  if (!model_ || model_ === "undefined") return
  const now = Date.now()
  const prev = modelHealth.get(healthKey(uid, model_)) ?? { ok: 0, fail: 0 }
  modelHealth.set(healthKey(uid, model_), {
    ok: ok ? now : prev.ok,
    fail: ok ? 0 : now,
  })
  // 一次请求可能改几十个模型的顺序，攒一下再落盘
  if (!healthSaveTimer) {
    healthSaveTimer = setTimeout(() => {
      healthSaveTimer = null
      saveHealth()
    }, 500)
    healthSaveTimer.unref?.()
  }
}

// 0 = 最近跑通过，1 = 没试过，2 = 最近失败过
function modelRank(uid, model) {
  loadHealth()
  const h = modelHealth.get(healthKey(uid, model))
  if (!h) return 1
  const now = Date.now()
  if (h.ok && now - h.ok < HEALTH_KEEP) return 0
  if (h.fail && now - h.fail < HEALTH_KEEP) return 2
  return 1
}

async function healForList(g, creds, origin, log) {
  const id = healKeyId(creds?.uid, g?.gid ?? g?.name)
  const seen = healedKeys.get(id)
  if (seen && Date.now() - seen.at < 30 * 60_000) return null
  if (healingNow.has(id)) return null
  healingNow.add(id)
  try {
    const out = await rebuildGroupKey({
      creds,
      origin,
      gid: String(g.gid ?? g.name),
      name: g.name,
      ratio: Number(g.ratio ?? 0),
      desc: String(g.desc ?? ""),
      fetchImpl: fetch,
      baseUrl: apiBaseOf(origin),
      ua: UA,
      onLog: log,
    })
    if (!out.ok) return null
    // 这之后同一个进程里的请求就不用再撞一次 401 了。
    g.key = out.key
    if (out.entry?.models?.length) g.models = out.entry.models
    return { models: out.entry?.models ?? [], key: out.key }
  } catch {
    return null
  } finally {
    healingNow.delete(id)
  }
}

// 分组当前的模型列表。10 分钟缓存；查不成返回 null，调用方退回登录时存的快照。
// /v1/models 免费（实测连查不消耗配额），所以可以放心定期刷。
async function liveModelsOf(g, origin) {
  const key = `models:${origin}:${String(g?.gid ?? "")}:${String(g?.key ?? "").slice(-8)}`
  const hit = memoCache.get(key)
  if (hit && Date.now() - hit.at < hit.ttl) return hit.value

  const r = await probeModels(g.key, fetch, apiBaseOf(origin), UA)
  // 失败不缓存成「没有模型」，只把「key 死了」短暂记一下，好让调用方去修。
  const value = r.ok ? { models: r.models, dead: false } : r.dead ? { models: [], dead: true } : null
  if (value) memoCache.set(key, { at: Date.now(), value, ttl: value.dead ? 30_000 : 600_000 })
  return value
}

// key 被删掉/失效时自愈。
//
// 场景很常见：用户在面板里清理 key、点「删除」，或者站点把 key 置为停用，
// 这时 loader 会收到 401。以前只能抛 signIn: "expired" 逼用户重新走一遍
// 浏览器登录——但 Cookie 通常还活着，完全可以自己重建一把。
//
// 重建走 provisionGroups 的同一套逻辑（复用同名 key / 建新的 / 验通），
// 结果放进进程内缓存：Bun 宿主是单进程常驻，同一账号后续请求直接命中，
// 不必每次 401 都重建。
const healedKeys = new Map()

function healKeyId(uid, gid) {
  return `${uid}::${gid}`
}

const HEALED_FILE = join(homedir(), ".cache", "magpie-plugin-starapi", "keys.json")
let healedDisk = null

function loadHealedKeys() {
  if (healedDisk) return healedDisk
  healedDisk = {}
  try {
    const raw = JSON.parse(readFileSync(HEALED_FILE, "utf8"))
    const now = Date.now()
    for (const [k, v] of Object.entries(raw ?? {})) {
      if (v?.key && Number(v?.at ?? 0) > now - 24 * 60 * 60_000) healedDisk[k] = v
    }
  } catch {}
  return healedDisk
}

function saveHealedKey(uid, gid, key) {
  if (process.env.STARAPI_NO_HEALTH_CACHE) return
  const all = loadHealedKeys()
  all[`${String(uid)}:${String(gid)}`] = { key, at: Date.now() }
  try {
    mkdirSync(dirname(HEALED_FILE), { recursive: true })
    writeFileSync(HEALED_FILE, JSON.stringify(all))
  } catch {}
}

function diskHeal(uid, gid) {
  return loadHealedKeys()[`${String(uid)}:${String(gid)}`]?.key ?? null
}

function cachedHeal(uid, gid) {
  const hit = healedKeys.get(healKeyId(uid, gid))
  if (!hit) return diskHeal(uid, gid)
  if (Date.now() - hit.at > 30 * 60_000) { // 半小时后重新验一次
    healedKeys.delete(healKeyId(uid, gid))
    return null
  }
  return hit.key
}

async function rebuildGroupKey({ creds, origin, gid, name, ratio, desc, fetchImpl, baseUrl, ua, onLog }) {
  if (!creds?.cookie) return { ok: false, reason: "没有网页登录态，无法自动重建 key" }
  const out = await provisionGroups({
    creds, origin, fetchImpl, baseUrl, ua,
    groups: [{ id: gid, name, ratio, desc }],
    onLog,
  })
  const kept = out.kept?.[0]
  if (!kept) return { ok: false, reason: out.skipped?.[0]?.why ?? "重建 key 失败" }
  healedKeys.set(healKeyId(creds.uid, gid), { key: kept.key, at: Date.now() })
  return { ok: true, key: kept.key, entry: kept }
}

// 探测分组：给每个分组建一把临时 key，问 /v1/models，问完立刻删掉。
//
// 为什么探测要用 /v1/models 而不是发一句对话：实测过账——
// 建 key、删 key、查 /v1/models 三项的配额变化精确为 0；
// 而一次 200 token 的真实对话要 0.0009~0.0059 元（视模型而定）。
// 所以探测全程不产生费用，探测完账号里也不会多出任何 key。
async function scanGroups({ creds, origin, fetchImpl = fetch, baseUrl, groups, ua, onLog, gapMs = 150, concurrency = 3, panelImpl }) {
  const log = typeof onLog === "function" ? onLog : () => {}
  const call = typeof panelImpl === "function" ? panelImpl : (path, opts) => panel(creds, path, { ...opts, origin })

  const list = (Array.isArray(groups) ? groups : []).filter((g) => String(g?.name ?? "").trim())
  const catalog = []
  const failed = []
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))

  // 一个分组的完整探测：建 → 取明文 → 问模型 → 删。
  // 删放在 finally 里，任何一步失败都不会把 key 留在账号里。
  async function scanOne(g) {
    const name = String(g.name).trim()
    const made = await call("/api/token/", {
      method: "POST",
      body: {
        name: `magpie probe ${name}`,
        remain_quota: 0,
        expired_time: -1,
        unlimited_quota: true,
        model_limits_enabled: false,
        model_limits: "",
        allow_ips: "",
        group: name,
      },
    })
    if (!made.ok) {
      failed.push({ name, why: made.message || `HTTP ${made.status}` })
      return
    }

    const id = made.data?.id
    try {
      const reveal = await call(`/api/token/${id}/key`, { method: "POST" })
      const raw = String(reveal.data?.key ?? "").trim()
      if (!raw || looksMasked(raw)) {
        failed.push({ name, why: "面板没有回明文 key" })
        return
      }
      const models = await modelsOf(withPrefix(raw), fetchImpl, baseUrl, ua)
      const desc = String(g.desc ?? "").trim()
      catalog.push({ gid: String(g.id ?? name), name, ratio: Number(g.ratio ?? 0), desc, models })
      log?.(`· ${name} ×${Number(g.ratio ?? 0)}：${models.length} 个模型（探测用的 key 已删）`)
    } finally {
      await call(`/api/token/${id}/`, { method: "DELETE" })
    }
  }

  // 小并发跑：站点对连续请求敏感（串行 23 个要 25 秒），但并发太高会被限流回空 body。
  // 3 路 + 每路之间留一点间隔，实测既不触发限流，又把时间压到一半以下。
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, list.length) }, async () => {
    while (cursor < list.length) {
      const g = list[cursor++]
      await scanOne(g)
      if (cursor < list.length) await wait(gapMs)
    }
  })
  await Promise.all(workers)

  return { catalog, failed }
}

async function provisionGroups({ creds, origin, fetchImpl, baseUrl, groups, ua, onLog }) {
  const log = typeof onLog === "function" ? onLog : () => {}
  const list = Array.isArray(groups) ? groups : []
  const kept = []
  const skipped = []

  // 先看账号里已经有哪些 "magpie <分组>" 的 key：重复跑要复用，不能每次再建一把。
  // 踩过：第一轮跑完留下同名 key，第二轮新建后取 key 接口对不上 id，
  // 23 个分组全报「面板没有回明文 key」，账号里还堆了一堆垃圾。
  const existing = new Map()
  const listed = await panel(creds, "/api/token/", { query: { p: 0, size: 100 }, origin })
  for (const t of Array.isArray(listed.data?.items) ? listed.data.items : []) {
    const n = String(t?.name ?? "").trim()
    if (n.startsWith("magpie ") && t?.status === 1) existing.set(n.slice(7).trim(), t.id)
  }

  let first = true
  for (const g of list) {
    const name = String(g?.name ?? "").trim()
    if (!name) continue

    // 分组之间留间隔：23 个分组连着打会让面板开始回空响应（实测）。
    if (!first) await new Promise((r) => setTimeout(r, 400))
    first = false

    let id = existing.get(name)
    if (id !== undefined) {
      // 复用已有的那把：直接取 key，能取到就不必新建
      const reuse = await panel(creds, `/api/token/${id}/key`, { method: "POST", origin })
      const reuseKey = String(reuse.data?.key ?? "").trim()
      if (reuseKey && !looksMasked(reuseKey)) {
        const models = await modelsOf(withPrefix(reuseKey), fetchImpl, baseUrl, ua)
        if (models.length > 0) {
          kept.push({ gid: String(g.id ?? name), name, ratio: Number(g.ratio ?? 0), desc: String(g.desc ?? "").trim(), key: withPrefix(reuseKey), models })
          log(`· ${name} ×${g.ratio}：复用已有 key，${models.length} 个模型`)
          continue
        }
      }
      // 复用不了就删掉重来，避免留着一把不能用的
      await panel(creds, `/api/token/${id}/`, { method: "DELETE", origin })
      id = undefined
    }

    const made = await panel(creds, "/api/token/", {
      method: "POST",
      origin,
      body: {
        name: `magpie ${name}`,
        remain_quota: 0,
        expired_time: -1,
        unlimited_quota: true,
        model_limits_enabled: false,
        model_limits: "",
        allow_ips: "",
        group: name,
      },
    })
    if (!made.ok) { skipped.push({ name, why: made.message || `HTTP ${made.status}` }); continue }

    id = made.data?.id
    const reveal = await panel(creds, `/api/token/${id}/key`, { method: "POST", origin })
    let key = String(reveal.data?.key ?? "").trim()
    if (!key || looksMasked(key)) {
      await panel(creds, `/api/token/${id}/`, { method: "DELETE", origin })
      skipped.push({ name, why: "面板没有回明文 key" })
      continue
    }
    key = withPrefix(key)

    const models = await modelsOf(key, fetchImpl, baseUrl, ua)
    if (models.length === 0) {
      await panel(creds, `/api/token/${id}/`, { method: "DELETE", origin })
      skipped.push({ name, why: "这个分组当前没有可用模型" })
      log(`· ${name}：没有可用模型，已删掉刚建的 key`)
      continue
    }

    kept.push({ gid: String(g.id ?? id), name, ratio: Number(g.ratio ?? 0), desc: String(g.desc ?? "").trim(), key, models })
    log(`· ${name} ×${g.ratio}：${models.length} 个模型`)
  }

  return { kept, skipped }
}

// 账号能用的全部分组（含站点自己写的中文说明与倍率）。这是「全部分组都跑一遍」的名单来源：
// 登录时只给当时有模型的几组建了 key，剩下的分组不在这份登录态里，得靠它补上。
async function authorizedGroups(creds, origin) {
  const res = await panel(creds, "/api/user/self/groups", { origin })
  const data = res?.data
  if (!data || typeof data !== "object") return []
  return Object.entries(data).map(([name, info]) => ({
    id: String(info?.id ?? name),
    gid: String(info?.id ?? name),
    name,
    ratio: Number(info?.ratio ?? 0),
    desc: String(info?.desc ?? "").trim(),
  }))
}

// 列模型前把「全部分组」扫一遍：已有 key 的直接用，没 key 的建临时 key 探一次（探完就删），
// 探出模型的补建长期 key 并挂回登录态。这样某个分组后来补了渠道、或者站点新开了我们有权限的分组，
// 都能自动出现在列表里，而不必重新登录一次。
//
// 为什么要有缓存：这里会真的打站点（每个待探分组 3 个请求），列表是高频调用的，
// 不缓存就是每次开选择框都把面板打一遍 —— 上一轮 IP 被风控封掉就是这么来的。
const catalogCache = new Map()

// 站点对高频请求有风控，被封过（403 ip_banned，连 /api/status 都 403）。
// 一旦探测里看到这个，就停手 30 分钟 —— 继续打只会延长封禁。
let probeBlockedUntil = 0

// 待探分组多时，每轮只探一批，游标往前走，几轮之内覆盖全部。
const probeCursor = new Map()

async function syncAllGroups({ creds, meta, origin, log, maxProbe = 6, maxAdopt = 2 }) {
  const uid = String(creds?.uid ?? "")
  const cached = catalogCache.get(uid)
  if (cached && Date.now() - cached.at < 600_000) return cached.value

  const known = Array.isArray(creds.groupKeys) ? creds.groupKeys : []
  const catalog = known.map((g) => ({ ...g, models: g.models ?? [] }))
  // 先记下来，避免同一批探测被连点几次列表时重复触发
  catalogCache.set(uid, { at: Date.now(), value: catalog })
  if (!creds?.cookie) return catalog

  // 探测放后台跑，不等它：一轮 6 个分组要 20 秒上下，
  // 列模型是用户点开选择框的那一刻，卡这么久体验就废了。
  // 探完写回 catalogCache 与登录态，下一次刷新列表就带上了。
  scheduleProbe({ creds, meta, uid, origin, log, maxProbe, maxAdopt })
  return catalog
}

const pendingProbes = new Map()

function scheduleProbe({ creds, meta, uid, origin, log, maxProbe, maxAdopt }) {
  if (pendingProbes.has(uid)) return
  if (Date.now() < probeBlockedUntil) return
  const task = (async () => {
    try {
      const groups = await authorizedGroups(creds, origin)
      if (groups.length === 0) return
      const known = Array.isArray(creds.groupKeys) ? creds.groupKeys : []
      const have = new Set(known.map((g) => String(g.name)))
      const missing = groups.filter((g) => !have.has(String(g.name)))
      if (missing.length === 0) return

      const start = Number(probeCursor.get(uid) ?? 0) % missing.length
      const batch = missing.slice(start, start + maxProbe)
      if (batch.length < maxProbe && missing.length > maxProbe) batch.push(...missing.slice(0, maxProbe - batch.length))
      probeCursor.set(uid, (start + maxProbe) % missing.length)

      const out = await scanGroups({
        creds, origin, groups: batch, onLog: log,
        fetchImpl: fetch, baseUrl: apiBaseOf(origin), ua: UA,
      })
      if (out.failed.some((f) => /ip_banned|blocked because of suspicious/i.test(String(f.why)))) {
        probeBlockedUntil = Date.now() + 30 * 60_000
        log?.("站点风控中（IP 被临时封），30 分钟内不再探测分组")
      }

      let adopted = 0
      let catalog = catalogCache.get(uid)?.value ?? known.map((g) => ({ ...g, models: g.models ?? [] }))
      for (const hit of out.catalog) {
        catalog = catalog.filter((g) => String(g.name) !== String(hit.name)).concat([hit])
        if ((hit.models?.length ?? 0) === 0 || adopted >= maxAdopt) continue
        const made = await provisionGroups({
          creds, origin, groups: [hit], onLog: log,
          fetchImpl: fetch, baseUrl: apiBaseOf(origin), ua: UA,
        })
        const kept = made.kept?.[0]
        if (!kept?.key) continue
        adopted += 1
        catalog = catalog.filter((g) => String(g.name) !== String(kept.name)).concat([kept])
        const nextKeys = [
          ...(Array.isArray(creds.groupKeys) ? creds.groupKeys : []).filter((g) => String(g.name) !== String(kept.name)),
          kept,
        ]
        creds.groupKeys = nextKeys
        if (meta) meta.groupKeys = nextKeys
        log?.(`· ${kept.name}：原来没开通，现在有 ${kept.models.length} 个模型，已建好 key`)
      }
      catalogCache.set(uid, { at: Date.now(), value: catalog })
    } catch {
      // 探测失败不影响主流程
    } finally {
      pendingProbes.delete(uid)
    }
  })()
  pendingProbes.set(uid, task)
}

// 测试与「想立刻看到结果」的调用方用：等后台探测跑完。
async function waitProbes() {
  await Promise.all([...pendingProbes.values()])
}

export const _internal = {
  VERSION,
  noteModelHealth,
  modelRank,
  syncAllGroups,
  waitProbes,
  authorizedGroups,
  memo,
  clearMemos,
  checkinSummary,
  modelEntry,
  fetchPlaza,
  groupIndex,
  annotate,
  groupLabel,
  explainUpstream,
  retryDelayMs,
  codeOf,
  modelIdFor,
  parseAtModelId,
  probeModels,
  liveModelsOf,
  healForList,
  labelMapOf,
  parseModelId,
  trimRatio,
  withPrefix,
  matchMaskedKey,
  splitModelId,
  joinModelId,
  keyForModel,
  groupsForModel,
  provisionGroups,
  rebuildGroupKey,
  scanGroups,
  deviceId,
  credsOf,
  panel,
  publicModels,
  imageOnlyModels,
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
  // 默认一个模型一条（分组留给请求时自动挑）；打开后按分组展开，
  // 同一个模型在几个分组各列一条，用来比价。
  const expandGroups = options?.expandGroups === true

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

  // 浏览器登录成功后收尾，走两段式：
  //   第一段「探测」——每个分组建一把临时 key 问模型，问完全部删掉，不花钱、不留垃圾；
  //   第二段「开通」——只为用户选定的分组建 key，并留在账号里真正使用。
  async function finishWithBrowser({ cookie, uid, email }, explicitKey, { groups, log } = {}) {
    const creds = { cookie, uid }
    const me = await panel(creds, "/api/user/self", { origin })
    if (!me.ok) {
      return { type: "failed", error: `登录态校验失败：${me.message || `HTTP ${me.status}`}` }
    }
    const user = me.data ?? {}
    const accountId = String(user.email ?? user.username ?? email ?? uid)

    let key = String(explicitKey ?? "").trim()
    let group_ = String(user.group ?? "").trim()

    if (key) {
      const ok = await probeKey({ baseUrl, ua: UA, key })
      if (!ok.ok) return { type: "failed", error: ok.error }
      return {
        type: "success",
        key,
        accountId,
        metadata: { cookie, uid: String(user.id ?? uid ?? ""), email: String(user.email ?? ""), group: group_ },
      }
    }

    const mine = await panel(creds, "/api/user/self/groups", { origin })
    const pool = Object.entries(mine.data ?? {}).map(([name, info]) => ({
      id: name,
      name,
      ratio: Number(info?.ratio ?? 0),
      desc: String(info?.desc ?? "").trim(),
    }))
    if (pool.length === 0) return { type: "failed", error: "这个账号读不到分组列表，登录没成功" }

    log?.(`先探测 ${pool.length} 个分组：每个只建一把临时 key 查模型，查完立刻删掉——这一步不产生费用，也不会在你账号里留下 key`)

    const scanned = await scanGroups({
      creds,
      origin,
      fetchImpl: fetch,
      baseUrl,
      groups: pool,
      ua: UA,
      onLog: log,
    })

    const healthy = scanned.catalog.filter((c) => c.models.length > 0).sort((a, b) => a.ratio - b.ratio)
    if (healthy.length === 0) {
      return {
        type: "failed",
        error: `探测了 ${pool.length} 个分组，没有一个组能跑出模型（渠道都挂着）。等站点恢复后再登录。`,
      }
    }

    // 用户在弹窗里填了分组名，就只开通这些；没填就替用户挑最便宜的可用分组。
    const asked = String(groups ?? "")
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    const picked = asked.length > 0 ? healthy.filter((c) => asked.includes(c.name)) : [healthy[0]]

    if (asked.length > 0 && picked.length === 0) {
      return {
        type: "failed",
        error: `你填的分组都没模型可用。现在能跑的是：${healthy.map((c) => c.name).join("、")}`,
      }
    }

    log?.(`探测完成：${healthy.length} 个分组可用（${healthy.map((c) => `${c.name} ×${c.ratio}`).join("、")}）`)
    log?.(`接下来只为选中的 ${picked.length} 个分组建 key：${picked.map((c) => c.name).join("、")}`)

    const out = await provisionGroups({
      creds,
      origin,
      fetchImpl: fetch,
      baseUrl,
      groups: picked,
      ua: UA,
      onLog: log,
    })
    if (out.kept.length === 0) {
      const why = out.skipped.map((s) => `${s.name}：${s.why}`).join("；")
      return { type: "failed", error: `建 key 全部失败${why ? `（${why}）` : ""}` }
    }

    key = out.kept[0].key
    group_ = out.kept[0].name
    log?.(`已开通 ${out.kept.length} 个分组，共 ${out.kept.reduce((n, k) => n + k.models.length, 0)} 个模型`)

    return {
      type: "success",
      key,
      accountId,
      metadata: {
        cookie,
        uid: String(user.id ?? uid ?? ""),
        email: String(user.email ?? ""),
        group: group_,
        groupKeys: out.kept,
        groupCatalog: healthy.map((c) => ({ name: c.name, ratio: c.ratio, desc: c.desc ?? "", count: c.models.length })),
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
          // 浏览器登录，两段式：
          //   先在弹窗里点「测试/登录」，插件会用你的 Cookie 探测所有分组；
          //   探测只建临时 key 查 /v1/models，查完立刻删，不花钱也留不下东西；
          //   然后按你填的分组名建真正要用的 key。
          type: "api",
          label: "浏览器登录（探测分组 · 额度 · 每日签到 · 自动建 key）",
          prompts: [
            {
              type: "text",
              key: "groups",
              message: "要开通哪些分组？逗号分隔；留空则自动选最便宜的可用分组（探测阶段不花钱，探测完的临时 key 会全部删掉）",
              placeholder: "例如 enterprise_2,enterprise_5",
            },
            {
              type: "password",
              key: "apiKey",
              message: "已有 API key（填了就用它，跳过探测和建 key）",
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

            return finishWithBrowser(
              { cookie: res.cookie, uid: res.uid, email: res.email },
              explicit,
              { groups: inputs?.groups, log: input?.magpie?.log },
            )
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        const creds = credsOf(auth)
        const groupKeys = Array.isArray(creds.groupKeys) ? creds.groupKeys : []
        if (!creds.apiKey && groupKeys.length === 0) return {}
        return {
          baseURL: baseUrl,
          apiKey: creds.apiKey,
          async fetch(request, init) {
            const headers = new Headers(init?.headers)
            headers.set("x-magpie-plugin", `starapi/${VERSION}`)

            // 列表里一个模型只有一条，分组不在 id 里。这里按倍率挑候选分组逐个试：
            // 先试最便宜的，没渠道再往上走。老 id（「模型 · 说明」/「模型#g:分组」）
            // 仍然认，那种情况只走用户指定的那一组，不自作主张换。
            let body = init?.body
            let plan = []
            let requestedModel = ""
            if (typeof body === "string" && groupKeys.length > 0) {
              try {
                const parsed = JSON.parse(body)
                const id = String(parsed?.model ?? "")
                requestedModel = id
                const legacy =
                  id.includes(AT_SEP) || id.includes(LABEL_SEP) || id.includes(GROUP_SEP)
                    ? parseAtModelId(id, groupKeys) ??
                      parseModelId(
                        id,
                        labelMapOf(
                          groupKeys,
                          groupKeys.some((g) => !String(g?.desc ?? "").trim())
                            ? await groupDescriptions(creds, origin)
                            : null,
                        ),
                      )
                    : null
                if (legacy?.gid) {
                  const hit = groupKeys.find((g) => String(g.gid) === String(legacy.gid))
                  parsed.model = legacy.model
                  requestedModel = legacy.model
                  body = JSON.stringify(parsed)
                  plan = [
                    {
                      gid: legacy.gid,
                      name: hit?.name ?? "",
                      ratio: hit?.ratio,
                      desc: hit?.desc,
                      key: keyForModel(groupKeys, legacy.gid, creds.apiKey),
                    },
                  ]
                } else if (id) {
                  plan = groupsForModel(id, groupKeys)
                }
              } catch {
                // body 不是 JSON 就原样放过，让厂商自己报错
              }
            }

            // 失败也要说人话：英文 new_api_error 用户看不懂。
            const explainResponse = async (response) => {
              if (response.status < 400) return response
              const detail = await response.clone().text()
              const explained = explainUpstream(response.status, detail)
              if (!explained) return response
              input?.magpie?.log?.(`${explained}（上游 HTTP ${response.status}）`)
              await response.body?.cancel?.()
              return new Response(
                JSON.stringify({
                  error: { message: explained, type: "new_api_error", code: codeOf(detail) || undefined },
                }),
                { status: response.status, headers: { "content-type": "application/json" } },
              )
            }

            const attempts = plan.length > 0 ? plan : [{ gid: "", name: "", key: "" }]
            let res = null
            let healed = false

            for (let i = 0; i < attempts.length; i += 1) {
              const g = attempts[i]
              const useHeaders = new Headers(headers)
              if (g.key) useHeaders.set("authorization", `Bearer ${g.key}`)

              res = await fetch(request, { ...init, body, headers: useHeaders })

              // 429/5xx：同组退避一次再试。中转站被限流是常事，
              // 一次重试能救掉大部分偶发失败，比让用户看到红字强。
              if (res.status === 429 || res.status >= 500) {
                const wait = retryDelayMs(res)
                await res.body?.cancel?.()
                input?.magpie?.log?.(`上游返回 HTTP ${res.status}，${wait} 毫秒后重试一次`)
                await sleep(wait)
                res = await fetch(request, { ...init, body, headers: useHeaders })
              }

              // 401：key 可能只是被站点换掉了。重建一把再试，别急着让用户重登。
              if (res.status === 401 && g.gid && !healed) {
                healed = true
                let healKey = cachedHeal(creds.uid, g.gid)
                if (!healKey) {
                  const fixed = await rebuildGroupKey({
                    creds, origin, gid: g.gid, name: g.name, ratio: g.ratio, desc: g.desc,
                    fetchImpl: fetch, baseUrl, ua: UA, onLog: input?.magpie?.log,
                  })
                  healKey = fixed.ok ? fixed.key : null
                  if (fixed.ok) saveHealedKey(creds.uid, g.gid, fixed.key)
                  if (!fixed.ok) input?.magpie?.log?.(`key 失效且无法自动重建：${fixed.reason}`)
                }
                if (healKey) {
                  await res.body?.cancel?.()
                  const retryHeaders = new Headers(useHeaders)
                  retryHeaders.set("authorization", `Bearer ${healKey}`)
                  res = await fetch(request, { ...init, body, headers: retryHeaders })
                  if (res.status !== 401) {
                    input?.magpie?.log?.(`key 已失效，已自动为 ${g.name || "该分组"} 重建一把并继续`)
                  }
                }
              }

              if (res.status < 400) {
                noteModelHealth(creds.uid, requestedModel, true)
                return res
              }
              if (res.status === 401) break
              if (!SWITCHABLE_STATUS.has(res.status)) break
              const next = attempts[i + 1]
              if (!next) {
                // 所有分组都试完了。只有「这个模型在这站确实没渠道」才值得记仇：
                // 429/401/5xx/网络错误都是暂时的，记下来会让好模型被冤枉 6 小时
                // （实测被 IP 封禁时，gpt-6.2-astra 就被这么记成了失败）。
                if (res.status === 503 || res.status === 404 || res.status === 403) {
                  noteModelHealth(creds.uid, requestedModel, false)
                }
                break
              }
              input?.magpie?.log?.(
                `${g.name || "当前分组"} 走不通（HTTP ${res.status}），换 ${next.name || "下一组"} 再试`,
              )
              await res.body?.cancel?.()
            }

            if (res && res.status !== 401) return explainResponse(res)

            // 自愈也没成，这才是真要重新登录。
            const err = new Error(`Star API 拒绝了这把 key：HTTP ${res?.status ?? 401}`)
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
        // 顺带把签到状态读出来放进面板：不然用户要等到点一次签到时，
        // 才知道这个月的签到还锁着（站点规则：本月充值任意金额才解锁）。
        const [self, status, checkin] = await Promise.all([
          panel(creds, "/api/user/self", { origin }),
          publicStatus(origin),
          creds.cookie ? panel(creds, "/api/user/checkin", { origin }) : Promise.resolve(null),
        ])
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

        // 签到状态单独一条：已签到 / 待签到 / 未解锁 / 关闭
        const ci = checkin?.ok ? checkin.data : null
        if (ci) {
          const detail = checkinSummary(ci)
          let display
          if (ci.enabled === false) display = "站点已关闭签到"
          else if (ci.checked_today) {
            const gain = Number(ci.daily_cents ?? 0) > 0 ? `+${fmtMoney(Number(ci.daily_cents) / 100, status)}` : ""
            display = [`今日已签到${gain ? ` · ${gain}` : ""}`, detail].filter(Boolean).join(" · ")
          } else if (ci.recharged === false) display = ["本月未充值，签到未解锁", detail].filter(Boolean).join(" · ")
          else display = ["今日待签到", detail].filter(Boolean).join(" · ")
          windows.push({ name: "每日签到", display, aside: true })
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

        // 已按分组开通：每个分组的模型单独列一条，id 带 #分组号，
        // 选哪条就走哪条所属分组的 key。分组名放前面，选择框里自然聚成一块。
        const stored = Array.isArray(creds.groupKeys) ? creds.groupKeys : []
        if (stored.length > 0) {
          const out = {}
          const imageOnly = await imageOnlyModels(origin)
          // 登录只给「当时有模型」的分组建了 key，别的分组得现扫：站点补了渠道、
          // 或新开了我们有权限的分组，全靠这一步才能发现。结果 10 分钟一缓存。
          await syncAllGroups({ creds, meta: auth?.metadata, origin, log: (m) => input?.magpie?.log?.(m) })
          // 后台探测可能刚补进新的分组，以登录态里最新的为准
          const groupKeys = Array.isArray(auth?.metadata?.groupKeys) && auth.metadata.groupKeys.length
            ? auth.metadata.groupKeys
            : stored
          // 老登录态里存的 groupKeys 没有 desc。显示时补拉一次分组说明（10 分钟缓存），
          // 免得用户为了看到中文分组名重新登录一遍。
          let descMap = null
          if (groupKeys.some((g) => !String(g?.desc ?? "").trim())) {
            descMap = await groupDescriptions(creds, origin)
          }
          // 顺手把每个分组的模型列表刷一遍（3 路并发）。站点上新模型能自动出现，
          // 死 key 也能当场发现；查不成就退回登录时的快照，绝不让列表变空。
          const live = new Map()
          // 并发刷新所有分组的模型列表，最多等 6 秒：查得慢就先拿快照顶上，
          // 后台继续刷，刷完进缓存，下一次点开就是现成的（这个站上游慢起来真要 20 秒）。
          const refreshes = groupKeys.map(async (g) => {
            const hit = await liveModelsOf(g, origin)
            if (hit?.models?.length) {
              live.set(g.gid, hit.models)
              return
            }
            if (!hit?.dead) return
            // 这把 key 真的失效了。列表当场把它修好，比让用户点下去撞 401 好。
            const healed = await healForList(g, creds, origin, (m) => input?.magpie?.log?.(m))
            if (healed?.models?.length) {
              live.set(g.gid, healed.models)
              input?.magpie?.log?.(`${g.name} 的 key 已失效，已自动重建一把，列表照常`)
            } else {
              input?.magpie?.log?.(`${g.name} 的 key 已失效，列表沿用上次的，可用 magpie plugin login starapi 重登`)
            }
          })
          await Promise.race([
            Promise.all(refreshes),
            new Promise((r) => setTimeout(r, 6_000)),
          ])

          // 一个模型只列一条：分组不再塞进 id（magpie 会把 id 当副标题打印，
          // 塞进去名字就重复了）。每条记下倍率最低的那个分组，用来排序和标注；
          // 真正走哪一组留给 loader 在请求时按倍率从低到高依次试。
          if (expandGroups) {
            // 按分组展开（opt-in）：同一个模型在几个分组各列一条，用来比价。
            // id 写成「模型 · 分组说明」才能唯一，也才能被 loader 解析回具体分组。
            const wide = []
            for (const g of groupKeys) {
              const label = groupLabel({ name: g.name, desc: g.desc || descMap?.get(g.name) || "" })
              const ratio = Number(g.ratio ?? 0)
              for (const model of live.get(g.gid) ?? g.models ?? []) {
                if (imageOnly?.has(model) || IMAGE_ONLY_FALLBACK.has(model)) continue
                wide.push({ model, label, ratio })
              }
            }
            wide.sort(
              (a, b) =>
                modelRank(creds.uid, a.model) - modelRank(creds.uid, b.model) ||
                (a.ratio || 1e9) - (b.ratio || 1e9) ||
                a.model.localeCompare(b.model),
            )
            for (const r of wide) {
              const id = `${r.model}${LABEL_SEP}${r.label}`
              out[id] = modelEntry(id, r.model, r.ratio)
            }
            if (Object.keys(out).length > 0) return out
          }

          const best = new Map()
          for (const g of groupKeys) {
            const label = groupLabel({ name: g.name, desc: g.desc || descMap?.get(g.name) || "" })
            const ratio = Number(g.ratio ?? 0)
            for (const model of live.get(g.gid) ?? g.models ?? []) {
              if (imageOnly?.has(model) || IMAGE_ONLY_FALLBACK.has(model)) continue
              const cur = best.get(model)
              if (!cur || (ratio || 1e9) < (cur.ratio || 1e9)) best.set(model, { model, label, ratio })
            }
          }
          // 排序：最近跑通过的在前，没试过的居中，最近失败的沉底；同档内按倍率。
          const rows = [...best.values()].sort(
            (a, b) =>
              modelRank(creds.uid, a.model) - modelRank(creds.uid, b.model) ||
              (a.ratio || 1e9) - (b.ratio || 1e9) ||
              a.model.localeCompare(b.model),
          )
          for (const r of rows) out[r.model] = modelEntry(r.model, r.model, r.ratio, r.label)
          if (Object.keys(out).length > 0) return out
        }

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
