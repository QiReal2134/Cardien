#!/usr/bin/env bash
# =============================================================================
# Cardien v2.6 · 一键更新脚本（单机部署）
#
# 用法：
#   sudo -u cardien /var/www/cardien/deploy/update.sh
#   或在后台管理页触发（见 README「一键更新」）
#
# 流程：拉取最新代码 → 装运行时依赖(--omit=dev) → 下载并校验 Release 预编译产物
#       → 原子替换 web/dist → 运行时幂等迁移（安全解析 api.env，绝不 shell source）
#       → 清理旧产物 → 重启 API
#
# 失败回滚保证：
#   - 任意步骤失败时自动回滚 git HEAD 至 PREV_SHA，并恢复 web/dist（保留旧产物
#     直至数据库迁移成功），防止代码/前端/数据库状态撕裂或重试时被静默跳过。
# =============================================================================

set -Eeuo pipefail

APP_DIR="${APP_DIR:-/var/www/cardien}"
BRANCH="${BRANCH:-main}"
SERVICE="${SERVICE:-cardien-api}"
ENV_FILE="${ENV_FILE:-/etc/cardien/api.env}"
REPO="${REPO:-QiReal2134/Cardien}"
# 留空则自动取远端最新 release tag
RELEASE_TAG="${RELEASE_TAG:-}"
# 设为 1 时即使 PREV_SHA == TARGET_SHA 也强制执行（用于重试与指定 tag 更新）
FORCE_UPDATE="${FORCE_UPDATE:-0}"
# 默认强制校验 .sha256；仅在回滚极早期无 .sha256 的历史版本时可显式设为 1
ALLOW_UNSIGNED_ASSET="${ALLOW_UNSIGNED_ASSET:-0}"
# 产物文件名模板，%s 会被替换为版本号（去掉前缀 v）
ASSET_TEMPLATE="${ASSET_TEMPLATE:-cardien-web-dist-v%s.tar.gz}"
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
DIST_SWAPPED=0
INCOMPLETE_MARKER=""
STEPS_PATH=""
STEPS_STATE=""
STEPS_APPLIED_COUNT=0
STEPS_MANUAL_COUNT=0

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
# 设计约束（安全）：
#   - 步骤命令一律以当前身份（cardien）在 $APP_DIR 下执行，绝不由 root 执行仓库内命令；
#   - 需要 root 的步骤用 requiresRoot 声明，update.sh 只提示、绝不执行；
#   - 每个步骤按 id 记录已执行状态，重复更新不会重跑（幂等由框架保证，命令自身仍应可重入）；
#   - 状态文件损坏时直接失败，避免非幂等步骤被静默重跑。
resolve_steps_paths() {
  STEPS_PATH="${STEPS_FILE:-$APP_DIR/deploy/update-steps.json}"
  if [ -n "$STEPS_STATE_FILE" ]; then
    STEPS_STATE="$STEPS_STATE_FILE"
    [ -d "$(dirname "$STEPS_STATE")" ] || fail "更新步骤状态目录不存在：$(dirname "$STEPS_STATE")"
    return 0
  fi
  if [ -d /var/lib/cardien/update ] && [ -w /var/lib/cardien/update ]; then
    STEPS_STATE="/var/lib/cardien/update/steps-applied.json"
  else
    STEPS_STATE="$APP_DIR/.update-steps-applied.json"
  fi
}

read_pkg_version() {
  PKG_FILE="$APP_DIR/package.json" node -e '
    const fs = require("fs");
    try {
      const pkg = JSON.parse(fs.readFileSync(process.env.PKG_FILE, "utf8"));
      if (pkg && typeof pkg.version === "string") process.stdout.write(pkg.version);
    } catch {}
  ' 2>/dev/null || true
}

