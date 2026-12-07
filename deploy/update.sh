#!/usr/bin/env bash
# =============================================================================
# Cardien v2.0 · 一键更新脚本（单机部署）
#
# 用法：
#   sudo -u cardien /var/www/cardien/deploy/update.sh
#   或在后台管理页触发（见 README「一键更新」）
#
# 流程：拉取最新代码 → 装运行时依赖(--omit=dev) → 下载 Release 预编译产物并原子替换
#       → 应用幂等迁移 → 重启 API
#
# 重要：本脚本【不在服务器上编译前端】。前端产物由发布方在本地/CI 编译后
#       随 GitHub Release 上传（tar.gz，顶层目录 dist/）。详见 RELEASE.md。
#       服务器只做解压 + 重启，避免 548MB 依赖与 Vite 编译峰值内存
#       （systemd MemoryMax=1G 下编译会 OOM）。
#
# 数据安全保证：
#   - 数据库迁移全部幂等（IF NOT EXISTS / ON CONFLICT / DO $$ EXCEPTION），
#     只新增结构与索引，绝不删除或截断既有表数据；
#   - 站点自定义内容（板块、聊天室名、举报理由、违禁词、轮播图等）存于
#     site_config 表，更新过程不触碰；
#   - 图片对象在 R2，更新过程不触碰；
#   - .env / /etc/cardien/api.env 不在版本控制内，不会被覆盖。
# =============================================================================

set -Eeuo pipefail

APP_DIR="${APP_DIR:-/var/www/cardien}"
BRANCH="${BRANCH:-main}"
SERVICE="${SERVICE:-cardien-api}"
ENV_FILE="${ENV_FILE:-/etc/cardien/api.env}"
REPO="${REPO:-QiReal2134/Cardien}"
# 留空则自动取远端最新 release tag
RELEASE_TAG="${RELEASE_TAG:-}"
# 产物文件名模板，%s 会被替换为版本号（去掉前缀 v）
ASSET_TEMPLATE="${ASSET_TEMPLATE:-cardien-web-dist-v%s.tar.gz}"

log() { printf '[update] %s\n' "$*"; }
fail() { printf '[update][FATAL] %s\n' "$*" >&2; exit 1; }

