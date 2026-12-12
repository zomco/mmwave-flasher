# Device illustrations

The maintainer approved the LD2450 style on 2026-12-12. All eleven accepted
radar entries now use antenna-front SVG illustrations in that style.
`imageStatus: reference-concept` distinguishes these drawings from photographs.
Artwork does not change the accepted model roster; LD2451 is not added.

## References and simplifications

Sources are versioned in mmwave-component under `docs/<model>/`.
Page numbers below are PDF page numbers, including cover pages.
The drawings preserve the documented board proportions, antenna layout and
recognizable packages. Tiny components, traces, silkscreen and connectors are
simplified. Relative display scale varies to fit each module into the card.

| Artwork | Reference | Retained features |
| --- | --- | --- |
| `ld2450.svg` | `ld2450/ld2450-说明书 .pdf`, V1.01, p. 6 Fig. 3 | 44 × 15 mm, corner cut-outs, one left / two right paired antenna groups, central diamond package |
| `r60abd1.svg` | `r60abd1/r60abd1-正面.jpg` | Near-square board, four mounting holes, processor at left and small antenna package at upper right; no unverified dimensions |
| `ld2410b.svg` | `ld2410b/ld2410b-说明书.pdf`, p. 7 | 35 × 7 mm narrow board, opposite-end antennas, central package, five holes on right |
| `ld2410c.svg` | `ld2410c/ld2410c-说明书.pdf`, pp. 7–8 | 22 × 16 mm board, rounded top corners, five top holes, paired antennas and lower-center package |
| `ld2420.svg` | `ld2420/ld2420-说明书.pdf`, p. 7 | 20 × 20 mm square, diagonal antenna regions, central package and upper-right holes |
| `ld2452.svg` | `ld2452/ld2452-说明书.pdf`, p. 5 | 42 × 23 mm, four left / two right patches, upper-center diamond package |
| `ld2453.svg` | `ld2453/ld2453-说明书.pdf`, p. 5 | 30 × 7 mm narrow board, one left / two right patches, diamond package and four right holes |
| `ld2454.svg` | `ld2454/ld2454-说明书.pdf`, p. 6 | 34 × 15 mm, edge cut-outs, three paired antenna groups and square package |
| `ld2411s.svg` | `ld2411s/ld2411s-说明书.pdf`, pp. 5, 8 | 27.5 × 27.5 mm, four patches per side, center package, top crystal, five bottom holes; orientation follows installation Fig. 6 |
| `rd03e.svg` | `rd03e/rd03e-规格书.pdf`, V1.0.1, pp. 8–9 | 28 × 24 mm, broad gold antenna fields, four patches per side, central spine and five bottom interfaces |
| `ld2412.svg` | `ld2412/ld2412-说明书.pdf`, pp. 7–8 | 28 × 11 mm, offset square antennas, center package, three left / four right pads |

These are conceptual illustrations, not manufacturing drawings or pin-position
guides. Electrical wiring is specified separately in the catalog using the
manuals' interface tables; no electrical assignments are inferred from artwork.

## Integration

All SVGs use the same `viewBox="0 0 640 480"`, green palette, fine grid,
transparent background and restrained lines as the approved LD2450 illustration.
They are self-contained (no scripts, embedded fonts or network resources).
DevicePicker contains them in the existing 4:3 image box with
`object-fit: contain`. Image failure still falls back to the generic radar icon.
Changing artwork must not change the card's aspect ratio or stretch the PCB.
