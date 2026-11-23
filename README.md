<div align="center">

# ToolBox

**自托管的个人工具箱**

编码工具 · API 调试 · SSH 终端 · 文件传输 · 系统监控

</div>

---

一个自己用的工具箱。单用户，数据在自己机器上——本地 SQLite，或者你自己的服务器。

没有账号体系，没有云端依赖，没有遥测。

网页端与 Windows 桌面端共用一套代码。桌面端把整个程序连同数据装进一个文件夹，拷走即迁移。

> ⚠️ **这是个人学习项目，仅供学习与自用。**
> 未针对商业场景设计，不提供技术支持或可用性保证。
> 详见[免责声明](DISCLAIMER.md)。

## 里面有什么

**编码** — JSON 格式化、Base64、URL 编解码、时间戳、哈希、UUID、API 客户端

**远程** — SSH 终端（多会话、主机指纹校验）、SFTP 文件管理、系统监控（CPU / 内存 / 磁盘 / 网络 / GPU / NPU）

其中 API 客户端能导入 OpenAPI 文档自动分组、按环境替换 `{{变量}}`、逐个调试，
请求体支持 JSON / XML / 表单 / 含文件表单 / 二进制；
也能固定并发压一段时间，看吞吐、P50/P90/P99 与错误率。

## 快速开始

需要 Node.js 22.12+ 和 pnpm 11+（没有 pnpm 就 `corepack enable`）。

```bash
git clone https://github.com/shendongjuns/tool-box.git
cd tool-box

pnpm install
pnpm dev
```

打开 <http://127.0.0.1:5173>，首次进入会要求注册。

### 桌面端

另需 Rust stable 与 MSVC 工具链，然后：

```bash
pnpm desktop:dev      # 开发
pnpm desktop:build    # 打包成安装程序
```

产物在 `apps/desktop/src-tauri/target/release/bundle/`。

### 用 Docker 跑服务端

不用克隆仓库，拉取预构建镜像即可：

```bash
mkdir -p toolbox && cd toolbox
curl -O https://raw.githubusercontent.com/shendongjuns/tool-box/main/docker/compose.yml
docker compose up -d
```

访问 <http://127.0.0.1:7788>。

> 镜像目前在 ghcr.io 上是私有包，需要先用 GitHub Token 登录一次。
> 详细步骤见 [Wiki 的部署页面](https://github.com/shendongjuns/tool-box/wiki/%E9%83%A8%E7%BD%B2)。

**升级**也分两种，对应你当初的安装方式：

```bash
# 拉镜像部署的 —— 拉新版重启
docker compose pull && docker compose up -d

# 源码构建部署的 —— 拉代码重建
git pull && cd docker && docker compose up -d --build
```

升级前建议先 `cp -r data data.backup-$(date +%Y%m%d)`。数据在挂载卷里不会被覆盖，
但多一层保险总没错。

## 文档

完整文档在 **[Wiki](https://github.com/shendongjuns/tool-box/wiki)**：

| 页面                                                                   | 内容                                |
| ---------------------------------------------------------------------- | ----------------------------------- |
| [快速开始](https://github.com/shendongjuns/tool-box/wiki/快速开始)     | 环境要求、端口配置、开发模式        |
| [部署](https://github.com/shendongjuns/tool-box/wiki/部署)             | Docker 两种方式、反向代理、环境变量 |
| [升级与备份](https://github.com/shendongjuns/tool-box/wiki/升级与备份) | 数据迁移、自动备份、回滚            |
| [常见问题](https://github.com/shendongjuns/tool-box/wiki/常见问题)     | 忘记密码、SSH 指纹、疑难排查        |
| [免责声明](DISCLAIMER.md)                                              | 使用范围与责任界定                  |
| [更新日志](CHANGELOG.md)                                               | 每个版本改了什么、能不能直接升      |

## 一些边界

**单用户是刻意的。** 没有角色、没有权限组、没有审批流。

**只打包 Windows。** 网页端跨平台，桌面端目前只出 Windows 版。

**本地加密有边界。** 它能挡住「拿到数据库文件」的人；如果攻击者已经能以你的身份运行程序，任何本地加密都挡不住。

## 改点什么

```bash
pnpm lint        # 代码检查
pnpm test        # 测试
pnpm typecheck   # 类型检查
```

工具目录在 `packages/contracts/src/tool-catalog.ts`。

## 许可证

MIT —— 可自由使用、修改、分发。

但请注意：**本项目是个人学习作品，作者不对任何使用后果负责**。详见[免责声明](DISCLAIMER.md)。
