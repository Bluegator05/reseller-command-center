<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Reseller Command Center — eBay Listing Rules (Memory)

- **Electronics & GPS Accessory Bundles (`Error 25019` / `LP_Miscat_*`):** Whenever listing an electronic device (GPS navigator, camera, game console, phone, tablet, laptop, headphones, etc.) WITH accessories mentioned in the title (e.g. suction mount, car charger, cables, power cord, cradle, case, controllers, games), ALWAYS include the word **`Bundle`** in the eBay title (within 80 chars). Otherwise eBay's category bot flags it as accessories-only and blocks publishing. Enforced in `src/app/api/ai/listing-studio/route.ts` (prompt + deterministic guard) and auto-healed in `src/lib/ebay.ts` (`publishEbayFixedPriceListing`).
- **eBay REST SKUs:** Always use dashes (`12-3-26`) instead of slashes (`12/3/26`) in SKUs so Listing Studio, Supabase, and eBay Sell Inventory REST API match 1-for-1. Never overwrite an existing `PUBLISHED` eBay offer on SKU collision, and never withdraw an unrelated `PUBLISHED` offer by SKU fallback when `offerOrListingId` does not match.
- **eBay Error Formatting:** Strip HTML tags, decode HTML entities (`&gt;`, `&ldquo;`, `&rdquo;`, etc.), and deduplicate repeated policy messages in `formatFriendlyEbayError` (`src/lib/ebay.ts`).

## Reseller Command Center — Poshmark Community Guidelines (Memory)

- **No Forbidden Engagement / Repost Automation:** NEVER build or enable automated liking, sharing, following, unfollowing, or automated delete-and-repost ("relisting" / "spam reposting") on Poshmark. Cover photo updates MUST always edit existing Poshmark listings in-place, never delete & repost.
- **No Sold-Item Reposting / Zero Cancellations:** NEVER allow `POST /api/extension/jobs` (`action: "create"`) to queue a listing for a single-quantity item that is already `sold` (in `inventory_items` or `marketplace_listings`), and always catch same-channel zombies during Sync Poshmark so orders never have to be cancelled for out-of-stock.
- **Off-Site Transactions & Prohibited Items:** Always sanitize Poshmark titles & descriptions via `sanitizeMarketplaceCopy` (strip external URLs, emails, phone numbers, other marketplace names, and off-platform payment apps like PayPal/Venmo/Zelle/Cash App) and gate prohibited items (hazmat/perfumes/aerosols/nail polish, used cosmetics, medical devices, food, auto parts, bulky appliances, digital goods, >10 lb) via `evaluateMarketplaceCompliance` (`src/lib/marketplace-compliance.ts`).

