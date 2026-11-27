# 企业资源申请与工单中台 —— 隔离开发环境工具箱镜像
#
# 约定：依赖安装、构建、测试、迁移、服务运行以及 spec-first CLI 都只在本镜像派生的容器里执行，
# 宿主机只负责编辑文件和 git 版本管理，不安装任何项目工具链。
# Node 版本对齐 frontend/.nvmrc（前端 engines 要求 22.x 且 engine-strict=true）。
FROM node:22.22.2-bookworm-slim

ARG PNPM_VERSION=10.34.9
ARG SPEC_FIRST_VERSION=1.16.0

# git：spec-first 与 pnpm 需要读取仓库信息；python3：spec-first 的部分评审/校验脚本依赖
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl python3 procps \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@${PNPM_VERSION} spec-first@${SPEC_FIRST_VERSION} \
  && npm cache clean --force

# pnpm store 放在独立命名卷，避免写入宿主机目录；仓库目录由宿主机挂载，统一放行 git 所有权检查
ENV npm_config_store_dir=/pnpm-store
RUN git config --system --add safe.directory '*'

WORKDIR /workspace
CMD ["sleep", "infinity"]
