# Privacy

[繁體中文](privacy.zh-TW.md)

Roommate Rent has no ads, no analytics and no accounts, and it never asks for your email, phone number, address or bank details.

## Who can see your home's data

- **Your roommates.** Once logged in with their personal code, they can see everything in the house except the anonymous parts below.
- **Anyone with an invitation link.** For 7 days they can see the house name, the rent, the empty rooms and the chore rules. They can't see bills, photos or who is away.
- **People who moved out.** Only their own unsettled bills.
- **Anyone with only the house link.** Just the house name and how many people live there. When an unknown device opens it, everyone in the house sees a notice. If the link leaks, you can change it under Settings.
- **Whoever runs the site.** They can open the database and see everything in it, anonymous ratings included. If that matters to you, host your own copy.

## What is stored

| What | How long |
|---|---|
| Names, rooms, rents, moving dates | Until the house is deleted |
| Chores, bills, messes, days away, overnight guests, notes | Until the house is deleted |
| Ratings, votes and trial-period quotes, with who gave them | Until the house is deleted. Roommates only see the result, and they're never in the export |
| Photos of chores and messes | Deleted once that record is settled |
| Album photos | Until someone deletes them |
| Payments: who paid, who received it, how much and when | Until the house is deleted |
| A device number: a random number made by your browser, then hashed, used to spot unknown devices. It isn't a hardware ID | For devices that logged in, until the house is deleted |
| Notices, and records of unknown devices opening the link: time, kind of phone or computer, and rough city (only on sites hosted on Cloudflare) | 7 days |
| The address for phone notifications, only if you turn them on | Until you turn them off or the phone stops accepting them |
| Personal codes | Only a scrambled form (a SHA-256 hash), so they can't be read back |
| Times you enter or leave shared spaces. Only if your house turns this on, which it isn't by default | Exact times: 7 days. Daily totals: until the house is deleted |
| Network addresses of people who log in or create a house, hashed, to stop code guessing | 2 days |
| How much the site is used per day, with nothing about any house | 90 days |

Your phone's browser also keeps your login and a few display settings. The site sets one cookie per house so you stay logged in. It lasts up to 400 days and is removed when you log out.

## What leaves the site

- The page loads a font from Google Fonts, so Google sees the network address of anyone who opens it.
- If the site runs on Cloudflare, traffic goes through Cloudflare, and its request logs are visible to the owner of that Cloudflare account.
- If you turn on phone notifications, they pass through servers run by Apple, Google or Mozilla. They're encrypted, and only say what happened, never an amount.
- A Raspberry Pi or Linux machine with automatic updates on asks GitHub and nodejs.org for new versions every night. It sends nothing about your home.
- Nothing else is sent to anyone.

## Deleting your data

Anyone can propose closing the house under **Settings**, and every roommate has to agree. Once all bills are settled, the house and all of its records can be deleted. You can also all agree to delete it right away without settling. It can't be undone. Copies can remain in backups until those expire: 7 days for the daily backups of a self-hosted copy, and 7 days for the history Cloudflare keeps of a database on its free plan.

On the [trial site](https://roommate-rent-trial.roommate-rent.workers.dev/), demo homes are deleted after 7 days, and homes nobody opens for 60 days are deleted automatically.
