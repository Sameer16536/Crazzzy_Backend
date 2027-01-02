import { prisma } from '../../config/db';
import { createError } from '../../middlewares/errorMiddleware';

export interface LayerInput {
  layerType: 'DESIGN' | 'ADDON' | 'CUSTOM_UPLOAD' | 'CUSTOM_TEXT';
  designId?: number | null;
  addonId?: number | null;
  customUploadId?: string | null;
  placementKey: string;
  side: string;
  normX: number;
  normY: number;
  normWidth: number;
  normHeight: number;
  rotationDeg?: number;
  metadata?: Record<string, any> | null;
}

export interface LayerPrintSpec {
  placementZoneName: string;
  physicalWidthInches: number;
  physicalHeightInches: number;
  physicalWidthCm: number;
  physicalHeightCm: number;
  zoneMaxWidthInches: number;
  zoneMaxHeightInches: number;
  scalePercent: number;
  offsetXInches: number;
  offsetYInches: number;
}

export interface ConfigurationValidationInput {
  productId: number;
  colorId: number;
  sizeId: number;
  quantity?: number;
  layers: LayerInput[];
  disclaimerAccepted?: boolean;
  allowQuoteWithoutMain?: boolean;
  userId?: number | null;
  guestToken?: string | null;
}

export async function getEffectiveBuilderConfig(productId?: number) {
  const [globalCfg, productCfg] = await Promise.all([
    prisma.builderConfig.findFirst({ where: { productId: null } }),
    productId ? prisma.builderConfig.findUnique({ where: { productId } }) : Promise.resolve(null),
  ]);

  const base = productCfg || globalCfg;
  if (!base) {
    return {
      mainDesignEnabled: true,
      maxTotalLayers: 6,
      maxFrontLayers: 2,
      maxBackLayers: 2,
      allowedSides: ['FRONT', 'BACK'],
      allowedPlacements: ['front_centre', 'back_centre', 'left_chest', 'left_sleeve', 'right_sleeve', 'back_neck'],
      allowDuplicateDesign: false,
      allowOverlap: false,
      allowSameZoneMultiple: false,
      customUploadEnabled: true,
      customUploadPrice: 149,
      customLogoUploadPrice: 70,
      customTextPrice: 49,
      addonsEnabled: true,
      maxUploadSizeMb: 10,
      minDpiWarning: 150,
      minDpiBlock: 72,
      maxPixelWidth: 12000,
      maxPixelHeight: 12000,
      allowedUploadMimes: ['image/png', 'image/jpeg'],
      frontPlacementFee: 0,
      backPlacementFee: 0,
      twoSidePrintFee: 100,
      disclaimerEmail: 'support@crazzzy.in',
      disclaimerPhone: '+91-9987355267',
      rankingWindowDays: 30,
      sizeChartData: null,
      isActive: true,
    };
  }

  return {
    ...base,
    customUploadPrice: Number(base.customUploadPrice),
    customLogoUploadPrice: Number((base as any).customLogoUploadPrice ?? 70),
    customTextPrice: Number((base as any).customTextPrice ?? 49),
    frontPlacementFee: Number(base.frontPlacementFee),
    backPlacementFee: Number(base.backPlacementFee),
    twoSidePrintFee: Number((base as any).twoSidePrintFee ?? 100),
  };
}

/**
 * Resolves effective print zones by preferring (product + size) > (product) > (size) > (global).
 */
export async function resolvePrintZones(productId: number, sizeId: number) {
  const candidates = await prisma.printZone.findMany({
    where: {
      isActive: true,
      AND: [
        { OR: [{ productId }, { productId: null }] },
        { OR: [{ sizeId }, { sizeId: null }] },
      ],
    },
    orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
  });

  const bestByKey = new Map<string, (typeof candidates)[number]>();
  const score = (z: (typeof candidates)[number]) =>
    (z.productId ? 2 : 0) + (z.sizeId ? 1 : 0);

  for (const zone of candidates) {
    const existing = bestByKey.get(zone.placementKey);
    if (!existing || score(zone) > score(existing)) {
      bestByKey.set(zone.placementKey, zone);
    }
  }

  return Array.from(bestByKey.values()).map((z) => ({
    id: z.id,
    placementKey: z.placementKey,
    name: z.name,
    placementType: z.placementType,
    side: z.side,
    normX: Number(z.normX),
    normY: Number(z.normY),
    normWidth: Number(z.normWidth),
    normHeight: Number(z.normHeight),
    maxWidthInches: Number(z.maxWidthInches),
    maxHeightInches: Number(z.maxHeightInches),
    preferredWidthInches: z.preferredWidthInches ? Number(z.preferredWidthInches) : null,
    preferredHeightInches: z.preferredHeightInches ? Number(z.preferredHeightInches) : null,
    alignment: z.alignment,
    defaultRotation: Number(z.defaultRotation),
  }));
}

