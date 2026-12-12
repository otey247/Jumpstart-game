# Sogeti anti-style — forbidden patterns, brand-token replacements, detection

This is the catalog that keeps Sogeti UI from drifting into generic pastel enterprise-SaaS, compliance-console, or templated-workflow styling. It is the Sogeti-adapted, self-contained version of the standalone `ui-anti-style-enforcer` skill — read it whenever you generate, edit, or review a Sogeti interface (production code or a throwaway mock).

It is enforced two ways: deterministically by `scripts/check-ui-anti-style.mjs` (the hard gate), and by your own re-scan against this catalog before you finalize. It complements `_adherence.oxlintrc.json`, which governs *token discipline* (raw hex, raw px, non-Ubuntu fonts, component props); this file governs *visual patterns* a token rule cannot see.

## Core principle

Carry hierarchy and meaning through **layout, spacing, typography, contrast, scale, iconography, component structure, and intentional elevation** — the things the Sogeti system is built from. Do not carry ordinary meaning through pale tinted fills, thin colored borders, callout boxes, translucent cards, or decorative chips. The brand is restrained: white and Cool Grey surfaces, Dark Blue ink, Capgemini Blue for primary action, Light Blue for active and focus states, and Cool Tech Red reserved for a single key CTA. Color is a high-signal accent on a neutral base, never the structural fill of ordinary cards, buttons, labels, or sections.

This is not "no color" or "no tints." Sogeti ships a restrained tinted `<Badge>` and a pill-shaped `<Tag>`. The rule is about *ad-hoc* pastel/rail/chip styling that makes a screen read as a template. When you need status or a label, use the brand components below — do not hand-roll tinted divs.

---

## Banned pattern families

The eight tells, each cross-referenced to where `readme.md` already states the rule. Never generate or preserve these.

1. **Pastel semantic containers.** Cards/tiles/boxes carrying meaning through a pale tinted fill (green "approved" card, amber "warning" box, blue "info" panel, pale "needs review" tile). Meaning rides on soft fill instead of hierarchy → reads as a status dashboard. *(readme → Cards / surfaces: neutral white or Cool Grey with a subtle border or a low-contrast cool shadow.)*

2. **Colored accent borders and rails.** A thin colored edge as the meaning carrier — left/right/top/bottom stripe, category-colored card border, status edge highlight. The same tell as a pastel fill in thinner form. *(readme → Cards / surfaces: "Do not use ad-hoc pastel fills, colored rails, or a different tint for every card"; the `<Card>` component enforces this.)* On a slide the same tell shows up as a full-height bar down one edge or a different colored top border on each column.

3. **Tinted outline buttons.** Buttons filled or outlined with a soft semantic tint (pale-green "Approve", soft-red "Reject", light-blue "Review"). Actions lose priority and read as status chrome. *(readme → Hover / press: primary darkens and does not scale; secondary may pick up a faint blue surface.)*

4. **Callout and admonition styling.** "Note:" / "Important:" / "Warning:" / "Tip:" boxes with a tinted background; Confluence/docs-style note panels. Documentation chrome dropped onto a product surface.

5. **Translucent or alpha-fill tinted surfaces.** Semi-transparent colored cards/panels (`rgba(34,197,94,0.08)`, `bg-blue-500/10`, frosted semantic status cards). The pastel-semantics tell expressed through opacity. *(readme → Transparency / blur: sparingly over imagery for legibility; "The source does not justify glassmorphism as a general surface treatment.")*

6. **Decorative pills and chips.** Rounded, tinted, often uppercase capsules used as ad-hoc labels or status — `APPROVED` pill, `HIGH RISK` chip, a tinted chip in every card (chip soup). *(readme → Corner radii: "Avoid all-purpose pill geometry except for intentional tags or avatars.")* Use `<Badge>` / `<Tag>` instead (see exceptions).

7. **Generic enterprise workflow styling.** The stock compliance/governance-console / approval-queue / Jira-status-card / templated-review look. Reads as a template, not a considered product. Enterprise apps are fine; the stock-template look is the problem.

