#!/usr/bin/env node
// 对真实站点跑一次端到端验证。
//
// 为什么会需要这个脚本：之前的验证方式是「每改一行就开一个新进程跑一遍」，
// 每个新进程都会因为登录态里的 key 已被站点轮换而 401、触发自愈、新建一把 key。
// 十几轮下来把站点守卫惹毛了，直接 ip_banned 封 IP。
//
// 这个脚本的做法是：所有检查在**一个进程**里跑完，临时 key 每组建**一次**，
// 全程有间隔、有上限，最后（包括报错和 Ctrl-C）一定删干净，并核对账号里的 key 数量回到原值。
//
//   node scripts/verify.mjs           # 完整验证
//   node scripts/verify.mjs --dry     # 只读：不建 key、不发对话，只查连通性与账号
//   node scripts/verify.mjs --groups enterprise_2,enterprise_4

import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const ORIGIN = "https://token.stellaisle.com"
const UA = "magpie-plugin-starapi/verify"
const STATE = join(process.env.TMPDIR ?? "/tmp", "starapi-verify-keys.json")

const args = process.argv.slice(2)
const DRY = args.includes("--dry")
const wantGroups = (() => {
  const i = args.indexOf("--groups")
  if (i < 0) return null
  return (args[i + 1] ?? "").split(",").map((s) => s.trim()).filter(Boolean)
})()

// 站点偶尔回空 body（限流），一次空响应不代表失败
const gap = (ms = 600) => new Promise((r) => setTimeout(r, ms))

function loadAuth() {
  const file = join(homedir(), ".config", "magpie", "plugin-auth.json")
  const all = JSON.parse(readFileSync(file, "utf8"))
  const entry = all?.starapi
  if (!entry) throw new Error("没有找到 starapi 的登录态，先在喜鹊里登录一次")
  const meta = entry.metadata ?? {}
  if (!meta.cookie) throw new Error("登录态里没有浏览器 cookie，这个脚本需要带 cookie 的登录方式")
  return { cookie: meta.cookie, uid: meta.uid, email: meta.email }
}

