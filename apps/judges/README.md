# hb-dev 的判定器

hb-dev（<https://hb-dev.abnt.it>）跑在 Workers Free 上，没有 Dynamic Workers，不能现场加载判定器代码。`judges.json` 里的判定器各自编进一个 Worker，按代码的 SHA-256 查找；其余代码部署时会提示加载不了。

判定器源码归各自作者，构建时从正式站判定器广场的公开接口读取并核对 SHA-256，不存放在本仓库。

## 加一个判定器

1. 在 `judges.json` 加一项：`name`、广场里的 `id`、代码的 `sha256`。代码不在广场时用 `url`（固定提交的地址）代替 `id`；要换网页地址或公钥时加 `replace`，`sha256` 按换之前的算。
2. `CLOUDFLARE_ACCOUNT_ID=… node apps/judges/build.mjs --deploy`
3. 在测试站部署同一份代码。

## 第一次部署整个站

判定器绑定 API 的 `JudgeOutbound`，API 又绑定判定器：先去掉 API 配置里的 `JUDGES` 部署一次，再部署判定器，最后按完整配置部署 API。其他 Worker 的顺序是 points、cap、credit、api、web；密钥用 `wrangler deploy --secrets-file` 上传。
