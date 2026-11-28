#!/usr/bin/env python3
"""
把 GitHub 仓库同步到 Gitee 的同名仓库。

分工：
    ensure   —— 确认 Gitee 上有这个仓库，没有就建；把 owner 写进 $GITHUB_ENV
    （中间由 workflow 用 git push 推源码）
    readme   —— 把 Gitee 那份 README 的仓库地址块改写成「源码在 GitHub」
    meta     —— 把 GitHub 的简介、主页、默认分支搬过去
    release  —— 把 GitHub 的 Release 逐条搬到 Gitee

环境变量：
    GITEE_TOKEN        必填，Gitee 私人令牌，权限勾 projects
    GITHUB_REPOSITORY  Actions 自动提供，形如 owner/name
    GITHUB_TOKEN       Actions 自动提供，用于读 GitHub 仓库信息

Gitee 的 Release API 在个人版上可能直接 403，脚本按“尽力而为”处理：
失败只记 warning，不让整个同步任务变红。
"""

import base64
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

API = "https://gitee.com/api/v5"
GH_API = "https://api.github.com"

TOKEN = (os.environ.get("GITEE_TOKEN") or "").strip()
GH_TOKEN = (os.environ.get("GITHUB_TOKEN") or "").strip()
GH_REPO = (os.environ.get("GITHUB_REPOSITORY") or "").strip()
REPO = GH_REPO.split("/")[-1] if GH_REPO else ""


def info(msg):
    print(msg, flush=True)


def warn(msg):
    # ::warning:: 会被 Actions 渲染成黄色提示，但不会让任务失败
    print("::warning::" + msg, flush=True)


def die(msg):
    print("::error::" + msg, flush=True)
    sys.exit(1)


def gitee(method, path, data=None):
    """调 Gitee OpenAPI。返回 (status, body)。参数统一走 form，兼容性最好。"""
    url = API + path
    body = None
    if data is None:
        sep = "&" if "?" in url else "?"
        url = url + sep + urllib.parse.urlencode({"access_token": TOKEN})
    else:
        payload = {k: v for k, v in data.items() if v is not None}
        payload["access_token"] = TOKEN
        body = urllib.parse.urlencode(payload).encode()

    req = urllib.request.Request(url, data=body, method=method)
    req.add_header("Accept", "application/json")
    if body:
        req.add_header("Content-Type", "application/x-www-form-urlencoded")

    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            txt = r.read().decode("utf-8", "replace")
            return r.status, (json.loads(txt) if txt.strip() else None)
    except urllib.error.HTTPError as e:
        txt = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(txt)
        except Exception:
            return e.code, {"message": txt[:300]}
    except Exception as e:  # 网络层错误
        return 0, {"message": str(e)}


def github(path):
    req = urllib.request.Request(GH_API + path)
    req.add_header("Accept", "application/vnd.github+json")
    req.add_header("X-GitHub-Api-Version", "2022-11-28")
    if GH_TOKEN:
        req.add_header("Authorization", "Bearer " + GH_TOKEN)
    with urllib.request.urlopen(req, timeout=40) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def get_owner():
    st, d = gitee("GET", "/user")
    if st != 200 or not isinstance(d, dict) or not d.get("login"):
        die("拿不到 Gitee 用户信息（HTTP %s），检查 GITEE_TOKEN 是否有效且勾了 projects 权限" % st)
    return d["login"]


def cmd_ensure():
    own = get_owner()
    st, d = gitee("GET", "/repos/%s/%s" % (own, REPO))

    if st == 200:
        info("Gitee 仓库已存在：%s/%s" % (own, REPO))
    elif st == 404:
        info("Gitee 上没有 %s/%s，开始创建" % (own, REPO))
        payload = {
            "name": REPO,
            "description": "从 GitHub 自动同步的镜像仓库",
            "private": "false",
            "auto_init": "false",
            "has_issues": "true",
            "has_wiki": "true",
            "license_template": "MIT",
        }
        st2, d2 = gitee("POST", "/user/repos", payload)
        if st2 not in (200, 201):
            # license_template 的取值各家不一致，去掉再试一次，不要因为这个建不了库
            warn("带协议模板创建失败（HTTP %s），去掉模板重试" % st2)
            payload.pop("license_template", None)
            st2, d2 = gitee("POST", "/user/repos", payload)
            if st2 not in (200, 201):
                die("创建 Gitee 仓库失败（HTTP %s）：%s" % (st2, str(d2)[:200]))
        info("已创建：%s/%s" % (own, REPO))
    else:
        die("查询 Gitee 仓库失败（HTTP %s）：%s" % (st, str(d)[:200]))

    env_file = os.environ.get("GITHUB_ENV")
    if env_file:
        with open(env_file, "a", encoding="utf-8") as f:
            f.write("GITEE_OWNER=%s\n" % own)
    info("owner=%s" % own)


