import { ConfigurationValidationInput, validateBuilderConfiguration } from './builderValidationService';

export interface BuilderQuoteLineItem {
  label: string;
  type: 'BASE' | 'VARIANT' | 'DESIGN' | 'PLACEMENT' | 'ADDON' | 'CUSTOM_UPLOAD';
  amount: number;
}

export interface BuilderQuoteResult {
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  basePrice: number;
  variantDelta: number;
  designsTotal: number;
  placementFeesTotal: number;
  addonsTotal: number;
  customUploadsTotal: number;
  breakdown: BuilderQuoteLineItem[];
  validated: Awaited<ReturnType<typeof validateBuilderConfiguration>>;
}

export async function calculateBuilderQuote(input: ConfigurationValidationInput): Promise<BuilderQuoteResult> {
  const validated = await validateBuilderConfiguration(input);
  const { product, variant, config, designs, addons, uploads, normalizedLayers } = validated;
  const quantity = Math.max(1, Number(input.quantity || 1));

  const designMap = new Map(designs.map((d) => [d.id, d]));
  const addonMap = new Map(addons.map((a) => [a.id, a]));
  const uploadMap = new Map(uploads.map((u) => [u.id, u]));

  const basePrice = Number(product.price);
  const variantDelta = Number(variant.additionalPrice);
  const breakdown: BuilderQuoteLineItem[] = [
    { label: product.title, type: 'BASE', amount: basePrice },
  ];

  if (variantDelta !== 0) {
    breakdown.push({
      label: `Size/Color adjustment (${validated.color.name}, ${validated.size.name})`,
      type: 'VARIANT',
      amount: variantDelta,
    });
  }

  let designsTotal = 0;
  let addonsTotal = 0;
  let customUploadsTotal = 0;
  const usedMainSides = new Set<string>();
  const billedSleeveAddons = new Set<number>();

  for (const layer of normalizedLayers) {
    if (layer.layerType === 'DESIGN' && layer.designId) {
      usedMainSides.add(layer.side);
      const design = designMap.get(layer.designId);
      if (design) {
        let price = 0;
        if (design.pricingMode === 'FIXED') {
          price = Number(design.extraPrice);
        }
        designsTotal += price;
        breakdown.push({
          label: `Design: ${design.title} (${layer.side.toLowerCase()})`,
          type: 'DESIGN',
          amount: price,
        });
      }
    } else if (layer.layerType === 'ADDON' && layer.addonId) {
      const addon = addonMap.get(layer.addonId);
      if (addon) {
        const isSleeve = layer.placementKey === 'left_sleeve' || layer.placementKey === 'right_sleeve';
        if (isSleeve) {
          // Left & Right sleeves applied together are billed ONCE at the single add-on price
          if (billedSleeveAddons.has(addon.id)) continue;
          billedSleeveAddons.add(addon.id);
          const price = Number(addon.price);
          addonsTotal += price;
          const hasBoth =
            normalizedLayers.some((x) => x.addonId === addon.id && x.placementKey === 'left_sleeve') &&
            normalizedLayers.some((x) => x.addonId === addon.id && x.placementKey === 'right_sleeve');
          breakdown.push({
            label: `Add-on: ${addon.name} (${hasBoth ? 'Both Sleeves' : layer.placementKey.replace('_', ' ')})`,
            type: 'ADDON',
            amount: price,
          });
        } else {
          const price = Number(addon.price);
          addonsTotal += price;
          breakdown.push({
            label: `Add-on: ${addon.name} (Left Chest)`,
            type: 'ADDON',
            amount: price,
          });
        }
      }
    } else if (layer.layerType === 'CUSTOM_UPLOAD' && layer.customUploadId) {
      const upload = uploadMap.get(layer.customUploadId);
      if (layer.placementKey === 'left_chest') {
        const logoPrice = Number((config as any).customLogoUploadPrice ?? 70);
        addonsTotal += logoPrice;
        breakdown.push({
          label: `Custom Chest Logo: ${upload?.originalFilename || 'Logo'}`,
          type: 'ADDON',
          amount: logoPrice,
        });
      } else {
        usedMainSides.add(layer.side);
        const price = Number(config.customUploadPrice);
        customUploadsTotal += price;
        breakdown.push({
          label: `Custom Upload (${layer.side.toLowerCase()}): ${upload?.originalFilename || 'Artwork'}`,
          type: 'CUSTOM_UPLOAD',
          amount: price,
        });
      }
    } else if (layer.layerType === 'CUSTOM_TEXT') {
      if (layer.placementKey !== 'left_chest') {
        usedMainSides.add(layer.side);
      }
      const textFee = Number((config as any).customTextPrice ?? 49);
      designsTotal += textFee;
      breakdown.push({
        label: `${layer.resolvedTitle} (${layer.placementKey === 'left_chest' ? 'Left Chest' : layer.side.toLowerCase()})`,
        type: 'DESIGN',
        amount: textFee,
      });
    }
  }

  let placementFeesTotal = 0;
  if (usedMainSides.has('FRONT') && Number(config.frontPlacementFee) > 0) {
    const fee = Number(config.frontPlacementFee);
    placementFeesTotal += fee;
    breakdown.push({ label: 'Front print fee', type: 'PLACEMENT', amount: fee });
  }
  if (usedMainSides.has('BACK') && Number(config.backPlacementFee) > 0) {
    const fee = Number(config.backPlacementFee);
    placementFeesTotal += fee;
    breakdown.push({ label: 'Back print fee', type: 'PLACEMENT', amount: fee });
  }
  if (usedMainSides.size >= 2 && Number(config.twoSidePrintFee) > 0) {
    const fee = Number(config.twoSidePrintFee);
    placementFeesTotal += fee;
    breakdown.push({ label: 'Two-side print upgrade', type: 'PLACEMENT', amount: fee });
  }

  const unitPrice = Number(
    Math.max(0, basePrice + variantDelta + designsTotal + placementFeesTotal + addonsTotal + customUploadsTotal).toFixed(2)
  );
  const lineTotal = Number((unitPrice * quantity).toFixed(2));

  return {
    unitPrice,
    quantity,
    lineTotal,
    basePrice,
    variantDelta,
    designsTotal,
    placementFeesTotal,
    addonsTotal,
    customUploadsTotal,
    breakdown,
    validated,
  };
}
