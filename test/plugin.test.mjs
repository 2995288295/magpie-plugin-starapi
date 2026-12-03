import { readFileSync } from "node:fs";
process.env.STARAPI_NO_HEALTH_CACHE = "1";
import test from "node:test"
import assert from "node:assert/strict"

import { StarApiPlugin, _internal as I } from "../index.mjs"

test("金额按 quota_per_unit 与 usd_exchange_rate 换算", () => {
  const status = { quota_per_unit: 500000, quota_display_type: "CNY", usd_exchange_rate: 1 }
  assert.equal(I.money(500000, status), 1)
  assert.equal(I.money(24093722, status).toFixed(2), "48.19")
  // 缺 status 时按 new-api 默认值走
  assert.equal(I.money(1000000, null), 2)
})

test("货币符号：CNY 且自定义符号是占位符时用 ¥", () => {
  assert.equal(I.symbolOf({ quota_display_type: "CNY", custom_currency_symbol: "¤" }), "¥")
  assert.equal(I.symbolOf({ quota_display_type: "CNY", custom_currency_symbol: "€" }), "€")
  assert.equal(I.symbolOf({ quota_display_type: "USD" }), "$")
  assert.equal(I.fmtMoney(48.187444, { quota_display_type: "CNY" }), "¥48.19")
  assert.equal(I.fmtMoney(607.1, { quota_display_type: "CNY" }), "¥607")
})

test("打码的 key 一眼认出来", () => {
  assert.equal(I.looksMasked("yZ9e**********PcR9"), true)
  assert.equal(I.looksMasked("sk-abcdefghijklmnop"), false)
  assert.equal(I.looksMasked(""), false)
})

test("签到状态归类", () => {
  assert.equal(I.checkinState({ enabled: false }).outcome, "inactive")
  assert.equal(I.checkinState({ recharged: false }).outcome, "ineligible")
  assert.equal(I.checkinState({ checked_today: true, days: ["2026-12-01"] }).outcome, "done")
  // 可以签到：返回 null，交给调用方去 POST
  assert.equal(I.checkinState({ enabled: true, recharged: true, checked_today: false }), null)
})

test("签到成功文案带金额与里程碑", () => {
  assert.equal(
    I.claimMessage({ cents: 20, milestones: [{ required: 7, cents: 100 }] }),
    "签到成功，+¥0.20；7 天里程碑 ¥1.00",
  )
  assert.equal(I.claimMessage({ cents: 0 }), "签到成功")
  assert.equal(I.claimMessage({}), "签到成功")
})

test("下次重置时间是北京时间明天零点", () => {
  const until = I.nextReset()
  const d = new Date(until)
  // 转成北京时间后应当是 00:00:00
  const cn = new Date(d.getTime() + 8 * 3600 * 1000)
  assert.equal(cn.getUTCHours(), 0)
  assert.equal(cn.getUTCMinutes(), 0)
  assert.ok(d.getTime() > Date.now())
})

test("config 注册供应商且模型带限制字段", async () => {
  const plugin = await StarApiPlugin({ app: {}, magpie: {} }, {})
  const cfg = { provider: {} }
  await plugin.config(cfg)
  const p = cfg.provider.starapi
  assert.equal(p.npm, "@ai-sdk/openai-compatible")
  assert.equal(p.api, "https://token.stellaisle.com/v1")
  assert.ok(Object.keys(p.models).length > 0)
  for (const m of Object.values(p.models)) {
    assert.equal(m.limit.context, 200000)
    assert.equal(m.tool_call, true)
  }
  // 再调一次不能覆盖已存在的配置
  const cfg2 = { provider: { starapi: { name: "手工改过" } } }
  await plugin.config(cfg2)
  assert.equal(cfg2.provider.starapi.name, "手工改过")
})

test("站点地址可被选项覆盖", async () => {
  const plugin = await StarApiPlugin({ app: {}, magpie: {} }, { siteUrl: "https://example.test/" })
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider.starapi.api, "https://example.test/v1")
})

test("loader 没 key 时不返回任何覆盖", async () => {
  const plugin = await StarApiPlugin({ app: {}, magpie: {} }, {})
  const out = await plugin.auth.loader(async () => ({ key: "" }))
  assert.deepEqual(out, {})
})

