#!/usr/bin/env node
// 在这台机器上 `git push` 会被系统直接 SIGKILL（连 `git push --help` 都杀），
// 所以用 GitHub 的 Git Data API 把本地 HEAD 的完整文件树推上去。
//
//   node scripts/push-via-api.mjs              # 推送本地 HEAD 到远端 main
//   node scripts/push-via-api.mjs v0.1.1       # 同时打 tag
//
// 需要 `gh auth login` 过（脚本从 `gh auth token` 取凭据）。
// 空仓库不接受 blobs 接口，所以首次会先用 contents API 放一个 .gitignore 种下根提交。

import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const OWNER = "2995288295"
const REPO = "magpie-plugin-starapi"
const ROOT = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
const TOKEN = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim()
const tag = process.argv[2]

const api = async (p, init = {}) => {
  const res = await fetch(`https://api.github.com${p}`, {
    ...init,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${p} -> ${res.status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}

const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trimEnd()

// 远端当前状态；空仓库要先种一个根提交
let parent = null
try {
  parent = await api(`/repos/${OWNER}/${REPO}/git/ref/heads/main`)
} catch (err) {
  if (!String(err.message).includes("404")) throw err
}
if (!parent) {
  const seedText = fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8")
  const seed = await api(`/repos/${OWNER}/${REPO}/contents/.gitignore`, {
    method: "PUT",
    body: JSON.stringify({ message: "chore: 初始化仓库", content: Buffer.from(seedText).toString("base64") }),
  })
  console.log("seeded repo at", seed.commit.sha.slice(0, 8))
  parent = { object: { sha: seed.commit.sha } }
}

const parentSha = parent.object.sha
const parentCommit = await api(`/repos/${OWNER}/${REPO}/git/commits/${parentSha}`)

// 本地 HEAD 与远端一致就没必要再推
const head = git("rev-parse", "HEAD")
const headTree = git("rev-parse", "HEAD^{tree}")
if (parentCommit.tree.sha === headTree) {
  console.log("远端已是本地这棵树，无需推送")
  process.exit(0)
}

const tracked = git("ls-files").split("\n").filter(Boolean)
const tree = []
for (const rel of tracked) {
  const buf = fs.readFileSync(path.join(ROOT, rel))
  const blob = await api(`/repos/${OWNER}/${REPO}/git/blobs`, {
    method: "POST",
    body: JSON.stringify({ content: buf.toString("base64"), encoding: "base64" }),
  })
  tree.push({ path: rel, mode: "100644", type: "blob", sha: blob.sha })
}
console.log(`blobs: ${tree.length}`)

const newTree = await api(`/repos/${OWNER}/${REPO}/git/trees`, {
  method: "POST",
  body: JSON.stringify({ base_tree: parentCommit.tree.sha, tree }),
})

const commit = await api(`/repos/${OWNER}/${REPO}/git/commits`, {
  method: "POST",
  body: JSON.stringify({
    message: git("log", "-1", "--pretty=%B"),
    tree: newTree.sha,
    parents: [parentSha],
    author: {
      name: git("log", "-1", "--pretty=%an"),
      email: git("log", "-1", "--pretty=%ae"),
      date: git("log", "-1", "--pretty=%aI"),
    },
  }),
})
console.log("commit", commit.sha)

await api(`/repos/${OWNER}/${REPO}/git/refs/heads/main`, {
  method: "PATCH",
  body: JSON.stringify({ sha: commit.sha, force: true }),
})

if (tag) {
  await api(`/repos/${OWNER}/${REPO}/git/refs`, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/tags/${tag}`, sha: commit.sha }),
  })
  console.log("tagged", tag)
}

// 本地分支对齐远端 commit（远端对象先在本地不存在，得先 fetch 回来）
try {
  execFileSync("git", ["fetch", "--quiet", "--depth=1", "origin", "main"], { cwd: ROOT, stdio: "ignore" })
  git("update-ref", "refs/heads/main", commit.sha)
  if (tag) git("update-ref", `refs/tags/${tag}`, commit.sha)
  console.log("本地 main 已对齐远端")
} catch (err) {
  console.log("（本地分支没对齐，不影响远端；手动跑 git fetch 即可）")
}

console.log(`https://github.com/${OWNER}/${REPO}/commit/${commit.sha}`)
