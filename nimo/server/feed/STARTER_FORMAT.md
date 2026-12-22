# Starter pack format for the NimoTavern feed (v1)

One folder, imported on the server in one go with `node nimo/server/feed/import-starter.mjs <folder>`
(add `--dry-run` to only check it). Running it again updates the same characters, never duplicates them.

```
starter/
  pack.json
  images/<slug>.webp          832x1216 portrait (2:3), WebP, max 1.5 MB
  images/<slug>.thumb.webp    384x561, WebP, max 100 KB
  avatars/<handle>.webp       256x256 square, WebP, max 200 KB
```

`pack.json`:

```json
{
  "format": "nimo-feed-starter/1",
  "creators": [
    { "handle": "moonquill", "displayName": "Moonquill", "bio": "Slow-burn fantasy.", "avatar": "avatars/moonquill.webp" }
  ],
  "characters": [
    {
      "slug": "captain-ysolde",
      "creator": "moonquill",
      "image": "images/captain-ysolde.webp",
      "thumb": "images/captain-ysolde.thumb.webp",
      "tagline": "She owes you a ship. You owe her an explanation.",
      "bio": "Markdown shown to everyone. No spoilers, nothing from the definition the player should discover.",
      "genre": "fantasy",
      "tags": ["pirate", "rivals to lovers", "sea"],
      "style": "anime",
      "mature": false,
      "multiplayer": {
        "enabled": true, "maxPlayers": 4, "modes": ["ordered", "free", "alternate"], "mode": "ordered",
        "timer": 0, "world": "", "note": "Works best with a crew of 3."
      },
      "card": {
        "name": "Captain Ysolde", "description": "...", "personality": "", "scenario": "", "first_mes": "...",
        "mes_example": "", "system_prompt": "", "post_history_instructions": "",
        "alternate_greetings": [], "character_book": null
      }
    }
  ]
}
```

Limits: handle 3-32 `[a-zA-Z0-9_.-]`, displayName 1-40, creator bio 500, slug `[a-z0-9-]` 1-60, tagline 1-140,
bio 1-4000, tags max 8 of 2-24 characters (lowercase), card max 1 MB. `card` is the `data` object of a V2 card.
`character_book` is a V2 character book or null. `timer` is 0, 300, 3600 or 86400 seconds; `maxPlayers` 2-6.

`genre` (exactly one): fantasy, romance, adventure, action, scifi, horror, mystery, drama, comedy, slice-of-life,
supernatural, historical, villain, thriller, comfort, rpg

`style` (exactly one): anime, semi-realistic, realistic, painterly, comic, pixel, 3d, sketch, other

Rules: original characters only (no real people, no existing franchises); every character is clearly an adult;
`mature` stays false for the whole starter pack and pictures are safe for work. Likes, comments, plays and followers
start at zero and can't be set. Starter creators get a small "Starter" label on their profile and can't be logged into.
