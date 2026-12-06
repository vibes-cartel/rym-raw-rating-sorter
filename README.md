# RYM Raw Rating Sorter

RateYourMusic's charts aren't ranked by average rating. RYM uses its own weighting, which favours releases with lots of votes. This userscript adds a small panel above any RYM chart that re-ranks what's on the page by **raw average rating**, using the **exact** vote counts.

![RYM's top songs of all time, re-ranked by raw average: Fishmans' "Long Season" moves up 36 places to #1](screenshots/rym-raw-rating-sorter-top-songs.png)

## What it does

- **Sort by raw average.** When two averages tie, the one with more votes goes first. The big rank number becomes the new rank, with RYM's own rank shown small underneath.
- **Three orders**, from the menu beside Sort:
  - **Raw average**: highest average first.
  - **Biggest gainers**: the releases RYM's weighting holds back most come first.
  - **RYM's order**: back to RYM's own ranking, without reloading the page.
- **▲ / ▼ badges** show how far each release moves compared with RYM's order of the same releases.
- **Filter by votes.** Set a minimum to leave out releases with only a handful of ratings. Add an optional maximum to find lesser-known ones (say, 20 to 500 votes). Before you sort, the panel tells you how many the filter would hide.
- **Exact vote counts** ("/ 2,880") in place of RYM's rounded "/ 3k".
- **Copy the list** as "Artist - Title" lines, ready to paste into a playlist importer such as TuneMyMusic or Soundiiz.
- **Keeps your list for the tab.** Click into a release and come Back, and the chart is still sorted the way you left it.
- **Folds away** to a slim bar when you don't need it.

Tip: RYM shows 40 releases per page by default. Set it to 100 in RYM's chart settings (⚙ above the chart) so there's more to sort. The panel reminds you if it's lower.

## Install

1. Install a userscript manager, such as [Greasemonkey](https://www.greasespot.net/), [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
   - New to userscripts? In Chrome, Edge and other Chromium browsers, go to `chrome://extensions`, click **Details** on your userscript manager and turn on **Allow User Scripts**. Without it, no scripts run. (In older versions, turn on **Developer mode** on that page instead.)
2. Open [`rym-raw-rating-sorter.user.js`](rym-raw-rating-sorter.user.js) and choose **Raw**. Your userscript manager will offer to install it.
3. Open any chart on rateyourmusic.com, for example [the top albums of all time](https://rateyourmusic.com/charts/top/album/all-time/).

Tested with Tampermonkey in Chrome. It uses no manager-specific features, so other managers should work too. If one doesn't, please [open an issue](https://github.com/vibes-cartel/rym-raw-rating-sorter/issues) and say which manager and browser you use.

## Privacy and what it touches

- It runs only on `rateyourmusic.com/charts/` pages, and asks for no special permissions (`@grant none`).
- It makes no requests of its own. It only rearranges the chart page you already have open.
- It keeps your settings (min and max votes, whether the panel is folded) in your browser's local storage, and your sorted list in the tab's session storage, which expires after 12 hours. Nothing is sent anywhere.

## Good to know

- RYM's order isn't wrong, it's just a different question. Raw averages with few votes can be noisy, which is what the minimum-votes filter is for.
- If RYM changes its page layout, the panel will say it couldn't find the ratings rather than reshuffle anything. Please [open an issue](https://github.com/vibes-cartel/rym-raw-rating-sorter/issues) when that happens.
- This is an unofficial script. It isn't made by or affiliated with RateYourMusic or Sonemic.

## Licence

[MIT](LICENSE)