8. **Narrow fixed-width dashboard layouts.** A dense workflow trapped in a small centered column on a wide screen (`max-width: 760px` / `max-w-3xl` + `mx-auto` around a dashboard). Wastes available width and signals a template. *(`tokens/spacing.css` → `--container-max: 1200px`.)* Narrow `--container-narrow` (760px) is correct for article reading, settings forms, auth pages, and focused writing — not dashboards.

---

## Brand-token replacements

Every fix preserves the original meaning and emphasis, and uses Sogeti tokens (`tokens/colors.css`, `tokens/spacing.css`). Prefer the design-system React components (`<Button>`, `<Card>`, `<Badge>`, `<Tag>`, `<StatCard>`, `<Input>`) over hand-rolled markup — they already encode these rules.

**Surfaces & borders.** `background: var(--surface-card)` (white) or `var(--surface-muted)` (Cool Grey); `border: 1px solid var(--border-subtle)`; elevation via `var(--shadow-sm)` / `var(--shadow-md)` — a subtle border *or* a soft shadow, not both heavy. Active/selected emphasis is a 2px `var(--border-brand)` (Capgemini Blue) or Light Blue border, not a thick rail.

**Buttons.** Solid primary `var(--action-primary)` (Capgemini Blue), darkening to `var(--action-primary-hover)` on hover — never scale. Secondary = blue outline; ghost = low-emphasis with a faint blue hover fill; accent = `var(--action-accent)` (Cool Tech Red), reserved for one key CTA per view. Destructive uses `var(--status-error)` only for genuinely destructive actions.

```jsx
// Sogeti components already encode the rules:
<Button variant="primary">Continue</Button>
<Button variant="secondary">Cancel</Button>
<Button variant="accent">Start your project</Button>   {/* one per view */}
```

**Cards & panels.** Use `<Card>`. Hierarchy comes from the heading (`var(--text-strong)`, Ubuntu), supporting copy (`var(--text-body)`), spacing, and an action — never a tinted fill or a colored rail.

```jsx
// before: <div className="rounded-xl border-l-4 border-green-500 bg-green-50 p-4">…</div>
<Card>
  <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", gap:"var(--space-5)" }}>
    <div>
      <h3 style={{ font:"var(--fw-bold) var(--fs-h4)/1.3 var(--font-heading)", color:"var(--text-strong)" }}>Approved</h3>
      <p style={{ marginTop:"var(--space-1)", color:"var(--text-body)", fontSize:"var(--fs-body-sm)" }}>This item is ready.</p>
    </div>
    <i data-lucide="check" style={{ color:"var(--sg-blue)" }} />
  </div>
</Card>
```

**Status & labels — use the brand components.** For status, use `<Badge>` (small uppercase tinted pill, the *sanctioned* restrained tint); for categories/filters, use `<Tag>` (soft pill). For ordinary metadata, plain text or a neutral dot + label beats any chip. Never hand-roll a `bg-*-50 … rounded-full … uppercase` capsule.

```jsx
// before: <span className="rounded-full bg-blue-100 px-2 py-1 text-xs uppercase text-blue-700">In Review</span>
<Badge tone="info">In review</Badge>
// or, inline metadata:
<span style={{ display:"inline-flex", alignItems:"center", gap:"var(--space-2)", color:"var(--text-muted)", fontSize:"var(--fs-body-sm)" }}>
  <i data-lucide="clock" /> In review
</span>
```

**Status & alerts.** Ordinary status = inline text, icon + label, or a table column. Reserve a high-contrast alert for genuinely critical states: neutral surface, semantic color only on the heading and border.

```jsx
// critical only:
<div style={{ border:"1px solid var(--status-error)", background:"var(--surface-card)", borderRadius:"var(--radius-md)", padding:"var(--space-4)" }}>
  <h3 style={{ color:"var(--status-error)", fontSize:"var(--fs-body-sm)", fontWeight:"var(--fw-bold)" }}>Destructive action</h3>
  <p style={{ marginTop:"var(--space-1)", color:"var(--text-body)", fontSize:"var(--fs-body-sm)" }}>This permanently removes the selected records.</p>
</div>
```

**Callouts.** Demote to plain copy. If it must stand out, use a neutral `<Card>` with a strong heading — not a tinted admonition box.

