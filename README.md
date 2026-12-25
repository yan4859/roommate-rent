# Roommate Rent

[繁體中文](README.zh-TW.md)

Split rent fairly by chores. Everyone pays the normal rent, then whoever did more chores pays less next period, and whoever did less pays more.

It's a web page your roommates open from a link. No app to install, no sign-up, no ads, free.

<p>
<img src="docs/images/chores-en.webp" width="32%" alt="Chores page: your bill, and how much each roommate has done">
<img src="docs/images/bill-en.webp" width="32%" alt="Bill with the math for one line opened">
<img src="docs/images/review-en.webp" width="32%" alt="Review page: roommates estimate how big a mess is">
</p>

**[Try it now](https://roommate-rent-trial.roommate-rent.workers.dev/)**: tap "Open a demo home" to get a home with four roommates and a month of records. You can switch between them and see everyone's side. It deletes itself after 7 days.

## How it works

Four people share a place for 10,000 a month. Bedrooms are 1,000 each, so the shared space costs 6,000. The home needed 60 points of chores this month, which makes one point worth 100. Each person's share is 15 points.

| | Did | Next rent |
|---|---:|---:|
| Ann | 30 points | 2,500 − 1,500 = **1,000** |
| Ben | 15 points | **2,500** |
| Chloe | 5 points | 2,500 + 1,000 = **3,500** |
| Dan | 0 points | 2,500 + 1,500 = **4,000** |

The extra 1,000 they pay together is for the chores nobody did. It's kept in a fund for whoever does them later.

It also handles cooking and dishes, messes someone left behind, days away, overnight guests, people moving in and out, and disagreements. **[Read how all of it is worked out](docs/how-it-works.md).**

## Which way should I run it?

| | Good for | You need |
|---|---|---|
| [Trial site](https://roommate-rent-trial.roommate-rent.workers.dev/) | Looking around | Nothing. Homes nobody opens for 60 days are deleted |
| [Cloudflare](#deploy-your-own) | Most homes | One roommate with free GitHub and Cloudflare accounts |
| [Raspberry Pi or Linux](selfhost/README.md) | Keeping your data at home | A 64-bit Raspberry Pi and a card, or a Linux machine that stays on |
| [Any computer](selfhost/README.md#run-it-by-hand) | Trying it on your own machine | Node.js 24 or later |

You can move between them at any time: **Settings → Export data**, then import the file in the new place. Bills stay the same to the last dollar. Photos and proposals that haven't taken effect don't move, and everyone claims a new personal code.

## Deploy your own

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/yan4859/roommate-rent)

1. Press the button and sign in to Cloudflare and GitHub.
2. Keep every setting as it is and press **Deploy**. It takes a few minutes.
3. Open the address Cloudflare gives you, create your house, and send the link to your roommates.

It runs on Cloudflare's free plan, which is far more than one home needs. If a free limit is ever reached, the site pauses until the next day. It doesn't charge you.

**Updating.** The button gives you your own copy of this repository. To get a newer version, open your copy on GitHub, then **Actions → Update → Run workflow**. Export your data first.

<details>
<summary>Deploy from a terminal instead</summary>

```bash
git clone https://github.com/yan4859/roommate-rent.git
cd roommate-rent
npm install
npx wrangler login
npx wrangler d1 create roommate-rent
npm run deploy
```

If `d1 create` offers to edit your configuration file, answer no. To update later, run `git pull`, `npm install` and `npm run deploy`.

</details>

## Questions

**Someone lost their login.** A roommate can open the house link, choose "I forgot my code" and ask for a new one. A majority of the others has to agree, then there's a 3-day wait during which the real person can block it.

**Does it work without everyone taking part?** Yes. A roommate can stay out of it: what they pay comes off the total rent, and the rest is shared by those who joined. Someone who joins but logs nothing counts as having done nothing, and each period still settles on time.

**What if someone doesn't pay?** The page shows how much is missing for the landlord. Others can choose to cover it, and they're repaid first when the money arrives.

**What if someone cheats?** Chores are rated anonymously, and logging something for someone lets that person object. Everything is visible to the whole house. It won't stop someone who is determined to lie, so it works best with people who basically trust each other.

**Which currency?** Any. Amounts are plain whole numbers with no symbol.

**Which languages?** English and Traditional Chinese. The page follows your phone's language.

## Limits

- It works out who owes what. It doesn't move money or collect debts.
- Rent only. Water, power, gas and internet aren't included.
- It doesn't fit homes where everyone has a separate lease with the landlord.
- Phone notifications are off until you turn them on, and they need an https address. On an iPhone, add the page to your home screen first. Otherwise, a button copies a reminder you can paste into your group chat.
- Up to 12 people per home.

## Privacy

There are no ads, no analytics and no accounts. Whoever runs the site can see the data in it, so host your own copy if that matters to you. [What is stored, and for how long](docs/privacy.md).

## Contributing

Bug reports and ideas are welcome. **Never paste a house link or a personal code into an issue**: anyone with a code can see and change your home's records.

```bash
npm install
npm start          # http://localhost:8787
npm test           # every rule, on both databases
npm run test:year  # random homes living through a whole year; every bill must balance
```

The code comments are in Traditional Chinese. Issues and pull requests in English or Chinese are both fine.

## License

[MIT](LICENSE)
