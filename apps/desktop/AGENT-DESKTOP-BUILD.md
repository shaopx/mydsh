# MyDSH 桌面程序：本机记录与打包步骤

这份说明给其他 agent 使用。仓库是 `https://github.com/shaopx/mydsh`。本地检出在这台 Mac 上是 `/Users/shaopx/data/shaopx/mydsh`。内部 npm 包名仍是 `@deepseek-ai/dsh-*`，不要改这些包名来配合产品名。

公司内网的代理、MITM 证书、内网 npm 仓库和 LLM 网关配置在 `mydocs/公司内网编译运行配置指南.md`。本文只讲编译和打包。两份一起看。

## 这台 Mac 实际做到哪一步

记录时间：2026-11-27。机器是 Apple 芯片（`uname -m` 为 `arm64`），macOS 15.5（24F74）。

| 观察 | 结果 |
| --- | --- |
| Node | `v25.9.0`，路径 `/Users/shaopx/data/homebrew/bin/node`。这个 Homebrew Node 不带 `corepack` |
| 全局 `pnpm` / `corepack` | 不在 `PATH` 里，Homebrew 的 bin 下也没有 |
| 仓库内 pnpm | `node_modules/.bin/pnpm` 存在，版本 `11.28.5`，与根 `package.json` 的 `packageManager` 一致 |
| 依赖 | `node_modules` 已安装，目录时间 2026-11-27 05:40 |
| 桌面运行时缓存 | `apps/desktop/.desktop-build/targets/mac-arm64/runtime/primary-runtime/` 已有 Node `24.21.0`、pnpm `11.28.5`、Python `3.12.14`。Python 包包括 numpy `2.3.5`、pandas `3.0.1`、python-docx、python-pptx、openpyxl、Pillow、lxml、XlsxWriter |
| 下载缓存 | `apps/desktop/.desktop-build/downloads/` 在 2026-11-27 05:52–05:53 写入了一批文件 |
| 开发用 .app | `apps/desktop/.desktop-build/development/Harness Dev.app` 存在。开发窗口的进程名仍是 Harness Dev，不是 MyDSH |
| 安装包 | 没有。`targets/mac-arm64/` 下只有 `runtime/`，没有 `unsigned-artifacts/`，也没有 `apps/desktop/.desktop-build/packaging-runs/` |

更早一次在本机执行 `pnpm` 和 `corepack pnpm` 时，两条命令都是 `command not found`，未签名检查没有跑起来。不要在这台机器上寻找已经打好的 DMG 或 EXE。

本机继续打包时，先把 Homebrew 的 Node 放进 `PATH`，再用仓库里的 pnpm，不要再找全局 `corepack`：

```sh
export PATH="/Users/shaopx/data/homebrew/bin:$PATH"
cd /Users/shaopx/data/shaopx/mydsh
node -v
node_modules/.bin/pnpm -v
node_modules/.bin/pnpm run package:desktop:mac:arm64:unsigned -- --check
```

`--check` 退出码为 0 之后，去掉 `-- --check` 才打 DMG。下面各节是任何一台机器都要遵守的步骤；本机只是把 pnpm 换成 `node_modules/.bin/pnpm`。

## 不能做的事

- 不能交叉编译。Mac 安装包只能在 Mac 上打，Windows 安装包只能在 Windows x64 上打。Linux 和 WSL 打不出这里的安装包。
- Apple 芯片用 `mac:arm64`。Intel Mac 用 `mac:x64`。在 Apple 芯片上打 Intel 包还要已安装 Rosetta。
- 不要运行不带 `:unsigned` 的 `package:desktop:mac:*` 或 `package:desktop:win:x64`。那些命令要 Apple 公证或 Windows 硬件签名证书。
- 不要把 API key、证书、PIN，或 Git 远程地址里的令牌写进仓库或回报。
- `apps/desktop/.desktop-build/`、`apps/desktop/.env.windows`、`apps/desktop/.env.macos` 都被 Git 忽略。不要提交它们。

打包过程不登录 DeepSeek 账号，也不调用在线模型。安装后的数据目录是 `~/.mydsh`（`packages/util/home-paths` 里的 `DSH_HOME_DIR_NAME`）。开发窗口不写这个目录。

## 每台新机器

1. 安装 Node.js 24.9.0 或更新版本。本机用的是 25.9.0，满足 `engines.node`。
2. 使用 pnpm `11.28.5`。官方 Node 安装包可以：

```sh
corepack enable
corepack prepare pnpm@11.28.5 --activate
pnpm -v
```

`pnpm -v` 必须是 `11.28.5`。Homebrew 的 Node 若没有 `corepack`，就单独安装这个版本的 pnpm，或在已经执行过安装的检出里使用 `node_modules/.bin/pnpm`。

