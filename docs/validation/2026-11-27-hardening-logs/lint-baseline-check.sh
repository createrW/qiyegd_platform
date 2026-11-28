#!/bin/bash
# 全量 lint 与 U1 基线比较（计划 002 的验收口径）：前后端全量 lint 在未改动的上游文件上失败是已知事实，
# 这里不要求退出码为 0，只要求“有问题的文件集合”是 U1 基线（u1-be-lint-baseline.txt、u1-fe-lint-baseline.txt）的子集。
# 用法：lint-baseline-check.sh <backend|frontend>
set -euo pipefail
cd "$(dirname "$0")/../../.."
base=docs/validation/2026-11-27-hardening-logs
scope="${1:-}"
case "$scope" in
  backend)
    baseline="$base/u1-be-lint-baseline.txt"
    current="$(scripts/devenv.sh exec "cd /workspace/backend && rm -f /tmp/be-lint-now.json && (pnpm exec eslint . -f json -o /tmp/be-lint-now.json || true) && node -e 'for (const x of require(\"/tmp/be-lint-now.json\")) if (x.errorCount || x.warningCount) console.log(x.filePath.replace(\"/workspace/backend/\", \"\"), \"e=\" + x.errorCount, \"w=\" + x.warningCount)'")"
    ;;
  frontend)
    baseline="$base/u1-fe-lint-baseline.txt"
    # 末尾的 SUMMARY 行取自 lint 自己在结束时打印的统计（Found N warnings and M errors.），后面用它核对输出是完整的
    current="$(scripts/devenv.sh exec "cd /workspace/frontend && (pnpm lint 2>&1 || true)" | perl -ne 'if (/^\s+(x|!)\s/) { $k = $1 } if (/,-\[([^:\]]+):\d+:\d+\]/ && $k) { $c{$1}{$k}++; $k = "" } if (/^Found (\d+) warnings? and (\d+) errors?\./) { $s = "SUMMARY e=$2 w=$1" } END { printf "%s e=%d w=%d\n", $_, $c{$_}{x} // 0, $c{$_}{"!"} // 0 for sort keys %c; print "$s\n" if $s }')"
    ;;
  *)
    echo "用法：$0 <backend|frontend>" >&2
    exit 2
    ;;
esac
work="$(mktemp -d "${TMPDIR:-/tmp}/qiyegd-lint.XXXXXX")"
trap 'rm -rf "$work"' EXIT
printf '%s\n' "$current" | awk 'NF && $1 != "SUMMARY"' | sort > "$work/now.txt"
grep -vE '^(#|TOTAL)' "$baseline" | awk '{print $1}' | sort > "$work/base-files.txt"
awk '{print $1}' "$work/now.txt" | sort > "$work/now-files.txt"
# U1 基线不是空的。当前一条问题记录都没有，只能说明 lint 没有真正运行或输出格式变了，不能据此判定通过
if [ ! -s "$work/now-files.txt" ]; then
  echo "${scope} 全量 lint 没有产生任何问题记录，而 U1 基线有 $(wc -l < "$work/base-files.txt" | tr -d ' ') 个文件：lint 可能没有运行，判定失败" >&2
  exit 1
fi
# 前端的 lint 输出是逐条解析的：进程中途退出时，已经打印的那一部分仍可能恰好是基线的子集。
# 所以要求输出里有结束时的统计行，并且解析出的合计与它一致；后端写的是完整的 JSON，写到一半会在解析时报错，不需要这一步
if [ "$scope" = frontend ]; then
  totals="$(awk '{ sub("e=", "", $2); sub("w=", "", $3); e += $2; w += $3 } END { printf "e=%d w=%d", e, w }' "$work/now.txt")"
  summary="$(printf '%s\n' "$current" | awk '$1 == "SUMMARY" { print $2, $3 }')"
  if [ -z "$summary" ]; then
    echo "frontend 全量 lint 的输出里没有结束时的统计行：lint 可能中途退出，判定失败" >&2
    exit 1
  fi
  if [ "$summary" != "$totals" ]; then
    echo "frontend 全量 lint：解析出的合计（${totals}）与 lint 自己的统计（${summary}）不一致，输出不完整或格式变了，判定失败" >&2
    exit 1
  fi
fi
added="$(comm -23 "$work/now-files.txt" "$work/base-files.txt")"
echo "${scope} 全量 lint：当前有问题的文件 $(wc -l < "$work/now-files.txt" | tr -d ' ') 个，U1 基线 $(wc -l < "$work/base-files.txt" | tr -d ' ') 个"
echo "错误与警告合计：$(awk '{ sub("e=", "", $2); sub("w=", "", $3); e += $2; w += $3 } END { printf "%d 个错误，%d 个警告", e, w }' "$work/now.txt")"
if [ -n "$added" ]; then
  echo "基线之外新增了有问题的文件："
  echo "$added"
  exit 1
fi
if grep -qE 'resource-ticket|mock-cloud|permCode' "$work/now-files.txt"; then
  echo "本项目新增范围内的文件出现在全量 lint 问题清单中"
  exit 1
fi
echo "通过：问题文件集合是 U1 基线的子集，resource-ticket 范围内为 0"