# 校验清单并输出指定 phase 下尚未执行的步骤 id（每行一个）
steps_list_pending() {
  local phase="$1"
  STEPS_PATH="$STEPS_PATH" STATE_PATH="$STEPS_STATE" PHASE="$phase" FORCE="$STEPS_FORCE" node -e '
    const fs = require("fs");
    const STEPS = process.env.STEPS_PATH;
    const STATE = process.env.STATE_PATH;
    const PHASE = process.env.PHASE || "";
    const FORCE = process.env.FORCE === "1";

    function fail(msg) {
      console.error(`[update-steps] ${msg}`);
      process.exit(2);
    }

    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(STEPS, "utf8"));
    } catch (err) {
      fail(`无法解析步骤清单 ${STEPS}: ${err.message}`);
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) fail("步骤清单顶层必须是对象");
    if (doc.schemaVersion !== 1) fail(`不支持的 schemaVersion: ${JSON.stringify(doc.schemaVersion)}（期望 1）`);
    if (!Array.isArray(doc.steps)) fail("steps 必须是数组");

    const ALLOWED = new Set(["id", "since", "phase", "description", "command", "timeoutSec", "allowFailure", "requiresRoot"]);
    const seen = new Set();
    for (const [i, step] of doc.steps.entries()) {
      const where = `steps[${i}]`;
      if (!step || typeof step !== "object" || Array.isArray(step)) fail(`${where} 必须是对象`);
      for (const key of Object.keys(step)) {
        if (!ALLOWED.has(key)) fail(`${where} 含未知字段 "${key}"`);
      }
      if (typeof step.id !== "string" || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(step.id)) {
        fail(`${where}.id 非法（需匹配 ^[a-z0-9][a-z0-9._-]{2,63}$）`);
      }
      if (seen.has(step.id)) fail(`步骤 id 重复: ${step.id}`);
      seen.add(step.id);
      if (typeof step.since !== "string" || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(step.since)) {
        fail(`${where}.since 必须是语义化版本号`);
      }
      if (step.phase !== undefined && step.phase !== "pre" && step.phase !== "post") {
        fail(`${where}.phase 只能是 pre 或 post`);
      }
      if (typeof step.description !== "string" || !step.description.trim()) fail(`${where}.description 不能为空`);
      if (/[\r\n\0]/.test(step.description) || step.description.length > 200) {
        fail(`${where}.description 不能含换行且不超过 200 字符`);
      }
      if (typeof step.command !== "string" || !step.command.trim()) fail(`${where}.command 不能为空`);
      if (/[\r\n\0]/.test(step.command) || step.command.length > 2000) {
        fail(`${where}.command 不能含换行且不超过 2000 字符`);
      }
      if (step.timeoutSec !== undefined && (!Number.isInteger(step.timeoutSec) || step.timeoutSec < 1 || step.timeoutSec > 3600)) {
        fail(`${where}.timeoutSec 必须是 1–3600 的整数`);
      }
      for (const key of ["allowFailure", "requiresRoot"]) {
        if (step[key] !== undefined && typeof step[key] !== "boolean") fail(`${where}.${key} 必须是布尔值`);
      }
    }

    if (!PHASE) {
      process.stdout.write("");
      return;
    }

    let applied = {};
    if (!FORCE && STATE && fs.existsSync(STATE)) {
      const st = fs.lstatSync(STATE);
      if (!st.isFile()) fail(`状态文件不是普通文件: ${STATE}`);
      let sdoc;
      try {
        sdoc = JSON.parse(fs.readFileSync(STATE, "utf8"));
      } catch {
        fail(`状态文件损坏，拒绝继续（避免非幂等步骤被静默重跑）: ${STATE}`);
      }
      if (!sdoc || typeof sdoc !== "object" || Array.isArray(sdoc) || !sdoc.applied || typeof sdoc.applied !== "object") {
        fail(`状态文件格式非法: ${STATE}`);
      }
      applied = sdoc.applied;
    }

    const pending = [];
    for (const step of doc.steps) {
      if ((step.phase || "post") !== PHASE) continue;
      if (applied[step.id]) continue;
      pending.push(step.id);
    }
    process.stdout.write(pending.join("\n"));
  '
}

