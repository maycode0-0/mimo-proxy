# 🧩 MiMo Proxy

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=node.js&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-16a34a)

一个面向 MiMoCode 的轻量 OpenAI 兼容代理。它修补 Chat Completions 流中不完整的 `tool_calls`，同时透明转发 Responses API，让严格的类型校验不再被一个迟到的 `{}` 绊倒。

> 🔧 核心任务很朴素：当上游先发送 `type: "function"`，却把 `function` 对象留到后续 SSE 帧时，代理补上 `function: {}`。

## ✨ 它解决什么问题

部分 OpenAI 兼容路由会先返回这样的流式片段：

```json
{
  "choices": [
    {
      "delta": {
        "tool_calls": [
          {
            "index": 0,
            "type": "function"
          }
        ]
      }
    }
  ]
}
```

MiMoCode 的联合类型校验会报告：

```text
choices[0].delta.tool_calls[0].function
Invalid input: expected object, received undefined

error
Invalid input: expected object, received undefined
```

这不是在要求成功响应同时包含 `function` 和 `error`。校验器只是尝试了两条路：

1. 当作成功响应，缺少 `function`，失败。
2. 当作错误响应，缺少 `error`，也失败。

代理选择修好成功响应：

```json
{
  "index": 0,
  "type": "function",
  "function": {}
}
```

它不会给成功事件添加 `error: null`。MiMoCode 看到 `error` 字段会读取 `error.message`，而 `null.message` 只会把一场类型错误升级成另一场类型错误。软件很擅长内部转岗。🙂

## 🚀 功能

- 🛠️ 为缺失的 `tool_call.function` 补充空对象
- 🧹 从成功事件中移除 `null` 或 `undefined` 的 `error` 哨兵
- 🧯 保留真实上游错误对象、状态码和请求追踪头
- 🌊 正确处理 LF、CRLF、CR、分片 UTF-8 和无结尾空行的 SSE
- 🔀 同时兼容 Chat Completions 与 Responses API
- 📦 支持最大 10MB 请求体，可通过环境变量调整
- ⏱️ 支持上游超时和客户端断开取消
- 🧪 使用 Node.js 内置测试运行器，无额外测试框架

## 🗺️ 请求路径

```text
MiMoCode
   |
   | OpenAI-compatible request
   v
MiMo Proxy  http://127.0.0.1:3000
   |
   | Chat SSE 修补 / Responses 原样透传
   v
RouterTeam  https://cn2.router.team
```

代理接受四种常见路径，避免不同 SDK 对 `baseURL` 的拼接方式打架：

| 本地路径 | 上游路径 | 处理方式 |
| --- | --- | --- |
| `/chat/completions` | `/v1/chat/completions` | 修补 Chat SSE |
| `/v1/chat/completions` | `/v1/chat/completions` | 修补 Chat SSE |
| `/responses` | `/v1/responses` | 原样透传 |
| `/v1/responses` | `/v1/responses` | 原样透传 |

## ⚡ 快速开始

### 环境要求

- Node.js 18 或更高版本
- pnpm 10 或兼容版本
- 可用的 RouterTeam API Key

### 安装

```powershell
git clone git@github.com:maycode0-0/mimo-proxy.git
cd mimo-proxy
pnpm install --frozen-lockfile
```

### 启动

```powershell
pnpm start
```

默认监听：

```text
http://127.0.0.1:3000
```

服务启动后会输出：

```text
Proxy listening on 0.0.0.0:3000
```

## ⚙️ MiMoCode 配置

编辑 `~/.config/mimocode/mimocode.jsonc`：

```jsonc
{
  "$schema": "https://mimo.xiaomi.com/mimocode/config.json",
  "provider": {
    "openai-any-router": {
      "options": {
        "baseURL": "http://127.0.0.1:3000",
        "apiKey": "<YOUR_API_KEY>",
        "model": "gpt-5.6-sol",
        "stream": true
      },
      "models": {
        "gpt-5.6-sol": {
          "name": "GPT-5.6 Sol"
        }
      }
    }
  }
}
```

不要把真实 API Key 写入本仓库、Issue、日志或截图。

## 🎛️ 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `UPSTREAM_URL` | `https://cn2.router.team/v1/chat/completions` | Chat Completions 上游地址 |
| `RESPONSES_UPSTREAM_URL` | 同域名下的 `/v1/responses` | Responses API 上游地址 |
| `UPSTREAM_TIMEOUT_MS` | `90000` | 上游请求超时，单位毫秒 |
| `REQUEST_BODY_LIMIT` | `10mb` | 请求体大小上限 |
| `HOST` | `0.0.0.0` | 服务监听地址 |
| `PORT` | `3000` | 服务监听端口 |

仅供本机使用时，建议限制监听地址：

```powershell
$env:HOST = '127.0.0.1'
pnpm start
```

切换 RouterTeam 入口：

```powershell
$env:UPSTREAM_URL = 'https://ai.router.team/v1/chat/completions'
$env:RESPONSES_UPSTREAM_URL = 'https://ai.router.team/v1/responses'
pnpm start
```

## 🧪 测试

运行语法检查和完整回归测试：

```powershell
pnpm check
```

测试覆盖：

- 非流式错误状态、响应头和正文透传
- 空 `error` 清理与真实错误保留
- 超过 Express 默认 100KB 的请求体
- 分片 CRLF SSE 与最后一个未闭合事件
- Chat 和 Responses 的路径别名
- 无正文的 `204` 响应
- 非 POST 方法拒绝
- 上游断开后的结构化 `502`

## 🔍 常见问题

### `Not Found`

确认运行的是最新代理，并检查 MiMoCode 的 `baseURL` 是否为：

```text
http://127.0.0.1:3000
```

当前版本同时支持带 `/v1` 和不带 `/v1` 的路径。

### `null is not an object (evaluating error.message)`

旧版代理可能向成功事件加入了 `error: null`。更新代码并重启代理，新版会删除空错误哨兵。

### `EADDRINUSE: address already in use`

端口 `3000` 已被其他进程占用。可以停止旧代理，或换一个端口：

```powershell
$env:PORT = '3001'
pnpm start
```

同时把 MiMoCode 的 `baseURL` 改为 `http://127.0.0.1:3001`。

## 🔐 安全提示

- 默认 `HOST=0.0.0.0` 会允许局域网访问，个人电脑建议改成 `127.0.0.1`
- 代理只转发必要请求头，不记录 Authorization 内容
- 不要把服务直接暴露到公网，项目没有身份验证、限流或 TLS 终止
- 使用环境变量配置上游地址，不要在代码中写入 API Key

## 📁 项目结构

```text
.
├── proxy.js             # Express 代理与 SSE 修补逻辑
├── test/
│   └── proxy.test.js    # 本地伪上游回归测试
├── package.json
├── pnpm-lock.yaml
├── LICENSE
└── README.md
```

## 📄 License

本项目基于 [MIT License](LICENSE) 开源。
