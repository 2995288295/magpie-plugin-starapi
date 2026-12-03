#!/usr/bin/env node
// 把 docs/registry-entry.json 插进 magpie-community/plugins 的 registry.json 并提 PR。
// 用 GitHub REST API 完成：npm 包必须先发布，否则这个 PR 指向的包装不上。
import { execFileSync } from "node:child_process"
import fs from "node:fs"

const UPSTREAM = "magpie-community/plugins"
const FORK = "2995288295/plugins"
const BRANCH = "add-starapi"
const FILE = "registry.json"

const token = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim()
const entry = JSON.parse(fs.readFileSync("docs/registry-entry.json", "utf8"))

async function api(path, init = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} -> ${res.status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}

// 1. 取上游最新 main（fork 可能落后，从上游的 HEAD 拉分支更安全）
const upstream = await api(`/repos/${UPSTREAM}/git/ref/heads/main`)
const baseSha = upstream.object.sha
const baseCommit = await api(`/repos/${UPSTREAM}/git/commits/${baseSha}`)

// 2. 读上游那一版 registry.json
const blob = await api(`/repos/${UPSTREAM}/git/blobs/${baseCommit.tree.sha}?recursive=1`).catch(() => null)
const tree = await api(`/repos/${UPSTREAM}/git/trees/${baseCommit.tree.sha}?recursive=1`)
const found = tree.tree.find((t) => t.path === FILE)
if (!found) throw new Error("上游没有 registry.json")
const fileBlob = await api(`/repos/${UPSTREAM}/git/blobs/${found.sha}`)
const raw = Buffer.from(fileBlob.content, fileBlob.encoding).toString("utf8")

if (raw.includes(`"${entry.package}"`)) {
  console.log("registry.json 里已经有这个包，不用重复提。")
  process.exit(0)
}

// 3. 插到 plugins 数组最前面（保留原有格式：每条一行）
const line = "    " + JSON.stringify(entry).replace(/":/g, '": ').replace(/,"/g, ', "')
const lines = raw.split("\n")
const idx = lines.findIndex((l) => l.trim() === '"plugins": [')
if (idx < 0) throw new Error("找不到 plugins 数组")
lines.splice(idx + 1, 0, line + ",")
const next = lines.join("\n")
JSON.parse(next) // 先自证是合法 JSON，别把坏文件推上去

// 4. 在 fork 上建分支（已存在就更新）
const body = { message: `add ${entry.package}`, content: Buffer.from(next, "utf8").toString("base64"), branch: BRANCH }
try {
  await api(`/repos/${FORK}/git/refs`, { method: "POST", body: JSON.stringify({ ref: `refs/heads/${BRANCH}`, sha: baseSha }) })
} catch (e) {
  if (!String(e.message).includes("422")) throw e
  await api(`/repos/${FORK}/git/refs/heads/${BRANCH}`, { method: "PATCH", body: JSON.stringify({ sha: baseSha, force: true }) })
}
let putOk = false
try {
  await api(`/repos/${FORK}/contents/${FILE}`, { method: "PUT", body: JSON.stringify(body) })
  putOk = true
} catch (e) {
  if (String(e.message).includes("422")) {
    // 分支上已有该文件：带上它的 sha 更新
    const cur = await api(`/repos/${FORK}/contents/${FILE}?ref=${BRANCH}`)
    await api(`/repos/${FORK}/contents/${FILE}`, { method: "PUT", body: JSON.stringify({ ...body, sha: cur.sha }) })
    putOk = true
  } else throw e
}
if (!putOk) throw new Error("写入 registry.json 失败")

// 5. 开 PR
const pr = await api(`/repos/${UPSTREAM}/pulls`, {
  method: "POST",
  body: JSON.stringify({
    title: `add ${entry.package}`,
    head: `2995288295:${BRANCH}`,
    base: "main",
    body: [
      `Adds [${entry.package}](https://www.npmjs.com/package/${entry.package}) — a provider plugin for Star API (token.stellaisle.com), a new-api relay.`,
      "",
      "- chat over the site's OpenAI-compatible `/v1`",
      "- per-group model routing (each group pinned to its own key)",
      "- wallet / bonus balance and cumulative spend in the usage panel",
      "- daily check-in via the panel's `/api/user/checkin`",
      "",
      `Source: https://github.com/2995288295/${entry.package}`,
    ].join("\n"),
  }),
})
console.log("PR:", pr.html_url)
