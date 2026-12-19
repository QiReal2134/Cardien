#!/usr/bin/env bash
# =============================================================================
# Cardien · 声明式更新步骤库（由 deploy/update.sh source）
#
# 清单文件：deploy/update-steps.json
# 状态文件：/var/lib/cardien/update/steps-applied.json（不可写时回落 $APP_DIR/.update-steps-applied.json）
#
# 设计约束（安全）：
#   - 步骤命令一律以当前身份（cardien）在 $APP_DIR 下执行，绝不由 root 执行仓库内命令；
#   - 需要 root 的步骤用 requiresRoot 声明，本库只打印 [MANUAL] 提示、绝不执行；
#   - 每个步骤按 id 记录已执行状态，重复更新不会重跑；
#   - 状态文件损坏时直接失败，避免非幂等步骤被静默重跑。
#
# 依赖调用方提供：log / fail / status_step / start_heartbeat / stop_heartbeat
# 依赖调用方变量：APP_DIR、STEPS_FILE、STEPS_STATE_FILE、STEPS_FORCE
# =============================================================================

# ---- 声明式更新步骤（deploy/update-steps.json）-------------------------------
# 设计约束（安全）：
#   - 步骤命令一律以当前身份（cardien）在 $APP_DIR 下执行，绝不由 root 执行仓库内命令；
#   - 需要 root 的步骤用 requiresRoot 声明，update.sh 只提示、绝不执行；
#   - 每个步骤按 id 记录已执行状态，重复更新不会重跑（幂等由框架保证，命令自身仍应可重入）；
#   - 状态文件损坏时直接失败，避免非幂等步骤被静默重跑。
# ---- 变量兜底：调用方（update.sh）已初始化时保持原值，缺失时补默认值 ----------
STEPS_FILE="${STEPS_FILE:-}"
STEPS_STATE_FILE="${STEPS_STATE_FILE:-}"
STEPS_FORCE="${STEPS_FORCE:-0}"
STEPS_PATH="${STEPS_PATH:-}"
STEPS_STATE="${STEPS_STATE:-}"
STEPS_APPLIED_COUNT="${STEPS_APPLIED_COUNT:-0}"
STEPS_MANUAL_COUNT="${STEPS_MANUAL_COUNT:-0}"

STEPS_STATE_SNAPSHOT="${STEPS_STATE_SNAPSHOT:-}"
STEPS_STATE_EXISTED="${STEPS_STATE_EXISTED:-0}"
STEPS_STATE_SNAPSHOT_ACTIVE="${STEPS_STATE_SNAPSHOT_ACTIVE:-0}"

resolve_steps_paths() {
  STEPS_PATH="${STEPS_FILE:-$APP_DIR/deploy/update-steps.json}"
  if [ -n "$STEPS_STATE_FILE" ]; then
    STEPS_STATE="$STEPS_STATE_FILE"
    [ -d "$(dirname "$STEPS_STATE")" ] || fail "更新步骤状态目录不存在：$(dirname "$STEPS_STATE")"
    return 0
  fi
  local default_state_dir="${UPDATE_STATE_DIR:-/var/lib/cardien/update}"
  if [ -d "$default_state_dir" ] && [ -w "$default_state_dir" ]; then
    STEPS_STATE="$default_state_dir/steps-applied.json"
  else
    STEPS_STATE="$APP_DIR/.update-steps-applied.json"
  fi
}

steps_discard_snapshot() {
  if [ -n "${STEPS_STATE_SNAPSHOT:-}" ] && [ -f "$STEPS_STATE_SNAPSHOT" ]; then
    rm -f "$STEPS_STATE_SNAPSHOT" 2>/dev/null || true
  fi
  STEPS_STATE_SNAPSHOT=""
  STEPS_STATE_EXISTED=0
  STEPS_STATE_SNAPSHOT_ACTIVE=0
}

steps_snapshot_state() {
  [ -n "$STEPS_STATE" ] || return 0
  steps_discard_snapshot
  if [ -f "$STEPS_STATE" ]; then
    local snap
    snap="$(mktemp)" || return 1
    if cp -p "$STEPS_STATE" "$snap" 2>/dev/null || cp "$STEPS_STATE" "$snap"; then
      STEPS_STATE_SNAPSHOT="$snap"
      STEPS_STATE_EXISTED=1
      STEPS_STATE_SNAPSHOT_ACTIVE=1
    else
      rm -f "$snap"
      return 1
    fi
  elif [ ! -e "$STEPS_STATE" ]; then
    STEPS_STATE_SNAPSHOT=""
    STEPS_STATE_EXISTED=0
    STEPS_STATE_SNAPSHOT_ACTIVE=1
  fi
}

steps_restore_state() {
  [ "${STEPS_STATE_SNAPSHOT_ACTIVE:-0}" -eq 1 ] || return 0
  [ -n "$STEPS_STATE" ] || return 0
  if [ "${STEPS_STATE_EXISTED:-0}" -eq 1 ] && [ -n "$STEPS_STATE_SNAPSHOT" ] && [ -f "$STEPS_STATE_SNAPSHOT" ]; then
    local tmp
    tmp="${STEPS_STATE}.restore.$$"
    if cp -p "$STEPS_STATE_SNAPSHOT" "$tmp" 2>/dev/null || cp "$STEPS_STATE_SNAPSHOT" "$tmp"; then
      mv -f "$tmp" "$STEPS_STATE" || rm -f "$tmp"
    else
      steps_discard_snapshot
      return 1
    fi
  elif [ "${STEPS_STATE_EXISTED:-0}" -eq 0 ]; then
    rm -f "$STEPS_STATE"
  fi
  steps_discard_snapshot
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
      process.exit(0);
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

# 在 $APP_DIR 下以当前身份执行单条步骤命令；导出 APP_DIR / ENV_FILE 供命令引用
run_step_command() {
  local command="$1" timeout_sec="$2"
  cd "$APP_DIR" || return 1
  export APP_DIR
  if [ -n "${ENV_FILE:-}" ]; then
    export ENV_FILE
  fi
  if command -v timeout >/dev/null 2>&1; then
    timeout "$timeout_sec" bash -c "$command"
  else
    bash -c "$command"
  fi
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
    ( run_step_command "$command" "$timeout_sec" ) || code=$?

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