test("loader 带上 baseURL/apiKey，401 转成登录失效", async () => {
  const plugin = await StarApiPlugin({ app: {}, magpie: {} }, {})
  const out = await plugin.auth.loader(async () => ({ key: "sk-test" }))
  assert.equal(out.baseURL, "https://token.stellaisle.com/v1")
  assert.equal(out.apiKey, "sk-test")
  // fetch 用一个假上游验证：200 原样返回，401 抛出 signIn: expired
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response("nope", { status: 401 })
    await assert.rejects(() => out.fetch("https://x/y", { method: "POST" }), (err) => {
      assert.equal(err.signIn, "expired")
      return true
    })
    globalThis.fetch = async () => new Response("ok", { status: 200 })
    const res = await out.fetch("https://x/y", { method: "POST" })
    assert.equal(await res.text(), "ok")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("只有 API key 的账号：usage 与 checkin 都直说做不到", async () => {
  const plugin = await StarApiPlugin({ app: {}, magpie: {} }, {})
  const getAuth = async () => ({ key: "sk-only", metadata: {} })
  const usage = await plugin.auth.usage(getAuth)
  assert.ok(usage.error)
  assert.deepEqual(usage.windows, [])
  const checkin = await plugin.auth.checkin(getAuth)
  assert.equal(checkin.outcome, "ineligible")
})

test("访问令牌被权限拦截时给出可执行的提示", async () => {
  const plugin = await StarApiPlugin({ app: {}, magpie: {} }, {})
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes("/api/user/checkin")) {
        return new Response(
          JSON.stringify({ code: "ACCESS_TOKEN_ROUTE_DENIED", message: "Access tokens with limited permissions cannot call this API", success: false }),
          { status: 403, headers: { "content-type": "application/json" } },
        )
      }
      throw new Error("unexpected")
    }
    const getAuth = async () => ({ key: "sk-x", metadata: { accessToken: "nap_x", uid: "427" } })
    const out = await plugin.auth.checkin(getAuth)
    assert.equal(out.outcome, "ineligible")
    assert.match(out.message, /浏览器登录/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("签到成功时把 cents 换算成金额并给出 until", async () => {
  const plugin = await StarApiPlugin({ app: {}, magpie: {} }, {})
  const state = { month: "2026-12", today: 12, enabled: true, recharged: true, checked_today: false, days: [], daily_cents: 20, milestones: [{ required: 7, cents: 100 }], lifetime_cents: 40 }
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === "/api/user/checkin" && (init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ success: true, data: state }), { status: 200, headers: { "content-type": "application/json" } })
      }
      if (path === "/api/user/checkin" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ success: true, data: { month: { ...state, checked_today: true, days: [{ date: 12, cents: 20 }] }, cents: 20, milestones: [{ required: 7, cents: 100 }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      throw new Error(`unexpected ${path}`)
    }
    const getAuth = async () => ({ key: "sk-x", metadata: { cookie: "session=abc", uid: "427" } })
    const out = await plugin.auth.checkin(getAuth)
    assert.equal(out.outcome, "claimed")
    assert.equal(out.credit, 0.2)
    assert.equal(out.streak, 1)
    assert.equal(out.message, "签到成功，+¥0.20；7 天里程碑 ¥1.00")
    assert.ok(out.until)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("已签到当天不重复提交", async () => {
  const plugin = await StarApiPlugin({ app: {}, magpie: {} }, {})
  let posted = 0
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      if (init?.method === "POST") posted += 1
      return new Response(
        JSON.stringify({ success: true, data: { enabled: true, recharged: true, checked_today: true, days: [{ date: 12, cents: 20 }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }
    const getAuth = async () => ({ key: "sk-x", metadata: { cookie: "session=abc", uid: "427" } })
    const out = await plugin.auth.checkin(getAuth)
    assert.equal(out.outcome, "done")
    assert.equal(posted, 0)
  } finally {
    globalThis.fetch = realFetch
  }
})

// 建 key 的完整流程：建 → 取明文 → 真实验一次 → 通就留、不通就删。
function fakePanel(script) {
  const calls = []
  const panel = async (path, opts = {}) => {
    const method = opts.method ?? "GET"
    calls.push(`${method} ${path}`)
    const handler = script[`${method} ${path}`] ?? script[path]
    if (!handler) throw new Error(`unexpected ${method} ${path}`)
    return handler(opts)
  }
  return { panel, calls }
}

const ok = (data) => ({ ok: true, status: 200, data, code: "", message: "" })

test("没指定分组时，跟最近用过的那把 key 同分组", async () => {
  const { panel, calls } = fakePanel({
    "GET /api/token/": () =>
      ok({
        items: [
          { status: 1, group: "老的", accessed_time: 10 },
          { status: 1, group: "最近的", accessed_time: 99 },
          { status: 2, group: "停用的", accessed_time: 100 },
        ],
      }),
    "POST /api/token/": () => ok({ id: 5 }),
    "POST /api/token/5/key": () => ok({ key: "plainkey" }),
  })
  const out = await I.createWorkingKey({
    panel,
    baseUrl: "https://x/v1",
    ua: "t",
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 }),
  })
  assert.equal(out.ok, true)
  assert.equal(out.group, "最近的")
  assert.equal(out.key, "sk-plainkey")
})

test("建完读不回明文时把 key 删掉", async () => {
  const { panel, calls } = fakePanel({
    "POST /api/token/": () => ok({ id: 9 }),
    "POST /api/token/9/key": () => ok({ key: "masked******tail" }),
    "DELETE /api/token/9/": () => ok(null),
  })
  const out = await I.createWorkingKey({
    panel,
    baseUrl: "https://x/v1",
    ua: "t",
    group: "g",
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 }),
  })
  assert.equal(out.ok, false)
  assert.match(out.error, /读不回明文/)
  assert.ok(calls.includes("DELETE /api/token/9/"))
})

test("验 key 撞上租约过期时删 key 并说清原因", async () => {
  const { panel, calls } = fakePanel({
    "POST /api/token/": () => ok({ id: 11 }),
    "POST /api/token/11/key": () => ok({ key: "k11" }),
    "DELETE /api/token/11/": () => ok(null),
  })
  const out = await I.createWorkingKey({
    panel,
    baseUrl: "https://x/v1",
    ua: "t",
    group: "cg_46",
    probeModel: "gpt-5.6-sol",
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { code: "lease_group_denied", message: "该渠道分组当前不可用" } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
  })
  assert.equal(out.ok, false)
  assert.match(out.error, /租约已过期/)
  assert.ok(calls.includes("DELETE /api/token/11/"))
})

test("验 key 通过时不删，返回明文", async () => {
  const { panel, calls } = fakePanel({
    "POST /api/token/": () => ok({ id: 12 }),
    "POST /api/token/12/key": () => ok({ key: "goodkey" }),
  })
  let sawAuth = ""
  const out = await I.createWorkingKey({
    panel,
    baseUrl: "https://x/v1",
    ua: "t",
    group: "g",
    probeModel: "some-model",
    fetchImpl: async (url, init) => {
      sawAuth = init?.headers?.authorization
      return new Response(JSON.stringify({ choices: [] }), { status: 200 })
    },
  })
  assert.equal(out.ok, true)
  assert.equal(out.key, "sk-goodkey")
  assert.equal(sawAuth, "Bearer sk-goodkey")
  assert.ok(!calls.some((c) => c.startsWith("DELETE")))
})

test("分组为空的历史里挑不出参考值就直说", async () => {
  const { panel } = fakePanel({
    "GET /api/token/": () => ok({ items: [{ status: 1, group: "" }] }),
  })
  const out = await I.createWorkingKey({ panel, baseUrl: "https://x/v1", ua: "t" })
  assert.equal(out.ok, false)
  assert.match(out.error, /没有可参考的历史分组/)
})

// 分组倍率标注：/api/group-plaza 是唯一能拿到「分组 → 模型 → 倍率」三者的接口。
test("只有一个分组时标出分组名与倍率", () => {
  assert.equal(I.annotate("deepseek-v4-pro", [{ name: "大肥鱼", ratio: 0.125 }]), "deepseek-v4-pro · 大肥鱼 ×0.125")
})

test("横跨多分组时只留组数与最低倍率，不铺开", () => {
  const gs = [
    { name: "不降智高缓", ratio: 0.075 },
    { name: "认证供应商sjA002", ratio: 0.18 },
    { name: "GPT Ultra Fast", ratio: 0.25 },
    { name: "自建号池分组cy001", ratio: 0.225 },
  ]
  const out = I.annotate("gpt-6-astra", gs)
  assert.equal(out, "gpt-6-astra · 4组 最低×0.075")
  // 14 个分组也不能把名字撑长
  const many = Array.from({ length: 14 }, (_, i) => ({ name: `g${i}`, ratio: 0.1 + i * 0.01 }))
  assert.ok(I.annotate("gpt-6-astra", many).length < 40)
})

test("没有分组的模型保持原名", () => {
  assert.equal(I.annotate("gpt-3.5-turbo", []), "gpt-3.5-turbo")
  assert.equal(I.annotate("gpt-3.5-turbo", undefined), "gpt-3.5-turbo")
})

test("倍率去掉多余的零", () => {
  assert.equal(I.trimRatio(0.075), "0.075")
  assert.equal(I.trimRatio(0.45), "0.45")
  assert.equal(I.trimRatio(1), "1")
  assert.equal(I.trimRatio(0.1), "0.1")
})

test("倍率为 0 或非数字时只标分组名，不编造倍率", () => {
  assert.equal(I.annotate("m", [{ name: "免费组", ratio: 0 }]), "m · 免费组")
  assert.equal(I.annotate("m", [{ name: "x", ratio: Number.NaN }]), "m · x")
})

test("按打码规则认出当前 key 所属分组", () => {
  const plain = "sk-MyuxYlnBQxKpJ3RyW9F9RZD5E9Jwhu57r4kFLt803ciaDLp7"
  const keys = [
    { key: "abcd**********wxyz", group: "别的组" },
    { key: "Myux**********DLp7", group: "gpt 稳定分组" },
  ]
  assert.equal(I.matchMaskedKey(keys, plain)?.group, "gpt 稳定分组")
})

test("对不上就返回 null，不瞎猜分组", () => {
  assert.equal(I.matchMaskedKey([{ key: "abcd**********wxyz", group: "x" }], "sk-Myux1234"), null)
  assert.equal(I.matchMaskedKey([{ key: "没有打码的明文" }], "sk-MyuxYlnBQxKpJ3RyW9F9"), null)
})

// 分组选择：模型 id 带 #分组号，fetch 时剥掉后缀并换成该分组的 key
test("带分组后缀的模型 id 能被拆开", () => {
  assert.deepEqual(I.splitModelId("gpt-6-astra#g:12"), { model: "gpt-6-astra", gid: "12" })
  assert.deepEqual(I.splitModelId("gpt-6-astra#g:enterprise_2"), { model: "gpt-6-astra", gid: "enterprise_2" })
  assert.deepEqual(I.splitModelId("gpt-6-astra"), { model: "gpt-6-astra", gid: "" })
})

test("模型名自带 # 时不误切", () => {
  assert.deepEqual(I.splitModelId("org/model#beta"), { model: "org/model#beta", gid: "" })
  assert.deepEqual(I.splitModelId("a#1#2"), { model: "a#1#2", gid: "" })
  assert.deepEqual(I.splitModelId("claude-3#g:"), { model: "claude-3#g:", gid: "" })
})

test("按分组号选 key，选不到就回退默认 key", () => {
  const gk = [
    { gid: "1", name: "enterprise_2", key: "sk-a" },
    { gid: "2", name: "enterprise_3", key: "sk-b" },
  ]
  assert.equal(I.keyForModel(gk, "2", "sk-default"), "sk-b")
  assert.equal(I.keyForModel(gk, "99", "sk-default"), "sk-default")
  assert.equal(I.keyForModel(gk, "", "sk-default"), "sk-default")
  assert.equal(I.keyForModel(undefined, "1", "sk-default"), "sk-default")
})

test("joinModelId 与 splitModelId 互为逆运算", () => {
  assert.equal(I.splitModelId(I.joinModelId("deepseek-v4-pro", "7")).model, "deepseek-v4-pro")
  assert.equal(I.splitModelId(I.joinModelId("deepseek-v4-pro", "7")).gid, "7")
  assert.equal(I.splitModelId(I.joinModelId("gpt-6-astra", "enterprise_2")).gid, "enterprise_2")
})

test("探测分组时每个临时 key 都会被删掉——即使这个分组有模型", async () => {
  const deleted = []
  const made = []
  let n = 0
  const call = async (path, opts = {}) => {
    if (path === "/api/token/" && opts.method === "POST") {
      const id = 100 + ++n
      made.push({ id, group: opts.body.group })
      return { ok: true, data: { id } }
    }
    if (path.endsWith("/key")) return { ok: true, data: { key: "k".repeat(48) } }
    if (opts.method === "DELETE") {
      deleted.push(Number(path.split("/").filter(Boolean).pop()))
      return { ok: true, data: null }
    }
    return { ok: true, data: null }
  }
  const fetchImpl = async () => ({ ok: true, json: async () => ({ data: [{ id: "m1" }, { id: "m2" }] }) })

  const out = await I.scanGroups({
    baseUrl: "https://x/v1",
    ua: "ua",
    gapMs: 0,
    panelImpl: call,
    fetchImpl,
    groups: [
      { name: "a", ratio: 0.5 },
      { name: "b", ratio: 1 },
    ],
  })

  assert.deepEqual(out.catalog.map((c) => c.name), ["a", "b"])
  assert.equal(out.catalog[0].models.length, 2)
  assert.deepEqual(made.map((m) => m.group), ["a", "b"])
  // 核心：探测完账号里不能留下任何 key
  assert.deepEqual(deleted.sort(), made.map((m) => m.id).sort())
});

test("探测时分组没有模型，临时 key 同样会被删掉", async () => {
  const deleted = []
  const call = async (path, opts = {}) => {
    if (path === "/api/token/" && opts.method === "POST") return { ok: true, data: { id: 200 } }
    if (path.endsWith("/key")) return { ok: true, data: { key: "z".repeat(48) } }
    if (opts.method === "DELETE") { deleted.push(200); return { ok: true, data: null } }
    return { ok: true, data: null }
  }
  const fetchImpl = async () => ({ ok: true, json: async () => ({ data: [] }) })

  const out = await I.scanGroups({
    baseUrl: "https://x/v1", ua: "ua", gapMs: 0, panelImpl: call, fetchImpl,
    groups: [{ name: "dead", ratio: 0.2 }],
  })

  assert.equal(out.catalog[0].models.length, 0)
  assert.deepEqual(deleted, [200]);
});

test("探测的 key 取不回明文时，仍然删掉再报错", async () => {
  const deleted = []
  const call = async (path, opts = {}) => {
    if (path === "/api/token/" && opts.method === "POST") return { ok: true, data: { id: 300 } }
    if (path.endsWith("/key")) return { ok: true, data: { key: "abcd**********wxyz" } }
    if (opts.method === "DELETE") { deleted.push(300); return { ok: true, data: null } }
    return { ok: true, data: null }
  }

  const out = await I.scanGroups({
    baseUrl: "https://x/v1", ua: "ua", gapMs: 0, panelImpl: call,
    fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
    groups: [{ name: "masked", ratio: 1 }],
  })

  assert.equal(out.catalog.length, 0)
  assert.equal(out.failed[0].name, "masked")
  assert.deepEqual(deleted, [300]);
});

test("生图模型不会出现在聊天模型列表里", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/pricing")) {
      return new Response(JSON.stringify({
        data: [
          { model_name: "gpt-6-astra", supported_endpoint_types: ["openai"] },
          { model_name: "gpt-image-2.5-flare", supported_endpoint_types: ["image-generation", "openai"] },
        ],
      }), { status: 200 })
    }
    return new Response("{}", { status: 200 })
  }
  try {
    const set = await I.imageOnlyModels("https://x.test")
    assert.deepEqual([...set], ["gpt-image-2.5-flare"])
  } finally {
    globalThis.fetch = realFetch
  }
});

