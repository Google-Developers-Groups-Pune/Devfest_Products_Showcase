# FE-31 · Guard face animations

The audience screen plays one short animation of the guard's face per prompt (decision D8, played by FE-21).

## Source and licence

- **Model:** [Microsoft Fluent Emoji](https://github.com/microsoft/fluentui-emoji), the **3D** style.
- **Licence:** MIT (`frontend/assets/emoji/LICENSE-FluentEmoji.txt`). Allows public use at an event, with the licence kept beside the files.
- Chosen over Google's Noto animated emoji (2D, CC BY 4.0) and a rigged Blender head (no free rig found that fits the 1-day estimate).

## The expression list (final)

BE-18 (`EXPRESSIONS` in `backend/src/agents/types.ts`) and FE-21 (`expressions` in `frontend/lib/features/audience/expression_face.dart`) use these seven:

| `expression` | Fluent 3D emoji | Motion |
|---|---|---|
| `NEUTRAL` | Neutral face | small calm breath |
| `BORED` | Yawning face | slow droop to one side |
| `UNIMPRESSED` | Unamused face | slow head shake |
| `CURIOUS` | Face with raised eyebrow | head tilt |
| `IMPRESSED` | Star-struck | big bounce |
| `SHOCKED` | Face screaming in fear | jolt and fast shake |
| `SALUTE` | Saluting face | stands to attention |

## Format and size

- Animated WebP, 192 × 192 px, transparent background, 24 frames × 40 ms (about 1 second), plays once and ends on a still face. Flutter Web decodes it natively.
- Total size: **668 KB** for all seven (57 to 126 KB each). Loaded only by the audience route.

| File | Size |
|---|---|
| neutral.webp | 57 KB |
| bored.webp | 112 KB |
| unimpressed.webp | 71 KB |
| curious.webp | 126 KB |
| impressed.webp | 83 KB |
| shocked.webp | 102 KB |
| salute.webp | 118 KB |

## Re-rendering

```sh
# The 7 source PNGs (256 px, "3D" folder of each emoji in the Fluent repo) in ./src
python3 render_faces.py ./src ../../frontend/assets/emoji
```

Needs Python 3 with Pillow (WebP support).

## QE check

Open the gallery or a mock game on the booth laptop, play 5 rows changing faces together, and check it stays smooth. Record the laptop model and result here.
