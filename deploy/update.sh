#!/usr/bin/env bash
# =============================================================================
# Cardien v2.6 · 一键更新脚本（单机部署）
#
# 用法：
#   sudo -u cardien /var/www/cardien/deploy/update.sh
#   或在后台管理页触发（见 README「一键更新」）
#
# 流程：按 Release Tag 解析提交 → 下载并校验 Release 预编译前端产物（先验后改）
#       → 切换代码 / 执行 pre 步骤 / 装运行时依赖(--omit=dev) → 替换 web/dist
#       → 运行时幂等迁移（安全解析 api.env，绝不 shell source）→ 重启 API → 清理旧产物
#
# 失败回滚保证：
#   - 脚本执行失败时尝试恢复代码、依赖、旧前端与步骤状态。已提交的数据库迁移
#     不自动降级，跨版本迁移必须兼容上一版。收到 runner 的健康确认后才提交。
# =============================================================================

set -Eeuo pipefail

APP_DIR="${APP_DIR:-/var/www/cardien}"
SERVICE="${SERVICE:-cardien-api}"
ENV_FILE="${ENV_FILE:-/etc/cardien/api.env}"
REPO_EXPLICIT="${REPO:-${UPDATE_CHECK_REPO:-}}"
REPO="${REPO:-${UPDATE_CHECK_REPO:-QiReal2134/Cardien}}"
COMPONENT="${UPDATE_COMPONENT:-core}"
GXSC_VERSION="" GAME_VERSION=""
GXSC_MANIFEST="" GAME_MANIFEST=""
PLUGIN_UPDATED=0
PLUGIN_ARGS=()
case "$COMPONENT" in
  core) ;;
  gxsc) REPO=QiReal2134/GXSC-plugin; PLUGIN_DIR=GXSC-plugin ;;
  game) REPO=QiReal2134/Game-plugin; PLUGIN_DIR=Game-plugin; PLUGIN_ARGS=(--game) ;;
  *) echo "无效的更新组件" >&2; exit 1 ;;
esac
# 留空则自动取远端最新 release tag
RELEASE_TAG="${RELEASE_TAG:-}"
# 设为 1 时即使 PREV_SHA == TARGET_SHA 也强制执行（用于重试与指定 tag 更新）
FORCE_UPDATE="${FORCE_UPDATE:-0}"
# 默认强制校验 .sha256；仅在回滚极早期无 .sha256 的历史版本时可显式设为 1
ALLOW_UNSIGNED_ASSET="${ALLOW_UNSIGNED_ASSET:-0}"
# 可选供应链签名校验（未配置时保持兼容不中断）：
#   VERIFY_GIT_TAG=1             -> 拉取 tag 后执行 git verify-tag 校验 GPG/SSH 签名
#   ASSET_SIG_PUBKEY=/path/pub   -> 下载 ${SHA_URL}.sig 并用 openssl dgst -sha256 -verify 校验
VERIFY_GIT_TAG="${VERIFY_GIT_TAG:-0}"
ASSET_SIG_PUBKEY="${ASSET_SIG_PUBKEY:-}"
# 产物文件名模板，%s 会被替换为版本号（去掉前缀 v）
ASSET_TEMPLATE="cardien-core-web-dist-v%s.tar.gz"
# 声明式更新步骤清单（随代码一起分发；缺失则跳过整个步骤阶段）
STEPS_FILE="${UPDATE_STEPS_FILE:-}"
# 已执行步骤状态文件；留空则自动选择（优先 /var/lib/cardien/update，其次 $APP_DIR）
STEPS_STATE_FILE="${UPDATE_STEPS_STATE_FILE:-}"
# 设为 1 时忽略已执行状态，强制重跑全部步骤（人工排障用）
STEPS_FORCE="${UPDATE_STEPS_FORCE:-0}"

log() { printf '[update] %s\n' "$*"; }
fail() { printf '[update][FATAL] %s\n' "$*" >&2; exit 1; }

