import { Prisma } from '@prisma/client';
import { prisma } from '../../config/db';
import { calculateBuilderQuote } from './builderPricingService';

/**
 * Re-validates and prices a saved CustomerConfiguration right before order creation,
 * then produces an immutable ConfigurationSnapshot record inside the order transaction.
 */
export async function createImmutableSnapshotFromConfig(
  tx: Prisma.TransactionClient,
  configurationId: string,
  quantity: number,
  userId: number
) {
  const configRecord = await prisma.customerConfiguration.findUnique({
    where: { id: configurationId },
    include: {
      layers: { orderBy: { zIndex: 'asc' } },
      product: true,
      color: true,
      size: true,
    },
  });

  if (!configRecord) {
    throw new Error(`Configuration ${configurationId} not found.`);
  }

  const quote = await calculateBuilderQuote({
    productId: configRecord.productId,
    colorId: configRecord.colorId,
    sizeId: configRecord.sizeId,
    quantity,
    disclaimerAccepted: configRecord.disclaimerAccepted,
    userId,
    guestToken: configRecord.guestToken,
    layers: configRecord.layers.map((l) => ({
      layerType: l.layerType as 'DESIGN' | 'ADDON' | 'CUSTOM_UPLOAD' | 'CUSTOM_TEXT',
      designId: l.designId,
      addonId: l.addonId,
      customUploadId: l.customUploadId,
      placementKey: l.placementKey,
      side: l.side,
      normX: Number(l.normX),
      normY: Number(l.normY),
      normWidth: Number(l.normWidth),
      normHeight: Number(l.normHeight),
      rotationDeg: Number(l.rotationDeg),
      metadata: (l.metadata as Record<string, any>) || null,
    })),
  });

  const designMap = new Map(quote.validated.designs.map((d) => [d.id, d]));
  const addonMap = new Map(quote.validated.addons.map((a) => [a.id, a]));
  const uploadMap = new Map(quote.validated.uploads.map((u) => [u.id, u]));

  const snapshotPayload = {
    version: 1,
    capturedAt: new Date().toISOString(),
    product: {
      id: quote.validated.product.id,
      title: quote.validated.product.title,
      slug: quote.validated.product.slug,
      basePrice: quote.basePrice,
    },
    variant: {
      builderVariantId: quote.validated.variant.id,
      sku: quote.validated.variant.sku,
      colorId: quote.validated.color.id,
      colorName: quote.validated.color.name,
      colorHex: quote.validated.color.hexCode,
      sizeId: quote.validated.size.id,
      sizeName: quote.validated.size.name,
      sizeCode: quote.validated.size.code,
      additionalPrice: quote.variantDelta,
    },
    previews: {
      frontPreviewUrl: configRecord.frontPreviewUrl,
      backPreviewUrl: configRecord.backPreviewUrl,
    },
    pricing: {
      unitPrice: quote.unitPrice,
      basePrice: quote.basePrice,
      variantDelta: quote.variantDelta,
      designsTotal: quote.designsTotal,
      placementFeesTotal: quote.placementFeesTotal,
      addonsTotal: quote.addonsTotal,
      customUploadsTotal: quote.customUploadsTotal,
      breakdown: quote.breakdown,
    },
    layers: quote.validated.normalizedLayers.map((l, idx) => {
      const design = l.designId ? designMap.get(l.designId) : null;
      const addon = l.addonId ? addonMap.get(l.addonId) : null;
      const upload = l.customUploadId ? uploadMap.get(l.customUploadId) : null;
      return {
        zIndex: idx,
        layerType: l.layerType,
        placementKey: l.placementKey,
        side: l.side,
        normX: l.normX,
        normY: l.normY,
        normWidth: l.normWidth,
        normHeight: l.normHeight,
        rotationDeg: l.rotationDeg || 0,
        physicalWidthInches: l.physicalWidthInches,
        physicalHeightInches: l.physicalHeightInches,
        printSpec: (l as any).printSpec || l.metadata?.printSpec || null,
        textSpec: l.layerType === 'CUSTOM_TEXT' ? l.metadata || null : null,
        metadata: l.metadata || null,
        design: design
          ? {
              id: design.id,
              code: design.code,
              title: design.title,
              version: design.version,
              previewUrl: design.assets[0]?.previewUrl || null,
              productionStorageDriver: design.assets[0]?.productionStorageDriver || null,
              productionStorageKey: design.assets[0]?.productionStorageKey || null,
              sourceFilename: design.assets[0]?.sourceFilename || null,
            }
          : null,
        addon: addon
          ? {
              id: addon.id,
              code: addon.code,
              name: addon.name,
              addonType: addon.addonType,
              price: Number(addon.price),
              previewUrl: addon.previewUrl,
              productionStorageDriver: addon.productionStorageDriver,
              productionStorageKey: addon.productionStorageKey,
            }
          : null,
        customUpload: upload
          ? {
              id: upload.id,
              originalFilename: upload.originalFilename,
              mimeType: upload.mimeType,
              widthPx: upload.widthPx,
              heightPx: upload.heightPx,
              dpiX: upload.dpiX,
              dpiY: upload.dpiY,
              previewUrl: upload.previewUrl,
              productionStorageDriver: upload.productionStorageDriver,
              productionStorageKey: upload.productionStorageKey,
              sha256: upload.sha256,
              warnings: upload.validationWarnings,
            }
          : null,
      };
    }),
  };

  const snapshot = await tx.configurationSnapshot.create({
    data: {
      sourceConfigurationId: configRecord.id,
      productId: quote.validated.product.id,
      productTitle: quote.validated.product.title,
      builderVariantId: quote.validated.variant.id,
      colorId: quote.validated.color.id,
      colorName: quote.validated.color.name,
      colorHex: quote.validated.color.hexCode,
      sizeId: quote.validated.size.id,
      sizeName: quote.validated.size.name,
      disclaimerAccepted: configRecord.disclaimerAccepted,
      disclaimerAcceptedAt: configRecord.disclaimerAcceptedAt,
      snapshotData: snapshotPayload as unknown as Prisma.InputJsonValue,
    },
  });

  // Update configuration status
  await tx.customerConfiguration.update({
    where: { id: configRecord.id },
    data: { status: 'ORDERED' },
  });

  return {
    snapshot,
    unitPrice: quote.unitPrice,
    product: quote.validated.product,
    variant: quote.validated.variant,
    designIds: quote.validated.designs.map((d) => d.id),
  };
}

/**
 * Resolves a fresh quote for a configurationId without creating a snapshot (used by cart display).
 */
export async function hydrateConfigurationSummary(configurationId: string) {
  const cfg = await prisma.customerConfiguration.findUnique({
    where: { id: configurationId },
    include: {
      product: { select: { id: true, title: true, slug: true, imageUrl: true, price: true } },
      color: true,
      size: true,
      layers: {
        include: {
          design: { select: { id: true, title: true, code: true, assets: { take: 1 } } },
          addon: { select: { id: true, name: true, addonType: true, previewUrl: true } },
          customUpload: { select: { id: true, originalFilename: true, previewUrl: true } },
        },
        orderBy: { zIndex: 'asc' },
      },
    },
  });
  return cfg;
}
