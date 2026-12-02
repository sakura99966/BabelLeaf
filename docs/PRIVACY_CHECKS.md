# 仓库与 Windows 候选包隐私检查

本规则适用于 BabelLeaf 的提交、PR、CI 工件和发布。原始日志、真实书籍、截图、翻译/API 配置、设备信息和本地验收记录留在本机；不要把它们复制到仓库或公开问题。保留上游许可与必要署名。

## 提交和推送

1. 从 [GitHub 邮箱设置](https://github.com/settings/emails) 获取自己的 `noreply` 地址。使用仓库级 `git config --local user.email` 配置，不改全局身份。创建或刷新公开 PR 前，请启用账号邮箱隐私及阻止命令行推送个人邮箱。本地匿名提交不代表 GitHub 自动生成的 PR 测试合并对象或网页合并也使用匿名身份；远端隐私检查拦截身份时，先核对账号设置，不要忽略该失败。[设置说明](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address)
2. 照常安装锁定依赖以启用 Husky。在提交前人工审查 `git diff --cached --name-status` 及 `git diff --cached`，通过 `node scripts/privacy/git-gate.mjs staged` 复核实际暂存对象。钩子在格式化前后都检查，另外检查提交说明。检查只报类别和条目序号，不回显可疑内容；在本地用暂存文件列表定位。
3. 预推送钩子对实际目标远端已存在的引用求差集，检查本次新增的每个 Git 提交及其作者、提交者、提交说明、文件，以及新的附注标签及其创建者。不能只检查最终工作树：后续删除不会移除中间提交里的值。受保护主线的必需 CI 检查也复核引入范围。GitHub 已收到 PR 分支后才会运行 CI，所以不能用它代替预推送检查，也不要绕过钩子。
4. 新增或修改的二进制样本、超限文件、子模块引用默认阻断。优先提供生成脚本和小型合成样本；确需公开不可直接扫描的对象时，先建立按路径和精确哈希约束的审查规则，再核查解包内容、元数据和许可，不放行整个目录或文件类型。非公开 `.env`、日志和数据不属于例外。

本地回归：`node --test scripts/privacy/privacy.test.mjs`。检测是防疏漏措施，不是任意编码秘密、所有个人信息或公开截图的检测保证。不要把真实秘密拿来试验。涉及非公开凭证时，先在供应商处失效或轮换，再按单独授权处理已发布内容。

## Windows 构建和可上传文件

- 使用锁定依赖和干净托管运行器生成公开候选。受支持的 Windows 安装包命令会通过参数数组对工作区、Cargo/Rustup、输出及用户/临时目录执行 [Rust 路径重映射](https://doc.rust-lang.org/rustc/remap-source-paths.html)，并让 [MSVC CodeView](https://learn.microsoft.com/en-us/cpp/build/reference/pdbaltpath-use-alternate-pdb-path?view=msvc-170) 仅记录 PDB 文件名。这不能代替成品检查，也不意味着可上传 PDB、Cargo 输出或原始日志。
- 压缩嵌入前扫描完整前端输出。已审查的 SimpleCC、Jieba、Tesseract 与 Turso 运行时 WASM 使用精确输入/输出哈希约束的等长 Data 段路径脱敏；处理公开副本和 Webpack 生成的模块。若锁定依赖升级后出现未知构建路径，先从干净源码重建或重新验证精确变换，禁止跳过。保留外部上游授权、署名和原始版本来源；不修改外部仓库中的历史二进制。
- 浏览器分块也不能包含构建机文件 URL。转换精确锁定的 PDF.js（依赖入口和应用内副本）与 ZIP 模块中会被 Webpack 展开为源文件绝对路径的写法；Node 侧及直接加载的原始模块保持原行为。扫描同时覆盖 URL 编码的路径。公开的失败日志只记录来源类别，不回显匹配值。
- 使用全功能 7-Zip（支持 NSIS），对拟上传的同一安装包及同包安装后留存的 EXE 执行 `node scripts/privacy/windows-package.mjs <installer> <verified-exe> <7z-executable> <new-report.json>`。检查 NSIS 八个允许的成员、内外字节、普通及 UTF-16 路径、第一方 PE 的调试目录。外层、完整成员和程序均记录 SHA-256；主程序必须与同包实际安装所得 EXE 一致。若安装清单变化，先审查各新成员及其来源再修改允许清单。
- 仅做本地静态诊断时，可传入裸构建 EXE 并在命令末尾加 `--bare-build`。该报告不会被公开候选流程接受，也不能替代安装验证。
- 公共 CI 候选只保留安装包、已核对的主程序、严格 SBOM、运行时资源清单、包隐私检查和精确哈希收据，以及类型化的安装、启动、性能、卸载和数据保留摘要。原始报告保留在受控验证环境，不附到公开工件；错误只报告失败阶段。`candidate-inventory.json` 绑定源码、构建和上传内容，正式发布前对拟上传文件重验哈希与清单。
- 新检查不会改变已公开的 Git 对象、预发布或已下载的副本。历史 `v0.4.4`、`v0.4.5` 安装包不应继续作为分发候选。旧资产处理和历史改写需要单独的维护授权和后续验证；仅修改本地邮箱不能删除历史身份。