# 输出单个步骤的 6 行字段：phase / timeoutSec / allowFailure / requiresRoot / description / command
steps_read_fields() {
  local id="$1"
  STEPS_PATH="$STEPS_PATH" STEP_ID="$id" node -e '
    const fs = require("fs");
    const doc = JSON.parse(fs.readFileSync(process.env.STEPS_PATH, "utf8"));
    const step = (doc.steps || []).find((s) => s && s.id === process.env.STEP_ID);
    if (!step) {
      console.error(`[update-steps] 找不到步骤: ${process.env.STEP_ID}`);
      process.exit(2);
    }
    const lines = [
      step.phase || "post",
      String(step.timeoutSec === undefined ? 300 : step.timeoutSec),
      step.allowFailure === true ? "1" : "0",
      step.requiresRoot === true ? "1" : "0",
      step.description,
      step.command,
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
  '
}

steps_mark_applied() {
  local id="$1" result="$2" version="$3"
  STATE_PATH="$STEPS_STATE" STEP_ID="$id" STEP_RESULT="$result" PKG_VERSION="$version" node -e '
    const fs = require("fs");
    const p = process.env.STATE_PATH;
    let doc = { schemaVersion: 1, applied: {} };
    if (fs.existsSync(p)) {
      const st = fs.lstatSync(p);
      if (!st.isFile()) {
        console.error(`[update-steps] 状态文件不是普通文件: ${p}`);
        process.exit(2);
      }
      doc = JSON.parse(fs.readFileSync(p, "utf8"));
    }
    doc.schemaVersion = 1;
    if (!doc.applied || typeof doc.applied !== "object" || Array.isArray(doc.applied)) doc.applied = {};
    doc.applied[process.env.STEP_ID] = {
      at: new Date().toISOString(),
      result: process.env.STEP_RESULT,
      version: process.env.PKG_VERSION || null,
    };
    const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(tmp, flags, 0o644);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, p);
  '
}

run_update_steps() {
  local phase="$1"
  [ -f "$STEPS_PATH" ] || return 0

  local ids=""
  if ! ids="$(steps_list_pending "$phase")"; then
    fail "更新步骤清单校验失败：$STEPS_PATH"
  fi
  [ -n "$ids" ] || return 0

  local total version
  total="$(printf '%s\n' "$ids" | grep -c .)"
  version="$(read_pkg_version)"
  log "执行更新步骤（$phase）：共 $total 条"
  start_heartbeat "steps" "执行更新步骤（$phase，$total 条）"

  local idx=0
  local id fields phase_field timeout_sec allow_failure requires_root description command code
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    idx=$((idx + 1))

    if ! fields="$(steps_read_fields "$id")"; then
      stop_heartbeat
      fail "读取更新步骤失败：$id"
    fi
    {
      IFS= read -r phase_field
      IFS= read -r timeout_sec
      IFS= read -r allow_failure
      IFS= read -r requires_root
      IFS= read -r description
      IFS= read -r command
    } <<< "$fields"

    if [ "$requires_root" = "1" ]; then
      log "[MANUAL] 步骤 $id 需要 root 人工执行（update.sh 不会代为执行）：$description"
      log "[MANUAL]   命令：$command"
      STEPS_MANUAL_COUNT=$((STEPS_MANUAL_COUNT + 1))
      continue
    fi

    status_step "steps" "执行更新步骤 $idx/$total：$description"
    log "步骤 [$id]（$phase_field）：$description"
    log "  \$ $command"

    code=0
    if command -v timeout >/dev/null 2>&1; then
      ( cd "$APP_DIR" && timeout "$timeout_sec" bash -c "$command" ) || code=$?
    else
      ( cd "$APP_DIR" && bash -c "$command" ) || code=$?
    fi

    if [ "$code" -ne 0 ]; then
      if [ "$allow_failure" = "1" ]; then
        log "[WARN] 步骤 $id 失败（退出码 $code），allowFailure=true，继续更新"
        steps_mark_applied "$id" "failed-allowed" "$version" \
          || log "[WARN] 记录步骤状态失败：$id"
        continue
      fi
      stop_heartbeat
      fail "更新步骤 $id 执行失败（退出码 $code）"
    fi

    steps_mark_applied "$id" "ok" "$version" \
      || log "[WARN] 记录步骤状态失败：$id（下次更新会重跑该步骤）"
    STEPS_APPLIED_COUNT=$((STEPS_APPLIED_COUNT + 1))
  done <<< "$ids"

  stop_heartbeat
}