# ---- 状态回写（仅当后台一键更新触发时由 update-runner.sh 传入 UPDATE_STATUS_FILE）----
# 用 node 写而不是 printf：保留已有字段（requestId/fromVersion/startedAt），
# 且 JSON 转义由 JSON.stringify 负责，杜绝引号/换行把 status.json 写成非法 JSON。
STATUS_FILE="${UPDATE_STATUS_FILE:-}"
TMP_DIR=""
status_step() {
  [ -n "$STATUS_FILE" ] || return 0
  S_FILE="$STATUS_FILE" S_STATE="${3:-running}" S_STEP="$1" S_MSG="$2" node -e '
    const fs = require("fs");
    const p = process.env.S_FILE;
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(p, "utf8")); } catch { cur = {}; }
    const next = {
      ...cur,
      state: process.env.S_STATE,
      step: process.env.S_STEP,
      message: process.env.S_MSG,
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${p}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(next)}\n`);
    fs.renameSync(tmp, p);
  ' 2>/dev/null || true
}
# 退出时兜底：fail() 走的是 exit，ERR trap 抓不到，必须用 EXIT trap 才能覆盖。
# 注意：只能注册【一个】EXIT trap —— 后注册的 trap 会覆盖先注册的，
# 早前版本在下载产物处又 `trap 'rm -rf "$TMP_DIR"' EXIT`，导致 migrate/restart
# 阶段的失败不再回写 failed 状态。这里把清理与状态回写合并。
on_exit() {
  local code=$?
  stop_heartbeat
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR" || true
  fi
  if [ "$code" -ne 0 ]; then
    status_step "failed" "更新失败（退出码 $code）" "failed"
  fi
}
trap on_exit EXIT

# ---- 心跳：长阶段期间持续刷新 status.json 的 updatedAt ----------------------
# API 侧 `requestUpdate` 用 updatedAt 判断 15 分钟 stale，长阶段（npm ci / 下载产物 /
# 迁移）若不刷新状态会被误判为「更新服务未接管」而允许重复触发。runner 层另有 mkdir
# 互斥锁兜底，这里负责让「正在执行」这一事实持续可见。
HEARTBEAT_PID=""
HEARTBEAT_STEP=""
HEARTBEAT_MSG=""
start_heartbeat() {
  [ -n "$STATUS_FILE" ] || return 0
  HEARTBEAT_STEP="$1"
  HEARTBEAT_MSG="$2"
  (
    while true; do
      sleep 60
      status_step "$HEARTBEAT_STEP" "$HEARTBEAT_MSG"
    done
  ) &
  HEARTBEAT_PID=$!
}
stop_heartbeat() {
  if [ -n "$HEARTBEAT_PID" ]; then
    kill "$HEARTBEAT_PID" 2>/dev/null || true
    wait "$HEARTBEAT_PID" 2>/dev/null || true
    HEARTBEAT_PID=""
  fi
}

cd "$APP_DIR" || fail "应用目录不存在：$APP_DIR"

# ---- 0. 前置检查 ------------------------------------------------------------
command -v git >/dev/null || fail "缺少 git"
command -v npm >/dev/null || fail "缺少 npm"
command -v tar >/dev/null || fail "缺少 tar"
command -v curl >/dev/null || fail "缺少 curl"
[ -d .git ] || fail "$APP_DIR 不是 git 仓库"
[ -f "$ENV_FILE" ] || fail "缺少环境变量文件：$ENV_FILE"

PREV_SHA="$(git rev-parse --short HEAD)"

# ---- 1. 拉取最新代码 --------------------------------------------------------
status_step "fetch" "拉取最新代码"
log "拉取 origin/$BRANCH …"
git fetch --prune origin "$BRANCH"
TARGET_SHA="$(git rev-parse --short "origin/$BRANCH")"

if [ "$PREV_SHA" = "$TARGET_SHA" ]; then
  log "已是最新版本（$PREV_SHA），无需更新"
  exit 0
fi

log "发现新版本：$PREV_SHA -> $TARGET_SHA"
git reset --hard "origin/$BRANCH"

# ---- 2. 安装运行时依赖（跳过 devDependencies）-------------------------------
# 前端已在本地编译好，服务器不需要 vite / tsc / vitest
status_step "deps" "安装运行时依赖"
log "安装运行时依赖（--omit=dev）…"
[ -f package-lock.json ] || fail "缺少 package-lock.json，无法锁定依赖版本"
start_heartbeat "deps" "安装运行时依赖（进行中）"
npm ci --omit=dev --no-audit --no-fund
stop_heartbeat

# ---- 3. 下载 Release 预编译前端产物并原子替换 -------------------------------
status_step "dist" "下载并替换前端产物"
if [ -z "$RELEASE_TAG" ]; then
  log "查询 $REPO 最新 release …"
  RELEASE_TAG="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
fi
[ -n "$RELEASE_TAG" ] || fail "无法确定 release tag，请显式传入 RELEASE_TAG=vX.Y.Z"

VERSION="${RELEASE_TAG#v}"
ASSET_NAME="$(printf "$ASSET_TEMPLATE" "$VERSION")"
ASSET_URL="https://github.com/$REPO/releases/download/$RELEASE_TAG/$ASSET_NAME"

log "下载前端产物：$ASSET_NAME（$RELEASE_TAG）"
TMP_DIR="$(mktemp -d)"

start_heartbeat "dist" "下载并替换前端产物（进行中）"
curl -fsSL --retry 3 --retry-delay 2 -o "$TMP_DIR/dist.tar.gz" "$ASSET_URL" \
  || fail "下载失败：$ASSET_URL"

# 校验：条目必须是正斜杠，且含入口与 assets 目录
tar -tzf "$TMP_DIR/dist.tar.gz" > "$TMP_DIR/entries.txt" \
  || fail "产物不是有效的 tar.gz"
grep -qx 'dist/index.html' "$TMP_DIR/entries.txt" \
  || fail "产物缺少 dist/index.html（打包方式错误？详见 RELEASE.md）"
grep -q '^dist/assets/' "$TMP_DIR/entries.txt" \
  || fail "产物缺少 dist/assets/ 目录"

tar -xzf "$TMP_DIR/dist.tar.gz" -C "$TMP_DIR"
[ -f "$TMP_DIR/dist/index.html" ] || fail "解压结果异常：未找到 dist/index.html"

# 原子替换：先整体移动，再删旧目录，避免 Nginx 读到半成品
log "替换 web/dist …"
OLD_DIR="$APP_DIR/web/dist.old.$$"
if [ -d "$APP_DIR/web/dist" ]; then
  mv "$APP_DIR/web/dist" "$OLD_DIR"
fi
if ! mv "$TMP_DIR/dist" "$APP_DIR/web/dist"; then
  # 回滚：恢复旧产物
  [ -d "$OLD_DIR" ] && mv "$OLD_DIR" "$APP_DIR/web/dist"
  fail "替换 web/dist 失败，已回滚"
fi
rm -rf "$OLD_DIR"
stop_heartbeat

# ---- 4. 应用数据库迁移（幂等，不动既有数据）---------------------------------
status_step "migrate" "应用数据库迁移"
log "应用数据库迁移 …"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
# 迁移走 drizzle-orm 运行时自带的 migrate()（scripts/migrate-runtime.ts）：
#   - drizzle-orm / postgres / tsx 都在 dependencies，--omit=dev 后依然可用；
#   - 严格按 drizzle/meta/_journal.json 顺序执行，只应用未迁移项，不会全量重放
#     （0007 的存量 @handle 回填不是幂等的，全量重放会覆盖用户改过的 handle）。
# 不要改回 `npm run db:migrate`：它依赖 devDependency 的 drizzle-kit，生产必然缺失。
[ -f scripts/migrate-runtime.ts ] \
  || fail "缺少 scripts/migrate-runtime.ts，无法执行迁移（请确认代码已完整拉取）"
start_heartbeat "migrate" "应用数据库迁移（进行中）"
npx --no-install tsx scripts/migrate-runtime.ts \
  || fail "数据库迁移失败，API 未重启。请查看上方日志后手动处理"
stop_heartbeat

# ---- 5. 重启 API ------------------------------------------------------------
# 由后台一键更新触发时（update-runner.sh 以 root 运行）传 SKIP_RESTART=1，
# 重启动作交给 runner 执行：runner 需要 root 权限，且要在重启前写完状态。
if [ "${SKIP_RESTART:-0}" = "1" ]; then
  log "SKIP_RESTART=1：重启由 update-runner.sh 接管"
else
  status_step "restart" "重启 API"
  log "重启 $SERVICE …"
  if command -v systemctl >/dev/null; then
    systemctl restart "$SERVICE"
    systemctl is-active --quiet "$SERVICE" || fail "$SERVICE 启动失败，请查看 journalctl -u $SERVICE"
  else
    log "未检测到 systemd，请手动重启 Node 进程"
  fi
fi

log "更新完成：$PREV_SHA -> $TARGET_SHA（前端产物 $RELEASE_TAG）"
