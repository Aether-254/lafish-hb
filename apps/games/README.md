# hb-dev 自己架的游戏

## kddb（矿洞夺宝）

<https://kddb.hb-dev.abnt.it/v3/>，代码来自 [LeUKi/kddb](https://github.com/LeUKi/kddb) 的固定提交，构建时拉取，不存放在本仓库。

1. 准备密钥文件：JSON，有 `CLAIM_KEY` 和 `TICKET_KEY`。换 `CLAIM_KEY` 时，`apps/judges/judges.json` 里 kddb 的公钥和 `sha256` 也要换。
2. `CLOUDFLARE_ACCOUNT_ID=… node apps/games/kddb/build.mjs --deploy <密钥文件>`
3. 判定器有变化时，再按 `apps/judges/README.md` 部署，并在测试站发布新版。

Minecraft 素材属于 Mojang，由 kddb 自带的脚本在构建时下载，不在本仓库里。
