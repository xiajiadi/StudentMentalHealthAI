# 贡献与公开发布

常规开发在系统仓库完成。接口变更按契约文档核对，前端当前支持的检查见前端说明。

提交前用 `python scripts/public_release.py verify --index` 核对暂存文件，推送前用 `python scripts/public_release.py verify --ref HEAD` 核对提交。新增公开文件时，先审查内容、用途和授权，再在 `release/public-files.json` 登记具体路径。

运行 `git config --local core.hooksPath .githooks` 可启用本仓库的推送检查。GitHub Actions 也会检查公开清单、凭据、前端构建和测试。

用以下命令从已提交源码生成独立前端，目标必须是空目录。该命令使用系统内同一套源码，并复制前端实际运行所需的公共科普目录。

```sh
python scripts/public_release.py export-frontend ../psynova-frontend --ref HEAD
```

内部文档、发布证据、生产配置和真实业务数据应在版本控制公开范围之外保存。
