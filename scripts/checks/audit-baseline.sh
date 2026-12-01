#!/bin/bash
# 依赖漏洞检查（计划 003 KTD15）：pnpm audit（只审生产依赖、npm 官方源），只拦截高危与严重。
# 有基线文件时按“公告编号 包名”与基线比较，只对基线之外的新记录失败；没有基线文件时，任何高危与严重都失败。
# 基线里已不再出现的记录只提示，不失败。基线放在 scripts/checks/baselines/，更新需单独提交并写明原因。
# 用法：scripts/checks/audit-baseline.sh <backend|frontend> [--update]
#   --update            以当前结果重写基线文件（只在有意接受现有漏洞时使用）
#   环境变量 AUDIT_JSON 指向一份 pnpm audit --json 的输出时，读取该文件而不联网运行 pnpm audit（供脚本自测）
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
scope="${1:-}"
mode="${2:-check}"
case "$scope" in
  backend) baseline="$root/scripts/checks/baselines/be-audit.txt" ;;
  frontend) baseline="$root/scripts/checks/baselines/fe-audit.txt" ;;
  *)
    echo "用法：$0 <backend|frontend> [--update]" >&2
    exit 2
    ;;
esac
work="$(mktemp -d "${TMPDIR:-/tmp}/qiyegd-audit.XXXXXX")"
trap 'rm -rf "$work"' EXIT

if [ -n "${AUDIT_JSON:-}" ]; then
  cp "$AUDIT_JSON" "$work/audit.json"
else
  # 发现漏洞时 pnpm audit 以非零退出，这里只要它写出完整的 JSON；网络失败等情况下 JSON 无法解析或带 error，下面判定失败
  # 禁用自动切回旧版 pnpm@9.1.0（其在最新 npm advisory 树下会 OOM），统一使用镜像/CI 预装的 pnpm 10 执行只读审计
  (cd "$root/$scope" && NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false pnpm audit --prod --registry=https://registry.npmjs.org/ --json > "$work/audit.json") || true
fi

# 每行：公告编号 包名 严重级别（同一公告与包只保留一行）
node -e '
  const report = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
  if (report.error) {
    console.error("pnpm audit 失败：" + JSON.stringify(report.error))
    process.exit(3)
  }
  if (!report.advisories) {
    console.error("pnpm audit 的输出里没有 advisories 字段，格式不符，判定失败")
    process.exit(3)
  }
  const rows = new Set()
  for (const advisory of Object.values(report.advisories))
    if (advisory.severity === "high" || advisory.severity === "critical")
      rows.add([advisory.github_advisory_id || String(advisory.id), advisory.module_name, advisory.severity].join(" "))
  for (const row of [...rows].sort())
    console.log(row)
' "$work/audit.json" > "$work/now.txt"

high="$(awk '$3 == "high"' "$work/now.txt" | wc -l | tr -d ' ')"
critical="$(awk '$3 == "critical"' "$work/now.txt" | wc -l | tr -d ' ')"
echo "${scope} 依赖漏洞（生产依赖）：高危 ${high} 条、严重 ${critical} 条（按公告编号与包名去重）"

if [ "$mode" = "--update" ]; then
  {
    echo "# ${scope} 依赖漏洞基线（高危与严重，生产依赖，npm 官方源）：公告编号 包名 严重级别"
    echo "# 只用于“不让新的高危与严重漏洞进入”，不代表这些漏洞被接受为无害；生成于 $(date -u +%Y-%m-%d)，更新需单独提交并写明原因"
    cat "$work/now.txt"
  } > "$baseline"
  echo "已重写基线：${baseline#"$root"/}（$(wc -l < "$work/now.txt" | tr -d ' ') 条）"
  exit 0
fi

awk '{ print $1, $2 }' "$work/now.txt" | sort -u > "$work/now-keys.txt"
if [ ! -f "$baseline" ]; then
  if [ -s "$work/now-keys.txt" ]; then
    echo "没有基线文件，任何高危或严重漏洞都判定失败：" >&2
    cat "$work/now.txt" >&2
    exit 1
  fi
  echo "通过：没有高危或严重漏洞"
  exit 0
fi
grep -vE '^#' "$baseline" | awk 'NF { print $1, $2 }' | sort -u > "$work/base-keys.txt"
added="$(comm -23 "$work/now-keys.txt" "$work/base-keys.txt")"
if [ -n "$added" ]; then
  echo "基线之外新增的高危或严重漏洞（公告编号 包名）：" >&2
  echo "$added" >&2
  exit 1
fi
gone="$(comm -13 "$work/now-keys.txt" "$work/base-keys.txt" | wc -l | tr -d ' ')"
[ "$gone" = 0 ] || echo "提示：基线中有 ${gone} 条记录当前已不再出现，可在单独的提交里更新基线"
echo "通过：高危与严重漏洞都在基线内"