# ---- 退出兜底与失败回滚（仅注册单一 EXIT trap）------------------------------
on_exit() {
  local code=$?
  stop_heartbeat
  if [ "$code" -ne 0 ]; then
    if [ "$DIST_SWAPPED" -eq 1 ] && [ -n "$OLD_DIR" ] && [ -d "$OLD_DIR" ]; then
      log "检测到失败，回滚 web/dist …"
      rm -rf "$APP_DIR/web/dist" 2>/dev/null || true
      mv "$OLD_DIR" "$APP_DIR/web/dist" 2>/dev/null || true
    fi
    if [ "$GIT_UPDATED" -eq 1 ] && [ -n "$PREV_SHA" ]; then
      log "检测到失败，回滚代码至 $PREV_SHA …"
      git -C "$APP_DIR" reset --hard "$PREV_SHA" >/dev/null 2>&1 || true
    fi
    if [ "$DEPS_ATTEMPTED" -eq 1 ]; then
      log "检测到依赖安装中断，尝试恢复运行时依赖（npm ci --omit=dev）…"
      npm --prefix "$APP_DIR" ci --omit=dev --no-audit --no-fund >/dev/null 2>&1 \
        || log "[WARN] 运行时依赖恢复失败，请人工执行：cd $APP_DIR && npm ci --omit=dev"
    fi
    status_step "failed" "更新失败（退出码 $code，已尝试回滚）" "failed"
  fi
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR" || true
  fi
}
trap on_exit EXIT

validate_semver_tag() {
  local tag="$1"
  [ "${#tag}" -le 64 ] || return 1
  printf '%s' "$tag" | grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || return 1
  printf '%s' "$tag" | grep -Fq '..' && return 1
  return 0
}

cd "$APP_DIR" || fail "应用目录不存在：$APP_DIR"
INCOMPLETE_MARKER="$APP_DIR/.update-incomplete"

# ---- 0. 前置检查 ------------------------------------------------------------
command -v git >/dev/null || fail "缺少 git"
command -v npm >/dev/null || fail "缺少 npm"
command -v tar >/dev/null || fail "缺少 tar"
command -v curl >/dev/null || fail "缺少 curl"
command -v node >/dev/null || fail "缺少 node"
[ -d .git ] || fail "$APP_DIR 不是 git 仓库"
[ -f "$ENV_FILE" ] || fail "缺少环境变量文件：$ENV_FILE"

if ! printf '%s' "$REPO" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || printf '%s' "$REPO" | grep -Fq '..'; then
  fail "非法的 REPO 格式：$REPO"
fi

if [ -n "$RELEASE_TAG" ]; then
  validate_semver_tag "$RELEASE_TAG" || fail "非法的 RELEASE_TAG 格式：$RELEASE_TAG"
fi

PREV_SHA="$(git rev-parse HEAD)"
PREV_SHORT="$(git rev-parse --short HEAD)"

# ---- 1. 拉取最新代码 --------------------------------------------------------
status_step "fetch" "拉取最新代码"
log "拉取 origin/$BRANCH …"
git fetch --prune origin "$BRANCH"
TARGET_SHA="$(git rev-parse "origin/$BRANCH")"
TARGET_SHORT="$(git rev-parse --short "origin/$BRANCH")"

if [ "$PREV_SHA" = "$TARGET_SHA" ] && [ "$FORCE_UPDATE" != "1" ] && [ -z "$RELEASE_TAG" ] && [ ! -f "$INCOMPLETE_MARKER" ]; then
  log "已是最新版本（$PREV_SHORT），无需更新"
  exit 0
fi

# 标记更新进行中：若进程异常中断，下次重试不会因 HEAD 相同而跳过后续步骤
: > "$INCOMPLETE_MARKER"

