# PsyNova 3.0 前端

Vue 工作区覆盖学生、普通教师、心理教师和学校管理员四类角色。开发需要 Node.js 24.15+ 和 npm。

```sh
npm ci
npm run dev -- --mode test
```

浏览器打开 `http://127.0.0.1:4173`。上面的命令可预览登录页，浏览器测试使用合成数据检查授权后的工作区。要亲自登录，请启动本地后端。可复制 `.env.example` 为 `.env.local`，设置正常开发模式下的接口配置。

真实接口模式要求同源提供 `/api/v1`。本地 Vite 通过 `PSYNOVA_BACKEND_ORIGIN` 代理到回环地址，默认端口为 8088。发版时使用生产构建，并由部署环境提供同源 API。

```sh
npm run typecheck
npm run lint
npm run test:unit
npx playwright install chromium
npm run test:e2e
npm run build
```

默认浏览器测试使用合成数据。需要真实服务或专用测试账号的测试按环境启用。

学生科普文章在系统仓库中由前后端共用。独立前端由仓库的公开导出脚本自动加入同一份文章。

字体、量表和 OCR 的来源见[第三方材料声明](THIRD_PARTY_NOTICES.md)。