function boxesOverlap(a: LayerInput, b: LayerInput): boolean {
  if (a.side !== b.side) return false;
  const eps = 0.002;
  return !(
    a.normX + a.normWidth <= b.normX + eps ||
    b.normX + b.normWidth <= a.normX + eps ||
    a.normY + a.normHeight <= b.normY + eps ||
    b.normY + b.normHeight <= a.normY + eps
  );
}

export async function validateBuilderConfiguration(input: ConfigurationValidationInput) {
  const quantity = Math.max(1, Number(input.quantity || 1));

  const [product, color, size, variant, config, printZones] = await Promise.all([
    prisma.product.findUnique({ where: { id: input.productId }, include: { category: true } }),
    prisma.builderColor.findUnique({ where: { id: input.colorId } }),
    prisma.builderSize.findUnique({ where: { id: input.sizeId } }),
    prisma.builderProductVariant.findUnique({
      where: {
        productId_colorId_sizeId: {
          productId: input.productId,
          colorId: input.colorId,
          sizeId: input.sizeId,
        },
      },
    }),
    getEffectiveBuilderConfig(input.productId),
    resolvePrintZones(input.productId, input.sizeId),
  ]);

  if (!product || !product.isActive || !product.isCustomizable) {
    throw createError(400, 'Selected T-shirt product is currently unavailable.');
  }
  if (!config.isActive) {
    throw createError(400, 'Customization is temporarily disabled for this product.');
  }
  if (!color || !color.isActive) {
    throw createError(400, 'Selected color is no longer available.');
  }
  if (!size || !size.isActive) {
    throw createError(400, 'Selected size is no longer available.');
  }
  if (!variant || !variant.isActive) {
    throw createError(400, `${color.name} / ${size.name} combination is not available.`);
  }
  if (variant.stock < quantity) {
    throw createError(
      400,
      `Insufficient stock for ${color.name} (${size.name}). Available: ${variant.stock}.`
    );
  }

  const layers = Array.isArray(input.layers) ? input.layers : [];
  if (layers.length === 0) {
    throw createError(400, 'Please select at least one design, add-on, or custom artwork before continuing.');
  }

  // Count paired L+R sleeve addons using the same addonId as 1 logical sleeve customization
  const pairedSleeveCount =
    layers.some((l) => l.layerType === 'ADDON' && l.placementKey === 'left_sleeve') &&
    layers.some((l) => l.layerType === 'ADDON' && l.placementKey === 'right_sleeve')
      ? 1
      : 0;
  const effectiveLayerCount = layers.length - pairedSleeveCount;

  if (effectiveLayerCount > config.maxTotalLayers + 2) {
    throw createError(400, `Maximum ${config.maxTotalLayers + 2} total artwork layers allowed.`);
  }

  // Main centre graphic slots vs chest logo & custom text layers
  const mainGraphicLayers = layers.filter(
    (l) =>
      l.layerType === 'DESIGN' ||
      (l.layerType === 'CUSTOM_UPLOAD' && l.placementKey !== 'left_chest')
  );
  const customTextCentreLayers = layers.filter(
    (l) => l.layerType === 'CUSTOM_TEXT' && l.placementKey !== 'left_chest'
  );
  const frontMainCount = mainGraphicLayers.filter((l) => l.side === 'FRONT').length;
  const backMainCount = mainGraphicLayers.filter((l) => l.side === 'BACK').length;

  if (
    !input.allowQuoteWithoutMain &&
    config.mainDesignEnabled &&
    mainGraphicLayers.length === 0 &&
    customTextCentreLayers.length === 0
  ) {
    throw createError(400, 'Please add a Front or Back design, custom upload, or custom text before continuing.');
  }

  if (frontMainCount > config.maxFrontLayers) {
    throw createError(400, `Maximum ${config.maxFrontLayers} front main graphic(s) allowed.`);
  }
  if (backMainCount > config.maxBackLayers) {
    throw createError(400, `Maximum ${config.maxBackLayers} back main graphic(s) allowed.`);
  }
  if (customTextCentreLayers.filter((l) => l.side === 'FRONT').length > 2 || customTextCentreLayers.filter((l) => l.side === 'BACK').length > 2) {
    throw createError(400, 'Maximum 2 custom text blocks allowed per side.');
  }

  const zoneMap = new Map(printZones.map((z) => [z.placementKey, z]));
  const designIds = Array.from(new Set(layers.map((l) => l.designId).filter((id): id is number => Boolean(id))));
  const addonIds = Array.from(new Set(layers.map((l) => l.addonId).filter((id): id is number => Boolean(id))));
  const uploadIds = Array.from(new Set(layers.map((l) => l.customUploadId).filter((id): id is string => Boolean(id))));

  if (designIds.length > 0 && !config.mainDesignEnabled) {
    throw createError(400, 'Pre-made design selection is currently disabled for this product.');
  }
  if (addonIds.length > 0 && !config.addonsEnabled) {
    throw createError(400, 'Add-ons are currently disabled for this product.');
  }
  if (uploadIds.length > 0 && !config.customUploadEnabled) {
    throw createError(400, 'Custom artwork uploads are currently disabled for this product.');
  }

  if (uploadIds.length > 0 && input.disclaimerAccepted === false) {
    throw createError(400, 'Please acknowledge the custom artwork disclaimer before continuing.');
  }

  const [designs, addons, uploads] = await Promise.all([
    designIds.length
      ? prisma.design.findMany({
          where: { id: { in: designIds } },
          include: { compatibility: true, categories: true, assets: true },
        })
      : Promise.resolve([]),
    addonIds.length
      ? prisma.addon.findMany({
          where: { id: { in: addonIds } },
          include: { rules: { where: { isActive: true } } },
        })
      : Promise.resolve([]),
    uploadIds.length
      ? prisma.customUpload.findMany({ where: { id: { in: uploadIds }, status: 'ACTIVE' } })
      : Promise.resolve([]),
  ]);

  const designMap = new Map(designs.map((d) => [d.id, d]));
  const addonMap = new Map(addons.map((a) => [a.id, a]));
  const uploadMap = new Map(uploads.map((u) => [u.id, u]));

  // Duplicate design check
  if (!config.allowDuplicateDesign) {
    const seen = new Set<number>();
    for (const l of layers) {
      if (l.layerType === 'DESIGN' && l.designId) {
        if (seen.has(l.designId)) {
          throw createError(400, 'Using the same design multiple times is not allowed.');
        }
        seen.add(l.designId);
      }
    }
  }

  // Enforce mutual exclusion between Front Center Design/Upload and Left Chest Logo
  const hasFrontCenterGraphic = layers.some(
    (l) =>
      l.side === 'FRONT' &&
      (l.layerType === 'DESIGN' || (l.layerType === 'CUSTOM_UPLOAD' && l.placementKey !== 'left_chest'))
  );
  const hasLeftChestLogo = layers.some((l) => l.placementKey === 'left_chest');
  if (hasFrontCenterGraphic && hasLeftChestLogo) {
    throw createError(
      400,
      'Front design and Left Chest logo cannot be used together. Remove one or place your main design on the Back.'
    );
  }

  // Enforce mutual exclusion on the same side between a center Design/Upload graphic and center Text/Name-Number
  for (const side of ['FRONT', 'BACK'] as const) {
    const hasSideGraphic = layers.some(
      (l) =>
        l.side === side &&
        (l.layerType === 'DESIGN' || (l.layerType === 'CUSTOM_UPLOAD' && l.placementKey !== 'left_chest'))
    );
    const hasSideCenterText = layers.some(
      (l) => l.side === side && l.layerType === 'CUSTOM_TEXT' && l.placementKey !== 'left_chest'
    );
    if (hasSideGraphic && hasSideCenterText) {
      throw createError(
        400,
        `Cannot combine a design and custom text/name-number on the ${side.toLowerCase()} side. Remove one or place it on the opposite side.`
      );
    }
  }

  // Same-zone multiple check (allow CUSTOM_TEXT to pair cleanly with graphic layers or up to 2 text blocks in a zone)
  if (!config.allowSameZoneMultiple) {
    const occupiedGraphicZones = new Set<string>();
    const chestLogoOccupied = new Set<string>();
    for (const l of layers) {
      if (l.placementKey === 'left_chest') {
        if (chestLogoOccupied.has(l.placementKey)) {
          throw createError(400, 'Only one Left Chest logo or text block is allowed at a time.');
        }
        chestLogoOccupied.add(l.placementKey);
        continue;
      }
      if (l.layerType === 'CUSTOM_TEXT') continue;
      if (occupiedGraphicZones.has(l.placementKey)) {
        const z = zoneMap.get(l.placementKey);
        throw createError(400, `Multiple designs cannot occupy "${z?.name || l.placementKey}". Remove or replace the existing artwork.`);
      }
      occupiedGraphicZones.add(l.placementKey);
    }
  }

  // Overlap check (allow ADDON badges, left_chest logo, & CUSTOM_TEXT blocks to coexist cleanly)
  if (!config.allowOverlap) {
    for (let i = 0; i < layers.length; i++) {
      for (let j = i + 1; j < layers.length; j++) {
        if (layers[i].layerType === 'ADDON' || layers[j].layerType === 'ADDON') continue;
        if (layers[i].placementKey === 'left_chest' || layers[j].placementKey === 'left_chest') continue;
        if (layers[i].layerType === 'CUSTOM_TEXT' || layers[j].layerType === 'CUSTOM_TEXT') continue;
        if (boxesOverlap(layers[i], layers[j])) {
          throw createError(400, 'Artwork layers cannot overlap under current product configuration.');
        }
      }
    }
  }

  const selectedCategoryIds = new Set<number>();
  for (const d of designs) {
    d.categories.forEach((c) => selectedCategoryIds.add(c.categoryId));
  }

  const normalizedLayers: Array<
    LayerInput & {
      physicalWidthInches: number;
      physicalHeightInches: number;
      printSpec: LayerPrintSpec;
      resolvedTitle: string;
    }
  > = [];

  for (const layer of layers) {
    if (!config.allowedSides.includes(layer.side)) {
      throw createError(400, `Side "${layer.side}" is not allowed for this product.`);
    }
    if (!config.allowedPlacements.includes(layer.placementKey)) {
      throw createError(400, `Placement "${layer.placementKey}" is not allowed for this product.`);
    }

    const zone = zoneMap.get(layer.placementKey);
    if (!zone) {
      throw createError(400, `Print zone "${layer.placementKey}" is not configured or inactive.`);
    }
    if (zone.side !== layer.side) {
      throw createError(400, `Placement "${zone.name}" belongs to side "${zone.side}", not "${layer.side}".`);
    }

    // Clamp / validate normalized coordinates within zone boundaries (with tiny float tolerance)
    const tol = 0.005;
    if (
      layer.normX < zone.normX - tol ||
      layer.normY < zone.normY - tol ||
      layer.normX + layer.normWidth > zone.normX + zone.normWidth + tol ||
      layer.normY + layer.normHeight > zone.normY + zone.normHeight + tol ||
      layer.normWidth <= 0 ||
      layer.normHeight <= 0
    ) {
      throw createError(400, `Artwork placement in "${zone.name}" exceeds the printable area for size ${size.name}.`);
    }

    const scaleRatioW = layer.normWidth / zone.normWidth;
    const scaleRatioH = layer.normHeight / zone.normHeight;
    const physicalWidthInches = Number((zone.maxWidthInches * Math.min(1.005, scaleRatioW)).toFixed(2));
    const physicalHeightInches = Number((zone.maxHeightInches * Math.min(1.005, scaleRatioH)).toFixed(2));
    const physicalWidthCm = Number((physicalWidthInches * 2.54).toFixed(1));
    const physicalHeightCm = Number((physicalHeightInches * 2.54).toFixed(1));
    const offsetXInches = Number(
      (((layer.normX + layer.normWidth / 2 - (zone.normX + zone.normWidth / 2)) / zone.normWidth) * zone.maxWidthInches).toFixed(2)
    );
    const offsetYInches = Number(
      (((layer.normY + layer.normHeight / 2 - (zone.normY + zone.normHeight / 2)) / zone.normHeight) * zone.maxHeightInches).toFixed(2)
    );
    const scalePercent = Math.max(10, Math.min(100, Math.round(Math.max(scaleRatioW, scaleRatioH) * 100)));
    const printSpec: LayerPrintSpec = {
      placementZoneName: zone.name,
      physicalWidthInches,
      physicalHeightInches,
      physicalWidthCm,
      physicalHeightCm,
      zoneMaxWidthInches: zone.maxWidthInches,
      zoneMaxHeightInches: zone.maxHeightInches,
      scalePercent,
      offsetXInches,
      offsetYInches,
    };

    const enrichedMetadata = {
      ...(layer.metadata || {}),
      printSpec,
    };

    if (layer.layerType === 'DESIGN') {
      const design = layer.designId ? designMap.get(layer.designId) : null;
      if (!design || !design.isActive || design.isArchived) {
        throw createError(400, 'One of the selected designs is no longer available.');
      }
      const compat = design.compatibility;
      if (compat) {
        if (compat.allowedSides.length && !compat.allowedSides.includes(layer.side)) {
          throw createError(400, `Design "${design.title}" cannot be placed on the ${layer.side} side.`);
        }
        if (compat.allowedPlacements.length && !compat.allowedPlacements.includes(layer.placementKey)) {
          throw createError(400, `Design "${design.title}" is not compatible with placement "${zone.name}".`);
        }
        if (compat.allowedColorIds.length && !compat.allowedColorIds.includes(color.id)) {
          throw createError(400, `Design "${design.title}" is not available on color "${color.name}".`);
        }
        if (compat.allowedSizeIds.length && !compat.allowedSizeIds.includes(size.id)) {
          throw createError(400, `Design "${design.title}" is not available on size "${size.name}".`);
        }
        if (compat.allowedProductIds.length && !compat.allowedProductIds.includes(product.id)) {
          throw createError(400, `Design "${design.title}" is not compatible with this garment.`);
        }
      }

      normalizedLayers.push({
        ...layer,
        metadata: enrichedMetadata,
        physicalWidthInches,
        physicalHeightInches,
        printSpec,
        resolvedTitle: design.title,
      });
    } else if (layer.layerType === 'ADDON') {
      const addon = layer.addonId ? addonMap.get(layer.addonId) : null;
      if (!addon || !addon.isActive) {
        throw createError(400, 'One of the selected add-ons is no longer available.');
      }

      if (addon.rules.length > 0) {
        const matchesAnyRule = addon.rules.some((rule) => {
          if (rule.compatibleProductIds.length && !rule.compatibleProductIds.includes(product.id)) return false;
          if (rule.compatibleColorIds.length && !rule.compatibleColorIds.includes(color.id)) return false;
          if (rule.compatibleSizeIds.length && !rule.compatibleSizeIds.includes(size.id)) return false;
          if (rule.compatiblePlacements.length && !rule.compatiblePlacements.includes(layer.placementKey)) return false;
          if (
            rule.compatibleDesignIds.length &&
            !designIds.some((dId) => rule.compatibleDesignIds.includes(dId))
          ) {
            return false;
          }
          if (
            rule.compatibleCategoryIds.length &&
            !Array.from(selectedCategoryIds).some((cId) => rule.compatibleCategoryIds.includes(cId))
          ) {
            return false;
          }
          return true;
        });
        if (!matchesAnyRule) {
          throw createError(400, `Add-on "${addon.name}" is not compatible with your current selection.`);
        }
      }

      normalizedLayers.push({
        ...layer,
        metadata: enrichedMetadata,
        physicalWidthInches,
        physicalHeightInches,
        printSpec,
        resolvedTitle: addon.name,
      });
    } else if (layer.layerType === 'CUSTOM_UPLOAD') {
      const upload = layer.customUploadId ? uploadMap.get(layer.customUploadId) : null;
      if (!upload) {
        throw createError(400, 'Uploaded custom artwork could not be found or was deleted.');
      }
      // Prevent IDOR: ensure caller owns the upload (via userId or guestToken)
      const ownedByUser = input.userId && upload.userId === input.userId;
      const ownedByGuest = input.guestToken && upload.guestToken === input.guestToken;
      if ((upload.userId || upload.guestToken) && !ownedByUser && !ownedByGuest) {
        throw createError(403, 'You do not have permission to use this custom upload.');
      }

      normalizedLayers.push({
        ...layer,
        metadata: enrichedMetadata,
        physicalWidthInches,
        physicalHeightInches,
        printSpec,
        resolvedTitle: upload.originalFilename,
      });
    } else if (layer.layerType === 'CUSTOM_TEXT') {
      const textValue = String(layer.metadata?.text || '').trim();
      const numberValue = String(layer.metadata?.numberText || '').trim();
      if (!textValue && !numberValue) {
        throw createError(400, 'Custom text cannot be empty.');
      }
      if (textValue.length > 80 || numberValue.length > 12) {
        throw createError(400, 'Custom text exceeds allowed character limits.');
      }
      const label = [textValue, numberValue ? `#${numberValue}` : ''].filter(Boolean).join(' ');
      normalizedLayers.push({
        ...layer,
        metadata: enrichedMetadata,
        physicalWidthInches,
        physicalHeightInches,
        printSpec,
        resolvedTitle: `Text: ${label}`,
      });
    } else {
      throw createError(400, `Unsupported layerType "${layer.layerType}"`);
    }
  }

  return {
    product,
    color,
    size,
    variant,
    config,
    printZones,
    designs,
    addons,
    uploads,
    normalizedLayers,
    hasCustomUploads: uploadIds.length > 0,
  };
}