if [ "$PREV_SHA" != "$TARGET_SHA" ]; then
  log "发现新版本：$PREV_SHORT -> $TARGET_SHORT"
  git reset --hard "origin/$BRANCH"
  GIT_UPDATED=1
else
  log "代码已在最新提交（$PREV_SHORT），继续执行依赖、产物与迁移校验"
fi

# ---- 1.5 声明式更新步骤：先校验清单（fail-fast），再执行 pre 阶段 ------------
resolve_steps_paths
if [ -f "$STEPS_PATH" ]; then
  if ! steps_list_pending "" >/dev/null; then
    fail "更新步骤清单校验失败：$STEPS_PATH"
  fi
  log "更新步骤清单：$STEPS_PATH（状态文件 $STEPS_STATE）"
fi
run_update_steps "pre"

# ---- 2. 安装运行时依赖（跳过 devDependencies）-------------------------------
status_step "deps" "安装运行时依赖"
log "安装运行时依赖（--omit=dev）…"
[ -f package-lock.json ] || fail "缺少 package-lock.json，无法锁定依赖版本"
start_heartbeat "deps" "安装运行时依赖（进行中）"
DEPS_ATTEMPTED=1
npm ci --omit=dev --no-audit --no-fund
DEPS_ATTEMPTED=0
stop_heartbeat

# ---- 3. 下载 Release 预编译前端产物、校验完整性与安全条目、原子替换 ---------
status_step "dist" "下载并替换前端产物"
if [ -z "$RELEASE_TAG" ]; then
  log "查询 $REPO 最新 release …"
  RELEASE_TAG="$(curl -fsSL --connect-timeout 15 --max-time 300 "https://api.github.com/repos/$REPO/releases/latest" \
    | node -e '
        const fs = require("fs");
        try {
          const data = JSON.parse(fs.readFileSync(0, "utf8"));
          if (data && typeof data.tag_name === "string") process.stdout.write(data.tag_name.trim());
        } catch {}
      ')"
fi
[ -n "$RELEASE_TAG" ] || fail "无法确定 release tag，请显式传入 RELEASE_TAG=vX.Y.Z"
validate_semver_tag "$RELEASE_TAG" || fail "非法的 release tag：$RELEASE_TAG"

VERSION="${RELEASE_TAG#v}"
ASSET_NAME="${ASSET_TEMPLATE//%s/$VERSION}"
ASSET_URL="https://github.com/$REPO/releases/download/$RELEASE_TAG/$ASSET_NAME"
SHA_URL="${ASSET_URL}.sha256"

log "下载前端产物：$ASSET_NAME（$RELEASE_TAG）"
TMP_DIR="$(mktemp -d)"

start_heartbeat "dist" "下载并替换前端产物（进行中）"
curl -fsSL --connect-timeout 15 --max-time 300 --retry 3 --retry-delay 2 -o "$TMP_DIR/dist.tar.gz" "$ASSET_URL" \
  || fail "下载失败：$ASSET_URL"

# 完整性校验（.sha256）
if curl -fsSL --connect-timeout 15 --max-time 60 --retry 2 --retry-delay 2 -o "$TMP_DIR/dist.tar.gz.sha256" "$SHA_URL"; then
  log "校验产物 SHA-256 …"
  TAR_PATH="$TMP_DIR/dist.tar.gz" SHA_PATH="$TMP_DIR/dist.tar.gz.sha256" node -e '
    const fs = require("fs");
    const crypto = require("crypto");
    const expectedLine = fs.readFileSync(process.env.SHA_PATH, "utf8").trim().split(/\r?\n/)[0] || "";
    const match = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(expectedLine);
    if (!match) {
      console.error("无效的 .sha256 文件格式");
      process.exit(1);
    }
    const expected = match[1].toLowerCase();
    const actual = crypto.createHash("sha256").update(fs.readFileSync(process.env.TAR_PATH)).digest("hex");
    if (actual !== expected) {
      console.error(`SHA-256 校验失败: expected=${expected} actual=${actual}`);
      process.exit(1);
    }
  ' || fail "前端产物 SHA-256 校验失败"