test("倍率最低的组先试，没渠道就换下一组", async () => {
  const realFetch = globalThis.fetch
  const tried = []
  globalThis.fetch = async (url, init) => {
    const auth = new Headers(init?.headers).get("authorization") ?? ""
    tried.push(auth)
    // 便宜的那组（enterprise_2）没渠道，贵的（enterprise_1）才有
    if (auth.includes("sk-good")) return new Response(JSON.stringify({ ok: 1 }), { status: 200 })
    return new Response(JSON.stringify({ error: { code: "model_not_found", message: "No available channel" } }), { status: 503 })
  }
  try {
    const plugin = await StarApiPlugin({ magpie: { log: () => {} } })
    const out = await plugin.auth.loader(async () => ({
      key: "sk-bad",
      metadata: {
        cookie: "session=x", uid: "427",
        groupKeys: [
          { gid: "g1", name: "enterprise_1", ratio: 1, key: "sk-good", models: ["m"] },
          { gid: "g2", name: "enterprise_2", ratio: 0.18, key: "sk-bad", models: ["m"] },
        ],
      },
    }))
    const res = await out.fetch("https://x/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-bad" },
      body: JSON.stringify({ model: "m", messages: [] }),
    })
    assert.equal(res.status, 200)
    assert.ok(tried.length >= 2, "应该重试过")
  } finally {
    globalThis.fetch = realFetch
  }
});

