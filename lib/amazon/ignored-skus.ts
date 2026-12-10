/**
 * Amazon auto-creates `AMZN.GR.<parent>-…` seller SKUs for customer returns
 * that Amazon itself resells. They are not real catalog products — hide them
 * everywhere in the portal and never auto-map them.
 *
 * Temu/TikTok numeric SKU IDs and `SKUID:…` strings also get wrongly stored as
 * `amazon_sku` on some manual mappings — treat those as non-Amazon.
 */

const PREFIX = "AMZN.GR.";

export function isAmazonGeneratedReturnSku(sku: string | null | undefined): boolean {
  return String(sku || "")
    .trim()
    .toUpperCase()
    .startsWith(PREFIX);
}

/** Parent seller SKU when `sku` is an AMZN.GR child, otherwise null. */
export function amazonGeneratedReturnParentSku(sku: string | null | undefined): string | null {
  const raw = String(sku || "").trim();
  if (!raw.toLowerCase().startsWith("amzn.gr.")) return null;
  const rest = raw.slice("amzn.gr.".length);
  const parent = rest.split("-")[0]?.trim();
  return parent || null;
}

/**
 * Values that look like Temu/TikTok marketplace IDs, not Amazon seller SKUs.
 * e.g. `SKUID:1729…`, `69357279381886`.
 */
export function looksLikeChannelMarketplaceSku(sku: string | null | undefined): boolean {
  const raw = String(sku || "").trim();
  if (!raw) return false;
  if (/^SKUID:/i.test(raw)) return true;
  if (/^\d{10,}$/.test(raw)) return true;
  return false;
}