**Tables.** Use a real table for structured comparison; do not replace it with pastel status cards. Hairline rows with `border-bottom: 1px solid var(--border-subtle)`, status as a column value.

**Layout.** On wide screens use the available width up to `var(--container-max)` (1200px): left nav + main work area + right inspector, main table + side detail panel, or a responsive card grid with real density. Reserve `var(--container-narrow)` (760px) for reading/forms/auth.

---

## Detection rules (for manual review and audits)

These mirror what `scripts/check-ui-anti-style.mjs` flags. Semantic families: `red orange amber yellow lime green emerald teal cyan sky blue indigo violet purple fuchsia pink rose`. Neutral families and the brand's `var(--sg-*)` tokens are allowed.

- **Tinted background:** `bg-{family}-50` / `bg-{family}-100` as a surface fill.
- **Alpha tint:** `bg|border|ring-{family}-{shade}/{5|10|15|20|25}`.
- **Accent rail (Tailwind):** `border-{l|r|t|b}-{family}-{shade}`, or a directional width ≥2 plus a semantic border color on one element (`border-l-4 … border-blue-500`).
- **Accent rail (raw CSS / inline style):** a directional `border-left|right|top|bottom: ≥3px solid …`. The brand's neutral 1px dividers and 2px active-emphasis borders are allowed; a 3px+ directional stripe is the off-brand tell.
- **Decorative pill/chip:** `rounded-full` co-occurring with a tinted fill, or with `uppercase` + `text-xs`.
- **Callout / semantic class names:** `callout admonition note-box notebox status-card approval-card workflow-tile accent-border accent-rail side-rail badge-pill semantic-chip`.
- **Accent rail (positioned block):** a `position: absolute|fixed|sticky` element 3–16px thick that spans the full height or width of its container (`width: 14px; height: 100%`, or `inset: 0 auto 0 0`) with a brand or status color as its background. It is an accent rail even though no `border-*` is involved. Neutral fills such as a grey progress track are left alone.
- **Alpha fill (raw CSS / inline style / JS style object):** a `background` or `background-color` whose color is translucent — `rgba()` / `hsla()` with alpha below 1, the `rgb(… / 8%)` slash form, an 8-digit hex, or `color-mix(…, transparent)`. Use a solid token from the blue or dark-blue ramp instead. Translucent text, borders, and shadows are not fills and are not flagged.
- **Gradient background:** a `linear/radial/conic-gradient` in `background` or `background-image`, or a Tailwind `bg-gradient-to-*` utility. Sogeti gradients live *only* inside photography, Geti renders, and the dimensional icons and illustrations, so this includes a shade that fades a solid field into an image. Seat text on the solid field and put the image in a mask beside it.

- **Selected state that replaces the focus ring (stylesheets):** a rule for a selected, pressed, or current control (`[aria-checked="true"]`, `[aria-pressed="true"]`, `[aria-selected="true"]`, `[aria-expanded="true"]`, `[aria-current]`, `:checked`) that sets a `box-shadow`, with no `:focus-visible` twin that sets one too. The focus ring is a Light Blue outline around a Dark Blue `box-shadow`, and the state rule outranks `:focus-visible`: a selected control that has the keyboard focus would keep only the Light Blue outline, 2.3:1 on white. The twin sets both shadows, for example `box-shadow: inset 0 0 0 2px var(--ink), 0 0 0 2px var(--ink)`. A container that draws the ring for a control inside it (`:has(input:focus-visible)`) needs the same twin for its selected state.

**Warning (listed, does not fail unless `--strict` is passed):**
- **Light Blue text.** A `color` of `var(--sg-light-blue)`, `var(--sg-vibrant)`, `var(--status-info)`, or `#1DB8F2`. The surface under a piece of text is usually set on an ancestor the gate cannot see, so it asks you to confirm the text sits on Dark Blue. It stays quiet when the same rule also sets a Dark Blue background. See the contrast section below.