test("key 失效时用 Cookie 自动重建，而不是逼用户重登", async () => {
  const realFetch = globalThis.fetch
  let sends = 0
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    // 第一次带旧 key 打对话：401
    if (u.includes("/chat/completions")) {
      sends += 1
      const auth = new Headers(init?.headers).get("authorization") ?? ""
      if (auth.includes("sk-dead")) return new Response("expired", { status: 401 })
      return new Response(JSON.stringify({ ok: 1 }), { status: 200 })
    }
    // 重建 key 的面板调用
    if (u.endsWith("/api/token/") && init?.method === "POST") return new Response(JSON.stringify({ data: { id: 77 } }), { status: 200 })
    if (u.endsWith("/api/token/77/key")) return new Response(JSON.stringify({ data: { key: "freshkey" } }), { status: 200 })
    if (u.includes("/api/token/") && init?.method === "GET") return new Response(JSON.stringify({ data: { items: [] } }), { status: 200 })
    if (u.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "m" }] }), { status: 200 })
    return new Response("{}", { status: 200 })
  }
  try {
    const plugin = await StarApiPlugin({ magpie: { log: () => {} } })
    const out = await plugin.auth.loader(async () => ({
      key: "sk-dead",
      metadata: {
        cookie: "session=x", uid: "427",
        groupKeys: [{ gid: "g1", name: "enterprise_1", ratio: 1, key: "sk-dead", models: ["m"] }],
      },
    }))
    const res = await out.fetch("https://x.test/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-dead" },
      body: JSON.stringify({ model: "m", messages: [] }),
    })
    assert.equal(res.status, 200, "自愈后应当成功")
    assert.equal(sends, 2, "应当重试一次")
  } finally {
    globalThis.fetch = realFetch
  }
});

test("探测可以并发跑，且每个分组的临时 key 都被删掉", async () => {
  const deleted = []
  const made = []
  let n = 0
  let live = 0
  let peak = 0
  const call = async (path, opts = {}) => {
    if (path === "/api/token/" && opts.method === "POST") {
      live += 1
      peak = Math.max(peak, live)
      const id = 500 + ++n
      made.push({ id, group: opts.body.group })
      return { ok: true, data: { id } }
    }
    if (path.endsWith("/key")) return { ok: true, data: { key: "k".repeat(48) } }
    if (opts.method === "DELETE") {
      live -= 1
      deleted.push(Number(path.split("/").filter(Boolean).pop()))
      return { ok: true, data: null }
    }
    return { ok: true, data: null }
  }
  const fetchImpl = async () => ({ ok: true, json: async () => ({ data: [{ id: "m" }] }) })

  const out = await I.scanGroups({
    baseUrl: "https://x/v1", ua: "ua", gapMs: 0, concurrency: 3, panelImpl: call, fetchImpl,
    groups: ["a", "b", "c", "d", "e"].map((name) => ({ name, ratio: 1 })),
  })

  assert.equal(out.catalog.length, 5)
  assert.deepEqual(deleted.sort((x, y) => x - y), made.map((m) => m.id).sort((x, y) => x - y))
  assert.ok(peak > 1 && peak <= 3, `并发数应为 2~3，实际 ${peak}`)
});

