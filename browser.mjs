// 浏览器登录：起一个一次性的 Chrome，用户在里面正常登录（Turnstile 由人点），
// 插件用 CDP 把站点 Cookie 和 localStorage 里的 uid 取回来。
//
// 只借用浏览器的登录结果，不碰用户自己的 Chrome 配置：--user-data-dir 指向临时
// 目录，登录完连目录一起删掉。

import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function pickChrome() {
  const { access } = await import("node:fs/promises")
  for (const path of CHROME_CANDIDATES) {
    try {
      await access(path)
      return path
    } catch {
      // 下一个
    }
  }
  // PATH 里的 google-chrome 之类
  return "google-chrome"
}

async function jsonOverHttp(url) {
  try {
    const res = await fetch(url)
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

// 极简 CDP 客户端：一条连接、按 id 收发。
function connect(url) {
  const ws = new WebSocket(url)
  let seq = 0
  const pending = new Map()

  const ready = new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve())
    ws.addEventListener("error", (e) => reject(new Error(String(e?.message ?? "CDP 连接失败"))))
  })

  ws.addEventListener("message", (event) => {
    let msg
    try {
      msg = JSON.parse(event.data)
    } catch {
      return
    }
    if (!msg?.id) return
    const slot = pending.get(msg.id)
    if (!slot) return
    pending.delete(msg.id)
    if (msg.error) slot.reject(new Error(msg.error.message ?? "CDP 调用失败"))
    else slot.resolve(msg.result)
  })

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })

  return { ready, send, close: () => ws.close() }
}

export async function captureLogin({ origin, startPath = "/profile", timeoutMs = 300000, verify, signal, log = () => {} } = {}) {
  if (signal?.aborted) return { ok: false, error: "登录已取消" }

  const host = new URL(origin).hostname
  const chrome = await pickChrome()
  const profile = await mkdtemp(join(tmpdir(), "magpie-login-"))
  const port = 9400 + Math.floor(Math.random() * 400)

  let spawnError = null
  const child = spawn(
    chrome,
    [
      `--remote-debugging-port=${port}`,
      "--remote-allow-origins=*",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=Translate",
      `${origin}${startPath}`,
    ],
    { stdio: "ignore", detached: false },
  )
  child.on("error", (err) => {
    spawnError = err
  })

  let closed = false
  const cleanup = async () => {
    if (closed) return
    closed = true
    try {
      child.kill("SIGTERM")
    } catch {}
    await sleep(300)
    await rm(profile, { recursive: true, force: true }).catch(() => {})
  }

  try {
    // 等 Chrome 把调试端口开起来
    let version = null
    for (let i = 0; i < 60; i += 1) {
      version = await jsonOverHttp(`http://127.0.0.1:${port}/json/version`)
      if (version) break
      await sleep(250)
    }
    if (!version) {
      const why = spawnError ? `（${spawnError.message}）` : ""
      return { ok: false, error: `打不开浏览器调试端口，登录窗口没起来${why}` }
    }

    log(`浏览器已打开（${origin}${startPath}），请在窗口里登录，登录成功会自动继续，不用手动关窗口`)

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (signal?.aborted) return { ok: false, error: "登录已取消" }
      const pages = (await jsonOverHttp(`http://127.0.0.1:${port}/json/list`)) ?? []
      const page = pages.find((p) => p.type === "page" && String(p.url ?? "").includes(host))
      if (page?.webSocketDebuggerUrl) {
        const cdp = connect(page.webSocketDebuggerUrl)
        try {
          await cdp.ready
          await cdp.send("Network.enable")

          const cookies = await cdp.send("Network.getAllCookies")
          const mine = (cookies?.cookies ?? []).filter(
            (c) => String(c.domain ?? "").replace(/^\./, "").endsWith(host) && (!c.expires || c.expires > Date.now() / 1000),
          )
          const state = await cdp.send("Runtime.evaluate", {
            expression: "JSON.stringify({ uid: localStorage.getItem('uid'), user: localStorage.getItem('user') })",
            returnByValue: true,
          })
          let profile_ = {}
          try {
            profile_ = JSON.parse(state?.result?.value ?? "{}")
          } catch {}

          const header = mine.map((c) => `${c.name}=${c.value}`).join("; ")
          let userObj = {}
          try {
            userObj = JSON.parse(profile_.user ?? "{}") ?? {}
          } catch {}
          const email = String(userObj.email ?? "")
          // uid 可能在 localStorage 的 uid 键，也可能只在 user JSON 里
          const uid = String(profile_.uid ?? userObj.id ?? "")

          if (uid) {
            // 光有 Cookie 和 uid 不代表会话有效（也可能还是匿名态），交给调用方验一下。
            // verify 可以返回 { uid, email } 来纠正这里读到的值。
            const verdict = verify ? await verify({ cookie: header, uid, email }) : true
            if (verdict) {
              const known = typeof verdict === "object" && verdict !== null ? verdict : {}
              return {
                ok: true,
                cookie: header,
                uid: String(known.uid ?? uid),
                email: String(known.email ?? email),
                cookies: mine.map((c) => c.name),
              }
            }
            log("读到登录态了，但面板说还没登录成功，继续等…")
          }
        } catch (err) {
          log(`读取登录态出错，重试：${err?.message ?? err}`)
        } finally {
          cdp.close()
        }
      }
      if (child.exitCode !== null) {
        return { ok: false, error: "登录窗口被关掉了" }
      }
      await sleep(1200)
    }
    const mins = Math.round(timeoutMs / 60000)
    return { ok: false, error: `等待登录超时（${mins > 0 ? `${mins} 分钟` : `${Math.round(timeoutMs / 1000)} 秒`}）` }
  } finally {
    await cleanup()
  }
}