def cmd_meta():
    own = get_owner()
    try:
        gh = github("/repos/" + GH_REPO)
    except Exception as e:
        die("读 GitHub 仓库信息失败：%s" % e)

    # Gitee 的 PATCH /repos/{owner}/{repo} 要求 name 必填，缺了直接 400 name is missing
    payload = {"name": REPO}
    if gh.get("description"):
        payload["description"] = gh["description"]
    if gh.get("homepage"):
        payload["homepage"] = gh["homepage"]
    if gh.get("default_branch"):
        payload["default_branch"] = gh["default_branch"]

    st, d = gitee("PATCH", "/repos/%s/%s" % (own, REPO), payload)
    if st in (200, 201):
        info("已同步简介：%s" % payload.get("description", "（空）"))
        if payload.get("homepage"):
            info("已同步主页：%s" % payload["homepage"])
        info("默认分支：%s" % payload.get("default_branch", "（未改）"))
        return

    # 默认分支在 Gitee 上还不存在时会整条 PATCH 失败，去掉它再试
    if "default_branch" in payload:
        warn("带默认分支更新失败（HTTP %s），去掉后重试" % st)
        payload.pop("default_branch")
        st, d = gitee("PATCH", "/repos/%s/%s" % (own, REPO), payload)
        if st in (200, 201):
            info("已同步简介（默认分支未能设置，请到 Gitee 网页手动选一次）")
            return

    warn("更新仓库信息失败（HTTP %s）：%s" % (st, str(d)[:200]))


# README 里用这对标记圈出「仓库地址」区块。GitHub 版写主仓库 + 镜像，
# Gitee 版在同步后被改写成「本仓库是镜像，源码在 GitHub」。
BLOCK_RE = re.compile(r"<!-- repo-links:start -->.*?<!-- repo-links:end -->", re.S)

GITEE_BLOCK = """<!-- repo-links:start -->
> **本仓库是 Gitee 镜像**，由 GitHub 自动同步，请勿在此提交改动。
> 源代码、问题反馈与最新版本都在主仓库：
> [github.com/lizhuoxuan159/rickroll-turnstile-hls](https://github.com/lizhuoxuan159/rickroll-turnstile-hls/)
<!-- repo-links:end -->"""


def cmd_readme():
    """把 Gitee 上那份 README 的仓库地址块换成「源码在 GitHub」。"""
    own = get_owner()
    if not os.path.exists("README.md"):
        warn("工作区没有 README.md，跳过")
        return

    with open("README.md", encoding="utf-8") as f:
        src = f.read()
    if not BLOCK_RE.search(src):
        warn("README.md 里找不到 repo-links 标记，跳过")
        return

    want = BLOCK_RE.sub(lambda _: GITEE_BLOCK, src, count=1)
    path = "/repos/%s/%s/contents/README.md" % (own, REPO)

    st, d = gitee("GET", path)
    if st != 200 or not isinstance(d, dict):
        warn("读 Gitee 上的 README 失败（HTTP %s），跳过" % st)
        return

    sha = d.get("sha")
    cur = ""
    if d.get("content"):
        try:
            cur = base64.b64decode(d["content"]).decode("utf-8", "replace")
        except Exception:
            cur = ""

    if cur.strip() == want.strip():
        info("Gitee 版 README 已是目标状态，跳过")
        return

    payload = {
        "content": base64.b64encode(want.encode("utf-8")).decode(),
        "message": "docs: 首页说明指向 GitHub 主仓库",
        "branch": "main",
    }
    if sha:
        payload["sha"] = sha

    st2, d2 = gitee("PUT", path, payload)
    if st2 in (200, 201):
        info("已更新 Gitee 版 README，指向 GitHub 主仓库")
    else:
        warn("更新 Gitee 版 README 失败（HTTP %s）：%s" % (st2, str(d2)[:200]))


def cmd_release():
    own = get_owner()

    try:
        gh_rels = github("/repos/%s/releases?per_page=100" % GH_REPO)
    except Exception as e:
        warn("读 GitHub Release 失败：%s" % e)
        return

    gh_rels = [r for r in gh_rels if not r.get("draft")]
    if not gh_rels:
        info("GitHub 上还没有已发布的 Release，跳过")
        return

    st, g_rels = gitee("GET", "/repos/%s/%s/releases?per_page=100" % (own, REPO))
    have = set()
    if st == 200 and isinstance(g_rels, list):
        have = {r.get("tag_name") for r in g_rels if r.get("tag_name")}
    elif st != 200:
        warn("读 Gitee 已有 Release 失败（HTTP %s），按全量新建处理" % st)

    ok = 0
    for rel in gh_rels:
        tag = rel.get("tag_name")
        if not tag:
            continue
        if tag in have:
            info("已存在，跳过：%s" % tag)
            continue

        payload = {
            "tag_name": tag,
            "name": rel.get("name") or tag,
            "body": rel.get("body") or "",
            "prerelease": "true" if rel.get("prerelease") else "false",
        }
        st2, d2 = gitee("POST", "/repos/%s/%s/releases" % (own, REPO), payload)
        if st2 in (200, 201):
            info("已创建 Release：%s" % tag)
            ok += 1
        else:
            # 个人版 Gitee 常常直接 403，不当成错误
            warn("创建 Release 失败（HTTP %s）：%s —— %s" % (st2, tag, str(d2)[:160]))

    info("Release 同步完成，新建 %d 条" % ok)


def main():
    if not TOKEN:
        warn("未配置 GITEE_TOKEN，跳过")
        return
    if not REPO:
        die("缺少 GITHUB_REPOSITORY")

    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    table = {
        "ensure": cmd_ensure,
        "readme": cmd_readme,
        "meta": cmd_meta,
        "release": cmd_release,
    }
    if cmd not in table:
        die("用法：sync_gitee.py [ensure|readme|meta|release]")
    table[cmd]()


if __name__ == "__main__":
    main()