test("用量面板里能直接看到签到锁着的原因", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith("/api/user/self")) {
      return new Response(JSON.stringify({ data: { quota: 500000, used_quota: 1000000, request_count: 3, group: "default", email: "a@b.c" } }), { status: 200 })
    }
    if (u.endsWith("/api/user/checkin")) {
      return new Response(JSON.stringify({ data: { enabled: true, recharged: false, checked_today: false, daily_cents: 0 } }), { status: 200 })
    }
    if (u.endsWith("/api/status")) {
      return new Response(JSON.stringify({ data: { quota_per_unit: 500000, quota_display_type: "CNY" } }), { status: 200 })
    }
    return new Response("{}", { status: 200 })
  }
  try {
    const plugin = await StarApiPlugin({ magpie: { log: () => {} } })
    const out = await plugin.auth.usage(async () => ({
      key: "sk-x",
      metadata: { cookie: "session=x", uid: "1", email: "a@b.c", group: "default" },
    }))
    const sign = (out.windows ?? []).find((w) => w.name === "每日签到")
    assert.ok(sign, "应当有一条签到状态")
    assert.match(sign.display, /未充值.*未解锁/)
  } finally {
    globalThis.fetch = realFetch
  }
});

test("插件上报的版本号与 package.json 一致", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const mod = await import("../index.mjs?versioncheck");
  assert.match(mod._internal.VERSION, /^\d+\.\d+\.\d+/);
  assert.equal(mod._internal.VERSION, pkg.version, "index.mjs 的 VERSION 必须跟 package.json 同步");
});

test("签到进度：本月天数、累计收益、下一个里程碑", () => {
  const s = I.checkinSummary({
    days: [{ date: "2026-12-01", cents: 20 }, { date: "2026-12-02", cents: 20 }],
    lifetime_cents: 129,
    milestones: [
      { days: 30, cents: 500, awarded_at: 0 },
      { days: 7, cents: 100, awarded_at: 0 },
    ],
  });
  assert.equal(s, "本月 2 天 · 累计 ¥1.29 · 再签 5 天到 ¥1.00");
});

test("签到进度：已领的里程碑不再提", () => {
  const s = I.checkinSummary({
    days: new Array(7).fill(0).map((_, i) => ({ date: `2026-12-0${i + 1}`, cents: 20 })),
    lifetime_cents: 100,
    milestones: [
      { days: 7, cents: 100, awarded_at: 1733000000 },
      { days: 14, cents: 300, awarded_at: 0 },
    ],
  });
  assert.equal(s, "本月 7 天 · 累计 ¥1.00 · 再签 7 天到 ¥3.00");
});

test("签到进度：里程碑全领完时说清楚，不编数字", () => {
  const s = I.checkinSummary({
    days: new Array(30).fill(0).map((_, i) => ({ date: `d${i}`, cents: 20 })),
    lifetime_cents: 900,
    milestones: [
      { days: 7, cents: 100, awarded_at: 1 },
      { days: 30, cents: 500, awarded_at: 2 },
    ],
  });
  assert.equal(s, "本月 30 天 · 累计 ¥9.00 · 里程碑已全部领完");
});

test("签到进度：没有数据时不硬凑一句话", () => {
  assert.equal(I.checkinSummary({}), "");
});

test("公共接口缓存：TTL 内命中缓存，过期后重新请求", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return { ok: true, json: async () => ({ data: [{ model_name: "m1", supported_endpoint_types: ["openai"] }] }) };
  };
  try {
    I.clearMemos();
    const a = await I.publicModels("https://cache.test");
    const b = await I.publicModels("https://cache.test");
    assert.deepEqual(a, ["m1"]);
    assert.deepEqual(b, ["m1"]);
    assert.equal(calls.length, 1, "两次调用只该打一次接口");
    I.clearMemos();
    await I.publicModels("https://cache.test");
    assert.equal(calls.length, 2, "清掉缓存后应该重新请求");
  } finally {
    globalThis.fetch = realFetch;
    I.clearMemos();
  }
});

test("分组标签：优先用站点写的中文说明，没有才退回名字", () => {
  assert.equal(I.groupLabel({ name: "enterprise_2", desc: "企业稳定特价分组" }), "企业稳定特价");
  // 面板连不上、老登录态又没存说明时，用内置的对照表兜底，不能把 enterprise_2 摆给用户看
  assert.equal(I.groupLabel({ name: "gpt-plus", desc: "" }), "plus号池");
  assert.equal(I.groupLabel({ name: "enterprise_2", desc: "" }), "企业稳定特价");
  assert.equal(I.groupLabel({ name: "没见过的分组", desc: "" }), "没见过的");
  assert.equal(I.groupLabel({ name: "生图分组" }), "生图");
});

test("分组标签：长句只留第一段，太长再截断", () => {
  assert.equal(I.groupLabel({ name: "x", desc: "plus号池，价格便宜，但是容易拉闸、不稳定" }), "plus号池");
  assert.equal(I.groupLabel({ name: "x", desc: "team，pro池混合，价格实惠" }), "team");
  const long = I.groupLabel({ name: "x", desc: "a".repeat(40) });
  assert.equal(long.length, 17, "截到 16 个字符再加省略号");
  assert.ok(long.endsWith("…"));
});

