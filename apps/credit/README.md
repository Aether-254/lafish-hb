# hb-dev 的模拟 LDC

<https://credit.hb-dev.abnt.it>，测试站（<https://hb-dev.abnt.it>）用它代替 LINUX DO Credit。余额都是假的，随便改。接口的状态码、文字和格式照 [linux-do/credit](https://github.com/linux-do/credit)（`7cae014`）写。

| 接口 | 做什么 |
| --- | --- |
| `POST /lpay/distribute` | 商户分发 |
| `GET /epay/api.php` | 查单 |
| `POST /epay/api.php` | 退款 |
| `GET`、`POST /epay/pay/submit.php` | 易支付下单（MD5），跳到 `/paying` 收银台 |

和真的不一样：没有手续费、每日限额和支付密码，到账不用等，不支持 `type=ldcpay`，不会调用 `notify_url`。

每个应用可以选“接口的回复”，用来试每日限额、429、500，以及“钱已经发了但回 500”。

## 怎么保证不碰真的

API 只有在 `APP_ENV=staging`、绑定了 `CREDIT`、并且写了 `MOCK_CREDIT_ORIGIN` 时才用它，请求全部走服务绑定，不经过公网。只配了一半会直接报错，不会退回真的 Credit（`apps/api/src/payments/credit.ts`）。

## 登录

本站没有自己的登录：`/login` 跳到测试站的 `/api/dev/credit`，带一次性 code 回来。

## 部署

`CLOUDFLARE_ACCOUNT_ID=… npx wrangler deploy -c apps/credit/wrangler.jsonc`，要先于 API。测试在 `apps/api/test/mock-credit.test.ts`。