3. Git 2.26 或更新版本。
4. 能访问 `registry.npmjs.org`、GitHub Releases 和 `nodejs.org`。第一次打包会下载 Electron、独立的 Node 24 和 Python 运行时。需要代理时，在同一个终端设置 `HTTPS_PROXY` 和 `HTTP_PROXY`。内网仓库用环境变量 `DSH_DESKTOP_NPM_REGISTRY`，不要改 `pnpm-lock.yaml`。公司内网的具体地址见 `mydocs/公司内网编译运行配置指南.md`。
5. 源码放在本机文件系统。Windows 不要从 WSL 的 Linux 目录编译。

```sh
git clone https://github.com/shaopx/mydsh.git
cd mydsh
pnpm install --frozen-lockfile
```

## 先选路径

都在仓库根目录执行。

| 目的 | 命令 | 结果 |
| --- | --- | --- |
| 看窗口，不产出安装包 | `pnpm run dev:desktop` | 开发用 Electron 窗口 |
| 已编译过，只再开窗口 | `pnpm run start:desktop` | 不重新编译 |
| 检查能否打包 | 对应 `package:desktop:*:unsigned -- --check` | 不下载完整安装包内容，退出码 0 再打包 |
| 可拷走的安装包 | 去掉 `--check` 的同一条命令 | Mac 得到 DMG，Windows 得到 EXE |

`dev:desktop` 的数据在 `apps/desktop/.desktop-build/development/home`，不写入 `~/.mydsh`。设置 `DSH_HOME` 只换掉这个开发目录。本机已经生成的开发包名称是 `Harness Dev.app`，可执行文件是 `HarnessDev`。这是开发壳，不是安装包里的 MyDSH。

## Mac 未签名 DMG

确认芯片：

```sh
uname -m
```

Apple 芯片：

```sh
pnpm run package:desktop:mac:arm64:unsigned -- --check
pnpm run package:desktop:mac:arm64:unsigned
```

Intel：

```sh
pnpm run package:desktop:mac:x64:unsigned -- --check
pnpm run package:desktop:mac:x64:unsigned
```

未签名 Mac 命令不读 `apps/desktop/.env.macos`，也不继承终端里的发布用环境变量。应用标识被固定成 `com.deepseek.harness`（`apps/desktop/scripts/desktop-package-environment.mjs` 的 `localMacOSPackageEnvironment`）。不需要 Apple 账号、证书或更新服务器。Electron 做本机临时签名，DMG 本身不签名。这个包不放入 Computer Use 辅助程序。

当前源码里有三处名字不一致。打包结束后以目录里真实出现的文件为准，不要只相信命令最后打印的路径：

| 位置 | 当前写的名字 |
| --- | --- |
| `apps/desktop/scripts/electron-builder-config.mjs` 的 `productName` | `MyDSH` |
| 同文件的 `artifactName` | `mydsh-${version}-${os}-${arch}-unsigned.${ext}` |
| `apps/desktop/scripts/package-target.ts` 成功时打印的 `DMG:` | 仍拼接 `deepseek-harness-<版本>-mac-<arch>-unsigned.dmg` |
| `apps/desktop/scripts/smoke-packaged-runtime.ts` 在 Mac 上找的包 | `DeepSeek Harness.app`，可执行文件 `DeepSeek Harness` |

因此预期文件在：

```text
apps/desktop/.desktop-build/targets/mac-arm64/unsigned-artifacts/
apps/desktop/.desktop-build/targets/mac-x64/unsigned-artifacts/
```

写这份说明时，根 `package.json` 的 `version` 是 `0.2.2-rc.5`。若 electron-builder 使用上面的 `artifactName`，文件名是 `mydsh-0.2.2-rc.5-mac-arm64-unsigned.dmg`（Intel 把 `arm64` 换成 `x64`）。若命令按旧名字打印 `DMG:`，而该路径不存在，列出 `unsigned-artifacts` 目录。

冒烟脚本仍按旧的 `DeepSeek Harness.app` 查找。如果打包在冒烟阶段失败，先看 `unsigned-artifacts` 里实际的 `.app` 名字是 `MyDSH.app` 还是 `DeepSeek Harness.app`，再看 `apps/desktop/.desktop-build/packaging-runs/` 里这一次的 `stderr.log` 和 `events.jsonl`。不要改用带公证的命令绕过。

打开未公证应用时，到「系统设置 → 隐私与安全性」允许，或在 Finder 里按住 Control 再选择打开。

成功时命令还会打印 `DESKTOP_PACKAGING_RECORD`，后面是 `apps/desktop/.desktop-build/packaging-runs/<某次运行>/`。其中 `result.json` 表示这次完成状态已经写下。没有 `result.json` 就不要把该目录当成成功的安装包。

## Windows 未签名 EXE

必须是 Windows x64。PowerShell：

```powershell
node -v
pnpm -v
[Environment]::Is64BitOperatingSystem
```

第三行必须是 `True`。

