#!/usr/bin/env bash
# 一次性迁移：dsh-stack 记忆 → flywheel；拆分非记忆模块；停用 stack。
# 需要写 ~/.dsh，故必须在 wider sandbox 下运行。可重复执行（幂等）。
set -euo pipefail

WS="/home/lime/文档/deepseek-harness/default-workspace"
FW="$WS/dsh-workspace/flywheel"
RB="$WS/dsh-workspace/recycle-bin/dsh-stack-2026-12-01"
PLUGIN="$HOME/.dsh/local-plugins/dsh-stack"
PROFILE="$HOME/.dsh/profiles/web/cordis.patch.yml"
TS="$(date +%Y%m%d-%H%M%S)"
BK="$WS/.dsh-handoff/backups/dsh-stack-$TS"

echo "== 1. 备份 =="
mkdir -p "$BK"
cp -a "$PLUGIN" "$BK/plugin"
cp "$PROFILE" "$BK/cordis.patch.yml"
cp "$HOME/.dsh/profiles/web/package.json" "$BK/package.json"
echo "backup: $BK"

echo "== 2. 拆分非记忆模块 =="
cp "$RB/index.stack-memory-only.js" "$PLUGIN/index.js"
rm -f "$PLUGIN/team.js" "$PLUGIN/slop.js" "$PLUGIN/relay.js"
node --check "$PLUGIN/index.js"
echo "index.js patched, team/slop/relay removed"

echo "== 3. 导入记忆 =="
cd "$FW"
node scripts/import-stack.mjs
node -e '
const {DatabaseSync}=require("node:sqlite");
const p=require("os").homedir()+"/.dsh/.dsh-flywheel/flywheel.db";
const db=new DatabaseSync(p,{readOnly:true});
const doc=db.prepare("select count(*) n from fact where source_kind=?").get("doc").n;
const all=db.prepare("select count(*) n from fact").get().n;
console.log("facts: doc="+doc+" total="+all);
if (doc < 500) { console.error("IMPORT FAILED: expected >=500 doc facts"); process.exit(2); }
'

echo "== 4. 停用 stack =="
python3 - "$PROFILE" <<'PY'
import sys
p=sys.argv[1]
s=open(p,encoding='utf-8').read()
old="""    - id: stack
      name: '@local/dsh-stack'
      config:
        root: .dsh-stack"""
new="""    - id: stack
      name: '@local/dsh-stack'
      disabled: true
      config:
        root: .dsh-stack"""
if "id: stack\n      name: '@local/dsh-stack'\n      disabled: true" in s:
    print("already disabled")
elif old in s:
    open(p,'w',encoding='utf-8').write(s.replace(old,new,1))
    print("profile patched: stack disabled")
else:
    raise SystemExit("stack block not found; aborting")
PY

echo "== 5. 校验 =="
node scripts/doctor.mjs | sed -n '1,6p'

echo "DONE"
