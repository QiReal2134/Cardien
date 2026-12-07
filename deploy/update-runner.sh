#!/usr/bin/env bash
# =============================================================================
# Cardien · 后台「一键更新」执行器（由 systemd cardien-update.service 以 root 拉起）
#
# 触发链路：
#   管理后台 POST /api/admin/update-apply
#     → API 原子替换 /var/lib/cardien/update/request.json
#     → cardien-update.path（PathChanged）命中
#     → cardien-update.service（本脚本，root）
#     → 以 cardien 身份执行 deploy/update.sh（git / npm ci / tar / 迁移）
#     → root 重启 cardien-api
#     → 全程把进度写回 status.json 供后台轮询
#
# 为什么不由 API 进程直接跑更新：
#   cardien-api.service 是 NoNewPrivileges=true + ProtectSystem=strict，
#   既不能写代码目录与 node_modules，也不能重启自身。触发文件 + path 单元是
#   唯一既能让后台点按钮、又不给 API 提权的做法。
#
# 状态文件一律用 node 写：日志尾部含引号/换行/反斜杠，手工转义极易写出非法 JSON。
# =============================================================================

set -Eeuo pipefail

APP_DIR="${APP_DIR:-/var/www/cardien}"
STATE_DIR="${UPDATE_STATE_DIR:-/var/lib/cardien/update}"
SERVICE="${SERVICE:-cardien-api}"
RUN_AS="${RUN_AS:-cardien}"

REQUEST_FILE="$STATE_DIR/request.json"
STATUS_FILE="$STATE_DIR/status.json"
LOG_FILE="$STATE_DIR/update.log"
LOCK_DIR="$STATE_DIR/update.lock"

mkdir -p "$STATE_DIR"

# ---- 0. 互斥锁：任何时刻只允许一个更新进程 ----------------------------------
# 为什么必须加锁：API 侧 `requestUpdate` 靠 status.json 的 updatedAt 判断 stale（15 分钟），
# 长阶段（npm ci / 下载产物）期间 update.sh 不写状态，API 会误判为「更新服务未接管」
# 并允许再次触发 → 两个 root 进程并发执行 git reset --hard + npm ci + 原子替换 web/dist。
# systemd 的 path 单元也可能在一次变更中拉起多次，因此这里用 mkdir 原子锁兜底。
# mkdir 是原子的，且不依赖 flock（部分精简发行版缺失）。
acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "$LOCK_DIR/pid" 2>/dev/null || true
    return 0
  fi
  # 锁已存在：检查持有者是否还活着，僵死锁才接管
  local holder=""
  holder="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
    return 1
  fi
  echo "[runner][WARN] 检测到僵死锁（pid=${holder:-未知}），强制接管" >&2
  rm -rf "$LOCK_DIR" 2>/dev/null || true
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "$LOCK_DIR/pid" 2>/dev/null || true
    return 0
  fi
  return 1
}

release_lock() {
  rm -rf "$LOCK_DIR" 2>/dev/null || true
}

if ! acquire_lock; then
  echo "[runner][FATAL] 已有更新进程正在执行（锁目录 $LOCK_DIR 存在），本次触发被忽略" >&2
  # 不覆盖现有 status.json：正在执行的任务仍在写状态
  exit 0
fi
trap release_lock EXIT