# ---- 状态回写（仅当后台一键更新触发时由 update-runner.sh 传入 UPDATE_STATUS_FILE）----
STATUS_FILE="${UPDATE_STATUS_FILE:-}"
TMP_DIR=""
OLD_DIR=""
PREV_SHA=""
GIT_UPDATED=0
DEPS_ATTEMPTED=0
DEPS_INSTALLED=0
LOCKFILE_CHANGED=1
DIST_SWAPPED=0
INCOMPLETE_MARKER=""
STEPS_PATH=""
STEPS_STATE=""
STEPS_APPLIED_COUNT=0
STEPS_MANUAL_COUNT=0
RESTART_PENDING=0
ROLLBACK_OK=1

rollback_warning() {
  ROLLBACK_OK=0
  log "[WARN] $*"
}

status_step() {
  [ -n "$STATUS_FILE" ] || return 0
  S_FILE="$STATUS_FILE" S_STATE="${3:-running}" S_STEP="$1" S_MSG="$2" node -e '
    const fs = require("fs");
    const p = process.env.S_FILE;
    let cur = {};
    try {
      const st = fs.lstatSync(p);
      if (st.isFile()) cur = JSON.parse(fs.readFileSync(p, "utf8")) || {};
    } catch { cur = {}; }
    const next = {
      ...cur,
      state: process.env.S_STATE,
      step: process.env.S_STEP,
      message: process.env.S_MSG,
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(tmp, flags, 0o644);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(next)}\n`, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, p);
  ' 2>/dev/null || true
}

# ---- 心跳：长阶段期间持续刷新 status.json 的 updatedAt ----------------------
HEARTBEAT_PID=""
HEARTBEAT_STEP=""
HEARTBEAT_MSG=""
start_heartbeat() {
  [ -n "$STATUS_FILE" ] || return 0
  HEARTBEAT_STEP="$1"
  HEARTBEAT_MSG="$2"
  (
    SLEEP_PID=""
    trap '[ -n "$SLEEP_PID" ] && kill "$SLEEP_PID" 2>/dev/null || true; exit 0' TERM INT
    while true; do
      sleep 60 &
      SLEEP_PID=$!
      wait "$SLEEP_PID" || break
      SLEEP_PID=""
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

# ---- 声明式更新步骤（deploy/update-steps.json）-------------------------------
# 实现见 deploy/update-steps.sh；此处仅 source，不重复定义。
STEPS_LIB="${BASH_SOURCE[0]}"
if [[ "$STEPS_LIB" = /* && "$STEPS_LIB" != */../* ]]; then
  STEPS_LIB="${STEPS_LIB%/*}/update-steps.sh"
else
  STEPS_LIB="$(cd "$(dirname "$STEPS_LIB")" && pwd)/update-steps.sh"
fi
[ -f "$STEPS_LIB" ] || fail "缺少更新步骤库：$STEPS_LIB"
# shellcheck source=deploy/update-steps.sh
. "$STEPS_LIB"

# relink 会重建全部三个入口并校验所有回执，任一已安装组件均可触发。
relink_plugins() {
  if [ -n "$GAME_VERSION" ]; then
    node scripts/components.mjs --game relink
  elif [ -n "$GXSC_VERSION" ]; then
    node scripts/components.mjs relink
  fi
}

# ---- 退出兜底与失败回滚（仅注册单一 EXIT trap）------------------------------
on_exit() {
  local code=$?
  stop_heartbeat
  if [ "$code" -ne 0 ]; then
    if [ "$DIST_SWAPPED" -eq 1 ] && [ -n "$OLD_DIR" ]; then
      log "检测到失败，回滚 web/dist …"
      mv "$APP_DIR/web/dist" "$TMP_DIR/failed-dist" || rollback_warning "无法移走新前端"
      if [ -d "$OLD_DIR" ] && [ ! -e "$APP_DIR/web/dist" ]; then
        mv "$OLD_DIR" "$APP_DIR/web/dist" || rollback_warning "旧前端已保留在 $OLD_DIR"
      fi
    fi
    if [ "${STEPS_STATE_SNAPSHOT_ACTIVE:-0}" -eq 1 ]; then
      log "检测到失败，回滚更新步骤状态 $STEPS_STATE …"
      steps_restore_state || rollback_warning "更新步骤状态回滚失败：$STEPS_STATE"
    fi
    if [ "$PLUGIN_UPDATED" -eq 1 ]; then
      node scripts/components.mjs "${PLUGIN_ARGS[@]}" replace "$TMP_DIR/plugin.previous" || {
        rollback_warning "扩展恢复失败，保留备份：$TMP_DIR/plugin.previous"
        TMP_DIR=""
      }
    fi
    if [ "$GIT_UPDATED" -eq 1 ] && [ -n "$PREV_SHA" ]; then
      log "检测到失败，回滚代码至 $PREV_SHA …"
      git -C "$APP_DIR" reset --hard "$PREV_SHA" >/dev/null 2>&1 || rollback_warning "核心回滚失败"
      relink_plugins || rollback_warning "扩展入口恢复失败"
    fi
    if [ "$DEPS_ATTEMPTED" -eq 1 ]; then
      if [ "$DEPS_INSTALLED" -eq 1 ] && [ "$LOCKFILE_CHANGED" -eq 0 ]; then
        log "回滚前后 package-lock.json 一致，跳过重复恢复运行时依赖"
      else
        log "按回滚后的锁文件恢复运行时依赖（npm ci --omit=dev --prefer-offline）…"
        npm --prefix "$APP_DIR" ci --omit=dev --prefer-offline --no-audit --no-fund >/dev/null 2>&1 \
          || rollback_warning "运行时依赖恢复失败，请人工执行：cd $APP_DIR && npm ci --omit=dev"
      fi
    fi
    status_step "failed" "更新失败（退出码 $code，已尝试回滚）" "failed"
    if [ "$RESTART_PENDING" = 1 ] && [ "$ROLLBACK_OK" = 1 ]; then
      if [ "${SKIP_RESTART:-0}" = 1 ]; then
        printf 'restored\n' >&3 || true
      else
        systemctl restart "$SERVICE" || log "[WARN] 请检查回滚后的 API"
      fi
    fi
  fi
  steps_discard_snapshot
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR" || true
  fi
}
trap on_exit EXIT

validate_semver_tag() {
  local tag="$1"
  local LC_ALL=C
  [ -n "$tag" ] || return 1
  [ "${#tag}" -le 64 ] || return 1
  case "$tag" in
    *$'\n'*|*$'\r'*|*..* ) return 1 ;;
  esac
  [[ "$tag" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || return 1
  return 0
}

validate_repo() {
  local repo="$1"
  local LC_ALL=C
  [ -n "$repo" ] || return 1
  case "$repo" in
    *$'\n'*|*$'\r'*|*..* ) return 1 ;;
  esac
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 1
  return 0
}

cd "$APP_DIR" || fail "应用目录不存在：$APP_DIR"
INCOMPLETE_MARKER="$APP_DIR/.update-incomplete"

# ---- 0. 前置检查 ------------------------------------------------------------
if [ "${SKIP_RESTART:-0}" = 1 ] && [ "${RESTART_PROTOCOL:-}" != 1 ]; then
  fail "请先安装支持健康确认的 update-runner.sh"
fi
command -v git >/dev/null || fail "缺少 git"
command -v npm >/dev/null || fail "缺少 npm"
command -v tar >/dev/null || fail "缺少 tar"
command -v curl >/dev/null || fail "缺少 curl"
command -v node >/dev/null || fail "缺少 node"
[ -d .git ] || fail "$APP_DIR 不是 git 仓库"
[ -f "$ENV_FILE" ] || fail "缺少环境变量文件：$ENV_FILE"

if [ "$COMPONENT" = core ] && [ -z "${REPO_EXPLICIT:-}" ]; then
  ENV_UPDATE_REPO="$(ENV_PATH="$ENV_FILE" node -e '
    const fs = require("fs");
    try {
      const raw = fs.readFileSync(process.env.ENV_PATH, "utf8");
      let found = "";
      for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const body = line.startsWith("export ") ? line.slice(7).trim() : line;
        const eq = body.indexOf("=");
        if (eq <= 0) continue;
        if (body.slice(0, eq).trim() !== "UPDATE_CHECK_REPO") continue;
        let val = body.slice(eq + 1).trim();
        if (
          (val.startsWith("\"") && val.endsWith("\"") && val.length >= 2) ||
          (val.startsWith("\x27") && val.endsWith("\x27") && val.length >= 2)
        ) {
          val = val.slice(1, -1).trim();
        }
        found = val;
      }
      if (found) process.stdout.write(found);
    } catch {}
  ' 2>/dev/null || true)"
  if [ -n "$ENV_UPDATE_REPO" ]; then
    REPO="$ENV_UPDATE_REPO"
  fi
fi

if ! validate_repo "$REPO"; then
  fail "非法的 REPO 格式：$REPO"
fi

# status 会同时核对两个插件的目录、回执摘要和组合入口。
node scripts/components.mjs status || fail "扩展校验失败"
if [ -e GXSC-plugin ] || [ -e .gxsc-install.json ]; then
  [ -f .gxsc-install.json ] || fail "GXSC-plugin 不受安装器管理，拒绝覆盖"
  GXSC_MANIFEST=./GXSC-plugin/manifest.json
elif [ "$COMPONENT" = gxsc ]; then
  fail "GXSC-plugin 未安装"
fi
if [ -e Game-plugin ] || [ -e .game-install.json ]; then
  [ -f .game-install.json ] || fail "Game-plugin 不受安装器管理，拒绝覆盖"
  GAME_MANIFEST=./Game-plugin/manifest.json
elif [ "$COMPONENT" = game ]; then
  fail "Game-plugin 未安装"
fi

# status 已校验两个插件版本。一起读取清单，核心版本仍在校验目标标签后读取。
if [ -n "$GXSC_MANIFEST$GAME_MANIFEST" ]; then
  versions="$(node -p '
    process.argv.slice(1).map(file => file && require("node:util").format(require(file).version)).join(":")
  ' "$GXSC_MANIFEST" "$GAME_MANIFEST")"
  IFS=: read -r GXSC_VERSION GAME_VERSION <<< "$versions"
fi

EXPLICIT_TAG="$RELEASE_TAG"
status_step "fetch" "解析发布版本"
if [ -z "$RELEASE_TAG" ]; then
  log "查询 $REPO 最新 release …"
  RELEASE_JSON=""
  if RELEASE_JSON="$(curl --proto '=https' --tlsv1.2 -fsSL --connect-timeout 15 --max-time 300 "https://api.github.com/repos/$REPO/releases/latest")"; then
    RELEASE_TAG="$(printf '%s' "$RELEASE_JSON" | node -e '
        const fs = require("fs");
        try {
          const data = JSON.parse(fs.readFileSync(0, "utf8"));
          if (data && typeof data.tag_name === "string") process.stdout.write(data.tag_name.trim());
        } catch {}
      ' || true)"
  fi
fi
[ -n "$RELEASE_TAG" ] || fail "无法确定 release tag，请显式传入 RELEASE_TAG=vX.Y.Z"
validate_semver_tag "$RELEASE_TAG" || fail "非法的 release tag：$RELEASE_TAG"

PREV_SHORT="$(git rev-parse --short HEAD)"

# ---- 1. 解析目标提交（只读校验，不触碰工作区与依赖）------------------------
TARGET_SHA=""
TAG_VERSION=""
if [ "$COMPONENT" = core ]; then
  PREV_SHA="$(git rev-parse HEAD)"
  # The installer owns exactly three tracked entry points; preserve local edits elsewhere.
  # Ignore filemode-only diffs so servers upgrading from legacy 100644 deploy scripts are not blocked.
  git -c core.fileMode=false diff --quiet HEAD -- . ':!server/installed.ts' ':!shared/installed.ts' ':!web/src/installed.ts' || fail "本地代码已修改，拒绝覆盖"
  log "拉取 origin 的发布标签 $RELEASE_TAG …"
  git fetch --no-tags origin "refs/tags/$RELEASE_TAG"
  if [ "$VERIFY_GIT_TAG" = "1" ]; then
    log "校验 Release Tag 签名：$RELEASE_TAG …"
    git verify-tag FETCH_HEAD || fail "Release Tag 签名校验失败：$RELEASE_TAG"
  fi
  TARGET_SHA="$(git rev-parse --verify 'FETCH_HEAD^{commit}')"
  TARGET_SHORT="$(git rev-parse --short "$TARGET_SHA")"
  TAG_VERSION="$(git show "$TARGET_SHA:package.json" | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).version")"
  [ "$TAG_VERSION" = "${RELEASE_TAG#v}" ] || fail "发布标签与 package.json 版本不一致"

  if [ "$PREV_SHA" = "$TARGET_SHA" ] && [ "$FORCE_UPDATE" != "1" ] && [ -z "$EXPLICIT_TAG" ] && [ ! -f "$INCOMPLETE_MARKER" ]; then
    log "已是最新版本（$PREV_SHORT），无需更新"
    exit 0
  fi

  PREV_LOCK_BLOB="$(git rev-parse --verify "${PREV_SHA}:package-lock.json" 2>/dev/null || true)"
  TARGET_LOCK_BLOB="$(git rev-parse --verify "${TARGET_SHA}:package-lock.json" 2>/dev/null || true)"
  if [[ "$PREV_LOCK_BLOB" =~ ^[0-9a-f]{40,64}$ ]] && [ "$PREV_LOCK_BLOB" = "$TARGET_LOCK_BLOB" ]; then
    LOCKFILE_CHANGED=0
  fi
else
  [ ! -f "$INCOMPLETE_MARKER" ] || fail "请先完成核心更新"
  TARGET_SHORT="$RELEASE_TAG"
  case "$COMPONENT" in
    gxsc) GXSC_VERSION="${RELEASE_TAG#v}" ;;
    game) GAME_VERSION="${RELEASE_TAG#v}" ;;
  esac
fi

# ---- 2. 先下载并校验 Release 预编译前端产物（验签/安全条目/资源匹配均在改代码前完成）----
status_step "dist" "下载并校验前端产物"
VERSION="${RELEASE_TAG#v}"
ASSET_NAME="${ASSET_TEMPLATE//%s/$VERSION}"
if [ -n "$GXSC_VERSION$GAME_VERSION" ]; then
  if [ "$COMPONENT" = core ]; then
    CORE_VERSION="$TAG_VERSION"
  else
    CORE_VERSION="$(node -p "require('./package.json').version")"
  fi
  validate_semver_tag "$CORE_VERSION" || fail "核心版本无效"
  ASSET_NAME="cardien-web-dist-v${CORE_VERSION}${GXSC_VERSION:+-gxsc-v$GXSC_VERSION}${GAME_VERSION:+-game-v$GAME_VERSION}.tar.gz"
fi
ASSET_URL="https://github.com/$REPO/releases/download/$RELEASE_TAG/$ASSET_NAME"
SHA_URL="${ASSET_URL}.sha256"

log "下载前端产物：$ASSET_NAME（$RELEASE_TAG）"
[ -d "$APP_DIR/web" ] || mkdir -p "$APP_DIR/web"
TMP_DIR="$(mktemp -d "$APP_DIR/web/.dist-stage.XXXXXX")"

start_heartbeat "dist" "下载并校验前端产物（进行中）"
curl --proto '=https' --tlsv1.2 -fsSL --connect-timeout 15 --max-time 300 --retry 3 --retry-delay 2 -o "$TMP_DIR/dist.tar.gz" "$ASSET_URL" \
  || fail "下载失败：$ASSET_URL"

# 完整性校验（.sha256）
if curl --proto '=https' --tlsv1.2 -fsSL --connect-timeout 15 --max-time 60 --retry 2 --retry-delay 2 -o "$TMP_DIR/dist.tar.gz.sha256" "$SHA_URL"; then
  if [ -n "$ASSET_SIG_PUBKEY" ]; then
    [ -f "$ASSET_SIG_PUBKEY" ] || fail "签名公钥文件不存在：$ASSET_SIG_PUBKEY"
    command -v openssl >/dev/null || fail "缺少 openssl，无法校验产物签名"
    log "校验 .sha256 签名 …"
    curl --proto '=https' --tlsv1.2 -fsSL --connect-timeout 15 --max-time 60 --retry 2 --retry-delay 2 -o "$TMP_DIR/dist.tar.gz.sha256.sig" "${SHA_URL}.sig" \
      || fail "下载签名文件失败：${SHA_URL}.sig"
    openssl dgst -sha256 -verify "$ASSET_SIG_PUBKEY" -signature "$TMP_DIR/dist.tar.gz.sha256.sig" "$TMP_DIR/dist.tar.gz.sha256" \
      || fail "产物 .sha256 签名校验失败"
  fi
  log "校验产物 SHA-256 …"
  TAR_PATH="$TMP_DIR/dist.tar.gz" SHA_PATH="$TMP_DIR/dist.tar.gz.sha256" EXPECTED_NAME="$ASSET_NAME" node -e '
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const expectedLine = fs.readFileSync(process.env.SHA_PATH, "utf8").trim().split(/\r?\n/)[0] || "";
    const match = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(expectedLine);
    if (!match) {
      console.error("无效的 .sha256 文件格式");
      process.exit(1);
    }
    const expectedName = process.env.EXPECTED_NAME || "";
    const recordedName = match[2] ? match[2].trim() : "";
    if (recordedName && path.posix.basename(recordedName.replace(/\\/g, "/")) !== expectedName) {
      console.error(`.sha256 文件名不匹配: expected=${expectedName} recorded=${recordedName}`);
      process.exit(1);
    }
    const expected = match[1].toLowerCase();
    const actual = crypto.createHash("sha256").update(fs.readFileSync(process.env.TAR_PATH)).digest("hex");
    if (actual !== expected) {
      console.error(`SHA-256 校验失败: expected=${expected} actual=${actual}`);
      process.exit(1);
    }
  ' || fail "前端产物 SHA-256 校验失败"
elif [ "$ALLOW_UNSIGNED_ASSET" = "1" ] && [ -z "$GAME_VERSION" ]; then
  log "[WARN] 未找到 .sha256，因 ALLOW_UNSIGNED_ASSET=1 跳过校验"
else
  fail "缺少产物校验文件：$SHA_URL（详见 RELEASE.md 生成 .sha256）"
fi

# 归档条目安全校验：仅允许 dist/ 下的普通文件与目录，禁止符号链接/硬链接/设备节点/路径穿越/反斜杠
tar -tvzf "$TMP_DIR/dist.tar.gz" > "$TMP_DIR/listing.txt" \
  || fail "产物不是有效的 tar.gz"
tar -tzf "$TMP_DIR/dist.tar.gz" > "$TMP_DIR/entries.txt" \
  || fail "无法列出 tar.gz 条目"

awk 'substr($1,1,1) != "-" && substr($1,1,1) != "d" { exit 1 }' "$TMP_DIR/listing.txt" \
  || fail "产物包含非普通文件/目录条目（如符号链接或硬链接），已拒绝解压"

has_index=0 has_assets=0
while IFS= read -r entry; do
  case "$entry" in
    /*|*\\*|..|../*|*/..|*/../*) fail "产物包含非法路径条目：$entry" ;;
    dist/index.html) has_index=1 ;;
    dist/assets/*) has_assets=1 ;;
    ""|dist|dist/*) ;;
    *) fail "产物包含超出 dist/ 范围的条目：$entry" ;;
  esac
done < "$TMP_DIR/entries.txt"
[ "$has_index" = 1 ] || fail "产物缺少 dist/index.html（打包方式错误？详见 RELEASE.md）"
[ "$has_assets" = 1 ] || fail "产物缺少 dist/assets/ 目录"

tar --no-same-owner --no-same-permissions -xzf "$TMP_DIR/dist.tar.gz" -C "$TMP_DIR"
[ -f "$TMP_DIR/dist/index.html" ] && [ ! -L "$TMP_DIR/dist/index.html" ] \
  || fail "解压结果异常：未找到普通文件 dist/index.html"

if [ -n "$GAME_VERSION" ]; then
  [ -f "$TMP_DIR/dist/game/js/engine.js" ] || fail "前端缺少 Game-plugin 资源"
else
  [ ! -e "$TMP_DIR/dist/game" ] || fail "前端包含未安装的游戏资源"
fi

# 核心更新且已安装 Game-plugin 时，在变更代码与依赖前即核对游戏资源一致性
if [ "$COMPONENT" = core ] && [ -n "$GAME_VERSION" ]; then
  diff -qr -x '*.gz' Game-plugin/public/game "$TMP_DIR/dist/game" \
    || fail "前端游戏资源与 Game-plugin 不匹配"
fi
stop_heartbeat

# ---- 3. 产物验证通过后再变更代码、步骤、运行时依赖或插件 --------------------
if [ "$COMPONENT" = core ]; then
  # 标记更新进行中：若进程异常中断，下次重试不会因 HEAD 相同而跳过后续步骤
  : > "$INCOMPLETE_MARKER"

  if [ "$PREV_SHA" != "$TARGET_SHA" ]; then
    log "发现新版本：$PREV_SHORT -> $TARGET_SHORT"
    GIT_UPDATED=1
    git reset --hard "$TARGET_SHA"
    relink_plugins
  else
    log "代码已在最新提交（$PREV_SHORT），继续执行依赖、产物与迁移校验"
  fi

  # ---- 3.1 声明式更新步骤：先校验清单（fail-fast），再执行 pre 阶段 ----------
  resolve_steps_paths
  if [ -f "$STEPS_PATH" ]; then
    if ! steps_list_pending "" >/dev/null; then
      fail "更新步骤清单校验失败：$STEPS_PATH"
    fi
    log "更新步骤清单：$STEPS_PATH（状态文件 $STEPS_STATE）"
  fi
  steps_snapshot_state || fail "无法快照更新步骤状态：$STEPS_STATE"
  run_update_steps "pre"

  # ---- 3.2 安装运行时依赖（跳过 devDependencies）-----------------------------
  status_step "deps" "安装运行时依赖"
  log "安装运行时依赖（--omit=dev）…"
  [ -f package-lock.json ] || fail "缺少 package-lock.json，无法锁定依赖版本"
  start_heartbeat "deps" "安装运行时依赖（进行中）"
  DEPS_ATTEMPTED=1
  npm ci --omit=dev --no-audit --no-fund
  DEPS_INSTALLED=1
  stop_heartbeat
else
  status_step "plugin" "更新 $PLUGIN_DIR"
  git init -q "$TMP_DIR/plugin"
  git -C "$TMP_DIR/plugin" fetch -q --depth=1 --no-tags "https://github.com/$REPO.git" "refs/tags/$RELEASE_TAG"
  if [ "$VERIFY_GIT_TAG" = "1" ]; then
    log "校验插件 Release Tag 签名：$RELEASE_TAG …"
    git -C "$TMP_DIR/plugin" verify-tag FETCH_HEAD || fail "插件 Release Tag 签名校验失败：$RELEASE_TAG"
  fi
  git -C "$TMP_DIR/plugin" checkout -q --detach FETCH_HEAD
  [ "$(node -p "require(process.argv[1]).version" "$TMP_DIR/plugin/manifest.json")" = "$VERSION" ] || fail "插件标签与版本不符"
  if [ -n "$GAME_VERSION" ]; then
    game_dir=Game-plugin/public/game
    if [ "$COMPONENT" = game ]; then game_dir="$TMP_DIR/plugin/public/game"; fi
    diff -qr -x '*.gz' "$game_dir" "$TMP_DIR/dist/game" \
      || fail "前端游戏资源与 Game-plugin 不匹配"
  fi
  cp -a "$PLUGIN_DIR" "$TMP_DIR/plugin.previous"
  node scripts/components.mjs "${PLUGIN_ARGS[@]}" replace "$TMP_DIR/plugin"
  PLUGIN_UPDATED=1
fi

# 原子替换：先暂存旧目录，待数据库迁移成功后才删除，确保迁移失败时可回滚
status_step "dist" "替换前端产物"
log "替换 web/dist …"
OLD_DIR="$APP_DIR/web/dist.old.$$"
if [ -d "$APP_DIR/web/dist" ]; then
  mv "$APP_DIR/web/dist" "$OLD_DIR"
fi
if ! mv "$TMP_DIR/dist" "$APP_DIR/web/dist"; then
  [ -d "$OLD_DIR" ] && mv "$OLD_DIR" "$APP_DIR/web/dist"
  fail "替换 web/dist 失败，已回滚"
fi
DIST_SWAPPED=1

if [ "$COMPONENT" = core ]; then
# ---- 4. 应用数据库迁移（安全读取 api.env，绝不 shell source）-----------------
status_step "migrate" "应用数据库迁移"
log "应用数据库迁移 …"
[ -f scripts/migrate-runtime.ts ] \
  || fail "缺少 scripts/migrate-runtime.ts，无法执行迁移（请确认代码已完整拉取）"
start_heartbeat "migrate" "应用数据库迁移（进行中）"
npx --no-install tsx scripts/migrate-runtime.ts --env-file "$ENV_FILE" \
  || fail "数据库迁移失败，正在回滚且不重启 API。请查看上方日志后处理"
stop_heartbeat

# ---- 4.5 声明式更新步骤：post 阶段（迁移成功后、重启前）--------------------
run_update_steps "post"
fi

# ---- 5. 重启 API ------------------------------------------------------------
if [ "${SKIP_RESTART:-0}" = "1" ]; then
  # fd 3/4 are private pipes to the runner. EOF and timeout both abort the transaction.
  RESTART_PENDING=1
  printf 'ready\n' >&3
  IFS= read -r -t 240 decision <&4 || fail "等待重启确认超时或 runner 退出"
  [ "$decision" = commit ] || fail "API 重启或健康检查失败"
else
  status_step "restart" "重启 API"
  log "重启 $SERVICE …"
  if command -v systemctl >/dev/null; then
    RESTART_PENDING=1
    systemctl restart "$SERVICE"
    systemctl is-active --quiet "$SERVICE" || fail "$SERVICE 启动失败，请查看 journalctl -u $SERVICE"
    curl -fsS --max-time 2 --retry 15 --retry-delay 1 --retry-connrefused \
      "${HEALTH_URL:-http://127.0.0.1:8788/api/health}" >/dev/null || fail "API 健康检查失败"
  else
    log "未检测到 systemd，请手动重启 Node 进程"
  fi
fi

if [ "$COMPONENT" = core ]; then rm -f "$INCOMPLETE_MARKER"; fi
PLUGIN_UPDATED=0
DEPS_ATTEMPTED=0
DEPS_INSTALLED=0
DIST_SWAPPED=0
GIT_UPDATED=0
steps_discard_snapshot
if [ -n "$OLD_DIR" ] && [ -d "$OLD_DIR" ]; then
  rm -rf "$OLD_DIR" || log "[WARN] 清理旧产物失败：$OLD_DIR"
fi

if [ "$STEPS_MANUAL_COUNT" -gt 0 ]; then
  log "[MANUAL] 本次有 $STEPS_MANUAL_COUNT 条步骤需要 root 人工执行，详见上方 [MANUAL] 日志"
  status_step "manual" "更新完成，但有 $STEPS_MANUAL_COUNT 条步骤需 root 人工执行" "success"
fi

log "更新完成：$PREV_SHORT -> $TARGET_SHORT（前端产物 $RELEASE_TAG，已执行步骤 $STEPS_APPLIED_COUNT 条）"
