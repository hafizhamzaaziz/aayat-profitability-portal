/** Pure unit-economics for the Pricing page. VAT is 20% throughout. */

export const VAT_RATE = 0.2;
export const REFERRAL_RATE = 0.15;
export const DSF_RATE = 0.02;
export const MISC_RATE = 0.02;
export const TEMU_KEEP = 0.85;
export const TEMU_SHIP_DEDUCT = 2;

export type AmazonChannel = "fba" | "fbm";

export type AmazonCalcInput = {
  selling: number;
  fbaFee: number;
  storageShip: number;
  /** Absolute misc override. Null uses 2% of selling. */
  miscOverride: number | null;
  ppcPct: number;
  dealPct: number;
  landing: number;
  channel: AmazonChannel;
};

export type AmazonLine = {
  selling: number;
  afterVat: number;
  sellingVat: number;
  referral: number;
  referralVat: number;
  fbaFee: number;
  fbaVat: number;
  dsf: number;
  dsfVat: number;
  landing: number;
  buyingVat: number;
  ppc: number;
  ppcVat: number;
  storageShip: number;
  misc: number;
  actualVat: number;
  margin: number;
  roi: number | null;
  net: number | null;
};

export type AmazonCalc = {
  base: AmazonLine;
  deal: AmazonLine;
  miscIsDefault: boolean;
};

export type TemuCalcInput = {
  basePrice: number;
  customerShipping: number;
  shipCost: number;
  fulfilment: number;
  landing: number;
  /** Ads as a percent of estimated revenue, same shape as Amazon PPC. */
  adsPct: number;
  dealPct: number;
};

export type TemuLine = {
  basePrice: number;
  customerShipping: number;
  estRev: number;
  exclVat: number;
  sellingVat: number;
  landing: number;
  buyingVat: number;
  shipCost: number;
  shipVat: number;
  fulfilment: number;
  ads: number;
  adsVat: number;
  actualVat: number;
  margin: number;
  roi: number | null;
  net: number | null;
  targetRoas: number | null;
};

export type TemuCalc = {
  listBasePrice: number;
  platformPrice: number;
  base: TemuLine;
  deal: TemuLine;
};

function n(value: number) {
  return Number.isFinite(value) ? value : 0;
}

function ratio(num: number, den: number) {
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  return num / den;
}

function amazonLine(input: {
  selling: number;
  fbaFee: number;
  storageShip: number;
  miscOverride: number | null;
  ppcPct: number;
  landing: number;
  channel: AmazonChannel;
}): AmazonLine {
  const selling = Math.max(0, n(input.selling));
  const afterVat = selling / (1 + VAT_RATE);
  const sellingVat = selling - afterVat;
  const referral = selling * REFERRAL_RATE;
  const referralVat = referral * VAT_RATE;
  const fbaFee = input.channel === "fba" ? Math.max(0, n(input.fbaFee)) : 0;
  const fbaVat = fbaFee * VAT_RATE;
  const dsf = input.channel === "fba" ? DSF_RATE * referral + DSF_RATE * fbaFee : DSF_RATE * referral;
  const dsfVat = dsf * VAT_RATE;
  const landing = Math.max(0, n(input.landing));
  const buyingVat = landing * VAT_RATE;
  const ppc = selling * (Math.max(0, n(input.ppcPct)) / 100);
  const ppcVat = ppc * VAT_RATE;
  const storageShip = Math.max(0, n(input.storageShip));
  const misc = input.miscOverride == null ? selling * MISC_RATE : Math.max(0, n(input.miscOverride));
  const actualVat = sellingVat - buyingVat - referralVat - fbaVat - dsfVat - ppcVat;
  const margin = afterVat - referral - fbaFee - dsf - landing - ppc - storageShip - misc;
  return {
    selling,
    afterVat,
    sellingVat,
    referral,
    referralVat,
    fbaFee,
    fbaVat,
    dsf,
    dsfVat,
    landing,
    buyingVat,
    ppc,
    ppcVat,
    storageShip,
    misc,
    actualVat,
    margin,
    roi: ratio(margin, landing),
    net: ratio(margin, selling),
  };
}

export function calcAmazon(input: AmazonCalcInput): AmazonCalc {
  const dealPct = Math.min(100, Math.max(0, n(input.dealPct)));
  const dealSelling = Math.max(0, n(input.selling)) * (1 - dealPct / 100);
  return {
    miscIsDefault: input.miscOverride == null,
    base: amazonLine(input),
    deal: amazonLine({ ...input, selling: dealSelling }),
  };
}

/** Temu base from a platform price already saved: ((price × 85%) − 2) / 1.2 */
export function temuBasePrice(platformPrice: number) {
  return (Math.max(0, n(platformPrice)) * TEMU_KEEP - TEMU_SHIP_DEDUCT) / (1 + VAT_RATE);
}

/** Platform (list) price implied by the base you enter: (base × 1.2 + 2) / 0.85 */
export function temuPlatformPrice(basePrice: number) {
  return (Math.max(0, n(basePrice)) * (1 + VAT_RATE) + TEMU_SHIP_DEDUCT) / TEMU_KEEP;
}

function temuLine(input: {
  basePrice: number;
  customerShipping: number;
  shipCost: number;
  fulfilment: number;
  landing: number;
  adsPct: number;
}): TemuLine {
  const basePrice = n(input.basePrice);
  const customerShipping = Math.max(0, n(input.customerShipping));
  const sellingVat = (basePrice + customerShipping) * VAT_RATE;
  const estRev = basePrice + customerShipping + sellingVat;
  const exclVat = estRev - sellingVat;
  const landing = Math.max(0, n(input.landing));
  const buyingVat = landing * VAT_RATE;
  const shipCost = Math.max(0, n(input.shipCost));
  const shipVat = shipCost * VAT_RATE;
  const fulfilment = Math.max(0, n(input.fulfilment));
  const ads = estRev * (Math.max(0, n(input.adsPct)) / 100);
  const adsVat = ads * VAT_RATE;
  const actualVat = sellingVat - buyingVat - shipVat - adsVat;
  const margin = exclVat - landing - shipCost - fulfilment - ads;
  const net = ratio(margin, estRev);
  return {
    basePrice,
    customerShipping,
    estRev,
    exclVat,
    sellingVat,
    landing,
    buyingVat,
    shipCost,
    shipVat,
    fulfilment,
    ads,
    adsVat,
    actualVat,
    margin,
    roi: ratio(margin, landing),
    net,
    targetRoas: net == null || net === 0 ? null : 1 / net,
  };
}

export function calcTemu(input: TemuCalcInput): TemuCalc {
  const listBase = Math.max(0, n(input.basePrice));
  const dealPct = Math.min(100, Math.max(0, n(input.dealPct)));
  const shared = {
    customerShipping: input.customerShipping,
    shipCost: input.shipCost,
    fulfilment: input.fulfilment,
    landing: input.landing,
    adsPct: input.adsPct,
  };
  return {
    listBasePrice: listBase,
    platformPrice: temuPlatformPrice(listBase),
    base: temuLine({ ...shared, basePrice: listBase }),
    deal: temuLine({ ...shared, basePrice: listBase * (1 - dealPct / 100) }),
  };
}
