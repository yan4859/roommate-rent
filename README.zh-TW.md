# 合租帳本

[English](README.md)

照家事量公平分攤房租。大家照原價繳，多做家事的人下一期少繳，少做的人下一期多繳。

它是一個網頁，室友點連結就能用。不用下載 App、不用註冊、沒有廣告、免費。

<p>
<img src="docs/images/chores-zh.webp" width="32%" alt="家事頁：這期帳單，還有每個人做了多少">
<img src="docs/images/bill-zh.webp" width="32%" alt="帳單點開其中一列看算式">
<img src="docs/images/review-zh.webp" width="32%" alt="確認頁：室友一起估這團髒亂有多少">
</p>

**[馬上試玩](https://roommate-rent-trial.roommate-rent.workers.dev/)**：按「一鍵試玩」，就有一個住了四個人、記了一個月的家。可以換成每一位室友，看看他們看到的畫面。7 天後自動刪除。

## 怎麼算

四個人合租，總租金 10,000 元。每間房 1,000 元，剩下的 6,000 元是公共空間的租金。這個月家裡的家事一共 60 分，所以一分值 100 元，每個人該做 15 分。

| | 做了 | 下期房租 |
|---|---:|---:|
| 小安 | 30 分 | 2,500 − 1,500 ＝ **1,000** |
| 阿哲 | 15 分 | **2,500** |
| 小雨 | 5 分 | 2,500 ＋ 1,000 ＝ **3,500** |
| 阿凱 | 0 分 | 2,500 ＋ 1,500 ＝ **4,000** |

大家合起來多繳的 1,000 元，是沒人做的那些家事的錢。先存進基金，之後誰去做就給誰。

煮飯洗碗、有人弄髒沒收、出門不在家、客人過夜、搬進搬出、意見不合，也都有算法。**[完整的算法看這裡](docs/how-it-works.zh-TW.md)。**

## 我該選哪一種

| | 適合 | 要準備 |
|---|---|---|
| [試用站](https://roommate-rent-trial.roommate-rent.workers.dev/) | 先玩玩看 | 什麼都不用。60 天沒人打開的家會被刪除 |
| [Cloudflare](#自己部署一份) | 大多數的家 | 其中一位室友有 GitHub 和 Cloudflare 帳號，都免費 |
| [樹莓派或 Linux](selfhost/README.zh-TW.md) | 想把資料放在家裡 | 64 位元的樹莓派和一張記憶卡，或一台一直開著的 Linux 機器 |
| [自己的電腦](selfhost/README.zh-TW.md#手動執行) | 在自己的電腦上試 | Node.js 24 以上 |

隨時可以換：在**設定 → 匯出資料**存成檔案，到新的地方匯入。帳單一元都不會變；照片和還沒生效的提案不會跟著搬，每個人要重新領一次個人代碼。

## 自己部署一份

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/yan4859/roommate-rent)

1. 按上面的按鈕，登入 Cloudflare 和 GitHub。
2. 設定全部維持原樣，按 **Deploy**，等幾分鐘。
3. 打開 Cloudflare 給你的網址，建立你們的家，把連結傳給室友。

用的是 Cloudflare 的免費方案，一個家綽綽有餘。萬一用到免費額度的上限，網站會暫停到隔天，不會扣錢。

**更新。** 按鈕會在你的 GitHub 放一份你自己的程式。要換成新版，就打開那一份，按 **Actions → Update → Run workflow**。更新前先匯出一次資料。

<details>
<summary>用終端機部署</summary>

```bash
git clone https://github.com/yan4859/roommate-rent.git
cd roommate-rent
npm install
npx wrangler login
npx wrangler d1 create roommate-rent
npm run deploy
```

`d1 create` 如果問要不要幫你改設定檔，回答不要。之後更新：`git pull`、`npm install`、`npm run deploy`。

</details>

## 常見問題

**有人的登入不見了。** 打開家的連結，選「我忘了代碼」申請一組新的。其他室友過半數同意之後再等 3 天，這段時間本人可以擋下來。

**有人不想用怎麼辦？** 他可以不加入：把他每個月付的租金從總額扣掉，剩下的由加入的人分。加入了卻不登記的人，就算沒做，每一期照樣準時結算。

**有人不繳錢怎麼辦？** 畫面會顯示付房東還差多少，其他人可以自願先墊，他之後繳的錢先還給墊的人。

**有人作弊怎麼辦？** 家事會匿名評分；登記「為誰做」的事，付錢的人可以反對；所有紀錄全家都看得到。但它擋不住存心說謊的人，所以適合基本上互相信任的室友。

**可以用哪種貨幣？** 都可以，金額就是整數。中文畫面會寫「元」，英文畫面沒有單位。

**有哪些語言？** 繁體中文和英文，跟著手機的語言走。

## 限制

- 它只算出誰該繳多少，不會幫你轉帳，也不會幫你討債。
- 只算房租，不含水、電、瓦斯、網路。
- 不適合每個人各自跟房東簽約的分租套房。
- 手機通知要自己打開，網址要是 https；iPhone 還要先加到主畫面。不能用的話，有按鈕可以複製提醒，貼到 LINE 群組。
- 一個家最多 12 個人。

## 隱私

沒有廣告、沒有流量追蹤、不用帳號。架站的人看得到站裡的資料，在意的話就自己架一份。[存了什麼、存多久](docs/privacy.zh-TW.md)。

## 參與

歡迎回報問題和提出想法。**不要把家的連結或個人代碼貼到 issue 裡**，拿到代碼的人就能看到、改動你們家的紀錄。

```bash
npm install
npm start          # http://localhost:8787
npm test           # 每一條規則，兩種資料庫都跑
npm run test:year  # 隨機的家過一整年，每張帳單都要對得起來
```

## 授權

[MIT](LICENSE)