test("模型条目：倍率走 rate 字段，0 和 NaN 不写", () => {
  assert.equal(I.modelEntry("m#g:2", "m · 企业稳定特价分组", 0.18).rate, 0.18);
  assert.equal("rate" in I.modelEntry("m", "m", 0), false, "0 表示没有倍率，不是免费");
  assert.equal("rate" in I.modelEntry("m", "m", Number.NaN), false);
  assert.equal(I.modelEntry("m#g:2", "m · x", 0.18).name, "m · 企业稳定特价分组".replace("企业稳定特价分组", "x"));
});

test("模型 id 用「模型@分组号」，不再把中文说明塞进去（否则副标题重复模型名）", () => {
  assert.equal(I.modelIdFor("gpt-6.2-astra", "enterprise_2"), "gpt-6.2-astra@enterprise_2");
  assert.equal(I.modelIdFor("gpt-6.2-astra", ""), "gpt-6.2-astra");
});

test("路由能从句子里拆回模型名与分组，长说明优先", () => {
  const keys = [
    { gid: "enterprise_2", name: "enterprise_2", desc: "企业稳定特价分组", models: ["gpt-6.2-astra"] },
    { gid: "enterprise_1", name: "enterprise_1", desc: "企业稳定", models: ["gpt-6.2-astra"] },
  ];
  const map = I.labelMapOf(keys, null);
  // labelMapOf 会用 groupLabel 压缩说明，所以这里的说明字是「企业稳定特价」与「企业稳定」
  assert.deepEqual(I.parseModelId("gpt-6.2-astra · 企业稳定特价", map), { model: "gpt-6.2-astra", gid: "enterprise_2" });
  assert.deepEqual(I.parseModelId("gpt-6.2-astra · 企业稳定", map), { model: "gpt-6.2-astra", gid: "enterprise_1" });
});

test("路由兼容老格式与裸模型名", () => {
  const map = I.labelMapOf([{ gid: "enterprise_2", name: "enterprise_2", desc: "企业稳定特价分组" }], null);
  assert.deepEqual(I.parseModelId("gpt-6-astra#g:enterprise_2", map), { model: "gpt-6-astra", gid: "enterprise_2" });
  assert.deepEqual(I.parseModelId("gpt-6-astra", map), { model: "gpt-6-astra", gid: "" });
});

test("刷新模型：401 判定为 key 失效，不是分组没模型", async () => {
  const fake = async () => ({ status: 401, ok: false });
  const r = await I.probeModels("sk-x", fake, "https://x/v1", "UA");
  assert.deepEqual(r, { ok: false, dead: true, models: [] });
});

test("刷新模型：限流返回空 body 时不算成功，调用方会退回快照", async () => {
  const fake = async () => ({ status: 429, ok: false });
  const r = await I.probeModels("sk-x", fake, "https://x/v1", "UA");
  assert.deepEqual(r, { ok: false, dead: false, models: [] });

  const empty = async () => ({ status: 200, ok: true, json: async () => ({ data: [] }) });
  const r2 = await I.probeModels("sk-x", empty, "https://x/v1", "UA");
  assert.equal(r2.ok, false, "空列表不算刷新成功，否则会把整份列表刷空");
});

test("刷新模型：网络异常不抛，安静地退回快照", async () => {
  const boom = async () => {
    throw new Error("offline");
  };
  const r = await I.probeModels("sk-x", boom, "https://x/v1", "UA");
  assert.deepEqual(r, { ok: false, dead: false, models: [] });
});

test("刷新模型：拿到列表就是可用结果", async () => {
  const fake = async () => ({
    status: 200,
    ok: true,
    json: async () => ({ data: [{ id: "gpt-6.2-astra" }, { id: "gpt-6.2-sol" }] }),
  });
  const r = await I.probeModels("sk-x", fake, "https://x/v1", "UA");
  assert.deepEqual(r, { ok: true, dead: false, models: ["gpt-6.2-astra", "gpt-6.2-sol"] });
});

test("刷新模型：key 死时标记 dead，短时间内不重复打接口", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { status: 401, ok: false };
  };
  try {
    I.clearMemos();
    const g = { gid: "g1", key: "sk-dead" };
    assert.deepEqual(await I.liveModelsOf(g, "https://dead.test"), { models: [], dead: true });
    assert.deepEqual(await I.liveModelsOf(g, "https://dead.test"), { models: [], dead: true });
    assert.equal(calls, 1, "30 秒内不重复探测同一把死 key");
  } finally {
    globalThis.fetch = realFetch;
    I.clearMemos();
  }
});

test("刷新模型：查不成返回 null，且不缓存（下次还要重试）", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("offline");
  };
  try {
    I.clearMemos();
    const g = { gid: "g2", key: "sk-x" };
    assert.equal(await I.liveModelsOf(g, "https://off.test"), null);
    assert.equal(await I.liveModelsOf(g, "https://off.test"), null);
    assert.equal(calls, 2, "断网这种临时失败不该被缓存成 10 分钟");
  } finally {
    globalThis.fetch = realFetch;
    I.clearMemos();
  }
});

test("上游报错翻译：认得出的翻成人话，认不出的原样放过", () => {
  assert.match(
    I.explainUpstream(503, '{"error":{"code":"model_not_found","message":"No available channel for model gpt-6.2-astra under group enterprise_2 (distributor)"}}'),
    /没有「gpt-6\.2-astra」的渠道/,
  );
  assert.match(I.explainUpstream(403, '{"code":"lease_group_denied","message":"该渠道分组当前不可用"}'), /渠道当前中断/);
  assert.match(I.explainUpstream(403, '{"code":"","message":"无权访问 大肥鱼 分组"}'), /没有.*分组的权限/);
  assert.match(I.explainUpstream(429, ""), /限流/);
  assert.match(I.explainUpstream(400, '{"message":"Insufficient quota"}'), /余额不够/);
  assert.match(
    I.explainUpstream(400, '{"message":"This model is not supported on the Chat Completions endpoint"}'),
    /生图模型/,
  );
  assert.equal(I.explainUpstream(418, "i am a teapot"), "", "认不出来的别瞎猜");
  assert.equal(I.explainUpstream(200, ""), "");
});