# 原子写状态：先写临时文件再 rename，后台不会读到半截 JSON；保留已有字段
write_status() {
  local state="$1" step="$2" message="$3"
  S_FILE="$STATUS_FILE" S_STATE="$state" S_STEP="$step" S_MSG="$message" \
  S_REQ="$REQ_ID" S_FROM="$FROM_VERSION" S_TO="${TO_VERSION:-}" \
  S_STARTED="${STARTED_AT:-}" S_FINISHED="${FINISHED_AT:-}" S_LOG="$LOG_FILE" \
  node -e '
    const fs = require("fs");
    const p = process.env.S_FILE;
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(p, "utf8")); } catch { cur = {}; }
    let logTail = null;
    if (process.env.S_LOG) {
      try { logTail = fs.readFileSync(process.env.S_LOG, "utf8").slice(-3500); } catch { logTail = null; }
    }
    const next = {
      ...cur,
      state: process.env.S_STATE,
      step: process.env.S_STEP,
      message: process.env.S_MSG,
      requestId: process.env.S_REQ || cur.requestId || null,
      fromVersion: process.env.S_FROM || cur.fromVersion || null,
      toVersion: process.env.S_TO || cur.toVersion || null,
      startedAt: process.env.S_STARTED || cur.startedAt || null,
      finishedAt: process.env.S_FINISHED || cur.finishedAt || null,
      updatedAt: new Date().toISOString(),
      ...(logTail === null ? {} : { logTail }),
    };
    const tmp = `${p}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(next)}\n`);
    fs.renameSync(tmp, p);
  '
  chmod 0644 "$STATUS_FILE" 2>/dev/null || true
}

# 从 request.json 取字段（用 node 解析，不引入 jq 依赖）
read_request_field() {
  REQ_FILE="$REQUEST_FILE" REQ_KEY="$1" node -e '
    const fs = require("fs");
    try {
      const data = JSON.parse(fs.readFileSync(process.env.REQ_FILE, "utf8"));
      const val = data ? data[process.env.REQ_KEY] : null;
      if (typeof val === "string") process.stdout.write(val);
    } catch { /* 文件缺失或损坏时返回空串 */ }
  ' 2>/dev/null || true
}

read_version() {
  PKG_FILE="$APP_DIR/package.json" node -e '
    const fs = require("fs");
    try {
      const pkg = JSON.parse(fs.readFileSync(process.env.PKG_FILE, "utf8"));
      if (typeof pkg.version === "string") process.stdout.write(pkg.version);
    } catch { /* 读不到就留空 */ }
  ' 2>/dev/null || true
}

REQ_ID="$(read_request_field id)"
TARGET_TAG="$(read_request_field targetTag)"
FROM_VERSION="$(read_version)"
STARTED_AT="$(node -e 'process.stdout.write(new Date().toISOString())')"

write_status "running" "start" "已接管更新任务"

: > "$LOG_FILE"
chmod 0644 "$LOG_FILE" 2>/dev/null || true

# ---- 1. 以 cardien 身份执行更新（避免产生 root 属主文件）--------------------
# runuser（util-linux）与 sudo 二选一，兼容不同发行版
run_as_cardien() {
  if command -v runuser >/dev/null 2>&1; then
    runuser -u "$RUN_AS" -- "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo -u "$RUN_AS" -- "$@"
  else
    echo "[runner][FATAL] 缺少 runuser 与 sudo，无法切换到 $RUN_AS 身份" >&2
    return 127
  fi
}

set +e
run_as_cardien env \
  APP_DIR="$APP_DIR" \
  SERVICE="$SERVICE" \
  RELEASE_TAG="$TARGET_TAG" \
  UPDATE_STATUS_FILE="$STATUS_FILE" \
  SKIP_RESTART=1 \
  "$APP_DIR/deploy/update.sh" >> "$LOG_FILE" 2>&1
UPDATE_EXIT=$?
set -e

TO_VERSION="$(read_version)"
FINISHED_AT="$(node -e 'process.stdout.write(new Date().toISOString())')"

if [ "$UPDATE_EXIT" -ne 0 ]; then
  write_status "failed" "update" "更新失败（退出码 $UPDATE_EXIT）"
  exit "$UPDATE_EXIT"
fi

# ---- 2. 重启 API（需要 root）------------------------------------------------
write_status "running" "restart" "重启 API 服务"

set +e
systemctl restart "$SERVICE"
RESTART_EXIT=$?
set -e

if [ "$RESTART_EXIT" -ne 0 ]; then
  write_status "failed" "restart" "API 重启失败（退出码 $RESTART_EXIT）"
  exit "$RESTART_EXIT"
fi

write_status "success" "done" "更新完成，API 已重启"
