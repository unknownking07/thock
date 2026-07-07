# Thock — The Board

The crypto market as a mechanical keyboard. Every key is a coin, sized by weight — hover to read the move, press a key for the full story, and pick your board: each one re-skins the page and clacks like the real thing.

**Live:** https://thock.pages.dev

## What's in it

- **The board** — the top 100 coins as a keycap mosaic, sized by market cap (or by your position, or by how hard they're moving)
- **Six real keyboards** — Keychron, Holy Panda, HHKB, NuPhy, IBM Model M, Razer. Each restyles the whole page and plays its own recorded switch sounds.
- **A timeframe knob** mounted in the board — turn it to scrub 1h / 24h / 7d / 30d
- **Search, watchlist, custom boards** (shareable by link), and a **portfolio** with live P&L, a value sparkline, and price-alert bells
- **Movers** — top gainers and top rekt, sized by the move
- **The Daily** — a 30-second typing test and a market quiz built from the day's coins, with streaks and shareable score cards
- **Make it yours** — keycap colorways (or any hue), liquid-glass finish, backlight modes, ambient market sound, and installable as a PWA
- **Share cards** — turn any coin, your bag, the whole board, or a daily score into a copyable PNG

## Run locally

Zero dependencies, no build step — it's plain HTML/CSS/JS. Serve the folder statically:

```sh
python3 -m http.server 4507
```

then open http://localhost:4507

## Stack & credits

- **Data:** the free [CoinGecko](https://www.coingecko.com) public API, with a localStorage cache and a bundled `data/snapshot.json` fallback for offline/first paint
- **Sound:** real switch recordings from [kbsim](https://github.com/tplai/kbsim) (MIT)
- **Hosting:** Cloudflare Pages; `functions/api/logo.js` is a small CORS image proxy for the share cards

Not financial advice. It's a keyboard.