test("限流退避：有 Retry-After 就听它的，没有就等 1 秒，最多 5 秒", () => {
  const withHeader = (v) => I.retryDelayMs({ headers: { get: () => v } });
  assert.equal(withHeader("2"), 2000);
  assert.equal(withHeader("30"), 5000, "再久也不干等");
  assert.equal(withHeader(null), 1000);
  assert.equal(withHeader("abc"), 1000);
});

test("列模型按倍率从低到高排，贵的在后头", () => {
  const rows = [
    { id: "m · 企业定制", model: "m", ratio: 1 },
    { id: "m · 企业DS性价比", model: "m", ratio: 0.28 },
    { id: "m · 企业稳定特价", model: "m", ratio: 0.18 },
  ];
  rows.sort((a, b) => (a.ratio || 1e9) - (b.ratio || 1e9) || a.id.localeCompare(b.id));
  assert.deepEqual(rows.map((r) => r.ratio), [0.18, 0.28, 1]);
});

test("loader：429 退避后重试一次，第二次成功就正常返回", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response("too many", { status: 429, headers: { "retry-after": "0" } });
    }
    return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const hooks = await StarApiPlugin({ magpie: { log: () => {} } }, {});
    const loader = await hooks.auth.loader(async () => ({ key: "sk-test", metadata: {} }));
    const res = await loader.fetch("https://x.test/v1/chat/completions", { method: "POST", body: "{}" });
    assert.equal(res.status, 200);
    assert.equal(calls, 2, "429 应该重试一次");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("loader：重试后仍失败，把英文报错换成中文", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response('{"error":{"code":"model_not_found","message":"No available channel for model foo under group bar (distributor)"}}', {
      status: 503,
      headers: { "retry-after": "0" },
    });
  try {
    const hooks = await StarApiPlugin({ magpie: { log: () => {} } }, {});
    const loader = await hooks.auth.loader(async () => ({ key: "sk-test", metadata: {} }));
    const res = await loader.fetch("https://x.test/v1/chat/completions", { method: "POST", body: "{}" });
    const body = JSON.parse(await res.text());
    assert.equal(res.status, 503);
    assert.match(body.error.message, /没有「foo」的渠道/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("新的模型 id：模型@分组号，分组中文名走 tag", () => {
  const groups = [{ gid: "enterprise_2", name: "enterprise_2" }];
  assert.equal(I.modelIdFor("gpt-6.2-astra", "enterprise_2"), "gpt-6.2-astra@enterprise_2");
  assert.deepEqual(I.parseAtModelId("gpt-6.2-astra@enterprise_2", groups), {
    model: "gpt-6.2-astra",
    gid: "enterprise_2",
  });
  // 分组号不认识的不能瞎切：模型名里本来就可能有 @
  assert.equal(I.parseAtModelId("org/model@beta", groups), null);
  assert.equal(I.parseAtModelId("gpt-6.2-astra", groups), null);

  const label = I.groupLabel({ name: "enterprise_2", desc: "企业稳定特价分组" });
  const e = I.modelEntry("gpt-6.2-astra@enterprise_2", "gpt-6.2-astra", 0.18, label);
  assert.equal(e.name, "gpt-6.2-astra", "主标题只有模型名");
  assert.equal(e.tag, "企业稳定特价", "tag 去掉「分组」二字并截到 16 字");
  assert.equal(e.rate, 0.18);
});

test("候选分组按倍率升序，优先只试含该模型的组", () => {
  const gk = [
    { gid: "a", name: "A", ratio: 1, models: ["m"] },
    { gid: "b", name: "B", ratio: 0.18, models: ["m"] },
    { gid: "c", name: "C", ratio: 0.3, models: ["other"] },
  ]
  assert.deepEqual(I.groupsForModel("m", gk).map((g) => g.gid), ["b", "a"])
  // 谁都没记录这个模型时，退回全部分组，仍然便宜的在前
  assert.deepEqual(I.groupsForModel("zzz", gk).map((g) => g.gid), ["b", "c", "a"])
});

test("同一个模型只列一条，倍率取最低的那组", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/api/pricing")) return new Response(JSON.stringify({ data: [] }), { status: 200 })
    // 查询失败就让列表退回登录时的快照
    if (u.includes("/v1/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 })
    return new Response("{}", { status: 200 })
  }
  try {
    I.clearMemos()
    const plugin = await StarApiPlugin({ magpie: { log: () => {} } })
    // provider.models 收到的 auth 是「登录态对象」，不是 loader 里那个 getAuth 函数
    const out = await plugin.provider.models({}, {
      auth: {
        key: "sk-a",
        metadata: {
          cookie: "session=x", uid: "427",
          groupKeys: [
            { gid: "e1", name: "enterprise_1", ratio: 1, key: "sk-1", models: ["gpt-6.2-astra", "only-here"] },
            { gid: "e2", name: "enterprise_2", desc: "企业稳定特价分组", ratio: 0.18, key: "sk-2", models: ["gpt-6.2-astra"] },
          ],
        },
      },
    })
    // 分组不进 id：同一个模型只出现一次，id 就是模型名本身
    assert.deepEqual(Object.keys(out).sort(), ["gpt-6.2-astra", "only-here"])
    const astra = out["gpt-6.2-astra"]
    assert.equal(astra.id, "gpt-6.2-astra")
    assert.equal(astra.name, "gpt-6.2-astra")
    assert.equal(astra.rate, 0.18)
    assert.equal(astra.tag, "企业稳定特价")
  } finally {
    globalThis.fetch = realFetch
    I.clearMemos()
  }
});

test("列表会把没开通的分组也扫一遍：探到模型就补建 key 并挂进登录态", async () => {
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    const method = String(init.method || "GET").toUpperCase()
    calls.push(`${method} ${u.replace(/^https?:\/\/[^/]+/, "")}`)
    const json = (body) => new Response(JSON.stringify(body), { status: 200 })
    if (u.includes("/api/user/self/groups")) {
      return json({
        success: true,
        data: {
          enterprise_2: { desc: "企业稳定特价分组", ratio: 0.18 },
          gemini: { desc: "gemini 分组", ratio: 0.3 },
        },
      })
    }
    if (u.includes("/api/pricing")) return json({ data: [] })
    if (u.match(/\/api\/token\/?$/) && method === "POST") return json({ success: true, data: { id: 900 } })
    if (u.includes("/api/token/900/key")) return json({ success: true, data: { key: "a".repeat(48) } })
    if (u.includes("/api/token/900") && method === "DELETE") return json({ success: true })
    if (u.includes("/api/token/") || u.match(/\/api\/token\/?$/)) return json({ success: true, data: { items: [] } })
    if (u.includes("/v1/models")) {
      // 只有 gemini 分组探得出模型
      return json({ data: [{ id: "gemini-3.1-pro-preview" }] })
    }
    return json({ success: true })
  }
  try {
    I.clearMemos()
    const plugin = await StarApiPlugin({ magpie: { log: () => {} } })
    const auth = {
      key: "sk-a",
      metadata: {
        cookie: "session=x",
        uid: "999",
        groupKeys: [{ gid: "enterprise_2", name: "enterprise_2", ratio: 0.18, key: "sk-2", models: ["gpt-6.2-astra"] }],
      },
    }
    const out = await plugin.provider.models({}, { auth })
    // 探测走后台，等它跑完再看结果（列模型本身不等，否则选择框会卡住）
    await I.waitProbes()
    assert.ok(calls.some((c) => c.includes("/api/user/self/groups")), "要问过账号能用哪些分组")
    assert.ok(calls.some((c) => c === "DELETE /api/token/900/"), "探测用的临时 key 必须删掉")
    assert.ok(auth.metadata.groupKeys.some((g) => g.name === "gemini"), "探到模型的分组要补建 key 并挂回登录态")
    // 下一次列模型就该带上它
    const again = await plugin.provider.models({}, { auth })
    assert.ok("gemini-3.1-pro-preview" in again, "后补的分组模型要出现在列表里")
  } finally {
    globalThis.fetch = realFetch
    I.clearMemos()
  }
});

test("expandGroups 打开后按分组展开，同一个模型列出多条", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    const json = (body) => new Response(JSON.stringify(body), { status: 200 })
    if (u.includes("/api/user/self/groups")) return json({ success: true, data: {} })
    if (u.includes("/api/pricing")) return json({ data: [] })
    if (u.includes("/v1/models")) return json({ data: [] })
    return json({ success: true })
  }
  try {
    I.clearMemos()
    const plugin = await StarApiPlugin({ magpie: { log: () => {} } }, { expandGroups: true })
    const out = await plugin.provider.models({}, {
      auth: {
        key: "sk-a",
        metadata: {
          cookie: "session=x",
          uid: "888",
          groupKeys: [
            { gid: "e1", name: "enterprise_1", ratio: 1, key: "sk-1", models: ["gpt-6.2-astra"] },
            { gid: "e2", name: "enterprise_2", desc: "企业稳定特价分组", ratio: 0.18, key: "sk-2", models: ["gpt-6.2-astra"] },
          ],
        },
      },
    })
    const ids = Object.keys(out)
    assert.equal(ids.length, 2, "两个分组各一条")
    // id 里带分组说明，loader 才能解析回具体分组
    assert.ok(ids.some((id) => id.endsWith("企业稳定特价")))
    const cheap = ids.map((id) => out[id]).sort((a, b) => a.rate - b.rate)[0]
    assert.equal(cheap.rate, 0.18)
    assert.equal(cheap.name, "gpt-6.2-astra", "主标题只有模型名")
  } finally {
    globalThis.fetch = realFetch
    I.clearMemos()
  }
});