同一个终端里还要有：

- Git
- PowerShell 7，命令名是 `pwsh`
- `tar`。检查会真的打一个小 tar 包
- Python。`python` 不在 `PATH` 时，把 `PYTHON` 设为 `python.exe` 的绝对路径
- Visual Studio「使用 C++ 的桌面开发」，组件 `Microsoft.VisualStudio.Component.VC.Tools.x86.x64`，以及 Windows SDK。检查通过 `vswhere` 确认

创建 Git 忽略的 `apps/desktop/.env.windows`，UTF-8。未签名 Windows 仍然要读强制更新字段；留空会在检查阶段失败。这些地址只用于配置校验，未签名命令不会上传更新，也不读证书和 PIN：

```text
DSH_DESKTOP_APP_ID=com.mydsh.desktop
DSH_DESKTOP_AUTO_UPDATE_ENV=test
DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN=https://updates.example.com
DSH_DESKTOP_MANDATORY_UPDATE_CONFIG={"allowedAuthOrigins":["https://login.example.com"]}
```

`DSH_DESKTOP_APP_ID` 至少两段，形如反向域名。两个网址必须是 `https://` 开头，没有用户名、密码、路径、问号或井号。省略 `DSH_DESKTOP_AUTO_UPDATE_ENV` 时代码按 `test` 处理，所以测试源和 `allowedAuthOrigins` 仍然必填。模板里其余证书字段留空。

```powershell
pnpm run package:desktop:win:x64:unsigned -- --check
pnpm run package:desktop:win:x64:unsigned
```

产物目录：

```text
apps\desktop\.desktop-build\targets\win-x64\unsigned-artifacts\
```

`artifactName` 对应的文件名是 `mydsh-<版本>-win-x64-unsigned.exe`。冒烟在 Windows 上找的可执行文件是 `MyDSH.exe`，与 `productName` 一致。安装后开始菜单和进程名是 MyDSH。Windows 可能因没有正式签名而显示 SmartScreen。

公司内网还要在同一个终端加上代理和内网 registry，见 `mydocs/公司内网编译运行配置指南.md` 第 2 节。那份指南第 2.3 节写「其余更新源字段可留空」；按当前 `validateDesktopPackageEnvironment`，Windows 未签名仍会调用 `resolveDesktopPolicyEnvironment`，上面四个字段不能省。

## 命令实际做的事

根脚本 `package:desktop:*` 转到 `apps/desktop/scripts/package-target.ts`。

1. Mac 未签名走 `localMacOSPackageEnvironment`。Windows 读 `apps/desktop/.env.windows`。
2. 校验应用标识、npm registry，以及该平台要求的更新策略。
3. `--check` 到这里再探测 `tar`（Windows 还探测 Visual C++）后退出，并打印 `local configuration and toolchain valid`。它不创建 `packaging-runs`。
4. 完整打包创建 `packaging-runs`，然后准备运行时、组装 Electron 应用、做运行时冒烟。Mac 未签名只做 DMG，不做 ZIP，不写发布完成记录。
5. 每个目标的中间文件在 `apps/desktop/.desktop-build/targets/<target>/`。Electron 压缩包缓存在 `apps/desktop/.desktop-build/downloads/`，可以留给下一次。

运行时清单在 `targets/<target>/runtime/primary-runtime/runtime.json`。本机这份清单的桌面版本是 `0.2.2-rc.5`，平台 `darwin` / `arm64`。

## 失败时

1. 看退出码和终端最后几十行。
2. 打开 `DESKTOP_PACKAGING_RECORD` 指向的目录；没有这行时，看 `apps/desktop/.desktop-build/packaging-runs/` 里最新一次的 `stderr.log` 和 `events.jsonl`。
3. 依赖下载失败时检查 npm、GitHub Releases、nodejs.org，或代理和 `DSH_DESKTOP_NPM_REGISTRY`。
4. `pnpm` 或 `corepack` 找不到时，先用 `node -v` 确认 Node，再按上一节安装 pnpm `11.28.5`。本机用 `node_modules/.bin/pnpm`。
5. Mac 报找不到 `DeepSeek Harness.app` 时，按上一节的名字不一致处理，先列出 `unsigned-artifacts`。
6. Windows 报 Visual C++ 或 `vswhere` 时，装好组件后新开终端再跑 `--check`。

## 做完后回报

只写实际看到的内容：

- 操作系统，以及 `uname -m` 或 Windows 是否 64 位
- `node -v`、`pnpm -v`，以及 pnpm 是全局的还是 `node_modules/.bin/pnpm`
- 完整命令和退出码
- `unsigned-artifacts` 里的真实文件名。若打印了 `DMG:`，一并抄上，并说明该路径是否存在
- 开发窗口是否出现
- 失败时的最后错误，以及对应 `packaging-runs` 目录名

不要回报密钥、证书或带令牌的 Git 地址。