**Judgment flags (not in the gate — review by eye):**
- **Contrast in general.** The gate does not measure contrast ratios; the Light Blue warning is the only contrast check it makes.
- **Narrow dashboard.** `max-width: 760px` / `max-w-3xl` + `mx-auto` is a flag only around a dashboard or dense workbench.

---

## Sogeti exceptions (color and shape as structure)

Allowed, and not flagged:
- **`<Badge>` and `<Tag>`** — the sanctioned restrained tinted/pill components for status and categories. Pill radius (`999px`) is brand-correct on tags and avatars.
- **Cool Tech Red** as a single key CTA per view (`var(--action-accent)`), key stat, or illustration platform — not as a card fill.
- **The 2026 infographic palette** (teal, amber, coral, lilac, deep teal, orange, dark red, violet, charcoal) as accents inside charts and visuals only — the source limits these to smaller visual elements within visuals.
- **Capgemini Blue or Light Blue** for active/selected/focus state (2px border, `var(--focus-ring)`).
- **Status colors** (`--status-success|warning|error|info`) on a heading, border, icon, or dot for a genuinely high-signal moment — not as the pastel fill of an ordinary card.
- **A light translucent overlay** on photography where text sits on the photo (used sparingly, per readme).

If you use color as structure outside these, say why.

## Contrast: where each brand color can carry text

| Text color | On white | On Cool Grey | On Capgemini Blue | On Dark Blue |
|---|---|---|---|---|
| Dark Blue `#121A38` | 17.1:1 | 15.7:1 | 2.4:1 | — |
| Capgemini Blue `#0058AB` | 7.0:1 | 6.5:1 | — | 2.4:1 |
| Light Blue `#1DB8F2` | 2.3:1 | 2.1:1 | 3.1:1 | 7.5:1 |
| Cool Tech Red `#F53B53` | 3.7:1 | 3.4:1 | 1.9:1 | 4.6:1 |
| White | — | — | 7.0:1 | 17.1:1 |

**Light Blue carries text only on Dark Blue.** On white, Cool Grey, or Capgemini Blue it fails 4.5:1, and on the two light surfaces it fails the 3:1 large-text floor as well, so an eyebrow, a numeral, or a link in Light Blue on a light surface is a defect at any size. Use Dark Blue or Capgemini Blue there. Light Blue remains correct for focus rings, active borders, fills, and illustration. Cool Tech Red on a light surface is for large display text and campaign punctuation, not body copy. The gate does not measure contrast; check it by eye.

## Legacy colors

Capgemini Blue `#0070AD`, Vibrant Blue `#12ABDB`, and Deep Purple `#2B0A3D` (with the purple ramp and the earlier green and sky infographic colors) remain in `tokens/colors.css` as named compatibility aliases, because existing artwork such as the sail still uses them. They are not part of the 2026 palette: do not reach for them in new work, and do not treat a legacy alias as a way around the rules above.

## Anti-patterns when fixing

Do not overcorrect. These are also failures: stripping a tint without restoring hierarchy (a flat grey box); turning the brand monochrome (it has Capgemini Blue, Light Blue, and Cool Tech Red on purpose); making destructive actions look neutral; hiding state or going icon-only with no text; keeping a chip "because it is small." The goal is intentional, on-brand Sogeti UI — not colorless UI.

## Suppressing a false positive

If a file must legitimately contain a banned string (a docs page quoting a pattern, a generated scaffold like `_ds_bundle.js`, a legacy file pending migration), put a marker near the top: `ui-anti-style:allow`, `@ds-adherence-ignore`, or `sogeti-design:allow`. Prefer fixing over suppressing.

To suppress one finding rather than a whole file, put `sogeti-design:allow-line <reason>` in a comment on the same line or the line above. Use it for the two cases the gate cannot judge: a translucent scrim that seats text on a photograph, and Light Blue text that does sit on Dark Blue. State the reason, and keep the marked line short so the marker does not cover unrelated declarations.

```css
.dark .eyebrow{color:var(--sg-light-blue)} /* sogeti-design:allow-line .dark is the Dark Blue slide */
```

The gate also skips any `evals/fixtures/` directory. Those files are deliberately off-brand inputs for the skill's evals, and a marker inside one would travel into the rewrite and exempt the output the eval is meant to check.