test("跑通过的模型排前面，失败的沉底", () => {
  const uid = "rank-test-" + Math.random();
  assert.equal(I.modelRank(uid, "a"), 1, "没试过的是中间档");
  I.noteModelHealth(uid, "b", true);
  I.noteModelHealth(uid, "c", false);
  assert.equal(I.modelRank(uid, "b"), 0);
  assert.equal(I.modelRank(uid, "c"), 2);
  // 之后再成功一次，失败记录就清掉
  I.noteModelHealth(uid, "c", true);
  assert.equal(I.modelRank(uid, "c"), 0);
});

test("列表排序：活着的排在便宜的但没试过的前面", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    const json = (b) => new Response(JSON.stringify(b), { status: 200 })
    if (u.includes("/api/user/self/groups")) return json({ success: true, data: {} })
    if (u.includes("/api/pricing")) return json({ data: [] })
    if (u.includes("/v1/models")) return json({ data: [] })
    return json({ success: true })
  }
  try {
    I.clearMemos()
    const uid = "sort-" + Math.random()
    // 便宜但没人验过的模型 vs 贵一点但刚跑通过的
    I.noteModelHealth(uid, "just-worked", true)
    const plugin = await StarApiPlugin({ magpie: { log: () => {} } })
    const out = await plugin.provider.models({}, {
      auth: {
        key: "sk-a",
        metadata: {
          cookie: "session=x",
          uid,
          groupKeys: [
            { gid: "e2", name: "enterprise_2", ratio: 0.18, key: "sk-2", models: ["cheap-untried"] },
            { gid: "e4", name: "enterprise_4", ratio: 0.5, key: "sk-4", models: ["just-worked"] },
          ],
        },
      },
    })
    assert.deepEqual(Object.keys(out), ["just-worked", "cheap-untried"])
  } finally {
    globalThis.fetch = realFetch
    I.clearMemos()
  }
});

test("429 不是模型的错，不该被记成失败", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = (() => {
    const f = async () => new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 })
    f.test = true
    return f
  })()
  try {
    const plugin = await StarApiPlugin({ magpie: { log: () => {} } })
    const uid = "429-" + Math.random()
    const creds = { uid, groupKeys: [{ gid: "e2", name: "enterprise_2", ratio: 0.18, key: "sk-2", models: ["m1"] }] }
    const loader = await plugin.auth.loader(async () => ({ key: "sk-a", metadata: creds }))
    const res = await loader.fetch("https://token.stellaisle.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m1", messages: [] }),
    })
    assert.equal(res.status, 429)
    assert.equal(I.modelRank(uid, "m1"), 1, "429 之后仍然算「没试过」，不能被沉底");
  } finally {
    globalThis.fetch = realFetch
  }
});
