# Privacy

[繁體中文](privacy.zh-TW.md)

Roommate Rent has no ads, no analytics and no accounts, and it never asks for your email, phone number, address or bank details.

## Who can see your home's data

- **Your roommates.** Everything is shared inside the house, except the anonymous parts below.
- **Anyone with the house link.** The link works like a key: whoever has it can read the house's records. Only share it with roommates. Making changes also needs a personal code, and each roommate has their own.
- **Whoever runs the site.** They can open the database and see everything in it, anonymous ratings included. If that matters to you, host your own copy.

## What is stored

| What | How long |
|---|---|
| Names, rooms, rents, moving dates | Until the house is deleted |
| Chores, bills, messes, days away, overnight guests, notes | Until the house is deleted |
| Ratings, votes and trial-period quotes, with who gave them | Until the house is deleted. Roommates only see the result, and they're never in the export |
| Photos of chores and messes | Deleted once that record is settled |
| Album photos | Until someone deletes them |
| Personal codes | Only a scrambled form (a SHA-256 hash), so they can't be read back |
| Times you enter or leave shared spaces. Only if your house turns this on, which it isn't by default | Exact times: 7 days. Daily totals: until the house is deleted |
| Network addresses of people who log in or create a house, hashed, to stop code guessing | 2 days |
| How much the site is used per day, with nothing about any house | 90 days |

Your phone's browser also keeps your login and a few display settings. The site sets one cookie per house so you stay logged in. It lasts up to 400 days and is removed when you log out.

## What leaves the site

- The page loads a font from Google Fonts, so Google sees the network address of anyone who opens it.
- If the site runs on Cloudflare, traffic goes through Cloudflare, and its request logs are visible to the owner of that Cloudflare account.
- Nothing else is sent to anyone.

## Deleting your data

The owner of a house can propose deleting it under **Settings**. When everyone agrees, the house and all of its records are erased right away. Copies can remain in backups until those expire: 7 days for the daily backups of a self-hosted copy, and 7 days for the history Cloudflare keeps of a database on its free plan.

On the [trial site](https://roommate-rent-trial.roommate-rent.workers.dev/), demo homes are deleted after 7 days, and homes nobody opens for 60 days are deleted automatically.
