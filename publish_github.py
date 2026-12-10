# -*- coding: utf-8 -*-
"""一键发布到 GitHub：用 Personal Access Token 创建仓库并推送整个项目。
用法：双击同目录的 发布到GitHub.bat，或运行 `python publish_github.py`。
"""
import getpass
import json
import subprocess
import sys
import urllib.error
import urllib.request

OWNER = "shangmin007"
REPO = "scaner-photo-to-pdf"
DESC = "扫描器 - 安卓拍照/图片转 PDF 应用，支持连续拍照、自动裁剪拉直、去阴影增强、内置 PDF 预览与分享（Capacitor + jsPDF + OpenCV.js）"


def api_create_repo(token):
    """创建公开仓库；已存在则视为成功。"""
    body = json.dumps({
        "name": REPO,
        "description": DESC,
        "private": False,
        "auto_init": False,
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://api.github.com/user/repos",
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "workbuddy-publisher",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return data.get("html_url", f"https://github.com/{OWNER}/{REPO}")
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")
        if e.code in (422, 409):  # 仓库已存在
            print("仓库已存在，直接推送。")
            return f"https://github.com/{OWNER}/{REPO}"
        print(f"建仓失败 HTTP {e.code}: {detail[:500]}")
        raise


def run(cmd, check=True):
    print("> " + " ".join(cmd))
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.stdout:
        print(r.stdout.rstrip())
    if r.stderr:
        print(r.stderr.rstrip())
    if check and r.returncode != 0:
        raise SystemExit(f"命令失败（退出码 {r.returncode}）: {' '.join(cmd)}")
    return r


def main():
    print("=" * 60)
    print("  扫描器 - 发布到 GitHub")
    print("=" * 60)
    token = getpass.getpass("请粘贴 GitHub Personal Access Token（输入不显示）: ").strip()
    if not token:
        raise SystemExit("未输入 Token，已退出。")

    url = api_create_repo(token)
    print(f"仓库地址: {url}\n")

    # 用 token 配置临时 remote（推送后移除，避免明文残留在 .git/config）
    remote_url = f"https://{token}@github.com/{OWNER}/{REPO}.git"
    run(["git", "remote", "remove", "origin"], check=False)
    run(["git", "remote", "add", "origin", remote_url])
    run(["git", "branch", "-M", "main"])
    run(["git", "push", "-u", "origin", "main"])
    run(["git", "remote", "remove", "origin"], check=False)

    print("\n" + "=" * 60)
    print("  发布成功！")
    print(f"  {url}")
    print("=" * 60)


if __name__ == "__main__":
    main()
