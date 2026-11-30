# PsyNova 3.0 校园心育平台

PsyNova 为学校提供组织与账号管理、测评发布、班级进度和专业支持。学生在自己的工作区完成任务，普通教师查看授权班级进度，心理教师处理测评方案、复核和支持事项，学校管理员管理组织与发布流程。

[产品介绍](https://xiajiadi.github.io/StudentMentalHealthAI/) · [线上体验入口](https://psynova.top/login) · [历史版本](https://github.com/xiajiadi/StudentMentalHealthAI/releases)

## 本地预览

使用 Node.js 24.15+ 和 npm。在仓库根目录运行以下命令，然后打开 `http://127.0.0.1:4173`。

```sh
cd 10_frontend
npm ci
npm run dev -- --mode test
```

该命令可打开本地登录页。使用真实接口登录需要本地后端。服务配置、构建和测试说明见[前端文档](10_frontend/README.md)。

## 工程入口

| 内容 | 位置 |
| --- | --- |
| Vue 前端 | [10_frontend](10_frontend/) |
| 后端 API、鉴权与业务逻辑 | [09_backend](09_backend/) |
| 数据库与迁移 | [11_database](11_database/) |
| 接口契约与测试 | [CONTRACTS.md](CONTRACTS.md)、[00_architecture](00_architecture/) |
| 模块索引 | [MODULES.md](MODULES.md) |
| 本地合成环境 | [Windows 演示说明](13_deployment/LOCAL_DEMO.md) |
| 公开发布与安全 | [贡献指南](CONTRIBUTING.md)、[安全说明](SECURITY.md) |

项目级许可证尚待维护者确认。第三方依赖、字体和素材的许可按各自声明执行。
