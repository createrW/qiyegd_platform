#!/bin/bash
# 全量 lint 与基线比较（计划 003 KTD15，由计划 002 的 lint-baseline-check.sh 改写为直接在当前环境运行）。
# 上游代码已有 lint 问题，全量 lint 的退出码不作为判定；只在“有问题的文件”出现基线之外的文件，或本项目自有范围内出现问题时失败。
# 按文件比较，不含行号。基线放在 scripts/checks/baselines/，更新基线需单独提交并写明原因。
# 后端解析 eslint 的 JSON 输出，前端解析 oxlint 的 JSON 输出；输出无法解析或缺字段时判定失败，不会当作“没有问题”。
# 用法：scripts/checks/lint-baseline.sh <backend|frontend>；本机经 scripts/devenv.sh lint 在 dev 容器内调用，CI 直接调用。
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
scope="${1:-}"
work="$(mktemp -d "${TMPDIR:-/tmp}/qiyegd-lint.XXXXXX")"
trap 'rm -rf "$work"' EXIT

case "$scope" in
  backend)
    baseline="$root/scripts/checks/baselines/be-lint.txt"
    owned='^(src/modules/resource-ticket/|src/modules/mock-cloud/|src/worker\.ts|src/worker\.module\.ts|src/migrations/1795|test/)'
    # eslint 发现问题时以非零退出，这里只要它把完整的 JSON 写出来；写不出或写一半时，下面的解析会失败
    (cd "$root/backend" && pnpm exec eslint . -f json -o "$work/eslint.json") || true
    node -e '
      const results = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
      const root = process.argv[2] + "/backend/"
      for (const item of results)
        if (item.errorCount || item.warningCount)
          console.log(item.filePath.replace(root, ""), "e=" + item.errorCount, "w=" + item.warningCount)
    ' "$work/eslint.json" "$root" | sort > "$work/now.txt"
    ;;
  frontend)
    baseline="$root/scripts/checks/baselines/fe-lint.txt"
    owned='^(src/api/resource-ticket/|src/views/resource-ticket/|src/permission/permCode\.ts|tests/resource-ticket)'
    # 用 oxlint 的 JSON 输出（与 pnpm lint 即 vp lint 同一配置）：默认的文本输出在 CI=true 时会带颜色并改用 Unicode 标记，按文本解析会失效
    (cd "$root/frontend" && pnpm exec vp lint --format json > "$work/lint.json" 2> "$work/lint.err") || true
    if ! node -e '
      const fs = require("fs")
      let report
      try {
        report = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
      }
      catch (error) {
        console.error("frontend 全量 lint 的 JSON 输出无法解析：" + error.message)
        process.exit(3)
      }
      if (!Array.isArray(report.diagnostics) || !(report.number_of_files > 0)) {
        console.error("frontend 全量 lint 的 JSON 输出缺少 diagnostics，或没有检查任何文件")
        process.exit(3)
      }
      const files = new Map()
      for (const item of report.diagnostics) {
        const counts = files.get(item.filename) ?? { e: 0, w: 0 }
        if (item.severity === "error")
          counts.e++
        else if (item.severity === "warning")
          counts.w++
        else {
          console.error("未知的 severity：" + item.severity)
          process.exit(3)
        }
        files.set(item.filename, counts)
      }
      for (const [name, counts] of files)
        console.log(name, "e=" + counts.e, "w=" + counts.w)
    ' "$work/lint.json" | sort > "$work/now.txt"; then
      echo "frontend 全量 lint 的输出不可用，判定失败" >&2
      tail -20 "$work/lint.err" >&2
      exit 1
    fi
    ;;
  *)
    echo "用法：$0 <backend|frontend>" >&2
    exit 2
    ;;
esac

grep -vE '^(#|TOTAL)' "$baseline" | awk 'NF { print $1 }' | sort > "$work/base-files.txt"
awk '{ print $1 }' "$work/now.txt" | sort > "$work/now-files.txt"
# 基线不是空的：当前一条问题记录都没有，只能说明 lint 没有真正运行或输出格式变了，不能据此判定通过
if [ ! -s "$work/now-files.txt" ]; then
  echo "${scope} 全量 lint 没有产生任何问题记录，而基线有 $(wc -l < "$work/base-files.txt" | tr -d ' ') 个文件：lint 可能没有运行，判定失败" >&2
  exit 1
fi
echo "${scope} 全量 lint：当前有问题的文件 $(wc -l < "$work/now-files.txt" | tr -d ' ') 个，基线 $(wc -l < "$work/base-files.txt" | tr -d ' ') 个；$(awk '{ sub("e=", "", $2); sub("w=", "", $3); e += $2; w += $3 } END { printf "%d 个错误，%d 个警告", e, w }' "$work/now.txt")"
added="$(comm -23 "$work/now-files.txt" "$work/base-files.txt")"
if [ -n "$added" ]; then
  echo "基线之外新增了有问题的文件："
  echo "$added"
  exit 1
fi
if grep -qE "$owned" "$work/now-files.txt"; then
  echo "本项目自有范围内的文件出现在全量 lint 问题清单中："
  grep -E "$owned" "$work/now-files.txt"
  exit 1
fi
fixed="$(comm -13 "$work/now-files.txt" "$work/base-files.txt")"
[ -z "$fixed" ] || printf '提示：以下基线文件当前已没有 lint 问题，可在单独的提交里从基线移除：\n%s\n' "$fixed"
echo "通过：问题文件集合是基线的子集，自有范围内为 0"