elif [ "$ALLOW_UNSIGNED_ASSET" = "1" ]; then
  log "[WARN] 未找到 .sha256，因 ALLOW_UNSIGNED_ASSET=1 跳过校验"
else
  fail "缺少产物校验文件：$SHA_URL（详见 RELEASE.md 生成 .sha256）"
fi

# 归档条目安全校验：仅允许 dist/ 下的普通文件与目录，禁止符号链接/硬链接/设备节点/路径穿越/反斜杠
tar -tvzf "$TMP_DIR/dist.tar.gz" > "$TMP_DIR/listing.txt" \
  || fail "产物不是有效的 tar.gz"
tar -tzf "$TMP_DIR/dist.tar.gz" > "$TMP_DIR/entries.txt" \
  || fail "无法列出 tar.gz 条目"

if awk 'substr($1,1,1) != "-" && substr($1,1,1) != "d" { exit 1 }' "$TMP_DIR/listing.txt"; then
  :
else
  fail "产物包含非普通文件/目录条目（如符号链接或硬链接），已拒绝解压"
fi

while IFS= read -r entry; do
  [ -n "$entry" ] || continue
  case "$entry" in
    /*|*\\*|..|../*|*/..|*/../*)
      fail "产物包含非法路径条目：$entry"
      ;;
    dist|dist/*)
      ;;
    *)
      fail "产物包含超出 dist/ 范围的条目：$entry"
      ;;
  esac
done < "$TMP_DIR/entries.txt"

grep -qx 'dist/index.html' "$TMP_DIR/entries.txt" \
  || fail "产物缺少 dist/index.html（打包方式错误？详见 RELEASE.md）"
grep -q '^dist/assets/' "$TMP_DIR/entries.txt" \
  || fail "产物缺少 dist/assets/ 目录"

tar --no-same-owner --no-same-permissions -xzf "$TMP_DIR/dist.tar.gz" -C "$TMP_DIR"
[ -f "$TMP_DIR/dist/index.html" ] && [ ! -L "$TMP_DIR/dist/index.html" ] \
  || fail "解压结果异常：未找到普通文件 dist/index.html"

# 原子替换：先暂存旧目录，待数据库迁移成功后才删除，确保迁移失败时可回滚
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
stop_heartbeat

# ---- 4. 应用数据库迁移（安全读取 api.env，绝不 shell source）-----------------
status_step "migrate" "应用数据库迁移"
log "应用数据库迁移 …"
[ -f scripts/migrate-runtime.ts ] \
  || fail "缺少 scripts/migrate-runtime.ts，无法执行迁移（请确认代码已完整拉取）"
start_heartbeat "migrate" "应用数据库迁移（进行中）"
npx --no-install tsx scripts/migrate-runtime.ts --env-file "$ENV_FILE" \
  || fail "数据库迁移失败，正在回滚且不重启 API。请查看上方日志后处理"
stop_heartbeat

# 迁移已成功：清理旧产物备份与未完成标记
if [ -n "$OLD_DIR" ] && [ -d "$OLD_DIR" ]; then
  rm -rf "$OLD_DIR"
fi
DIST_SWAPPED=0
GIT_UPDATED=0
rm -f "$INCOMPLETE_MARKER"

# ---- 4.5 声明式更新步骤：post 阶段（迁移成功后、重启前）--------------------
run_update_steps "post"

# ---- 5. 重启 API ------------------------------------------------------------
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

if [ "$STEPS_MANUAL_COUNT" -gt 0 ]; then
  log "[MANUAL] 本次有 $STEPS_MANUAL_COUNT 条步骤需要 root 人工执行，详见上方 [MANUAL] 日志"
  status_step "manual" "更新完成，但有 $STEPS_MANUAL_COUNT 条步骤需 root 人工执行" "success"
fi

log "更新完成：$PREV_SHORT -> $TARGET_SHORT（前端产物 $RELEASE_TAG，已执行步骤 $STEPS_APPLIED_COUNT 条）"