async function api(path, { method = "GET", body, creds, key, tries = 3 } = {}) {
  let lastErr
  for (let i = 0; i < tries; i += 1) {
    try {
      const headers = { "user-agent": UA }
      if (key) headers.authorization = `Bearer ${key}`
      if (creds) {
        headers.cookie = creds.cookie
        headers["new-api-user"] = String(creds.uid)
      }
      if (body) headers["content-type"] = "application/json"
      const res = await fetch(path.startsWith("http") ? path : `${ORIGIN}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      })
      const text = await res.text()
      if (!text.trim()) throw new Error(`空响应（HTTP ${res.status}），可能是被限流`)
      let json = null
      try {
        json = JSON.parse(text)
      } catch {
        json = { raw: text }
      }
      return { status: res.status, ok: res.ok, json }
    } catch (e) {
      lastErr = e
      await gap(1000 * (i + 1))
    }
  }
  throw lastErr
}

// new-api 分页接口把数组放在 data.items，有的接口直接放 data
function itemsOf(json) {
  const d = json?.data
  if (Array.isArray(d)) return d
  if (Array.isArray(d?.items)) return d.items
  if (Array.isArray(json?.items)) return json.items
  return []
}

const created = []
let accountBefore = null

function remember(id, name) {
  created.push({ id, name })
  writeFileSync(STATE, JSON.stringify(created, null, 2))
}

async function cleanup(creds) {
  if (!created.length) return []
  const out = []
  for (const k of created.splice(0)) {
    try {
      const r = await api(`/api/token/${k.id}/`, { method: "DELETE", creds })
      out.push({ ...k, ok: r.status === 200 })
    } catch (e) {
      out.push({ ...k, ok: false, error: String(e.message ?? e) })
    }
    await gap(500)
  }
  rmSync(STATE, { force: true })
  return out
}

// 站点拒绝时也会回 JSON（ip_banned / Unauthorized…），照抄它的原话，别自己编
function must(res, label) {
  const msg = res.json?.error?.message ?? res.json?.message ?? ""
  if (res.ok && res.json?.success !== false) return res
  const hint = /ip_banned/i.test(msg) || res.status === 403
    ? "（站点守卫封了本机 IP，等它自己解封再试）"
    : ""
  throw new Error(`${label} 被拒绝：HTTP ${res.status} ${msg}${hint}`)
}

function line(label, value, ok = true) {
  console.log(`  ${ok ? "✓" : "✗"} ${label}${value === undefined ? "" : `  ${value}`}`)
}

async function main() {
  const creds = loadAuth()
  console.log(`\n账号 ${creds.email}（uid ${creds.uid}）· ${ORIGIN}\n`)

  // 上次没删干净的临时 key，先收尸
  if (existsSync(STATE)) {
    try {
      const stale = JSON.parse(readFileSync(STATE, "utf8"))
      console.log(`上次残留 ${stale.length} 把临时 key，先删掉`)
      for (const k of stale) {
        await api(`/api/token/${k.id}/`, { method: "DELETE", creds }).catch(() => {})
        await gap(400)
      }
      rmSync(STATE, { force: true })
    } catch {}
  }

  console.log("1. 站点连通")
  const status = must(await api("/api/status"), "/api/status")
  const st = status.json?.data ?? status.json ?? {}
  line("/api/status", `${status.status} · ${st.system_name ?? "?"}`)
  if (!st.password_login_enabled && st.password_login_enabled !== undefined) {
    console.log("     （站点关了密码登录）")
  }
  await gap()

  const self = must(await api("/api/user/self", { creds }), "/api/user/self")
  const u = self.json?.data ?? {}
  line("/api/user/self", `quota ${u.quota} · used ${u.used_quota} · 分组 ${u.group}`)
  await gap()

  const before = must(await api("/api/token/?p=0&size=100", { creds }), "列出 key")
  accountBefore = itemsOf(before.json).length
  line("账号现有 key", `${accountBefore} 把`)

  if (DRY) {
    console.log("\n--dry：到这里为止，没有建 key、没有发对话。\n")
    return
  }

  const groupsRes = must(await api("/api/user/self/groups", { creds }), "读取分组")
  const groups = Object.entries(groupsRes.json?.data ?? {}).map(([name, v]) => ({ name, ...v }))
  const targets = wantGroups ? groups.filter((g) => wantGroups.includes(g.name)) : groups
  console.log(`\n2. 逐组建临时 key 查模型（${targets.length} 个分组，每个建 1 把、用完即删）`)

  const usable = []
  for (const g of targets) {
    let keyInfo = null
    try {
      const made = await api("/api/token/", {
        method: "POST",
        creds,
        body: {
          name: `verify ${g.name}`,
          remain_quota: 0,
          expired_time: -1,
          unlimited_quota: true,
          model_limits_enabled: false,
          model_limits: "",
          allow_ips: "",
          group: g.name,
        },
      })
      if (!made.json?.success) throw new Error(made.json?.message ?? `HTTP ${made.status}`)
      remember(made.json.data.id, g.name)
      await gap(400)

      const plain = await api(`/api/token/${made.json.data.id}/key`, { method: "POST", creds })
      const raw = plain.json?.data?.key
      if (!raw) throw new Error("取不回明文 key")
      keyInfo = { id: made.json.data.id, key: raw.startsWith("sk-") ? raw : `sk-${raw}` }
      await gap(400)

      const models = await api("/v1/models", { key: keyInfo.key })
      const list = models.json?.data ?? []
      line(`${g.name} ×${g.ratio}`, `${list.length} 个模型`, list.length > 0)
      if (list.length > 0) usable.push({ ...g, key: keyInfo.key, models: list.map((m) => m.id) })
    } catch (e) {
      line(`${g.name} ×${g.ratio}`, `失败：${e.message ?? e}`, false)
    }
    await gap()
  }

  if (usable.length === 0) {
    console.log("\n没有任何分组返回模型，后面的对话检查跳过。")
    return
  }

  console.log("\n3. 真发一次对话（最便宜的那组，max_tokens 8）")
  const cheapest = usable.sort((a, b) => (a.ratio ?? 9) - (b.ratio ?? 9))[0]
  const model = cheapest.models[0]
  const chat = await api("/v1/chat/completions", {
    method: "POST",
    key: cheapest.key,
    body: { model, messages: [{ role: "user", content: "只回两个字：收到" }], max_tokens: 8 },
  })
  line(`${model} @ ${cheapest.name}`, `HTTP ${chat.status}`, chat.ok)
  if (!chat.ok) console.log(`     ${JSON.stringify(chat.json).slice(0, 200)}`)

  console.log("\n4. 清理")
  const removed = await cleanup(creds)
  line("删临时 key", `${removed.filter((r) => r.ok).length}/${removed.length}`)

  await gap()
  const after = must(await api("/api/token/?p=0&size=100", { creds }), "列出 key")
  const afterItems = itemsOf(after.json)
  const accountAfter = afterItems.length
  line("账号 key 数量", `${accountBefore} → ${accountAfter}`, accountAfter === accountBefore)
  const left = afterItems.filter((k) => String(k.name ?? "").startsWith("verify "))
  line("残留 verify key", `${left.length} 把`, left.length === 0)
}

let cleanedForSignal = false
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    if (cleanedForSignal) process.exit(1)
    cleanedForSignal = true
    console.log("\n中断，清理临时 key…")
    try {
      await cleanup(loadAuth())
    } catch {}
    process.exit(1)
  })
}

try {
  await main()
  console.log("")
} catch (e) {
  console.error(`\n失败：${e.message ?? e}`)
  try {
    await cleanup(loadAuth())
  } catch {}
  process.exit(1)
}
